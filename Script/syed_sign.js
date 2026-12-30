/*
 * 深业深悦荟自动签到
 * 接口与签名规则来自解包小程序 wx5b5917a099c9ac4c
 * 请求签名：HMAC-SHA256(相对URL + JSON.stringify(签名数据) + 秒级时间戳 + 10位随机串, access_token)
 * 注意：checkInForm 是 GET，签名数据按小程序源码为字符串 "get"；checkInRecord 是 POST，签名数据为请求 body 对象。
 */
const SCRIPT_NAME = "深业签到";
const SCRIPT_VERSION = "1.0.0";
const STATE_KEY = "byhooi_syed_state";
const ORIGIN = "https://molli2.sycommercial.com";
const REST_ORIGIN = "https://rest.sycommercial.com";
const DEFAULT_MALL_ID = "3867";
const API_CHECKIN_FORM = "/restful/mall/{mall_id}/checkInForm";
const API_CHECKIN_RECORD = "/restful/mall/{mall_id}/checkInRecord";
const SIGN_VERSION = "V2.4.16";
const SIGN_FALLBACK_KEY = "zhimatech123456";
const SUCCESS_CODE = 200;
const DEFAULT_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.69(0x18004538) NetType/4G Language/zh_CN";
const DEFAULT_REFERER = "https://servicewechat.com/wx5b5917a099c9ac4c/26/page-frame.html";
const NONCE_CHARS = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz0123456789";
const CAPTURE_HEADERS = [
  "Authorization",
  "Content-Type",
  "User-Agent",
  "Referer",
  "Accept",
  "Accept-Language",
  "Accept-Encoding",
  "Current-Page",
  "Current-Page-Params"
];
const AUTH_ERROR_PATTERN = /10403|登录.*(?:失效|过期)|未登录|请登录|账号.*异常|token.*(?:失效|过期|无效)|认证失败|unauthor|forbidden|expired|invalid.*token/i;
const ALREADY_SIGNED_PATTERN = /已签到|已经签到|重复签到|请勿重复|今日已签|already\s*sign/i;

if (typeof $response !== "undefined") {
  captureLoginResponse();
} else if (typeof $request !== "undefined") {
  captureRequest();
} else if (typeof $httpClient !== "undefined" && typeof $persistentStore !== "undefined") {
  runCheckin();
} else if (typeof $done === "function") {
  $done({});
}

function captureRequest() {
  var state = readStateRaw();
  var url = String(($request && $request.url) || "");
  var incoming = ($request && $request.headers) || {};
  var headers = mergeRequestHeaders(state, incoming);
  var changed = false;
  var mallMatch = url.match(/\/restful\/mall\/(\d+)\//);
  if (mallMatch && state.mallId !== mallMatch[1]) {
    state.mallId = mallMatch[1];
    changed = true;
  }
  if (url.indexOf("/checkInRecord") >= 0 && $request && $request.body) {
    var bodyText = typeof $request.body === "string" ? $request.body : JSON.stringify($request.body);
    var body = safeParse(bodyText);
    if (body && typeof body === "object") {
      var lat = Number(body.latitude);
      var lng = Number(body.longitude);
      if (isFinite(lat) && isFinite(lng)) {
        if (state.latitude !== lat || state.longitude !== lng) {
          state.latitude = lat;
          state.longitude = lng;
          changed = true;
        }
      }
    }
  }
  var auth = normalizeAuth(getHeader(headers, "Authorization"));
  if (auth) {
    saveToken(headers, "请求", state, changed);
  } else {
    state.headers = headers;
    state.version = SCRIPT_VERSION;
    if (changed || JSON.stringify(headers) !== JSON.stringify((readStateRaw() || {}).headers || {})) {
      writeState(state);
    }
  }
  log("已捕获请求上下文" + (state.mallId ? "（mallId=" + state.mallId + "）" : ""));
  $done({});
}

function captureLoginResponse() {
  var url = String(($request && $request.url) || "");
  if (url.indexOf("rest.sycommercial.com") < 0 || !/[?&]method=(storeAppUser|updateAppUser)(?:&|$)/.test(url)) {
    $done({});
    return;
  }
  var bodyText = String(($response && $response.body) || "");
  var json = safeParse(bodyText);
  var data = json && json.data ? json.data : json;
  var token = data && (data.access_token || data.accessToken || data.token);
  if (!token) {
    log("登录响应中未找到 access_token");
    $done({});
    return;
  }
  var state = readStateRaw();
  var incoming = ($request && $request.headers) || {};
  var headers = mergeRequestHeaders(state, incoming);
  headers.Authorization = normalizeAuth(token);
  saveToken(headers, "登录响应", state, true);
  $done({});
}

function mergeRequestHeaders(state, incomingHeaders) {
  var base = state && state.headers && typeof state.headers === "object" ? state.headers : {};
  var merged = {};
  for (var k in base) {
    if (Object.prototype.hasOwnProperty.call(base, k)) merged[k] = base[k];
  }
  var incoming = incomingHeaders || {};
  for (var i = 0; i < CAPTURE_HEADERS.length; i++) {
    var name = CAPTURE_HEADERS[i];
    var value = getHeader(incoming, name);
    if (!value) continue;
    if (name === "Authorization") value = normalizeAuth(value);
    merged[name] = value;
  }
  return merged;
}

function saveToken(headers, source, state, forceWrite) {
  state = state || readStateRaw();
  var auth = normalizeAuth(getHeader(headers, "Authorization"));
  if (!auth) return false;
  var oldHeaders = state.headers && typeof state.headers === "object" ? state.headers : {};
  var oldAuth = normalizeAuth(getHeader(oldHeaders, "Authorization"));
  var changed = auth !== oldAuth || JSON.stringify(headers) !== JSON.stringify(oldHeaders);
  if (!changed && !forceWrite) return false;
  var now = Date.now();
  var token = auth.replace(/^Bearer\s+/i, "");
  var payload = decodeJwtPayload(token);
  var exp = payload && Number(payload.exp) ? Number(payload.exp) : null;
  state.headers = headers;
  state.tokenExp = exp;
  state.capturedAt = new Date(now).toISOString();
  state.tokenSource = source;
  state.version = SCRIPT_VERSION;
  var tokenChanged = auth !== oldAuth;
  if (tokenChanged) {
    state.tokenChangedAt = new Date(now).toISOString();
    state.tokenChangedCount = (Number(state.tokenChangedCount) || 0) + 1;
  }
  var lastNotify = Number(state.tokenNotifyAt) || 0;
  if (tokenChanged && (!lastNotify || now - lastNotify > 10 * 60 * 1000)) {
    state.tokenNotifyAt = now;
    notify("已获取令牌", "已从" + source + "捕获登录令牌" + (exp ? "，有效期至 " + formatTime(exp) : "") + "。");
  }
  writeState(state);
  log("已获取登录令牌（" + source + "）" + (exp ? "，有效期至 " + formatTime(exp) : ""));
  return true;
}

function runCheckin() {
  var state = readState();
  if (!state) {
    finish("缺少令牌", { lastCheck: null }, "缺少令牌", "请打开「深业深悦荟」小程序并进入签到页/会员页一次，自动抓取令牌后再运行。");
    return;
  }
  var today = todayInChina();
  if (state.lastSignDate === today && state.lastCheck === true) {
    log("今日已签到，跳过");
    $done({});
    return;
  }
  if (state.tokenExp && Number(state.tokenExp) <= Math.floor(Date.now() / 1000)) {
    finish("令牌已过期", { lastCheck: null }, "令牌已过期", "请打开「深业深悦荟」小程序重新进入，模块会自动捕获新令牌。");
    return;
  }
  var mallId = state.mallId || DEFAULT_MALL_ID;
  checkForm(state, mallId, today, function(result) {
    if (result.auth) {
      handleAuthFailure(result.message);
      return;
    }
    if (result.ok && result.signed) {
      finish("今日已签到", {
        lastCheck: true,
        lastSignDate: today,
        lastStats: result.stats || state.lastStats || null
      }, "今日已签到", "今日已完成签到，无需重复操作。");
      return;
    }
    if (!result.ok) log("查询签到状态失败，改为直接尝试签到：" + result.message);
    doCheckin(state, mallId, today);
  });
}

function checkForm(state, mallId, today, callback) {
  var path = "restful/mall/" + mallId + "/checkInForm?with_records=1";
  var url = ORIGIN + "/" + path;
  var headers = buildSignedHeaders(state, "GET", path, JSON.stringify("get"), false);
  sendRequest("GET", url, headers, null, 20, function(result) {
    var parsed = parseApiResult(result);
    if (parsed.auth) {
      callback({ ok: false, auth: true, signed: false, stats: null, message: parsed.message });
      return;
    }
    if (!parsed.ok) {
      callback({ ok: false, auth: false, signed: false, stats: null, message: parsed.message });
      return;
    }
    var data = parsed.json && parsed.json.data ? parsed.json.data : {};
    var days = Array.isArray(data.days) ? data.days : [];
    var todayItem = null;
    for (var i = 0; i < days.length; i++) {
      var item = days[i] || {};
      if (Number(item.today) === 1) {
        todayItem = item;
        break;
      }
    }
    if (!todayItem) {
      for (var j = 0; j < days.length; j++) {
        var dayItem = days[j] || {};
        if (String(dayItem.day || "").slice(0, 10) === today) {
          todayItem = dayItem;
          break;
        }
      }
    }
    var signed = !!(todayItem && Number(todayItem.last_check_in_type) === 1);
    var stats = {
      continuous: data.stat && data.stat.continuous_count != null ? Number(data.stat.continuous_count) : null,
      pointTotal: todayItem && todayItem.point_total != null ? Number(todayItem.point_total) : null
    };
    callback({ ok: true, auth: false, signed: signed, stats: stats, message: "" });
  });
}

function doCheckin(state, mallId, today) {
  var lat = Number(state.latitude);
  var lng = Number(state.longitude);
  if (!isFinite(lat)) lat = 0;
  if (!isFinite(lng)) lng = 0;
  var rawBody = JSON.stringify({ latitude: lat, longitude: lng });
  var path = "restful/mall/" + mallId + "/checkInRecord";
  var url = ORIGIN + "/" + path;
  var headers = buildSignedHeaders(state, "POST", path, rawBody, true);
  sendRequest("POST", url, headers, rawBody, 20, function(result) {
    var parsed = parseApiResult(result);
    if (parsed.auth) {
      handleAuthFailure(parsed.message);
      return;
    }
    if (!parsed.ok) {
      if (ALREADY_SIGNED_PATTERN.test(parsed.message)) {
        finish("签到接口提示已签到：" + parsed.message, {
          lastCheck: true,
          lastSignDate: today
        }, "今日已签到", parsed.message);
      } else {
        finish("签到失败：" + parsed.message, { lastCheck: null }, "签到失败", parsed.message);
      }
      return;
    }
    if (ALREADY_SIGNED_PATTERN.test(parsed.message)) {
      finish("今日已签到", { lastCheck: true, lastSignDate: today }, "今日已签到", parsed.message);
      return;
    }
    var data = parsed.json && parsed.json.data ? parsed.json.data : {};
    var pointTotal = data.point_total != null ? Number(data.point_total) : null;
    checkForm(state, mallId, today, function(formResult) {
      var continuous = null;
      if (formResult.ok && formResult.stats && formResult.stats.continuous != null) {
        continuous = formResult.stats.continuous;
      }
      if (pointTotal == null && formResult.ok && formResult.stats && formResult.stats.pointTotal != null) {
        pointTotal = formResult.stats.pointTotal;
      }
      var parts = ["签到成功"];
      if (pointTotal != null) parts.push("当前积分 " + pointTotal);
      if (continuous != null) parts.push("已连续签到 " + continuous + " 天");
      var bodyText = parts.join("，") + "。";
      finish(bodyText, {
        lastCheck: true,
        lastSignDate: today,
        lastStats: formResult.ok ? formResult.stats : null
      }, "签到成功", bodyText);
    });
  });
}

function handleAuthFailure(message) {
  finish("令牌已失效：" + message, { lastCheck: null }, "令牌已失效", "请打开「深业深悦荟」小程序重新进入，模块会自动捕获新令牌。");
}

function finish(logMessage, patch, title, body) {
  log(String(logMessage).replace(/\n/g, " / "));
  var previous = readStateRaw();
  var today = todayInChina();
  var sameResult = previous.lastResult === logMessage && previous.lastNotifyDate === today;
  var next = {};
  for (var k in previous) {
    if (Object.prototype.hasOwnProperty.call(previous, k)) next[k] = previous[k];
  }
  patch = patch || {};
  for (var p in patch) {
    if (Object.prototype.hasOwnProperty.call(patch, p)) next[p] = patch[p];
  }
  next.lastResult = logMessage;
  next.lastRunAt = new Date().toISOString();
  if (!sameResult) {
    next.lastNotifyDate = today;
    next.notifiedAt = new Date().toISOString();
  }
  writeState(next);
  if (!sameResult) notify(title || SCRIPT_NAME, body || logMessage);
  if (typeof $done === "function") $done({});
}

function buildSignedHeaders(state, method, urlPath, rawJson, isPost) {
  var saved = state && state.headers ? state.headers : {};
  var authHeader = normalizeAuth(getHeader(saved, "Authorization"));
  var token = authHeader.replace(/^Bearer\s+/i, "");
  var key = token || SIGN_FALLBACK_KEY;
  var timestamp = String(Math.floor(Date.now() / 1000));
  var nonce = randomNonce(10);
  var signature = hmacSha256Hex(urlPath + rawJson + timestamp + nonce, key);
  var headers = {};
  headers["User-Agent"] = getHeader(saved, "User-Agent") || DEFAULT_UA;
  headers["Referer"] = getHeader(saved, "Referer") || DEFAULT_REFERER;
  headers["Accept"] = getHeader(saved, "Accept") || "*/*";
  headers["Accept-Language"] = getHeader(saved, "Accept-Language") || "zh-cn";
  if (getHeader(saved, "Accept-Encoding")) headers["Accept-Encoding"] = getHeader(saved, "Accept-Encoding");
  if (getHeader(saved, "Current-Page")) headers["Current-Page"] = getHeader(saved, "Current-Page");
  if (getHeader(saved, "Current-Page-Params")) headers["Current-Page-Params"] = getHeader(saved, "Current-Page-Params");
  if (authHeader) headers["Authorization"] = authHeader;
  if (isPost) headers["Content-Type"] = "application/json";
  headers["X-ZHIMA-VERSION"] = SIGN_VERSION;
  headers["X-ZHIMA-TIMESTAMP"] = timestamp;
  headers["X-ZHIMA-NONCE"] = nonce;
  headers["X-ZHIMA-SIGNATURE"] = signature;
  headers["X-ZHIMA-URL"] = encodeURIComponent(urlPath);
  return headers;
}

function sendRequest(method, url, headers, body, timeoutSeconds, callback) {
  if (typeof $httpClient === "undefined" || !$httpClient) {
    callback({ error: "缺少 $httpClient", status: 0, text: "" });
    return;
  }
  var options = { url: url, headers: headers, timeout: timeoutSeconds || 20 };
  if (body !== null && typeof body !== "undefined") options.body = body;
  var handler = function(error, response, data) {
    if (error) {
      callback({ error: String(error), status: 0, text: "" });
      return;
    }
    var status = 0;
    if (response) status = Number(response.status || response.statusCode || 0);
    callback({
      error: "",
      status: status,
      text: typeof data === "string" ? data : (data == null ? "" : String(data))
    });
  };
  try {
    if (String(method).toUpperCase() === "POST") $httpClient.post(options, handler);
    else $httpClient.get(options, handler);
  } catch (e) {
    callback({ error: String(e), status: 0, text: "" });
  }
}

function parseApiResult(result) {
  if (!result || result.error) {
    return {
      ok: false,
      auth: false,
      message: "网络请求失败：" + truncate(result && result.error ? result.error : "未知错误", 120),
      json: null
    };
  }
  var status = Number(result.status || 0);
  var json = safeParse(result.text);
  var message = collectMessage(json);
  if (status === 401 || status === 403) {
    return { ok: false, auth: true, message: message || ("HTTP " + status), json: json };
  }
  if (!json || typeof json !== "object") {
    return { ok: false, auth: false, message: "响应无法解析（HTTP " + (status || "未知") + "）", json: null };
  }
  var code = json.code;
  var codeText = code == null ? "" : String(code);
  if (codeText === "10403" || AUTH_ERROR_PATTERN.test(codeText + " " + message)) {
    return { ok: false, auth: true, message: message || ("code=" + codeText), json: json };
  }
  if (codeText !== String(SUCCESS_CODE)) {
    return { ok: false, auth: false, message: message || ("code=" + (codeText || "未知")), json: json };
  }
  return { ok: true, auth: false, message: message, json: json };
}

function collectMessage(json) {
  if (!json || typeof json !== "object") return "";
  var candidates = [
    json.msg,
    json.message,
    json.error,
    json.data && json.data.msg,
    json.data && json.data.message
  ];
  var parts = [];
  for (var i = 0; i < candidates.length; i++) {
    if (candidates[i] != null && String(candidates[i]).trim()) {
      parts.push(String(candidates[i]).trim());
    }
  }
  return parts.join(" ");
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  var target = String(name || "").toLowerCase();
  for (var key in headers) {
    if (!Object.prototype.hasOwnProperty.call(headers, key)) continue;
    if (String(key).toLowerCase() !== target) continue;
    var value = headers[key];
    if (Array.isArray(value)) value = value.length ? value[0] : "";
    return value == null ? "" : String(value).trim();
  }
  return "";
}

function normalizeAuth(value) {
  var text = String(value == null ? "" : value).trim();
  if (!text) return "";
  if (/^Bearer\s+/i.test(text)) return text;
  return "Bearer " + text;
}

function decodeBase64(input) {
  var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var str = String(input || "").replace(/[^A-Za-z0-9+/=]/g, "");
  var output = "";
  var i = 0;
  while (i < str.length) {
    var c1 = chars.indexOf(str.charAt(i++));
    var c2 = chars.indexOf(str.charAt(i++));
    var c3 = chars.indexOf(str.charAt(i++));
    var c4 = chars.indexOf(str.charAt(i++));
    if (c1 < 0 || c2 < 0) break;
    var n = (c1 << 2) | (c2 >> 4);
    output += String.fromCharCode(n & 0xff);
    if (c3 >= 0) {
      n = ((c2 & 15) << 4) | (c3 >> 2);
      output += String.fromCharCode(n & 0xff);
    }
    if (c4 >= 0) {
      n = ((c3 & 3) << 6) | c4;
      output += String.fromCharCode(n & 0xff);
    }
  }
  try {
    return decodeURIComponent(escape(output));
  } catch (e) {
    return output;
  }
}

function decodeJwtPayload(token) {
  var parts = String(token || "").replace(/^Bearer\s+/i, "").split(".");
  if (parts.length < 2) return null;
  try {
    var payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (payload.length % 4) payload += "=";
    return safeParse(decodeBase64(payload));
  } catch (e) {
    return null;
  }
}

function formatTime(seconds) {
  var n = Number(seconds);
  if (!n) return "未知";
  var d = new Date(n * 1000 + 8 * 3600 * 1000);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()) +
    " " + pad2(d.getUTCHours()) + ":" + pad2(d.getUTCMinutes()) + ":" + pad2(d.getUTCSeconds());
}

function pad2(value) {
  return value < 10 ? "0" + value : String(value);
}

function chinaNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}

function todayInChina() {
  var d = chinaNow();
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}

function readStateRaw() {
  if (typeof $persistentStore === "undefined" || !$persistentStore) return {};
  var state = safeParse($persistentStore.read(STATE_KEY));
  return state && typeof state === "object" ? state : {};
}

function readState() {
  var state = readStateRaw();
  if (!state || typeof state !== "object") return null;
  var headers = state.headers && typeof state.headers === "object" ? state.headers : {};
  if (!normalizeAuth(getHeader(headers, "Authorization"))) return null;
  return state;
}

function writeState(state) {
  if (typeof $persistentStore === "undefined" || !$persistentStore) return false;
  try {
    return $persistentStore.write(JSON.stringify(state), STATE_KEY) !== false;
  } catch (e) {
    log("写入状态失败：" + e);
    return false;
  }
}

function safeParse(value) {
  if (value == null || value === "") return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch (e) {
    return null;
  }
}

function truncate(value, limit) {
  var text = String(value == null ? "" : value);
  if (text.length <= limit) return text;
  return text.slice(0, limit) + "...";
}

function notify(title, body) {
  if (typeof $notification !== "undefined" && $notification && typeof $notification.post === "function") {
    try {
      $notification.post(SCRIPT_NAME, title || SCRIPT_NAME, body || "");
    } catch (e) {
      log("通知失败：" + e);
    }
  }
}

function log(message) {
  console.log("[" + SCRIPT_NAME + "] " + message);
}

function randomNonce(length) {
  var out = "";
  for (var i = 0; i < length; i++) {
    out += NONCE_CHARS.charAt(Math.floor(Math.random() * NONCE_CHARS.length));
  }
  return out;
}

function utf8Bytes(str) {
  var text = String(str == null ? "" : str);
  var bytes = [];
  for (var i = 0; i < text.length; i++) {
    var code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      var next = text.charCodeAt(++i);
      var cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return bytes;
}

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(bytes) {
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  var H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ];
  var bitLen = bytes.length * 8;
  var data = bytes.slice();
  data.push(0x80);
  while (data.length % 64 !== 56) data.push(0);
  var hi = Math.floor(bitLen / 0x100000000);
  var lo = bitLen >>> 0;
  data.push((hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff);
  data.push((lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff);
  var w = new Array(64);
  for (var offset = 0; offset < data.length; offset += 64) {
    for (var i = 0; i < 16; i++) {
      var j = offset + i * 4;
      w[i] = ((data[j] << 24) | (data[j + 1] << 16) | (data[j + 2] << 8) | data[j + 3]) | 0;
    }
    for (var t = 16; t < 64; t++) {
      var s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      var s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (var t2 = 0; t2 < 64; t2++) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + K[t2] + w[t2]) | 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    H[0] = (H[0] + a) | 0;
    H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0;
    H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0;
    H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0;
    H[7] = (H[7] + h) | 0;
  }
  var out = [];
  for (var k = 0; k < 8; k++) {
    out.push((H[k] >>> 24) & 0xff, (H[k] >>> 16) & 0xff, (H[k] >>> 8) & 0xff, H[k] & 0xff);
  }
  return out;
}

function bytesToHex(bytes) {
  var out = "";
  for (var i = 0; i < bytes.length; i++) {
    var b = bytes[i] & 0xff;
    out += (b < 16 ? "0" : "") + b.toString(16);
  }
  return out;
}

function hmacSha256Hex(message, key) {
  var keyBytes = utf8Bytes(key);
  if (keyBytes.length > 64) keyBytes = sha256Bytes(keyBytes);
  while (keyBytes.length < 64) keyBytes.push(0);
  var oKey = [];
  var iKey = [];
  for (var i = 0; i < 64; i++) {
    oKey.push(keyBytes[i] ^ 0x5c);
    iKey.push(keyBytes[i] ^ 0x36);
  }
  var inner = sha256Bytes(iKey.concat(utf8Bytes(message)));
  return bytesToHex(sha256Bytes(oKey.concat(inner)));
}
