const SCRIPT_NAME = "印享星签到";
const SCRIPT_VERSION = "1.0.0";
const STATE_KEY = "byhooi_yinli_state";
const PLAZA_OVERRIDE_KEY = "byhooi_yinli_plaza_override";

const ORIGIN = "https://crm.scpgroup.com.cn";
const PATH_SIGN = "/yinli-minapp/api/v1/signDay/sign";
const PATH_RULES = "/yinli-minapp/api/v1/signDay/rules";
const PATH_MEMBER = "/yinli-minapp/api/v1/member";
const PATH_REFRESH = "/yinli-minapp/api/v1/login/wechat/user/authorizations";

// 抓包结论（2026-11-29 印享星小程序 HAR）：
// 1. 小程序对带请求体的 POST 会先做 AES 加密并附上 nonce/timestamp/sign，伪造签名或重放过期签名都会被判 100001 非法请求。
// 2. 但 /signDay/sign 在不带请求体时不会触发那套校验，服务端依旧按 header 里的 appType/plazaCode/memberId/phoneNumber
//    走完签到逻辑（实测无 body 时返回「请勿重复签到」/「签到成功」），所以这里只用空 body 发请求。
// 3. 必填 header：token、memberId、phoneNumber、appType、plazaCode；缺 plazaCode 会返回 303 签到异常。
// 其余 header（orgCode/openId/version/version 等）随抓包一起回放，尽量贴近小程序真实请求。

const CHECK_TIMEOUT = 12;
const SIGN_TIMEOUT = 18;
const TOTAL_BUDGET_MS = 45000;

const HEADER_WHITELIST = [
  "appid",
  "appType",
  "type",
  "sysType",
  "version",
  "title",
  "openId",
  "orgCode",
  "vUnionCode",
  "shopId",
  "userId",
  "Content-Type",
  "User-Agent",
  "Referer",
];

// 这些 header 参与签名/传输，回放会导致校验失败或请求异常。
const HEADER_BLACKLIST = ["host", "connection", "content-length", "accept-encoding", "cookie", "sign", "nonce", "timestamp", "token", "memberid", "phonenumber", "plazacode", "plazzacode"];

const ALREADY_SIGNED_PATTERN = /请勿重复签到|已签到|已经签到|重复签到|今日已签|already\s*sign/i;
const TOKEN_INVALID_PATTERN = /非法请求|未登录|请登录|登录已|授权|token/i;

if (typeof $request !== "undefined") {
  captureRequest();
} else {
  runSignIn();
}

/* ------------------------------ 抓取凭证 ------------------------------ */

function captureRequest() {
  const headers = $request.headers || {};
  const token = getHeader(headers, "token");
  if (!token) {
    // 未登录/无需鉴权的请求（图片、配置、埋点等）直接放行。
    $done({});
    return;
  }

  const url = String($request.url || "");
  const query = parseQuery(url);
  const memberId = getHeader(headers, "memberId") || query.memberId;
  const phoneNumber = getHeader(headers, "phoneNumber") || query.phoneNumber;
  const plazaCode = getHeader(headers, "plazaCode") || getHeader(headers, "plazzaCode") || query.plazaCode;

  if (!memberId || !plazaCode) {
    // 只有 token 没有会员上下文时先不写库，等首页那批带全量 header 的请求。
    log(`收到 token 但缺少 memberId/plazaCode，跳过：${truncate(url, 80)}`);
    $done({});
    return;
  }

  const previous = readStateRaw();
  const previousToken = previous && previous.token;
  const next = Object.assign({}, previous || {}, {
    token,
    memberId,
    phoneNumber: phoneNumber || (previous && previous.phoneNumber) || "",
    plazaCode,
    headers: pickHeaders(headers),
    capturedAt: new Date().toISOString(),
    version: SCRIPT_VERSION,
  });

  const changed =
    !previousToken ||
    previousToken !== token ||
    (previous && previous.memberId) !== next.memberId ||
    (previous && previous.plazaCode) !== next.plazaCode;

  if (!writeState(next)) {
    log("写入凭证失败");
    $done({});
    return;
  }

  if (changed) {
    log(`已更新凭证：memberId=${maskValue(next.memberId)} plaza=${next.plazaCode}`);
    $notification.post(SCRIPT_NAME, "已获取凭证", `会员 ${maskValue(next.memberId)}，商场 ${next.plazaCode}，定时签到可正常执行。`);
  } else {
    log("凭证无变化，跳过通知");
  }
  $done({});
}

function pickHeaders(headers) {
  const picked = {};
  Object.keys(headers || {}).forEach((name) => {
    const lower = String(name).toLowerCase();
    if (HEADER_BLACKLIST.indexOf(lower) >= 0) return;
    const allowed =
      HEADER_WHITELIST.some((item) => item.toLowerCase() === lower) || lower.indexOf("content-type") === 0;
    if (!allowed) return;
    const value = headers[name];
    picked[name] = Array.isArray(value) ? String(value[0]) : String(value);
  });
  // 小程序固定发送的小写 content-type，保持原样即可；缺省时补一个。
  if (!Object.keys(picked).some((name) => name.toLowerCase() === "content-type")) {
    picked["content-type"] = "application/json";
  }
  return picked;
}

/* ------------------------------ 定时签到 ------------------------------ */

function runSignIn() {
  const state = readState();
  if (!state) {
    log("缺少凭证");
    $notification.post(SCRIPT_NAME, "缺少凭证", "请在微信中打开印享星小程序（任意页面）一次，让脚本抓到 token 后重试。");
    $done();
    return;
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  log(`v${SCRIPT_VERSION} 开始，memberId=${maskValue(state.memberId)}，plaza=${effectivePlaza(state)}`);

  // 与小程序启动时一致：带 refreshFlag=1 续期，失败不影响签到。
  sendGet(state, `${PATH_REFRESH}?memberId=${encodeURIComponent(state.memberId)}&refreshFlag=1`, CHECK_TIMEOUT, (refresh) => {
    if (refresh.error || !refresh.json) log(`token 续期未成功：${refresh.error || preview(refresh.text)}`);
    else log(`token 续期返回：${preview(refresh.text)}`);

    checkRules(state, (check) => {
      if (check.signed === true) {
        getMember(state, (member) => {
          const summary = buildSummary("今日已签到", check, member, state);
          finish(summary, { lastCheck: true, lastSignDate: todayInChina(), checkedBeforeSign: true }, "今日已签到", summary);
        });
        return;
      }

      if (check.signed === null && check.error) {
        log(`状态查询失败，仍继续签到：${check.error}`);
      }
      if (check.activityEnabled === false) {
        log(`商场 ${effectivePlaza(state)} 签到活动未开启（status=N），仍尝试提交`);
      }

      getMember(state, (before) => {
        sendPost(state, `${PATH_SIGN}?memberId=${encodeURIComponent(state.memberId)}`, SIGN_TIMEOUT, (sign) => {
          const outcome = classifySign(sign);
          if (!outcome.ok) {
            finish(`失败：${outcome.message}`, { lastCheck: check.signed, lastResult: outcome.message }, "签到失败", outcome.message);
            return;
          }
          log(`签到请求返回：${preview(sign.text)}`);
          if (outcome.alreadySigned) {
            const summary = buildSummary("今日已签到", check, before, state);
            finish(summary, { lastCheck: true, lastSignDate: todayInChina() }, "今日已签到", summary);
            return;
          }

          if (Date.now() > deadline) {
            const message = "签到请求已提交，但超出时间预算未复查，请在小程序确认。";
            finish(message, { lastCheck: null, lastSignDate: todayInChina() }, "签到已提交", message);
            return;
          }

          // 复查 + 取最新积分：只有当服务端确实记为已签时才报「签到成功」。
          checkRules(state, (verify) => {
            getMember(state, (after) => {
              const beforePoints = readPoints(before);
              const afterPoints = readPoints(after);
              const gained =
                beforePoints != null && afterPoints != null ? afterPoints - beforePoints : 0;
              if (verify.signed === true) {
                const summary = buildSummary("签到成功", verify, after, state, gained);
                finish(summary, { lastCheck: true, lastSignDate: todayInChina() }, "签到成功 ✅", summary);
                return;
              }
              const reason = verify.error ? `复查失败（${verify.error}）` : `状态复查仍未签到`;
              const message = `签到请求已提交，但${reason}，请稍后在小程序确认。`;
              finish(message, { lastCheck: verify.signed, lastSignDate: todayInChina() }, "签到未确认", message);
            });
          });
        });
      });
    });
  });
}

function checkRules(state, callback) {
  const url = `${PATH_RULES}?memberId=${encodeURIComponent(state.memberId)}&phoneNumber=${encodeURIComponent(state.phoneNumber || "")}`;
  sendGet(state, url, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    if (!data || typeof data !== "object") {
      callback({
        signed: null,
        activityEnabled: null,
        rewardPoint: 0,
        error: result.error || preview(result.text) || `HTTP ${result.status || "未知"}`,
      });
      return;
    }
    callback({
      signed: normalizeFlag(data.isSign),
      activityEnabled: data.status == null ? null : String(data.status).toUpperCase() === "Y",
      rewardPoint: Number(data.point) || 0,
      raw: data,
      error: "",
    });
  });
}

function getMember(state, callback) {
  const url = `${PATH_MEMBER}?phoneNumber=${encodeURIComponent(state.phoneNumber || "")}`;
  sendGet(state, url, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    callback(data && typeof data === "object" ? data : null);
  });
}

function classifySign(sign) {
  if (sign.error) return { ok: false, message: `网络请求失败：${sign.error}` };
  const json = sign.json || {};
  const message = String(json.message || "").trim();
  // 接口没有业务 code，status=200 即视为已受理；是否真的签上由后续复查判定。
  if (json.status === 200) return { ok: true };
  if (json.status === -2 || ALREADY_SIGNED_PATTERN.test(message)) return { ok: true, alreadySigned: true };
  if (json.status === 100001) {
    return { ok: false, message: "token 已失效（服务端返回 100001），请重新打开小程序抓取" };
  }
  if (json.status === 303) {
    return { ok: false, message: "签到异常（服务端返回 303）：商场参数 plazaCode 缺失或不匹配，请重新打开要签到的小程序页面后重试" };
  }
  if (TOKEN_INVALID_PATTERN.test(message)) {
    return { ok: false, message: `token 已失效（${message}），请重新打开小程序抓取` };
  }
  if (!sign.json) return { ok: false, message: `HTTP ${sign.status || "未知"}：${preview(sign.text)}` };
  return { ok: false, message: `status ${json.status == null ? "未知" : json.status}：${message || preview(sign.text)}` };
}

function buildSummary(headline, check, member, state, gained) {
  const lines = [headline];
  const plaza = (member && member.plazaName) || effectivePlaza(state);
  const points = readPoints(member);
  const parts = [];
  if (plaza) parts.push(plaza);
  if (points != null) parts.push(`积分 ${points}${gained > 0 ? `（+${gained}）` : ""}`);
  // 只有在拿不到积分变化时才退回展示规则里的固定奖励值，避免两处重复。
  if (!(gained > 0) && check && check.rewardPoint) parts.push(`签到奖励 ${check.rewardPoint}`);
  if (parts.length) lines.push(parts.join("，"));
  return lines.join("\n");
}

function readPoints(member) {
  if (!member) return null;
  const value = Number(member.points);
  return Number.isFinite(value) ? value : null;
}

function finish(logMessage, patch, title, body) {
  log(String(logMessage).replace(/\n/g, " / "));
  patchState(Object.assign({ lastResult: logMessage, lastRunAt: new Date().toISOString() }, patch));
  $notification.post(SCRIPT_NAME, title, body);
  $done();
}

/* ------------------------------ 请求 ------------------------------ */

function buildHeaders(state) {
  const headers = Object.assign({}, (state && state.headers) || {});
  const plazaCode = effectivePlaza(state);
  // 服务端按 header 校验，缺一个都会 401/303，这里保证关键项一定存在。
  headers.token = state.token;
  headers.memberId = state.memberId;
  headers.plazaCode = plazaCode;
  headers.plazzaCode = plazaCode;
  // 小程序里 orgCode 与 plazaCode 始终相等，覆盖商场时一起跟随。
  headers.orgCode = plazaCode;
  headers.appType = headers.appType || "0";
  headers.type = headers.type || "0";
  headers.sysType = headers.sysType || "0";
  headers.vUnionCode = headers.vUnionCode || "U001";
  headers.appid = headers.appid || "wxeee2a26f00bc7701";
  if (state.phoneNumber) headers.phoneNumber = state.phoneNumber;
  return headers;
}

// 签到的商场由 header 里的 plazaCode 决定，默认用抓包时的商场；
// 想换商场又不想重新抓包时，用 BoxJS 的「商场代码覆盖」填目标 plazaCode。
function effectivePlaza(state) {
  const override = $persistentStore.read(PLAZA_OVERRIDE_KEY);
  const text = override == null ? "" : String(override).trim();
  return text || (state && state.plazaCode) || "";
}

function sendGet(state, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ GET ${truncate(path, 120)}`);
  $httpClient.get({ url, headers: buildHeaders(state), timeout: timeoutSeconds }, (error, response, data) => {
    callback(wrapResponse(error, response, data));
  });
}

// 关键：不传 body。带 body 但签名不符会被判 100001 非法请求。
function sendPost(state, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ POST ${truncate(path, 120)}（空 body）`);
  $httpClient.post({ url, headers: buildHeaders(state), timeout: timeoutSeconds }, (error, response, data) => {
    callback(wrapResponse(error, response, data));
  });
}

function wrapResponse(error, response, data) {
  if (error) return { error: String(error), status: 0, text: "", json: null };
  const status = Number((response && (response.status || response.statusCode)) || 0);
  const text = typeof data === "string" ? data : String(data == null ? "" : data);
  return { error: "", status, text, json: safeParse(text) };
}

/* ------------------------------ 工具 ------------------------------ */

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

function parseQuery(url) {
  const query = {};
  const index = String(url).indexOf("?");
  if (index < 0) return query;
  String(url)
    .slice(index + 1)
    .split("#")[0]
    .split("&")
    .forEach((pair) => {
      if (!pair) return;
      const [rawKey, rawValue] = pair.split("=");
      const key = decodeURIComponent(rawKey || "");
      if (!key) return;
      query[key] = decodeURIComponent(rawValue || "");
    });
  return query;
}

function normalizeFlag(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value === "string") {
    const text = value.trim().toUpperCase();
    if (text === "Y" || text === "TRUE" || text === "1") return true;
    if (text === "N" || text === "FALSE" || text === "0" || text === "") return false;
  }
  return null;
}

function todayInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return `${now.getUTCFullYear()}-${now.getUTCMonth() + 1}-${now.getUTCDate()}`;
}

function readStateRaw() {
  const raw = $persistentStore.read(STATE_KEY);
  return safeParse(raw);
}

function readState() {
  const state = readStateRaw();
  if (!state || typeof state !== "object") return null;
  if (typeof state.token !== "string" || !state.token) return null;
  if (!state.memberId || !state.plazaCode) return null;
  return state;
}

function writeState(state) {
  return $persistentStore.write(JSON.stringify(state), STATE_KEY) !== false;
}

function patchState(patch) {
  const state = readStateRaw();
  if (!state) return;
  writeState(Object.assign({}, state, patch));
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

function maskValue(value) {
  const text = String(value || "");
  if (text.length <= 6) return "***";
  return `${text.slice(0, 3)}***${text.slice(-3)}`;
}

function preview(value) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ");
  return text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}
