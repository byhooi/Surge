const SCRIPT_NAME = "百果园签到";
const SCRIPT_VERSION = "1.0.0";
const STATE_KEY = "byhooi_pagoda_state";
const SHORTCUT_NAME = "百果园";
const SHORTCUT_OPTS = { url: `shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}` };

// 抓包结论（2026-12-16 百果园小程序 HAR，appId=wx1f9ea355b47256dd）：
// 1. 宿主域：https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn
// 2. 首页 /exc/... 接口带加密 body、accessToken 与时间戳；但签到体系接口是纯 GET，
//    不需要加密 body、签名、accessToken 或时间戳，只认请求头 userToken 与会员上下文头：
//      GET /api/v1/wxmini/signIn/detail/{customerId}    查签到状态与连续天数/积分明细
//      GET /api/v1/wxmini/signIn/customer/{customerId}  执行签到
// 3. 响应统一 JSON：{ errorCode: 0, success: true, description: "success", data: {...} }。
// 4. detail.data.signInStatus 签到后实测为 1（prizeIntegralDetails 次日未签项为 0）。
// 5. 所有响应头均未发现下发新 token 的字段，失效时需重新打开小程序接住新 userToken。
const ORIGIN = "https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn";
const PATH_DETAIL_PREFIX = "/api/v1/wxmini/signIn/detail/";
const PATH_SIGN_PREFIX = "/api/v1/wxmini/signIn/customer/";

const DEFAULT_REFERER = "https://servicewechat.com/wx1f9ea355b47256dd/389/page-frame.html";
const DEFAULT_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.81(0x1800512c) NetType/WIFI Language/zh_CN";

const CHECK_TIMEOUT = 15;
const SIGN_TIMEOUT = 20;

// 按抓包中 /api/v1/wxmini/signIn/* 实际携带的非瞬时头白名单原样保留，剔除 accessToken、时间戳与传输层头。
const CAPTURE_HEADERS = [
  "content-type",
  "X-DEFINED-appinfo",
  "x-userinfo",
  "x-fruit-cityinfo",
  "x-has-storeCode",
  "x-defined-verinfo",
  "x-requestid",
  "x-appinfo",
  "x-cityCode",
  "x-member-type",
  "x-storeCode",
  "x-memberId",
  "appVersion",
  "x-deliveryCenterCode",
  "x-appVersion",
  "User-Agent",
  "Referer",
];

const ALREADY_SIGNED_PATTERN = /已签到|已经签到|重复签到|请勿重复|今日已签|already\s*sign/i;
const AUTH_ERROR_PATTERN =
  /未授权|未登录|请登录|登录.*(?:失效|过期)|token.*(?:失效|过期|无效)|认证失败|unauthor|forbidden|expired|invalid.*token/i;

// Surge 的 http-response 脚本里 $request 同样存在，必须先判 $response。
if (typeof $response !== "undefined") {
  $done({});
} else if (typeof $request !== "undefined") {
  captureRequest();
} else if (typeof $httpClient !== "undefined" && typeof $persistentStore !== "undefined") {
  runSignIn();
}

/* ------------------------------ 抓取凭证 ------------------------------ */

function captureRequest() {
  const headers = $request.headers || {};
  const token = getHeader(headers, "userToken").trim();
  const customerId = extractCustomerId($request.url, headers);
  if (!token || !customerId) {
    $done({});
    return;
  }

  const nextHeaders = pickContextHeaders(headers, customerId);
  const previous = readStateRaw() || {};
  const tokenSame = previous.token === token && String(previous.customerId || "") === customerId;
  const headersSame = shallowEqual(previous.headers, nextHeaders);

  if (tokenSame && headersSame) {
    $done({});
    return;
  }

  const next = Object.assign({}, previous, {
    token,
    customerId,
    headers: nextHeaders,
    capturedAt: new Date().toISOString(),
    version: SCRIPT_VERSION,
  });

  if (previous.token && previous.token !== token) {
    const lastSeen = Date.parse(previous.capturedAt || "");
    next.tokenChangedAt = new Date().toISOString();
    next.tokenChangedCount = (Number(previous.tokenChangedCount) || 0) + 1;
    if (lastSeen) next.lastTokenLifeHours = Math.round(((Date.now() - lastSeen) / 3600000) * 10) / 10;
  }

  if (!writeState(next)) {
    log("写入凭证失败");
    $done({});
    return;
  }

  if (tokenSame) {
    log(`已静默更新上下文头（customerId=${customerId}）`);
    $done({});
    return;
  }

  const first = !previous.token;
  log(`已${first ? "获取" : "更新"} userToken（customerId=${customerId}）`);

  const cooled = Date.now() - (Number(previous.notifiedAt) || 0) > 10 * 60 * 1000;
  if (first || cooled) {
    writeState(Object.assign({}, next, { notifiedAt: Date.now() }));
    $notification.post(
      SCRIPT_NAME,
      first ? "已获取凭证" : "凭证已更新",
      first ? "定时签到可正常执行，之后每天自动签。" : "已接住小程序的新 userToken。"
    );
  }
  $done({});
}

/* ------------------------------ 定时签到 ------------------------------ */

function runSignIn() {
  const state = readState();
  if (!state) {
    log("缺少凭证");
    $notification.post(
      SCRIPT_NAME,
      "缺少凭证",
      "点此通知打开「百果园」小程序抓取 userToken，之后重新运行即可。",
      SHORTCUT_OPTS
    );
    $done();
    return;
  }

  const today = todayInChina();
  if (state.lastSignDate === today && state.lastCheck === true) {
    log(`今天（${today}）已签到，跳过`);
    $done();
    return;
  }

  log(`v${SCRIPT_VERSION} 开始，customerId=${state.customerId}`);
  const detailPath = PATH_DETAIL_PREFIX + encodeURIComponent(state.customerId);

  sendGet(state, detailPath, CHECK_TIMEOUT, (detail) => {
    if (detail.error) {
      finish(`状态查询失败：${detail.error}`, { lastCheck: null }, "签到失败", `查询签到状态失败：${detail.error}`);
      return;
    }
    if (isAuthError(detail)) {
      reportAuthError();
      return;
    }
    if (!isBizSuccess(detail)) {
      const reason = describeResponse(detail);
      finish(`状态查询失败：${reason}`, { lastCheck: null }, "签到失败", `查询签到状态失败：${reason}`);
      return;
    }

    const detailData = (detail.json && detail.json.data) || {};
    if (isAlreadySignedDetail(detailData, today)) {
      const summary = describeStatus(detailData, today);
      finish(
        summary,
        { lastCheck: true, lastSignDate: today },
        "今日已签到",
        summary
      );
      return;
    }

    const signPath = PATH_SIGN_PREFIX + encodeURIComponent(state.customerId);
    sendGet(state, signPath, SIGN_TIMEOUT, (sign) => {
      if (sign.error) {
        finish(`签到请求失败：${sign.error}`, { lastCheck: null }, "签到失败", `签到请求失败：${sign.error}`);
        return;
      }
      if (isAuthError(sign)) {
        reportAuthError();
        return;
      }

      if (isBizSuccess(sign)) {
        const signData = (sign.json && sign.json.data) || {};
        const rewardText = formatSignRewards(signData);
        // 与小程序抓包一致：签完再查一次 detail 补全连续天数、总积分与果卡进度；复查失败不影响签到成功结论。
        sendGet(state, detailPath, CHECK_TIMEOUT, (after) => {
          const afterData = isBizSuccess(after) && after.json ? after.json.data : null;
          const summary = formatSignSuccess(rewardText, afterData, detailData);
          finish(
            summary.replace(/\n/g, " / "),
            { lastCheck: true, lastSignDate: today, lastSignAt: new Date().toISOString() },
            "签到成功 ✅",
            summary
          );
        });
        return;
      }

      const reason = describeResponse(sign);
      if (ALREADY_SIGNED_PATTERN.test(reason)) {
        const summary = `今日已签到（${reason}）`;
        finish(summary, { lastCheck: true, lastSignDate: today }, "今日已签到", summary);
        return;
      }

      finish(`签到失败：${reason}`, { lastCheck: false }, "签到失败", `签到失败：${reason}`);
    });
  });
}

/* ------------------------------ 请求与解析 ------------------------------ */

function extractCustomerId(url, headers) {
  const memberId = getHeader(headers, "x-memberId").trim();
  if (/^\d+$/.test(memberId)) return memberId;

  const userInfo = safeParse(getHeader(headers, "x-userinfo"));
  const infoId = userInfo && userInfo["x-customerId"] != null ? String(userInfo["x-customerId"]).trim() : "";
  if (/^\d+$/.test(infoId)) return infoId;

  const match = /\/(?:wxmini\/signIn\/(?:detail|customer)|customer\/detail\/information)\/(\d+)(?:[/?#]|$)/.exec(
    String(url || "")
  );
  return match ? match[1] : "";
}

function pickContextHeaders(headers, customerId) {
  const picked = {};
  for (let i = 0; i < CAPTURE_HEADERS.length; i += 1) {
    const name = CAPTURE_HEADERS[i];
    const value = getHeader(headers, name);
    if (value) picked[name] = value;
  }
  if (!picked["content-type"]) picked["content-type"] = "application/json";
  if (!picked["x-memberId"]) picked["x-memberId"] = String(customerId);
  return picked;
}

function buildHeaders(state) {
  const headers = Object.assign(
    {
      "content-type": "application/json",
      "User-Agent": DEFAULT_UA,
      Referer: DEFAULT_REFERER,
    },
    state.headers || {},
    {
      userToken: state.token,
      "x-memberId": String(state.customerId),
    }
  );
  return headers;
}

function sendGet(state, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ GET ${truncate(path, 140)}`);
  $httpClient.get({ url, headers: buildHeaders(state), timeout: timeoutSeconds }, (error, response, data) => {
    callback(wrapResponse(error, response, data));
  });
}

function wrapResponse(error, response, data) {
  const headers = (response && response.headers) || {};
  if (error) return { error: String(error), status: 0, text: "", json: null, headers };
  const status = Number((response && (response.status || response.statusCode)) || 0);
  const text = typeof data === "string" ? data : String(data == null ? "" : data);
  return { error: "", status, text, json: safeParse(text), headers };
}

function isBizSuccess(res) {
  return res.status === 200 && Boolean(res.json) && Number(res.json.errorCode) === 0 && res.json.success === true;
}

function isAuthError(res) {
  if (res.status === 401 || res.status === 403) return true;
  if (isBizSuccess(res)) return false;
  const msg = collectResponseText(res);
  return AUTH_ERROR_PATTERN.test(msg);
}

function reportAuthError() {
  const message = "userToken 已失效，点此通知打开「百果园」小程序，脚本会自动接住新凭证。";
  log(message);
  finish(message, { lastCheck: null, lastSignDate: undefined }, "凭证已失效", message, true);
}

/* ------------------------------ 业务判定与文案 ------------------------------ */

function isAlreadySignedDetail(data, today) {
  if (!data || typeof data !== "object") return false;
  if (Number(data.signInStatus) > 0) return true;
  const list = Array.isArray(data.prizeIntegralDetails) ? data.prizeIntegralDetails : [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const datePart = String(item.signInTimes || "").slice(0, 10);
    if (datePart === today && Number(item.signInStatus) > 0) return true;
  }
  return false;
}

function findTodayIntegral(data, today) {
  const list = Array.isArray(data && data.prizeIntegralDetails) ? data.prizeIntegralDetails : [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    if (String(item.signInTimes || "").slice(0, 10) === today) {
      const val = Number(item.prizeIntegral);
      return Number.isFinite(val) && val > 0 ? val : 0;
    }
  }
  return 0;
}

function describeStatus(data, today) {
  const parts = ["今日已签到"];
  const todayPoints = findTodayIntegral(data, today);
  if (todayPoints > 0) parts.push(`今日 +${todayPoints} 积分`);
  const days = Number(data && data.continueDays) || 0;
  if (days > 0) parts.push(`连续 ${days} 天`);
  const total = Number(data && data.amountIntegral);
  if (Number.isFinite(total) && total > 0) parts.push(`累计 ${total} 积分`);
  return parts.join("，");
}

function formatSignRewards(data) {
  if (!data || typeof data !== "object") return "签到成功";
  const rewards = [];
  const points = Number(data.prizeIntegral);
  if (Number.isFinite(points) && points > 0) rewards.push(`+${points} 积分`);
  if (data.prizeFruitCard) {
    const cardName =
      typeof data.prizeFruitCard === "string"
        ? data.prizeFruitCard
        : data.prizeFruitCard.fruitCardName || data.prizeFruitCard.name || "";
    rewards.push(cardName ? `果卡「${cardName}」` : "获得果卡");
  }
  if (data.prizeBox) rewards.push("获得礼盒");
  if (data.memberCoupon) rewards.push("获得优惠券");
  return rewards.length ? `签到获得 ${rewards.join(" + ")}` : "签到成功";
}

function formatSignSuccess(rewardText, afterData, beforeData) {
  const lines = [rewardText];
  const info = afterData || beforeData;
  if (info && typeof info === "object") {
    const meta = [];
    const days = Number(info.continueDays) || 0;
    if (days > 0) meta.push(`连续 ${days} 天`);
    const total = Number(info.amountIntegral);
    if (Number.isFinite(total) && total > 0) meta.push(`累计 ${total} 积分`);
    const own = Number(info.ownTypeCount);
    const all = Number(info.allTypeCount);
    if (Number.isFinite(own) && Number.isFinite(all) && all > 0) meta.push(`果卡 ${own}/${all}`);
    if (meta.length) lines.push(meta.join("，"));
  }
  return lines.join("\n");
}

function collectResponseText(res) {
  const j = res && res.json;
  if (j && typeof j === "object") {
    return [j.description, j.messageInfo, j.errorInfo].filter(Boolean).join(" ").trim();
  }
  return String((res && res.text) || "").trim();
}

function describeResponse(res) {
  const j = res && res.json;
  if (j && typeof j === "object") {
    const msg = collectResponseText(res).replace(/\s+/g, " ");
    const code = j.errorCode != null ? `errorCode=${j.errorCode}` : "";
    if (code && msg) return `${msg} (${code})`;
    if (msg) return msg;
    if (code) return code;
  }
  const text = String((res && res.text) || "").replace(/\s+/g, " ").trim();
  if (text) return truncate(text, 160);
  return `HTTP ${(res && res.status) || "未知"}`;
}

// 同一天同一个结果只推一次通知：cron 一天跑多次时，重复的失败/已签到不刷屏。
function finish(logMessage, patch, title, body, openShortcut) {
  log(String(logMessage).replace(/\n/g, " / "));
  const today = todayInChina();
  const previous = readStateRaw() || {};
  const sameResult = previous.lastResult === logMessage && previous.lastNotifyDate === today;

  writeState(
    Object.assign({}, previous, patch, {
      lastResult: logMessage,
      lastRunAt: new Date().toISOString(),
      lastNotifyDate: sameResult ? previous.lastNotifyDate : today,
    })
  );

  if (!sameResult) {
    if (openShortcut) {
      $notification.post(SCRIPT_NAME, title, body, SHORTCUT_OPTS);
    } else {
      $notification.post(SCRIPT_NAME, title, body);
    }
  }
  $done();
}

/* ------------------------------ 工具 ------------------------------ */

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

function shallowEqual(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function todayInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
}

function readStateRaw() {
  const raw = $persistentStore.read(STATE_KEY);
  return safeParse(raw);
}

function readState() {
  const state = readStateRaw();
  if (!state || typeof state !== "object") return null;
  if (typeof state.token !== "string" || !state.token) return null;
  const customerId = String(state.customerId || "").trim();
  if (!customerId) return null;
  return Object.assign({}, state, { customerId });
}

function writeState(state) {
  return $persistentStore.write(JSON.stringify(state), STATE_KEY) !== false;
}

function safeParse(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

function truncate(value, limit) {
  const text = String(value == null ? "" : value);
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    extractCustomerId,
    pickContextHeaders,
    buildHeaders,
    isBizSuccess,
    isAuthError,
    isAlreadySignedDetail,
    describeStatus,
    formatSignRewards,
    formatSignSuccess,
  };
}
