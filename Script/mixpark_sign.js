const SCRIPT_NAME = "钧濠商场签到";
const SCRIPT_VERSION = "1.0.0";
const STATE_KEY = "byhooi_mixpark_state";

// 2026-12-30 解包 wx9ed9bc959f8ddba8 结论：
// 1. 网关：https://www.digitalflag.cn/gateway
// 2. 登录：POST /for-c/api/auth/sign-in，body 为 {code, mallId, groupCode}，
//    响应 data.accessToken 即后续请求的 Bearer 令牌（JWT）。
// 3. 业务请求头：Authorization: Bearer <accessToken>，
//    另带 X-Currently-Group-Code、X-Currently-Mall-Id、X-Currently-Tenant-Code。
// 4. 签到记录：POST /for-c/checkin/fetch-checkin-record，
//    body 为 {startDate, endDate, currentlyNum:1, pageSize:35}；
//    data.results[].checkinDate 与当天 yyyy-mm-dd 相同表示已签到。
// 5. 执行签到：GET /for-c/checkin；成功码为 100000。
// 6. 签到统计：GET /for-c/checkin/fetch-checkin-stats，
//    data.continuousCheckinDays / data.rewardIssuedCount。
// 7. 登录过期时接口返回 code=GATE01，或 HTTP 401/403。
// 8. 小程序每次打开会调用 wx.login 获取 code，再走 sign-in 换新 accessToken；
//    Surge 无法在微信外调用 wx.login，但能自动接住 sign-in 响应和任意
//    /for-c/* 请求里的新 Authorization。
const ORIGIN = "https://www.digitalflag.cn";
const GATEWAY = "/gateway";
const API_LOGIN = "/for-c/api/auth/sign-in";
const API_CHECKIN_RECORD = "/for-c/checkin/fetch-checkin-record";
const API_CHECKIN_STATS = "/for-c/checkin/fetch-checkin-stats";
const API_CHECKIN = "/for-c/checkin";
const SUCCESS_CODE = "100000";
const DEFAULT_CONTENT_TYPE = "application/json;charset=UTF-8";

const REQUEST_HEADER_NAMES = [
  "Authorization",
  "X-Currently-Group-Code",
  "X-Currently-Mall-Id",
  "X-Currently-Tenant-Code",
  "Content-Type",
  "User-Agent",
  "Referer",
  "Accept-Encoding",
];

const AUTH_ERROR_PATTERN =
  /GATE01|登录过期|登录已过期|未登录|请登录|登录.*(?:失效|过期)|token.*(?:失效|过期|无效)|认证失败|unauthor|forbidden|expired|invalid.*token/i;
const ALREADY_SIGNED_PATTERN = /已签到|已经签到|重复签到|请勿重复|今日已签|already\s*sign/i;

// Surge 的 http-response 脚本里 $request 同样存在，必须先判 $response。
if (typeof $response !== "undefined") {
  captureLoginResponse();
} else if (typeof $request !== "undefined") {
  captureRequest();
} else if (typeof $httpClient !== "undefined" && typeof $persistentStore !== "undefined") {
  runCheckin();
}

/* ------------------------------ 抓取令牌 ------------------------------ */

function captureRequest() {
  try {
    const state = readStateRaw() || {};
    const merged = mergeRequestHeaders(state, $request.headers || {});
    const authorization = merged.headers.Authorization || "";

    if (!authorization) {
      if (merged.changed) {
        writeState(
          Object.assign({}, state, {
            headers: merged.headers,
            version: SCRIPT_VERSION,
          })
        );
      }
      return;
    }

    saveToken(authorization, merged.headers, "请求");
  } catch (error) {
    log("capture request error: " + String(error));
  } finally {
    $done({});
  }
}

function captureLoginResponse() {
  try {
    const url = String(($request && $request.url) || "");
    if (url && url.indexOf(API_LOGIN) < 0) return;

    const body = $response && $response.body;
    const json = safeParse(typeof body === "string" ? body : body == null ? "" : String(body));
    const data = json && json.data;
    const accessToken = data && typeof data.accessToken === "string" ? data.accessToken.trim() : "";
    if (!accessToken) return;

    const state = readStateRaw() || {};
    const merged = mergeRequestHeaders(
      state,
      (typeof $request !== "undefined" && $request && $request.headers) || {}
    );
    merged.headers.Authorization = /^Bearer\s+/i.test(accessToken)
      ? accessToken
      : "Bearer " + accessToken;

    saveToken(merged.headers.Authorization, merged.headers, "登录响应");
  } catch (error) {
    log("capture login response error: " + String(error));
  } finally {
    $done({});
  }
}

function mergeRequestHeaders(state, incomingHeaders) {
  const nextHeaders = Object.assign({}, (state && state.headers) || {});
  let changed = false;

  for (let i = 0; i < REQUEST_HEADER_NAMES.length; i += 1) {
    const name = REQUEST_HEADER_NAMES[i];
    let value = getHeader(incomingHeaders, name);
    if (!value) continue;
    if (name === "Authorization" && !/^Bearer\s+/i.test(value)) {
      value = "Bearer " + value;
    }
    if (nextHeaders[name] !== value) {
      nextHeaders[name] = value;
      changed = true;
    }
  }

  return { headers: nextHeaders, changed };
}

function saveToken(authorization, headers, source) {
  const previous = readStateRaw() || {};
  const prevHeaders = previous.headers || {};
  const prevAuthorization = prevHeaders.Authorization || "";
  const tokenChanged = prevAuthorization !== authorization;
  const headersChanged = JSON.stringify(prevHeaders) !== JSON.stringify(headers);

  if (!tokenChanged && !headersChanged) return;

  const payload = decodeJwtPayload(authorization);
  const tokenExp = payload && payload.exp ? Number(payload.exp) : null;

  const next = Object.assign({}, previous, {
    headers: headers,
    tokenExp: tokenExp,
    capturedAt: new Date().toISOString(),
    tokenSource: source,
    version: SCRIPT_VERSION,
  });

  if (prevAuthorization && tokenChanged) {
    next.tokenChangedAt = new Date().toISOString();
    next.tokenChangedCount = (Number(previous.tokenChangedCount) || 0) + 1;
  }

  if (!writeState(next)) {
    log("写入令牌失败");
    return;
  }

  const first = !prevAuthorization;
  if (!tokenChanged) {
    log("已更新请求头（" + source + "）");
    return;
  }

  const expText = tokenExp ? "exp: " + formatTime(tokenExp) : "exp: 未知";
  log((first ? "已获取令牌" : "令牌已更新") + "（" + source + "），" + expText);

  const cooled = Date.now() - (Number(previous.notifiedAt) || 0) > 10 * 60 * 1000;
  if (first || cooled) {
    writeState(Object.assign({}, next, { notifiedAt: Date.now() }));
    $notification.post(
      SCRIPT_NAME,
      first ? "已获取令牌" : "令牌已更新",
      first ? "定时签到可正常执行，之后每天自动签。" : "已接住小程序的新令牌。"
    );
  }
}

/* ------------------------------ 定时签到 ------------------------------ */

function runCheckin() {
  const state = readState();
  if (!state) {
    log("缺少令牌");
    $notification.post(
      SCRIPT_NAME,
      "缺少令牌",
      "请打开「钧濠商场」小程序并进入签到页/会员页一次，自动抓取令牌后再运行。"
    );
    $done();
    return;
  }

  const today = todayInChina();
  if (state.lastSignDate === today && state.lastCheck === true) {
    log("今天（" + today + "）已签到，跳过");
    $done();
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  if (state.tokenExp && state.tokenExp <= now) {
    finish(
      "令牌已过期（" + formatTime(state.tokenExp) + "）",
      { lastCheck: null },
      "令牌已过期",
      "请打开「钧濠商场」小程序重新进入，模块会自动捕获新令牌。"
    );
    return;
  }

  log("v" + SCRIPT_VERSION + " 开始检查签到记录");
  checkRecord(state, today, function (record) {
    if (record.signed) {
      finish(
        "今日已签到",
        { lastCheck: true, lastSignDate: today },
        "今日已签到",
        "今日已完成签到，无需重复操作。"
      );
      return;
    }

    if (!record.checked) {
      log("查询签到记录失败，改为直接尝试签到：" + record.message);
    }

    doCheckin(state, today);
  });
}

function checkRecord(state, today, callback) {
  const range = monthRangeInChina();
  const body = {
    startDate: range.first,
    endDate: range.last,
    currentlyNum: 1,
    pageSize: 35,
  };

  sendRequest(
    "POST",
    ORIGIN + GATEWAY + API_CHECKIN_RECORD,
    buildRequestHeaders(state, true),
    JSON.stringify(body),
    20,
    function (result) {
      const parsed = parseApiResult(result);
      if (!parsed.ok) {
        if (parsed.auth) {
          handleAuthFailure(parsed);
          return;
        }
        callback({ checked: false, signed: false, message: parsed.message });
        return;
      }

      const data = parsed.json.data || {};
      const results = Array.isArray(data.results) ? data.results : [];
      const signed = results.some(function (item) {
        return String((item && item.checkinDate) || "").slice(0, 10) === today;
      });
      callback({ checked: true, signed: signed, message: "" });
    }
  );
}

function doCheckin(state, today) {
  sendRequest(
    "GET",
    ORIGIN + GATEWAY + API_CHECKIN,
    buildRequestHeaders(state, false),
    null,
    20,
    function (result) {
      const parsed = parseApiResult(result);
      if (!parsed.ok) {
        if (parsed.auth) {
          handleAuthFailure(parsed);
          return;
        }
        if (ALREADY_SIGNED_PATTERN.test(parsed.message)) {
          finish(
            "签到接口提示已签到：" + parsed.message,
            { lastCheck: true, lastSignDate: today },
            "今日已签到",
            parsed.message
          );
          return;
        }
        finish(
          "签到失败：" + parsed.message,
          { lastCheck: null },
          "签到失败",
          parsed.message
        );
        return;
      }

      // 签到成功后再查统计，拿到连续签到天数；统计失败不影响签到结果。
      sendRequest(
        "GET",
        ORIGIN + GATEWAY + API_CHECKIN_STATS,
        buildRequestHeaders(state, false),
        null,
        15,
        function (statsResult) {
          const statsParsed = parseApiResult(statsResult);
          const stats =
            statsParsed.ok && statsParsed.json && statsParsed.json.data
              ? statsParsed.json.data
              : null;
          const continuous =
            stats && Number.isFinite(Number(stats.continuousCheckinDays))
              ? Number(stats.continuousCheckinDays)
              : null;
          const body = continuous == null ? "签到成功。" : "签到成功，已连续签到 " + continuous + " 天。";

          finish(
            body,
            { lastCheck: true, lastSignDate: today, lastStats: stats },
            "签到成功",
            body
          );
        }
      );
    }
  );
}

function handleAuthFailure(parsed) {
  finish(
    "令牌已失效：" + parsed.message,
    { lastCheck: null },
    "令牌已失效",
    "请打开「钧濠商场」小程序重新进入，模块会自动捕获新令牌。"
  );
}

function buildRequestHeaders(state, isPost) {
  const headers = {};
  const saved = (state && state.headers) || {};
  Object.keys(saved).forEach(function (key) {
    if (saved[key]) headers[key] = saved[key];
  });
  if (isPost && !headers["Content-Type"]) {
    headers["Content-Type"] = DEFAULT_CONTENT_TYPE;
  }
  if (!headers.Authorization) {
    headers.Authorization = saved.Authorization || "";
  }
  return headers;
}

function sendRequest(method, url, headers, body, timeoutSeconds, callback) {
  const options = {
    url: url,
    headers: headers,
    timeout: timeoutSeconds,
  };
  if (body != null) options.body = body;

  const sender = method === "POST" ? $httpClient.post : $httpClient.get;
  sender(options, function (error, response, data) {
    if (error) {
      callback({ error: String(error), status: 0, text: "" });
      return;
    }
    const text = typeof data === "string" ? data : data == null ? "" : String(data);
    const status = response ? response.status || response.statusCode : 0;
    callback({ error: "", status: status, text: text });
  });
}

function parseApiResult(result) {
  if (result.error) {
    return {
      ok: false,
      auth: false,
      message: "网络请求失败：" + truncate(result.error, 120),
      json: null,
    };
  }

  const status = Number(result.status) || 0;
  const json = safeParse(result.text);
  if (status === 401 || status === 403) {
    const msg = collectMessage(json);
    return {
      ok: false,
      auth: true,
      message: msg || "HTTP " + status,
      json: json,
    };
  }

  if (!json || typeof json !== "object") {
    return {
      ok: false,
      auth: false,
      message: "响应无法解析（HTTP " + (status || "未知") + "）",
      json: null,
    };
  }

  const code = json.code == null ? "" : String(json.code);
  const msg = collectMessage(json);
  if (code === "GATE01" || AUTH_ERROR_PATTERN.test(code + " " + msg)) {
    return {
      ok: false,
      auth: true,
      message: msg || code,
      json: json,
    };
  }

  if (code !== SUCCESS_CODE) {
    return {
      ok: false,
      auth: false,
      message: msg || "code=" + (code || "未知"),
      json: json,
    };
  }

  return { ok: true, auth: false, message: "", json: json };
}

function collectMessage(json) {
  if (!json || typeof json !== "object") return "";
  return [json.message, json.msg, json.error].filter(Boolean).join(" ").trim();
}

// 同一天同一个结果只推一次通知：cron 一天跑多次时，重复的失败/已签到不刷屏。
function finish(logMessage, patch, title, body) {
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
    $notification.post(SCRIPT_NAME, title, body);
  }
  $done();
}

/* ------------------------------ 工具 ------------------------------ */

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find(function (item) {
    return String(item).toLowerCase() === lower;
  });
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

function decodeBase64(input) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const str = String(input || "").replace(/=+$/, "");
  let output = "";
  let buffer = 0;
  let bits = 0;

  for (let i = 0; i < str.length; i += 1) {
    const value = chars.indexOf(str.charAt(i));
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;

    if (bits >= 8) {
      bits -= 8;
      output += String.fromCharCode((buffer >> bits) & 0xff);
    }
  }

  try {
    return decodeURIComponent(escape(output));
  } catch (error) {
    return output;
  }
}

function decodeJwtPayload(token) {
  const jwt = String(token || "").replace(/^Bearer\s+/i, "");
  const parts = jwt.split(".");
  if (parts.length < 2) return null;

  try {
    let payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (payload.length % 4) payload += "=";
    return JSON.parse(decodeBase64(payload));
  } catch (error) {
    return null;
  }
}

function formatTime(seconds) {
  if (!seconds) return "未知";
  const date = new Date(seconds * 1000);
  const pad = function (n) {
    const value = String(n);
    return value.length < 2 ? "0" + value : value;
  };
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    " " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds())
  );
}

function chinaNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}

function todayInChina() {
  const now = chinaNow();
  const pad = function (n) {
    return String(n).padStart(2, "0");
  };
  return now.getUTCFullYear() + "-" + pad(now.getUTCMonth() + 1) + "-" + pad(now.getUTCDate());
}

function monthRangeInChina() {
  const now = chinaNow();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const firstDate = new Date(Date.UTC(year, month, 1));
  const lastDate = new Date(Date.UTC(year, month + 1, 0));
  const pad = function (n) {
    return String(n).padStart(2, "0");
  };
  const format = function (date) {
    return date.getUTCFullYear() + "-" + pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate());
  };
  return { first: format(firstDate), last: format(lastDate) };
}

function readStateRaw() {
  const raw = $persistentStore.read(STATE_KEY);
  return safeParse(raw);
}

function readState() {
  const state = readStateRaw();
  if (!state || typeof state !== "object") return null;
  if (!state.headers || typeof state.headers.Authorization !== "string" || !state.headers.Authorization) {
    return null;
  }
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
  return text.length > limit ? text.slice(0, limit) + "..." : text;
}

function log(message) {
  console.log("[" + SCRIPT_NAME + "] " + message);
}
