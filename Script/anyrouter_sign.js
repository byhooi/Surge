const SCRIPT_NAME = "AnyRouter 签到";
const SCRIPT_VERSION = "1.0.0";
const ACCOUNTS_KEY = "byhooi_anyrouter_accounts";

const BASE = "https://anyrouter.top";
const PATH_SELF = "/api/user/self";
const PATH_SIGN_IN = "/api/user/sign_in";
const PATH_STATUS = "/api/status";

// 与模块里的 http-response 抓取 pattern 保持一致：
//   ^https:\/\/anyrouter\.top\/api\/user\/self(?:\?.*)?$
const CAPTURE_PATTERN = /^https:\/\/anyrouter\.top\/api\/user\/self(?:\?.*)?$/i;

const MAX_ACCOUNTS = 10;
const REQUEST_TIMEOUT = 5;
const MAX_ATTEMPTS = 3;
const TOTAL_BUDGET_MS = 240000;

// 动态验证（阿里云 WAF 挑战）：服务端下发 40 位十六进制 arg1 与置换表，
// 这里只复现「按置换表重排 + 与固定掩码逐字节 XOR」这一已验证的变换，不执行下发脚本。
const WAF_MASK = "3000176000856006061501533003690027800375";
const WAF_PERMUTATION = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23,
  25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17,
  5, 3, 28, 34, 37, 12, 36,
];
// 会话 cookie 与会话重建所需的 cookie 白名单；其余（统计、风控）不保存。
const CHALLENGE_COOKIE = "acw_sc__v2";
const KEEP_COOKIES = ["session", "acw_tc", "cdn_sec_tc", CHALLENGE_COOKIE];

const ALREADY_SIGNED_PATTERN = /今日已签到|已经签到|重复签到|已签到|already\s*(?:signed|checked?[- ]?in)/i;

// 通知与日志里需要遮蔽的凭证。
const secrets = [];

/* ------------------------------ 抓取凭证 ------------------------------ */

// Surge 的 http-response 脚本里 $request 同样存在，必须先判断 $response。
if (typeof $response !== "undefined") {
  capture();
} else if (typeof $request !== "undefined") {
  // http-request 触发（一般不会发生），放行即可。
  $done({});
} else {
  runCron();
}

function capture() {
  try {
    const url = String(($request && $request.url) || "");
    const method = String(($request && $request.method) || "").toUpperCase();
    if (!CAPTURE_PATTERN.test(url) || method !== "GET") return;

    const status = Number($response.status != null ? $response.status : $response.statusCode);
    if (status !== 200) return;

    const result = safeParse($response.body);
    const id = result && result.data && result.data.id;
    const headerId = headerValues($request.headers, "New-API-User");
    const agents = headerValues($request.headers, "User-Agent");
    const capturedSession = sessionFromHeaders($request.headers);
    if (result && result.success !== true) return;
    if (!positiveId(id) || headerId.length !== 1 || headerId[0].trim() !== String(id)) return;
    if (agents.length !== 1 || !validUserAgent(agents[0]) || !capturedSession) return;

    // 响应里可能带轮换后的 session，以它为准。
    const jar = { session: capturedSession };
    mergeCookies(jar, $response.headers);
    const session = jar.session;
    if (!validSession(session)) return;

    const userAgent = agents[0].trim();
    const accounts = readAccounts();
    const index = accounts.findIndex((account) => account.id === id);
    if (index >= 0 && accounts[index].session === session && accounts[index].userAgent === userAgent) return;

    const account = { id, session, userAgent };
    if (index >= 0) accounts[index] = account;
    else {
      if (accounts.length >= MAX_ACCOUNTS) throw new Error(`最多支持 ${MAX_ACCOUNTS} 个账号，请先在 BoxJS 里移除停用账号`);
      accounts.push(account);
    }

    if (!writeAccounts(accounts)) throw new Error("写入持久化存储失败，原会话已保留");
    log(`已保存账号 ${id}`);
    notify(`${SCRIPT_NAME}｜凭证获取成功`, `账号 ${id}`, "已验证登录，session、User-Agent 与用户 ID 已保存，定时签到可正常执行。");
  } catch (error) {
    notify(`${SCRIPT_NAME}｜凭证获取失败`, "保存失败", errorText(error));
  } finally {
    $done({});
  }
}

/* ------------------------------ 签到主流程 ------------------------------ */

async function runCron() {
  try {
    const accounts = readAccounts();
    if (!accounts.length) throw new Error("没有已保存账号，请在 Surge 生效的设备上登录 anyrouter.top 并打开「个人设置」");
    secrets.push(...accounts.map((account) => account.session));

    const deadline = Date.now() + TOTAL_BUDGET_MS;
    // 额度单位是公开接口，所有账号共享一次请求；失败后允许下一个账号重试。
    let unitPromise = null;
    const getUnit = (account, jar) => {
      if (!unitPromise) {
        unitPromise = api(account, jar, "GET", PATH_STATUS)
          .then((response) => {
            const result = parseResponse(response, "额度配置");
            const unit = result && result.data && result.data.quota_per_unit;
            if (!result || result.success !== true || typeof unit !== "number" || !Number.isFinite(unit) || unit <= 0) {
              throw new Error("额度换算参数缺失或无效");
            }
            persistSession(account, jar.session);
            return unit;
          })
          .catch((error) => {
            unitPromise = null;
            throw error;
          });
      }
      return unitPromise;
    };

    // 按账号顺序执行：多账号同时请求容易触发动态验证与风控。
    const results = [];
    for (const account of accounts) {
      if (Date.now() > deadline) {
        results.push({ id: account.id, kind: "skipped", message: "超出本次时间预算，已跳过，请手动重跑" });
        continue;
      }
      try {
        results.push(await signAccount(account, getUnit));
      } catch (error) {
        results.push({ id: account.id, kind: "failed", message: errorText(error) });
      }
    }
    notifyResult(results);
  } catch (error) {
    notify(`${SCRIPT_NAME}｜签到失败`, "配置或存储错误", errorText(error));
  } finally {
    $done();
  }
}

async function signAccount(account, getUnit) {
  const jar = { session: account.session };
  const identity = parseResponse(await api(account, jar, "GET", PATH_SELF), "账号验证");
  if (!identity || identity.success !== true || !identity.data || identity.data.id !== account.id) {
    throw new Error("登录状态无效或用户 ID 不一致，请重新登录抓取");
  }
  persistSession(account, jar.session);

  const result = parseResponse(await api(account, jar, "POST", PATH_SIGN_IN), "签到");
  if (!result || result.success !== true) {
    const message = typeof (result && result.message) === "string" ? `：${clip(result.message, 180)}` : "";
    throw new Error(`签到未成功${message}`);
  }
  persistSession(account, jar.session);
  if (typeof result.message !== "string") throw new Error("签到响应缺少 message，结果未确认");

  const message = clip(result.message, 180);
  const repeat = !message || ALREADY_SIGNED_PATTERN.test(message);
  const signed = { id: account.id, kind: repeat ? "repeat" : "success", message: message || "今日已签到" };

  try {
    return Object.assign({}, signed, { quota: await quotaInfo(account, jar, getUnit) });
  } catch (error) {
    return Object.assign({}, signed, { quotaError: errorText(error) });
  }
}

async function quotaInfo(account, jar, getUnit) {
  const result = parseResponse(await api(account, jar, "GET", PATH_SELF), "额度查询");
  if (!result || result.success !== true || !result.data || result.data.id !== account.id) {
    throw new Error("额度查询的登录状态或用户 ID 无效");
  }
  persistSession(account, jar.session);
  const quota = result.data.quota;
  const used = result.data.used_quota;
  if (![quota, used, quota + used].every(Number.isSafeInteger) || used < 0) throw new Error("额度字段缺失或格式无效");
  return { remaining: quota, used, unit: await getUnit(account, jar) };
}

/* ------------------------------ 通知文案 ------------------------------ */

function notifyResult(results) {
  const count = (kind) => results.filter((result) => result.kind === kind).length;
  const summary = `成功 ${count("success")}，已签到 ${count("repeat")}，失败 ${count("failed")}` +
    (count("skipped") ? `，跳过 ${count("skipped")}` : "");
  const state = count("failed") === results.length ? "签到失败"
    : count("success") === results.length ? "签到成功"
    : count("failed") || count("skipped") ? "签到完成（有异常）" : "签到完成";
  const text = results.map(accountMessage).join("\n\n") + totalsMessage(results);
  notify(`${SCRIPT_NAME}｜${state}（${results.length} 个账号）`, summary, text);
}

function accountMessage(result) {
  const icon = { success: "✅", repeat: "🟡", failed: "❌", skipped: "⏭" }[result.kind];
  const balance = result.quota ? quotaMessage(result.quota)
    : result.quotaError ? `额度查询失败: ${result.quotaError}` : "账户额度: 未获取";
  return `${icon} 账号 ${result.id}\n${result.message}\n${balance}`;
}

function totalsMessage(results) {
  const valid = results.filter((result) => result.quota);
  if (results.length < 2 || !valid.length) return "";
  const total = valid.reduce(
    (sum, result) => ({ remaining: sum.remaining + result.quota.remaining, used: sum.used + result.quota.used, unit: result.quota.unit }),
    { remaining: 0, used: 0 }
  );
  if (![total.remaining, total.used, total.remaining + total.used].every(Number.isSafeInteger)) {
    return "\n\n额度合计失败: 数值超出精确计算范围";
  }
  const label = valid.length === results.length
    ? `${valid.length} 个账号合计`
    : `${valid.length}/${results.length} 个账号合计（已获取额度的）`;
  return `\n\n📊 ${label}\n${quotaMessage(total)}`;
}

function quotaMessage(quota) {
  const money = (value) => `$${(value / quota.unit).toFixed(2)}`;
  return `剩余额度: ${money(quota.remaining)}｜已用: ${money(quota.used)}｜总额度: ${money(quota.remaining + quota.used)}`;
}

/* ------------------------------ 请求 ------------------------------ */

function http(method, url, headers) {
  const options = {
    url,
    headers,
    timeout: REQUEST_TIMEOUT,
    "auto-cookie": false,
    "auto-redirect": false,
    "full-header-mode": true,
  };
  if (method === "POST") options.body = "";
  return new Promise((resolve, reject) => {
    $httpClient[method.toLowerCase()](options, (error, response, data) => {
      if (error) {
        const endpoint = url.replace(/^https?:\/\/[^/]+/i, "").split("?")[0];
        const code = error && typeof error === "object" ? error.code : "";
        const message = error && typeof error === "object"
          ? error.message || error.localizedDescription
          : error;
        const detail = redact([code, message]
          .filter((value) => value !== undefined && value !== null && String(value).trim())
          .map(String)
          .join(": ") || "网络层未提供错误详情");
        return reject(new Error(`${method} ${endpoint} 网络请求失败：${clip(detail, 160)}；结果未确认`));
      }
      resolve({
        status: Number(response && (response.status != null ? response.status : response.statusCode)),
        headers: (response && response.headers) || {},
        body: String(data == null ? "" : data),
      });
    });
  });
}

// 带动态验证重试的接口调用：session 被服务端轮换时同步写回存储。
async function api(account, jar, method, path) {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    if (!validSession(jar.session)) throw new Error("服务端已清除登录 session，请重新登录抓取");
    const headers = {
      Accept: "application/json, text/plain, */*",
      "User-Agent": account.userAgent,
      "New-API-User": String(account.id),
      Cookie: Object.keys(jar).map((name) => `${name}=${jar[name]}`).join("; "),
      "Cache-Control": "no-store",
      Referer: `${BASE}/console`,
    };
    if (method === "POST") {
      headers["Content-Type"] = "application/json";
      headers.Origin = BASE;
    }

    const response = await http(method, `${BASE}${path}`, headers);
    mergeCookies(jar, response.headers);

    const challenge = [200, 403].includes(response.status) &&
      /<script\b/i.test(response.body) && response.body.indexOf(CHALLENGE_COOKIE) >= 0;
    if (!challenge) return response;

    if (attempt === MAX_ATTEMPTS - 1) {
      throw new Error(`动态验证失败：重试已达上限（HTTP ${response.status || "未知"}；${responseReason(response)}）`);
    }
    try {
      jar[CHALLENGE_COOKIE] = solveChallenge(response.body);
    } catch (error) {
      throw new Error(`动态验证格式异常（HTTP ${response.status || "未知"}；${responseReason(response)}）：${errorText(error)}`);
    }
  }
}

function parseResponse(response, label) {
  if (response.status !== 200) {
    throw new Error(`${label} HTTP ${response.status || "未知"}：${responseReason(response)}`);
  }
  const result = safeParse(response.body);
  if (!result) throw new Error(`${label} HTTP ${response.status}：返回不是 JSON（${responseReason(response)}），结果未确认`);
  return result;
}

function responseReason(response) {
  let reason = "";
  const parsed = safeParse(response.body);
  if (parsed && typeof parsed === "object") {
    const fields = ["message", "msg", "error_description", "error", "detail", "description", "reason"];
    for (const field of fields) {
      const value = parsed[field];
      if (typeof value === "string" && value.trim()) {
        reason = value.trim();
        if (["string", "number"].includes(typeof parsed.code)) reason += ` (code: ${parsed.code})`;
        break;
      }
    }
  } else {
    const body = String(response.body || "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
    const matched = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ||
      body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) ||
      body.match(/id=["']challenge-error-text["'][^>]*>([\s\S]*?)<\//i);
    reason = (matched ? matched[1] : body.replace(/<[^>]*>/g, " "))
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();
  }
  if (!reason) reason = "响应正文未提供可读原因";

  const gateway = clip(getHeader(response.headers, "x-tengine-error"), 48);
  const server = clip(getHeader(response.headers, "server"), 24);
  const metadata = [];
  if (server) metadata.push(`服务器: ${server}`);
  if (gateway && response.status === 403 && /denied by http_custom/i.test(gateway)) {
    metadata.push("ESA 自定义规则拒绝；登录状态未知");
  }
  if (gateway) metadata.push(`x-tengine-error=${gateway}`);

  const suffix = metadata.length ? `（${metadata.join("；")}）` : "";
  const budget = Math.max(0, 130 - suffix.length);
  return `${clip(redact(reason), budget)}${suffix}`;
}

/* ------------------------------ 动态验证 ------------------------------ */

function solveChallenge(body) {
  const arg = (body.match(/\barg1\s*=\s*['"]([0-9a-f]{40})['"]/i) || [])[1];
  const vector = (body.match(/\bfor\s*\(\s*var\s+m\s*=\s*\[([^\]]+)\]/) || [])[1];
  const positions = vector && vector.split(",").map((value) => Number(value.trim()));
  const same = positions && positions.length === WAF_PERMUTATION.length &&
    positions.every((value, index) => value === WAF_PERMUTATION[index]);
  if (!arg || !same) throw new Error("动态验证格式已变化，请更新脚本");

  const shuffled = WAF_PERMUTATION.map((position) => arg[position - 1]).join("");
  let cookie = "";
  for (let index = 0; index < 40; index += 2) {
    const byte = parseInt(shuffled.slice(index, index + 2), 16) ^ parseInt(WAF_MASK.slice(index, index + 2), 16);
    cookie += byte.toString(16).padStart(2, "0");
  }
  return cookie;
}

/* ------------------------------ Cookie 与会话 ------------------------------ */

function mergeCookies(jar, headers) {
  for (const header of headerValues(headers, "Set-Cookie")) {
    for (const cookie of header.split(/,(?=\s*[^;,=\s]+\s*=)/)) {
      const parts = cookie.split(";").map((part) => part.trim());
      const index = parts[0].indexOf("=");
      if (index < 1) continue;
      const name = parts[0].slice(0, index);
      const value = parts[0].slice(index + 1);
      if (KEEP_COOKIES.indexOf(name) < 0) continue;

      const attribute = (key) => {
        const hit = parts.slice(1).find((part) => part.toLowerCase().indexOf(`${key}=`) === 0);
        return hit === undefined ? undefined : hit.slice(key.length + 1);
      };
      const domain = attribute("domain");
      if (domain && domain.toLowerCase().replace(/^\./, "") !== "anyrouter.top") continue;
      const maxAge = attribute("max-age");
      const expires = attribute("expires");
      const expired = maxAge !== undefined ? Number(maxAge) <= 0 : expires && Date.parse(expires) <= Date.now();
      if (!value || expired) delete jar[name];
      else if (validSession(value)) jar[name] = value;
    }
  }
}

function sessionFromHeaders(headers) {
  const matches = [];
  for (const header of headerValues(headers, "Cookie")) {
    if (/[\r\n]/.test(header)) return "";
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index > 0 && part.slice(0, index).trim() === "session") matches.push(part.slice(index + 1).trim());
    }
  }
  return matches.length === 1 && validSession(matches[0]) ? matches[0] : "";
}

// 服务端每次登录都会轮换 session，签到过程中被换掉要立刻写回，否则下次必然失效。
function persistSession(account, session) {
  if (session === account.session) return;
  if (!validSession(session)) throw new Error("服务端返回了无效的新 session");
  const accounts = readAccounts();
  const index = accounts.findIndex((item) => item.id === account.id);
  if (index < 0) throw new Error(`账号 ${account.id} 已从本地存储移除`);
  if (accounts[index].session === session) {
    account.session = session;
    return;
  }
  if (accounts[index].session !== account.session) throw new Error(`账号 ${account.id} 的 session 已被更新，请重新验证账号`);
  accounts[index] = Object.assign({}, accounts[index], { session });
  if (!writeAccounts(accounts)) throw new Error(`账号 ${account.id} 的新 session 保存失败`);
  account.session = session;
}

/* ------------------------------ 存储 ------------------------------ */

function readAccounts() {
  const raw = $persistentStore.read(ACCOUNTS_KEY);
  if (!raw) return [];
  const record = safeParse(raw);
  if (!record || record.version !== 1 || !Array.isArray(record.accounts) || record.accounts.length > MAX_ACCOUNTS) {
    throw new Error("账号存储格式无效（版本或数量不对），请检查 BoxJS 里的「账号凭证」");
  }
  const seen = new Set();
  for (const account of record.accounts) {
    if (!account || !positiveId(account.id) || !validSession(account.session) ||
      !validUserAgent(account.userAgent) || seen.has(account.id)) {
      throw new Error("账号存储包含无效或重复账号，请检查 BoxJS 里的「账号凭证」");
    }
    seen.add(account.id);
  }
  return record.accounts;
}

function writeAccounts(accounts) {
  return $persistentStore.write(JSON.stringify({ version: 1, accounts }), ACCOUNTS_KEY) !== false;
}

/* ------------------------------ 工具 ------------------------------ */

function headerValues(headers, name) {
  const entries = Array.isArray(headers)
    ? headers.map((item) => [item.field, item.value])
    : Object.keys(headers || {}).map((key) => [key, headers[key]]);
  return entries
    .filter(([key]) => String(key).toLowerCase() === name.toLowerCase())
    .reduce((all, [, value]) => all.concat(Array.isArray(value) ? value.map(String) : [String(value == null ? "" : value)]), []);
}

function getHeader(headers, name) {
  const values = headerValues(headers, name);
  return values.length ? String(values[0]).trim() : "";
}

function positiveId(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validSession(value) {
  return typeof value === "string" && /^[\x21-\x7e]+$/.test(value) && !/[;,"\\]/.test(value);
}

function validUserAgent(value) {
  return typeof value === "string" && !!value.trim() && !/[\r\n\x00]/.test(value);
}

function redact(value) {
  let text = String(value == null ? "" : value);
  for (const secret of secrets) {
    if (!secret) continue;
    for (const variant of [secret, encodeURIComponent(secret)]) text = text.split(variant).join("[已隐藏]");
  }
  return text
    .replace(/session\s*=\s*[^;\s]+/gi, "session=[已隐藏]")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
}

function errorText(error) {
  const message = String((error && error.message) || error || "未知错误");
  return clip(redact(message), 300);
}

function clip(value, limit) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function safeParse(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

function notify(title, subtitle, body) {
  $notification.post(title, subtitle, redact(String(body == null ? "" : body)));
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}
