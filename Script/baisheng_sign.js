const SCRIPT_NAME = "百晟广场签到";
const SCRIPT_VERSION = "1.0.1";
const STATE_KEY = "byhooi_baisheng_state";

// 抓包结论（2026-12-30 百晟广场小程序 HAR，appId=wxac50eb398f7cb973）：
// 1. 宿主域：https://mini-jlbaisheng.cs26.com
// 2. 签到查询：GET /mini/sign/info，签到：GET /mini/sign/sign
// 3. 两个接口都只带 query：loginStatus、stamp、timeStamp、sign。
// 4. sign 规则（从解包 app-service.js 的 encodeRequestData 还原）：
//    将 loginStatus、stamp、timeStamp 按键名排序拼成 k=v&...，追加 &key=<小程序内置 key>，
//    做 MD5 后转大写。stamp 为 32 位随机字母数字，timeStamp 为秒级时间戳。
// 5. /mini/sign/info 的 data.isSign：0=未签到，1=已签到；data.score 为当前积分。
//    /mini/sign/sign 成功时 code=200、data=[]。
// 6. loginStatus 是服务端登录态，不是 JWT，没有本地可解析的过期时间。小程序只在
//    wx.login 拿到 code 后调用 /mini/mini/getSessionKeyAndOpenid 换取新的 loginStatus；
//    模块无法在微信外调用 wx.login，但会从该接口响应和任意 /mini/* 请求 query 中
//    自动接住新 loginStatus，所以用户重新打开小程序后无需手动改配置。
const ORIGIN = "https://mini-jlbaisheng.cs26.com";
const API_INFO = "/mini/sign/info";
const API_SIGN = "/mini/sign/sign";
const ENCODE_KEY = "RhfqwrMyV6Y1ADLt4LI7U3hNbcdMPEkY";

const DEFAULT_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.81(0x18005136) NetType/WIFI Language/zh_CN";
const DEFAULT_REFERER = "https://servicewechat.com/wxac50eb398f7cb973/21/page-frame.html";

const CHECK_TIMEOUT = 15;
const SIGN_TIMEOUT = 20;

const AUTH_ERROR_PATTERN =
  /未授权|未登录|请登录|登录.*(?:失效|过期)|token.*(?:失效|过期|无效)|认证失败|unauthor|forbidden|expired|invalid.*token/i;
const ALREADY_SIGNED_PATTERN = /已签到|已经签到|重复签到|请勿重复|今日已签|already\s*sign/i;

// Surge 的 http-response 脚本里 $request 同样存在，必须先判 $response。
if (typeof $response !== "undefined") {
  captureLoginResponse();
} else if (typeof $request !== "undefined") {
  captureRequest();
} else if (typeof $httpClient !== "undefined" && typeof $persistentStore !== "undefined") {
  runSignIn();
}

/* ------------------------------ 抓取登录态 ------------------------------ */

function captureRequest() {
  const url = String($request.url || "");
  const loginStatus = extractQueryParam(url, "loginStatus");
  if (loginStatus) {
    const headers = $request.headers || {};
    const ua = getHeader(headers, "User-Agent") || DEFAULT_UA;
    const referer = getHeader(headers, "Referer") || DEFAULT_REFERER;
    saveLoginStatus(loginStatus, ua, referer, "请求");
  }
  $done({});
}

function captureLoginResponse() {
  const body = $response && $response.body;
  const json = safeParse(typeof body === "string" ? body : body == null ? "" : String(body));
  const loginStatus =
    json && Number(json.code) === 200 && json.data && typeof json.data.loginStatus === "string"
      ? json.data.loginStatus
      : "";
  if (loginStatus) {
    saveLoginStatus(loginStatus, "", "", "续期响应");
  }
  $done({});
}

function saveLoginStatus(loginStatus, ua, referer, source) {
  const previous = readStateRaw() || {};
  const nextUa = ua || previous.ua || DEFAULT_UA;
  const nextReferer = referer || previous.referer || DEFAULT_REFERER;
  const same =
    previous.loginStatus === loginStatus &&
    previous.ua === nextUa &&
    previous.referer === nextReferer;

  if (same) return;

  const next = Object.assign({}, previous, {
    loginStatus,
    ua: nextUa,
    referer: nextReferer,
    capturedAt: new Date().toISOString(),
    version: SCRIPT_VERSION,
  });

  if (previous.loginStatus && previous.loginStatus !== loginStatus) {
    next.loginStatusChangedAt = new Date().toISOString();
    next.loginStatusChangedCount = (Number(previous.loginStatusChangedCount) || 0) + 1;
  }

  if (!writeState(next)) {
    log("写入登录态失败");
    return;
  }

  const first = !previous.loginStatus;
  log(`已${first ? "获取" : "更新"} loginStatus（${source}）`);

  const cooled = Date.now() - (Number(previous.notifiedAt) || 0) > 10 * 60 * 1000;
  if (first || cooled) {
    writeState(Object.assign({}, next, { notifiedAt: Date.now() }));
    $notification.post(
      SCRIPT_NAME,
      first ? "已获取登录态" : "登录态已更新",
      first ? "定时签到可正常执行，之后每天自动签。" : "已接住小程序的新登录态。"
    );
  }
}

/* ------------------------------ 定时签到 ------------------------------ */

function runSignIn() {
  const state = readState();
  if (!state) {
    log("缺少登录态");
    $notification.post(
      SCRIPT_NAME,
      "缺少登录态",
      "请打开「百晟广场」小程序（VIP会员页）一次，自动抓取登录态后再运行。"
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

  log(`v${SCRIPT_VERSION} 开始查询签到状态`);
  sendApi(state, API_INFO, CHECK_TIMEOUT, (checkResult) => {
    const check = parseApiResult(checkResult);
    if (!check.ok) {
      handleApiFailure("查询签到状态失败", check, today, { lastCheck: null });
      return;
    }

    const data = check.json.data || {};
    const score = numberOrNull(data.score);
    const signed = Number(data.isSign) === 1;

    if (signed) {
      finish(
        `今日已签到，当前积分 ${score == null ? "未知" : score}`,
        { lastCheck: true, lastSignDate: today, lastScore: score },
        "今日已签到",
        `当前积分 ${score == null ? "未知" : score}`,
        false
      );
      return;
    }

    const beforeScore = score;
    sendApi(state, API_SIGN, SIGN_TIMEOUT, (signResult) => {
      const sign = parseApiResult(signResult);
      if (!sign.ok) {
        handleApiFailure("签到失败", sign, today, { lastCheck: null });
        return;
      }

      const signMsg = collectMessage(sign.json);
      if (ALREADY_SIGNED_PATTERN.test(signMsg)) {
        finish(
          `签到接口提示已签到：${signMsg}`,
          { lastCheck: true, lastSignDate: today, lastScore: beforeScore },
          "今日已签到",
          signMsg,
          false
        );
        return;
      }

      // 签到接口成功返回 data=[]，再查一次状态拿最新积分和奖励。
      sendApi(state, API_INFO, CHECK_TIMEOUT, (afterResult) => {
        const after = parseApiResult(afterResult);
        if (!after.ok) {
          finish(
            "签到成功，但查询最新积分失败",
            { lastCheck: true, lastSignDate: today, lastScore: beforeScore },
            "签到成功",
            "已签到，最新积分稍后可在小程序查看。",
            false
          );
          return;
        }

        const afterData = after.json.data || {};
        const afterScore = numberOrNull(afterData.score);
        let reward = null;
        if (beforeScore != null && afterScore != null && afterScore > beforeScore) {
          reward = afterScore - beforeScore;
        }
        const parts = [];
        if (reward != null) parts.push(`今日 +${reward} 积分`);
        if (afterScore != null) parts.push(`当前积分 ${afterScore}`);
        const body = parts.length ? parts.join("，") : "签到成功。";

        finish(
          body,
          { lastCheck: true, lastSignDate: today, lastScore: afterScore },
          "签到成功",
          body,
          false
        );
      });
    });
  });
}

/* ------------------------------ 请求与解析 ------------------------------ */

function buildSignedUrl(state, path) {
  const data = {
    loginStatus: state.loginStatus,
    stamp: randomStr(32),
    timeStamp: (Date.now() / 1000).toFixed(0),
  };
  const raw = Object.keys(data)
    .sort()
    .map((key) => `${key}=${data[key]}`)
    .join("&");
  data.sign = md5(`${raw}&key=${ENCODE_KEY}`).toUpperCase();

  const query = ["loginStatus", "stamp", "timeStamp", "sign"]
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(data[key])}`)
    .join("&");
  return `${ORIGIN}${path}?${query}`;
}

function buildHeaders(state) {
  return {
    "content-type": "application/x-www-form-urlencoded",
    "Accept-Encoding": "gzip,compress,br,deflate",
    "User-Agent": state.ua || DEFAULT_UA,
    "Referer": state.referer || DEFAULT_REFERER,
  };
}

function sendApi(state, path, timeoutSeconds, callback) {
  const url = buildSignedUrl(state, path);
  $httpClient.get(
    { url, headers: buildHeaders(state), timeout: timeoutSeconds },
    (error, response, data) => {
      if (error) {
        callback({ error: String(error), status: 0, text: "" });
        return;
      }
      const text = typeof data === "string" ? data : data == null ? "" : String(data);
      callback({ error: "", status: response && response.status, text });
    }
  );
}

function parseApiResult(result) {
  if (result.error) {
    return { ok: false, auth: false, message: `网络请求失败：${truncate(result.error, 120)}`, json: null };
  }
  const json = safeParse(result.text);
  if (!json || typeof json !== "object") {
    return {
      ok: false,
      auth: false,
      message: `响应无法解析（HTTP ${result.status || "未知"}）`,
      json: null,
    };
  }
  const code = numberOrNull(json.code);
  if (code !== 200) {
    const msg = collectMessage(json);
    const message = msg ? `${msg}（code=${code == null ? "未知" : code}）` : `code=${code == null ? "未知" : code}`;
    return {
      ok: false,
      auth: code === 401 || code === 403 || AUTH_ERROR_PATTERN.test(msg),
      message,
      json,
    };
  }
  return { ok: true, auth: false, message: "", json };
}

function handleApiFailure(title, parsed, today, patch) {
  if (parsed.auth) {
    finish(
      `登录态失效：${parsed.message}`,
      Object.assign({}, patch, { lastCheck: null }),
      "登录态已失效",
      "请重新打开「百晟广场」小程序（VIP会员页）抓取登录态，然后重试。",
      false
    );
    return;
  }
  finish(
    `${title}：${parsed.message}`,
    Object.assign({}, patch, { lastCheck: null }),
    title,
    parsed.message,
    false
  );
}

function collectMessage(json) {
  if (!json || typeof json !== "object") return "";
  return [json.msg, json.message, json.error].filter(Boolean).join(" ").trim();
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
      $notification.post(SCRIPT_NAME, title, body, openShortcut);
    } else {
      $notification.post(SCRIPT_NAME, title, body);
    }
  }
  $done();
}

/* ------------------------------ 工具 ------------------------------ */

function extractQueryParam(url, name) {
  const index = String(url).indexOf("?");
  if (index < 0) return "";
  const query = String(url).slice(index + 1).split("#")[0];
  const parts = query.split("&");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const eq = part.indexOf("=");
    const rawKey = eq < 0 ? part : part.slice(0, eq);
    const rawValue = eq < 0 ? "" : part.slice(eq + 1);
    if (decodePart(rawKey) !== name) continue;
    return decodePart(rawValue);
  }
  return "";
}

function decodePart(value) {
  try {
    return decodeURIComponent(String(value).replace(/\+/g, " "));
  } catch (error) {
    return String(value);
  }
}

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

function numberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function randomStr(length) {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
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
  if (typeof state.loginStatus !== "string" || !state.loginStatus) return null;
  return state;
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

/* ------------------------------ MD5 ------------------------------ */

function md5(input) {
  const bytes = utf8Bytes(String(input));
  const bitLen = bytes.length * 8;
  const padded = bytes.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const lenLow = bitLen & 0xffffffff;
  const lenHigh = Math.floor(bitLen / 0x100000000);
  for (let i = 0; i < 4; i += 1) padded.push((lenLow >>> (i * 8)) & 0xff);
  for (let i = 0; i < 4; i += 1) padded.push((lenHigh >>> (i * 8)) & 0xff);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const k = new Array(64);
  for (let i = 0; i < 64; i += 1) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  for (let offset = 0; offset < padded.length; offset += 64) {
    const m = new Array(16);
    for (let i = 0; i < 16; i += 1) {
      const p = offset + i * 4;
      m[i] =
        (padded[p] | (padded[p + 1] << 8) | (padded[p + 2] << 16) | (padded[p + 3] << 24)) >>> 0;
    }

    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;

    for (let i = 0; i < 64; i += 1) {
      let F;
      let g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const temp = D;
      D = C;
      C = B;
      const sum = (A + F + k[i] + m[g]) >>> 0;
      B = (B + ((sum << shifts[i]) | (sum >>> (32 - shifts[i])))) >>> 0;
      A = temp;
    }

    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  return [a0, b0, c0, d0]
    .map((word) => {
      let out = "";
      for (let i = 0; i < 4; i += 1) {
        out += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
      }
      return out;
    })
    .join("");
}

function utf8Bytes(str) {
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
        out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return out;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    md5,
    buildSignedUrl,
    extractQueryParam,
    parseApiResult,
    todayInChina,
  };
}
