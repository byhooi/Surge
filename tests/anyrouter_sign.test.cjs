const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "../Script/anyrouter_sign.js"), "utf8");

// 从脚本里读常量，避免测试与实现各写一份。
function sourceString(name) {
  const line = source.split(String.fromCharCode(10)).find((item) => item.startsWith(`const ${name} = "`));
  assert.ok(line, `脚本里找不到常量 ${name}`);
  return line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'));
}

const ACCOUNTS_KEY = sourceString("ACCOUNTS_KEY");
const CHALLENGE_COOKIE = sourceString("CHALLENGE_COOKIE");

const SELF = "/api/user/self";
const SIGN_IN = "/api/user/sign_in";
const STATUS = "/api/status";

// 上游脚本里的固定常量，用于校验动态验证算法是否原样复现。
const WAF_MASK = "3000176000856006061501533003690027800375";
const WAF_PERMUTATION = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23,
  25, 13, 6, 11, 39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17,
  5, 3, 28, 34, 37, 12, 36,
];

const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) TestSafari/1.0";
const SESSION = "fake-session-101";

function accounts(list) {
  return { version: 1, accounts: list };
}

function account(overrides = {}) {
  return Object.assign({ id: 101, session: SESSION, userAgent: UA }, overrides);
}

function storeWith(value) {
  const store = new Map();
  if (value !== undefined) store.set(ACCOUNTS_KEY, typeof value === "string" ? value : JSON.stringify(value));
  return store;
}

async function run({ store = new Map(), request, response, replies = [], clock = Date.UTC(2030, 0, 1, 1, 0, 0) } = {}) {
  const notifications = [];
  const logs = [];
  const calls = [];
  let doneValue;
  let doneCount = 0;
  let finish;
  const completed = new Promise((resolve) => { finish = resolve; });

  class MockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }

  const client = (method) => (options, callback) => {
    calls.push(Object.assign({ method }, options));
    const next = replies[calls.length - 1];
    if (!next) throw new Error(`测试未配置第 ${calls.length} 个请求`);
    if (next.throw) { callback(next.throw); return; }
    callback(next.error || null, next.response, next.body);
  };

  const context = {
    Date: MockDate,
    console: { log: (line) => logs.push(String(line)) },
    $persistentStore: {
      read: (key) => (store.has(key) ? store.get(key) : null),
      write: (value, key) => { store.set(key, value); return true; },
    },
    $notification: { post: (...args) => notifications.push(args) },
    $done: (value) => { doneCount += 1; doneValue = value; finish(); },
    $httpClient: { get: client("GET"), post: client("POST") },
  };
  if (request) context.$request = request;
  // response 与 replies 里的条目同形：{ response, body }，这里拆开成 Surge 的两个全局。
  if (response) {
    context.$response = Object.assign({}, response.response, { body: response.body });
  }

  vm.runInNewContext(source, context, { timeout: 2000 });
  await completed;
  assert.equal(doneCount, 1, "$done 必须且只能调用一次");
  return {
    store,
    notifications,
    logs,
    calls,
    doneValue,
    saved: () => JSON.parse(store.get(ACCOUNTS_KEY)),
    notifyText: () => notifications.map((item) => item.join(" | ")).join("\n"),
    notifyTitles: () => notifications.map((item) => String(item[0])),
  };
}

function reply(body, status = 200, headers = {}) {
  return { response: { status, headers }, body: typeof body === "string" ? body : JSON.stringify(body) };
}

function selfBody({ id = 101, quota = 5000000, used = 1250000 } = {}) {
  return { success: true, data: { id, quota, used_quota: used } };
}

function challengeBody(arg = "0123456789abcdef0123456789abcdef01234567") {
  return `<html><script>var arg1='${arg}';for(var m=[${WAF_PERMUTATION.join(",")}],i=0;i<40;i++);` +
    `document.cookie="${CHALLENGE_COOKIE}";</script></html>`;
}

function expectedChallenge(arg) {
  const shuffled = WAF_PERMUTATION.map((position) => arg[position - 1]).join("");
  let out = "";
  for (let index = 0; index < 40; index += 2) {
    out += (parseInt(shuffled.slice(index, index + 2), 16) ^ parseInt(WAF_MASK.slice(index, index + 2), 16))
      .toString(16).padStart(2, "0");
  }
  return out;
}

// 抓取请求：Cookie 里只有一个 session，且与 New-API-User 对应。
function cookieFor(session, extra = "") {
  return ["session" + "=" + session].concat(extra ? [extra] : []).join("; ");
}

function captureRequest(overrides = {}) {
  return {
    url: "https://anyrouter.top/api/user/self?x=1",
    method: "GET",
    headers: Object.assign({ Cookie: cookieFor(SESSION), "New-API-User": "101", "User-Agent": UA }, overrides),
  };
}

function setCookie(session, extra = "") {
  return cookieFor(session, "Path=/; Domain=.anyrouter.top" + (extra ? "; " + extra : ""));
}

/* ------------------------------ 抓取凭证 ------------------------------ */

test("登录态响应被校验后保存账号，并同步响应里轮换的 session", async () => {
  const result = await run({
    store: storeWith(),
    request: captureRequest({ Cookie: cookieFor("old-session", "acw_tc=keepme") }),
    response: reply(selfBody(), 200, { "Set-Cookie": [setCookie("new-session-1"), "_ga=drop; Path=/"] }),
  });

  const saved = result.saved();
  assert.equal(saved.version, 1);
  assert.equal(saved.accounts.length, 1);
  assert.equal(saved.accounts[0].id, 101);
  // 响应里轮换的 session 优先，避免保存已失效的旧值。
  assert.equal(saved.accounts[0].session, "new-session-1");
  assert.equal(saved.accounts[0].userAgent, UA);

  assert.equal(result.notifications.length, 1);
  assert.match(result.notifyTitles()[0], /成功/);
  assert.match(result.notifyText(), /账号 101/);
  assert.equal(result.doneValue && Object.keys(result.doneValue).length, 0);
});

test("用户 ID 与请求头不一致、非 200、非 JSON 时不保存", async () => {
  const mismatch = await run({
    store: storeWith(),
    request: captureRequest({ "New-API-User": "999" }),
    response: reply(selfBody({ id: 101 })),
  });
  assert.equal(mismatch.store.has(ACCOUNTS_KEY), false);
  assert.equal(mismatch.notifications.length, 0);

  const failed = await run({
    store: storeWith(),
    request: captureRequest(),
    response: reply({}, 401),
  });
  assert.equal(failed.store.has(ACCOUNTS_KEY), false);

  const html = await run({
    store: storeWith(),
    request: captureRequest(),
    response: reply("<html>login</html>"),
  });
  assert.equal(html.store.has(ACCOUNTS_KEY), false);

  // 缺少 New-API-User 或 Cookie 里的 session 时同样拒绝保存。
  const noUserHeader = await run({
    store: storeWith(),
    request: { url: "https://anyrouter.top/api/user/self", method: "GET", headers: { Cookie: cookieFor(SESSION), "User-Agent": UA } },
    response: reply(selfBody()),
  });
  assert.equal(noUserHeader.store.has(ACCOUNTS_KEY), false);

  const noSession = await run({
    store: storeWith(),
    request: { url: "https://anyrouter.top/api/user/self", method: "GET", headers: { "New-API-User": "101", "User-Agent": UA } },
    response: reply(selfBody()),
  });
  assert.equal(noSession.store.has(ACCOUNTS_KEY), false);

  // 非目标 URL 不触发抓取。
  const otherUrl = await run({
    store: storeWith(),
    request: Object.assign(captureRequest(), { url: "https://anyrouter.top/api/user/other" }),
    response: reply(selfBody()),
  });
  assert.equal(otherUrl.store.has(ACCOUNTS_KEY), false);
});

test("同账号重新抓取覆盖旧会话，不同账号追加；超过 10 个报错", async () => {
  const updated = await run({
    store: storeWith(accounts([account()])),
    request: captureRequest({ Cookie: cookieFor("rotated-2") }),
    response: reply(selfBody()),
  });
  assert.equal(updated.saved().accounts.length, 1);
  assert.equal(updated.saved().accounts[0].session, "rotated-2");

  const appended = await run({
    store: storeWith(accounts([account()])),
    request: captureRequest({ Cookie: cookieFor("second-session"), "New-API-User": "202" }),
    response: reply(selfBody({ id: 202 })),
  });
  assert.equal(appended.saved().accounts.length, 2);
  assert.equal(appended.saved().accounts[1].id, 202);

  const full = [];
  for (let index = 0; index < 10; index += 1) full.push(account({ id: 100 + index }));
  const overflow = await run({
    store: storeWith(accounts(full)),
    request: captureRequest({ Cookie: cookieFor("overflow-session"), "New-API-User": "999" }),
    response: reply(selfBody({ id: 999 })),
  });
  assert.equal(overflow.saved().accounts.length, 10);
  assert.match(overflow.notifyText(), /最多支持 10 个账号/);
});

test("无变化时不重复保存、不通知", async () => {
  const result = await run({
    store: storeWith(accounts([account()])),
    request: captureRequest(),
    response: reply(selfBody()),
  });
  assert.equal(result.notifications.length, 0);
  assert.equal(result.saved().accounts.length, 1);
});

/* ------------------------------ 签到主流程 ------------------------------ */

test("未配置账号时给出明确提示", async () => {
  const result = await run({ store: storeWith() });
  assert.equal(result.calls.length, 0);
  assert.match(result.notifyText(), /没有已保存账号/);
});

test("正常签到：验账号 → 签到 → 查额度，通知含剩余/已用与合计", async () => {
  const result = await run({
    store: storeWith(accounts([
      account(),
      account({ id: 202, session: "second-session" }),
    ])),
    replies: [
      // 账号 101
      reply(selfBody()),
      reply({ success: true, message: "签到成功，获得 $0.25" }),
      reply(selfBody({ quota: 5250000, used: 1250000 })),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
      // 账号 202
      reply(selfBody({ id: 202, quota: 1000000, used: 500000 })),
      reply({ success: true, message: "" }),
      reply(selfBody({ id: 202, quota: 1250000, used: 500000 })),
    ],
  });

  assert.equal(result.calls.length, 7);
  assert.equal(result.calls[0].url, "https://anyrouter.top" + SELF);
  assert.equal(result.calls[1].url, "https://anyrouter.top" + SIGN_IN);
  assert.equal(result.calls[1].method, "POST");
  assert.equal(result.calls[1].body, "");
  // 额度换算接口全流程只请求一次。
  assert.equal(result.calls.filter((call) => call.url.endsWith(STATUS)).length, 1);

  assert.equal(result.calls[0].headers["New-API-User"], "101");
  assert.equal(result.calls[0].headers["User-Agent"], UA);
  assert.equal(result.calls[0].headers.Cookie, cookieFor(SESSION));
  assert.equal(result.calls[0]["auto-cookie"], false);
  assert.equal(result.calls[1].headers.Origin, "https://anyrouter.top");

  const text = result.notifyText();
  assert.match(text, /成功 1，已签到 1，失败 0/);
  assert.match(text, /账号 101/);
  assert.match(text, /\$10\.50/); // 5250000 / 500000
  assert.match(text, /2 个账号合计/);
  assert.match(text, /总额度: \$16\.50/); // (6500000 + 1750000) / 500000
  // 第二个账号的 message 为空字符串，按「今日已签到」处理。
  assert.match(text, /🟡 账号 202/);
});

test("已签到文案不误报为新签成功", async () => {
  const result = await run({
    store: storeWith(accounts([account()])),
    replies: [
      reply(selfBody()),
      reply({ success: true, message: "今日已签到" }),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });
  assert.match(result.notifyText(), /已签到 1，失败 0/);
  assert.match(result.notifyText(), /🟡/);
});

test("签到失败与 session 失效分别归类，且不泄漏 session", async () => {
  const canary = "sess-leak-canary-9f9f";
  const rejected = await run({
    store: storeWith(accounts([account({ session: canary })])),
    replies: [
      reply(selfBody()),
      reply({ success: false, message: "参数错误" }),
    ],
  });
  assert.match(rejected.notifyText(), /签到失败/);
  assert.match(rejected.notifyText(), /❌ 账号 101/);
  assert.match(rejected.notifyText(), /参数错误/);
  assert.equal(rejected.notifyText().indexOf(canary), -1);

  const unauthorized = await run({
    store: storeWith(accounts([account({ session: canary })])),
    replies: [reply({ success: false, message: "未登录" }, 401)],
  });
  assert.match(unauthorized.notifyText(), /HTTP 401/);
  assert.equal(unauthorized.notifyText().indexOf(canary), -1);
});

test("遇到动态验证时先解出 cookie 再重试，成功后把新 session 写回", async () => {
  const arg = "abcdef0123456789abcdef0123456789abcdef01";
  const result = await run({
    store: storeWith(accounts([account()])),
    replies: [
      reply(challengeBody(arg), 200, { "Set-Cookie": [setCookie("rotated-9")] }),
      reply(selfBody()),
      reply({ success: true, message: "签到成功" }),
      reply(selfBody()),
      reply({ success: true, data: { quota_per_unit: 500000 } }),
    ],
  });

  assert.equal(result.calls.length, 5);
  const retried = result.calls[1].headers.Cookie;
  assert.match(retried, new RegExp(`${CHALLENGE_COOKIE}=${expectedChallenge(arg)}`));
  assert.match(retried, /session=rotated-9/);
  assert.equal(result.saved().accounts[0].session, "rotated-9");
  assert.match(result.notifyText(), /签到成功/);
});

test("动态验证格式变化时明确报错，不盲发请求", async () => {
  const bad = `<html><script>var arg1='zzz';for(var m=[1,2,3],i=0;i<3;i++);` +
    `document.cookie="${CHALLENGE_COOKIE}";</script></html>`;
  const result = await run({
    store: storeWith(accounts([account()])),
    replies: [reply(bad)],
  });
  assert.equal(result.calls.length, 1);
  assert.match(result.notifyText(), /动态验证格式异常/);
  assert.match(result.notifyText(), /请更新脚本/);
});

test("动态验证重试次数用尽后报错，不无限重试", async () => {
  const arg = "0123456789abcdef0123456789abcdef01234567";
  const result = await run({
    store: storeWith(accounts([account()])),
    replies: [reply(challengeBody(arg)), reply(challengeBody(arg)), reply(challengeBody(arg))],
  });
  assert.equal(result.calls.length, 3);
  assert.match(result.notifyText(), /动态验证失败：重试已达上限/);
});

test("额度接口失败只影响额度展示，签到结论仍然保留", async () => {
  const result = await run({
    store: storeWith(accounts([account()])),
    replies: [
      reply(selfBody()),
      reply({ success: true, message: "签到成功" }),
      reply(selfBody()),
      reply({ success: true, data: {} }),
    ],
  });
  assert.match(result.notifyText(), /签到成功/);
  assert.match(result.notifyText(), /额度查询失败/);
});

test("网络错误不抛出未处理异常，按失败账号通知", async () => {
  const result = await run({
    store: storeWith(accounts([account()])),
    replies: [{ error: { code: "ENOTFOUND", message: "lookup failed" } }],
  });
  assert.match(result.notifyText(), /网络请求失败/);
  assert.match(result.notifyText(), /结果未确认/);
  assert.match(result.notifyText(), /❌ 账号 101/);
});

test("账号存储损坏时报错并提示检查 BoxJS", async () => {
  const broken = await run({ store: storeWith('{"version":2,"accounts":[]}') });
  assert.match(broken.notifyText(), /账号存储格式无效/);
  assert.equal(broken.calls.length, 0);

  const duplicate = await run({ store: storeWith(accounts([account(), account()])) });
  assert.match(duplicate.notifyText(), /无效或重复账号/);

  const notJson = await run({ store: storeWith("not-json") });
  assert.match(notJson.notifyText(), /账号存储格式无效/);
});

test("http-request 触发时直接放行，不改写请求", async () => {
  const result = await run({
    request: { url: "https://anyrouter.top/api/user/self", method: "GET", headers: {} },
  });
  assert.equal(result.calls.length, 0);
  assert.equal(result.notifications.length, 0);
  assert.equal(result.doneValue && Object.keys(result.doneValue).length, 0);
});
