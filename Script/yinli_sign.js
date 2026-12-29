const SCRIPT_NAME = "印享星签到";
const SCRIPT_VERSION = "1.5.0";
const STATE_KEY = "byhooi_yinli_state";
const PLAZAS_KEY = "byhooi_yinli_plazas";
const SHORTCUT_NAME = "印享星";
const SHORTCUT_OPTS = { url: `shortcuts://run-shortcut?name=${encodeURIComponent(SHORTCUT_NAME)}` };

// 深圳已知有签到活动的商场：龙城万科里（签到奖励 5）、坂田万科广场（奖励未知）。其它商场（如深圳印力中心）status=N，没有签到入口。
// 签到记录跨商场共享——同一天只能在其中一个商场签一次，所以有多个候选时会先把 rules 都探一遍，
// 谁当天返回的 point（签到奖励积分）高就签谁；point 相同则按列表顺序取第一个。
// 默认只签龙城万科里（已验证 5 分）；想签/比较别的商场，在 BoxJS「候选商场」里填，不填就只签这里这一个。
const DEFAULT_PLAZAS = ["G002Z008C0010"];

// BoxJS 里除了 plazaCode 也允许直接填商场名称，内置这两个已知商场的别名。
const PLAZA_ALIASES = {
  "龙城万科里": "G002Z008C0010",
  "深圳龙城万科里": "G002Z008C0010",
  "坂田万科广场": "G002Z008C0006",
  "深圳坂田万科广场": "G002Z008C0006",
};
const MAX_PLAZA_PROBES = 4;

const ORIGIN = "https://crm.scpgroup.com.cn";
const PATH_SIGN = "/yinli-minapp/api/v1/signDay/sign";
const PATH_RULES = "/yinli-minapp/api/v1/signDay/rules";
const PATH_INDEX = "/yinli-minapp/api/v1/index";
const PATH_REFRESH = "/yinli-minapp/api/v1/login/wechat/user/authorizations";
const PATH_PLAZA = "/yinli-minapp/api/v1/square/plazaInfo";

// 2026-12-29 从印享星小程序 wxapkg（wxeee2a26f00bc7701 v705）还原的签名与加密参数：
// - sign = HMAC-SHA256(SIGN_SECRET, "k=v&k=v").hex，key 按字母序、去掉空值、不含 header；
// - body = AES-128-CBC(PKCS7, AES_SECRET, iv = timestamp + "000") 的 base64。
// 小程序对 POST/PUT 先签名再加密，明文是「业务参数 + URL query」；签名串在此基础上再加 timestamp/nonce。
// 2026-11-29 那套「空 body 跳过校验」在 2026-12-24 服务端升级后失效（返回 -99 系统异常），现在必须带合法签名与密文。
// 必填 header：token、memberId、phoneNumber、appType、plazaCode；缺 plazaCode 会返回 303 签到异常。
// 其余 header（orgCode/openId/version 等）随抓包一起回放，尽量贴近小程序真实请求。
const SIGN_SECRET = "RLgF0BiQDcHfGhQeGrJMH66MCin6jD2q9+yiP9+/wC8=";
const AES_SECRET = "inplusCloud@!@#$";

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
const RATE_LIMIT_PATTERN = /操作太频繁|过于频繁|稍后再试|请稍候|too many requests|rate limit/i;
const TOKEN_EXPIRED_PATTERN = /token\s*已过期|已过期|登录已过期|expired/i;
const TOKEN_INVALID_PATTERN = /非法请求|未登录|请登录|登录已|授权|token/i;

// token 是 JWT，payload 里有 iat/exp，2026-12-29 实测 TTL 为 7 天（168h）且 refreshFlag=1 不延长。
// 所以要在本地先算过期时间：过期了就别再打 5 个请求，直接提示重新抓取。
const TOKEN_EXPIRED_KEY_MS = 60 * 1000;

// 响应头里可能带轮换后的新 token（服务端滑动续期放在 header 里下发），按这些名字找。
const RESPONSE_TOKEN_HEADERS = ["token", "x-token", "authorization", "access-token", "new-token", "refresh-token"];

// Surge 的 http-response 脚本里 $request 同样存在，必须先判 $response，
// 否则响应抓取会被当成请求抓取（奈雪模块踩过这个坑）。
// 入口分发放在文件末尾，避免在 AES_SBOX / SHA256_K 等 const 初始化前就执行 main。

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
  const incomingExp = readTokenExp(token);
  const storedExp = Number(previous && previous.tokenExp) || readTokenExp(previous && previous.token);

  // 小程序一次启动会并发十几个请求，各自带着可能不同代的 token。
  // 只保留「过期时间更晚」的那个，避免旧 token 把新 token 覆盖回去造成来回抖动。
  const keepStored = previous && previous.token && incomingExp && storedExp && incomingExp < storedExp;

  const next = Object.assign({}, previous || {}, {
    token: keepStored ? previous.token : token,
    tokenExp: keepStored ? previous.tokenExp : incomingExp,
    memberId,
    plazas: mergePlazas(previous && previous.plazas, plazaCode),
    phoneNumber: phoneNumber || (previous && previous.phoneNumber) || "",
    plazaCode,
    headers: pickHeaders(headers),
    capturedAt: new Date().toISOString(),
    version: SCRIPT_VERSION,
  });

  if (!writeState(next)) {
    log("写入凭证失败");
    $done({});
    return;
  }

  if (keepStored) {
    // 静默：并发请求带的是旧 token，不是新信息。
    $done({});
    return;
  }

  // 只在「第一次拿到凭证」「换了账号/商场」「token 过期时间明显推进」时通知，
  // 并且 10 分钟内最多通知一次——小程序一次启动会触发几十次捕获，不能每次都推。
  const first = !previous || !previous.token;
  const accountChanged =
    first ||
    previous.memberId !== next.memberId ||
    previous.plazaCode !== next.plazaCode;
  const renewed = !first && incomingExp && storedExp && incomingExp - storedExp > 60 * 1000;
  const lastNotified = Number(previous && previous.notifiedAt) || 0;
  const cooled = Date.now() - lastNotified > 10 * 60 * 1000;

  if (!first && !accountChanged && !(renewed && cooled)) {
    $done({});
    return;
  }

  patchState({ notifiedAt: Date.now() });
  log(`已更新凭证：memberId=${maskValue(next.memberId)} plaza=${next.plazaCode} exp=${formatTime(next.tokenExp) || "未知"}`);
  $notification.post(
    SCRIPT_NAME,
    first ? "已获取凭证" : "凭证已更新",
    accountChanged && !first
      ? `会员 ${maskValue(next.memberId)}，商场 ${next.plazaCode}，定时签到可正常执行。`
      : `token 有效期至 ${formatTime(next.tokenExp) || "未知"}，定时签到可正常执行。`
  );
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

/* ------------------------------ 跟随轮换 token ------------------------------ */

// 小程序的 token 有效期现为 7 天（2026-12-29 实测），服务端可能通过响应头下发新 token（滑动续期）。
// 一旦发现，立刻落库，后续请求就用新的。
function captureResponse() {
  const headers = ($response && $response.headers) || {};
  rememberSetCookie(headers);
  const fresh = findResponseToken(headers);
  if (!fresh) {
    $done({});
    return;
  }

  const state = readStateRaw();
  if (!state || state.token === fresh) {
    $done({});
    return;
  }

  const next = Object.assign({}, state, {
    token: fresh,
    tokenExp: readTokenExp(fresh),
    tokenUpdatedAt: new Date().toISOString(),
  });
  writeState(next);
  log(`响应头下发新 token，已更新（过期时间 ${formatTime(readTokenExp(fresh)) || "未知"}）`);
  $notification.post(SCRIPT_NAME, "token 已自动续期", `新 token 过期时间 ${formatTime(readTokenExp(fresh)) || "未知"}。`);
  $done({});
}

function findResponseToken(headers) {
  let best = "";
  let bestExp = 0;
  const consider = (candidate) => {
    const exp = readTokenExp(candidate);
    if (exp && exp > bestExp) {
      best = candidate;
      bestExp = exp;
    }
  };

  for (let i = 0; i < RESPONSE_TOKEN_HEADERS.length; i += 1) {
    consider(getHeader(headers, RESPONSE_TOKEN_HEADERS[i]));
  }

  // 2026-12-02 实测：token 快过期（剩 0.4 小时）时，续期响应会多出 set-cookie。
  // 新 token 可能就藏在 cookie 里，所以把 cookie 里的 JWT 也一起捞出来比较 exp。
  ["set-cookie", "cookie"].forEach((name) => {
    const raw = getHeader(headers, name);
    if (!raw) return;
    const found = extractJwt(raw);
    if (found) consider(found);
  });

  return best;
}

// 从 "a=1; token=eyJ...; Path=/" 这种串里揪出 JWT 形态的值。
function extractJwt(text) {
  const match = String(text || "").match(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g);
  if (!match || !match.length) return "";
  let best = "";
  let bestExp = 0;
  match.forEach((item) => {
    const exp = readTokenExp(item);
    if (exp && exp > bestExp) {
      best = item;
      bestExp = exp;
    }
  });
  return best;
}

/* ------------------------------ 定时签到 ------------------------------ */

// 当天已签到、只为尝试续期：只打一个续期请求，不碰签到接口。
function keepAlive(state, today) {
  const before = state.token;
  sendGet(state, DEFAULT_PLAZAS[0], `${PATH_REFRESH}?memberId=${encodeURIComponent(state.memberId)}&refreshFlag=1`, CHECK_TIMEOUT, (refresh) => {
    log(`续期返回：${refresh.error || preview(refresh.text)}`);
    log(`续期响应头字段：${Object.keys(refresh.headers || {}).join(", ") || "无"}`);
    const cookie = getHeader(refresh.headers || {}, "set-cookie");
    if (cookie) log(`续期下发 set-cookie：${maskJwts(cookie)}`);

    const after = readStateRaw();
    const renewed = after && after.token && after.token !== before;
    if (renewed) {
      log(`token 已被续期接口更换，新过期时间 ${formatTime(after.tokenExp) || "未知"}`);
      $notification.post(
        SCRIPT_NAME,
        "token 已自动续期",
        `新 token 有效期至 ${formatTime(after.tokenExp) || "未知"}，可以不用每天打开小程序了。`
      );
    } else {
      // 2026-12-05 实测：这里下发的 set-cookie 是 Max-Age=1800 的会话 cookie，不是 token。
      // 续期拿不到新 token，所以「至少每 7 天打开一次小程序」是硬性要求，不再为它推通知。
      log("续期没有下发新 token（service 端只在登录时签发 7 天 JWT）");
    }
    patchState({ lastRunAt: new Date().toISOString() });
    $done();
  });
}

// 记一条最近见过的 set-cookie（脱敏），诊断用；BoxJS 里能直接看到。
function rememberSetCookie(headers) {
  const raw = getHeader(headers || {}, "set-cookie");
  if (!raw) return;
  patchState({
    lastSetCookie: maskJwts(raw),
    lastSetCookieAt: new Date().toISOString(),
  });
}

// 打日志用：把 JWT 换成占位，其余保留（便于看结构），并截断长度。
function maskJwts(raw) {
  return truncate(
    String(raw || "").replace(/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<jwt>"),
    240
  );
}

function runSignIn() {
  const state = readState();
  if (!state) {
    log("缺少凭证");
    $notification.post(
      SCRIPT_NAME,
      "缺少凭证",
      "点此通知打开「印享星」小程序抓取 token，之后重新运行即可。",
      SHORTCUT_OPTS
    );
    $done();
    return;
  }

  // token 有效期 7 天，定时任务一天跑多次（8-20 点每 2 小时）兜住窗口，
  // 所以当天已签过就直接退出：不请求、不通知、不写库。
  const today = todayInChina();
  if (state.lastSignDate === today && (state.lastCheck === true || state.lastResult === "already")) {
    if (tokenExpiredAt(state)) {
      // 今天已经签过了，token 过期也不影响今天；明天再提醒用户打开小程序即可。
      log(`今天（${today}）已签到，token 已过期，今天不需要再处理`);
      $done();
      return;
    }
    // 已签过也要在 token 快到期时续一次：2026-12-02 观察到「token 剩 0.4 小时」时
    // 续期响应会带 set-cookie，新 token 就在里面。续成了就能一直活下去。
    if (!tokenExpiresWithin(state, 6 * 3600 * 1000)) {
      log(`今天（${today}）已签到，token 还剩不少时间，本次不再请求`);
      $done();
      return;
    }
    log("今天已签到，但 token 快过期，做一次保活续期");
    keepAlive(state, today);
    return;
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  log(`v${SCRIPT_VERSION} 开始，memberId=${maskValue(state.memberId)}`);

  logTokenLifetime(state);
  const expired = tokenExpiredAt(state);
  if (expired) {
    const message = `token 已于 ${formatTime(expired)} 过期（按 JWT 的 exp 判定）。点此通知打开「印享星」小程序重新抓取，之后当天下一次定时任务会自动补签。`;
    log(message);
    patchState({ lastResult: message, lastRunAt: new Date().toISOString(), lastCheck: null });
    $notification.post(SCRIPT_NAME, "token 已过期", message, SHORTCUT_OPTS);
    $done();
    return;
  }

  // 与小程序启动时一致：带 refreshFlag=1 续期，失败不影响签到。
  sendGet(state, DEFAULT_PLAZAS[0], `${PATH_REFRESH}?memberId=${encodeURIComponent(state.memberId)}&refreshFlag=1`, CHECK_TIMEOUT, (refresh) => {
    if (refresh.error || !refresh.json) log(`token 续期未成功：${refresh.error || preview(refresh.text)}`);
    else log(`token 续期返回：${preview(refresh.text)}`);
    log(`续期响应头字段：${Object.keys(refresh.headers || {}).join(", ") || "无"}`);
    const refreshCookie = getHeader(refresh.headers || {}, "set-cookie");
    if (refreshCookie) log(`续期下发 set-cookie：${maskJwts(refreshCookie)}`);

    // 续期就明确报过期，说明本地 tokenExp 判断可能不准（例如服务端提前作废），
    // 这时立即收工，别再拿过期 token 去打 4 个必失败的请求。
    if (refresh.json && (refresh.json.status === 100002 || TOKEN_EXPIRED_PATTERN.test(String(refresh.json.message || "")))) {
      const message = "token 已过期（服务端 100002），点此通知打开「印享星」小程序重新抓取。";
      finish(message, { lastCheck: null, lastSignDate: undefined, tokenExp: 0 }, "token 已过期", message, true);
      return;
    }

    choosePlaza(state, (choice) => {
      log(
        `候选商场：${describeProbes(choice.probed)} → 选 ${choice.plaza}${choice.reason === "reward" ? "（当日奖励更高）" : ""}`
      );
      resolvePlazaName(state, choice.plaza, (plazaName) => {
        runSignForPlaza(state, choice, plazaName || choice.plaza, deadline);
      });
    });
  });
}

function runSignForPlaza(state, choice, plazaLabel, deadline) {
  const plaza = choice.plaza;
  const check = choice.rules || { signed: null, activityEnabled: null, rewardPoint: 0, error: choice.error || "" };
  log(`目标商场：${plazaLabel}（${plaza}，isSign=${check.signed}，活动开启=${check.activityEnabled}）`);

  if (check.signed === true) {
    getMember(state, plaza, (member) => {
      const summary = buildSummary(check, member, plazaLabel);
      finish(
        summary,
        { lastCheck: true, lastSignDate: todayInChina(), checkedBeforeSign: true, plazaCode: plaza },
        "今日已签到",
        summary
      );
    });
    return;
  }

  if (check.error) log(`状态查询失败，仍继续签到：${check.error}`);
  if (check.activityEnabled === false) log(`商场 ${plaza} 签到活动未开启（status=N），仍尝试提交`);

  getMember(state, plaza, (before) => {
    sendPost(state, plaza, PATH_SIGN, SIGN_TIMEOUT, (sign) => {
      const outcome = classifySign(sign);
      if (!outcome.ok) {
        finish(
          `失败：${outcome.message}`,
          { lastCheck: check.signed, plazaCode: plaza, lastResult: outcome.message },
          "签到失败",
          outcome.message,
          true
        );
        return;
      }
      log(`签到请求返回：${preview(sign.text)}`);
      if (outcome.alreadySigned) {
        const summary = buildSummary(check, before, plazaLabel);
        finish(summary, { lastCheck: true, lastSignDate: todayInChina(), plazaCode: plaza }, "今日已签到", summary);
        return;
      }

      if (Date.now() > deadline) {
        const message = "签到请求已提交，但超出时间预算未复查，点此通知在小程序确认。";
        finish(message, { lastCheck: null, lastSignDate: todayInChina(), plazaCode: plaza }, "签到已提交", message, true);
        return;
      }

      // 复查 + 取最新积分：只有当服务端确实记为已签时才报「签到成功」。
      checkRules(state, plaza, (verify) => {
        getMember(state, plaza, (after) => {
          const beforePoints = readPoints(before);
          const afterPoints = readPoints(after);
          const gained = beforePoints != null && afterPoints != null ? afterPoints - beforePoints : 0;
          if (verify.signed === true) {
            const summary = buildSummary(verify, after, plazaLabel, gained);
            finish(summary, { lastCheck: true, lastSignDate: todayInChina(), plazaCode: plaza }, "签到成功 ✅", summary);
            return;
          }
          const reason = verify.error ? `复查失败（${verify.error}）` : "状态复查仍未签到";
          const message = `签到请求已提交，但${reason}，点此通知在小程序确认。`;
          finish(message, { lastCheck: verify.signed, lastSignDate: todayInChina(), plazaCode: plaza }, "签到未确认", message, true);
        });
      });
    }, { memberId: state.memberId, plazaCode: plaza });
  });
}

// 商场名称只在第一次用到时请求一次，之后走 state.plazaNames 缓存。
function resolvePlazaName(state, plaza, callback) {
  const cache = (state && state.plazaNames) || {};
  if (cache[plaza]) {
    callback(cache[plaza]);
    return;
  }
  sendGet(state, plaza, `${PATH_PLAZA}?plazaCode=${encodeURIComponent(plaza)}&appType=0`, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    const name = data && typeof data === "object" ? String(data.plazaName || "").trim() : "";
    if (!name) {
      callback("");
      return;
    }
    const nextCache = Object.assign({}, cache);
    nextCache[plaza] = name;
    patchState({ plazaNames: nextCache });
    callback(name);
  });
}

// 候选商场：BoxJS 配置列表 > 默认列表（只有龙城万科里）。
function candidatePlazas(state) {
  const list = [];
  const push = (value) => {
    const code = value == null ? "" : String(value).trim();
    if (!code || list.indexOf(code) >= 0) return;
    list.push(code);
  };

  // 只认 BoxJS 配置或内置默认，不再把「抓包时所在的商场」塞进来——
  // 小程序默认打开的是印力中心（没有签到活动），混进候选只会浪费请求、还可能被兜底逻辑选中。
  const configured = parsePlazaList($persistentStore.read(PLAZAS_KEY), state);
  (configured.length ? configured : DEFAULT_PLAZAS).forEach(push);
  return list.slice(0, MAX_PLAZA_PROBES);
}

// BoxJS 里允许填多个商场，用逗号分隔；填 plazaCode 或商场名称都行（名称里可能有空格，所以不能按空格切）。
function parsePlazaList(raw, state) {
  const text = raw == null ? "" : String(raw).trim();
  if (!text) return [];
  return text
    .split(/[,，;；\r\n]+/)
    .map((item) => resolvePlazaInput(item, state))
    .filter(Boolean);
}

// 名称 → plazaCode：先查内置别名，再用抓包/查询过的 state.plazaNames 反查；都不中就按原样当代码用。
function resolvePlazaInput(value, state) {
  const text = value == null ? "" : String(value).trim();
  if (!text) return "";
  if (PLAZA_ALIASES[text]) return PLAZA_ALIASES[text];

  const cache = (state && state.plazaNames) || {};
  const hit = Object.keys(cache).filter((code) => String(cache[code]).trim() === text)[0];
  return hit || text;
}

// 把所有候选商场都探一遍（rules 是只读接口），任何一个已签到就停——反正今天已经签过了。
function choosePlaza(state, callback) {
  const list = candidatePlazas(state);
  const probed = [];
  const next = (index) => {
    if (index >= list.length) {
      callback(pickPlaza(probed));
      return;
    }
    const plaza = list[index];
    checkRules(state, plaza, (rules) => {
      probed.push({ plaza, rules });
      if (rules.signed === true) {
        callback(pickPlaza(probed));
        return;
      }
      next(index + 1);
    });
  };
  next(0);
}

// 选中规则：已签到 > 活动开启且奖励最高 > 退化到第一个候选（宁多签不漏签）。
function pickPlaza(probed) {
  if (!probed.length) return { plaza: DEFAULT_PLAZAS[0], rules: null, probed, reason: "empty" };

  const signed = probed.filter((item) => item.rules && item.rules.signed === true)[0];
  if (signed) return { plaza: signed.plaza, rules: signed.rules, probed, reason: "signed" };

  const enabled = probed.filter((item) => item.rules && item.rules.activityEnabled === true);
  if (enabled.length) {
    let best = enabled[0];
    enabled.forEach((item) => {
      if ((item.rules.rewardPoint || 0) > (best.rules.rewardPoint || 0)) best = item;
    });
    return { plaza: best.plaza, rules: best.rules, probed, reason: enabled.length > 1 ? "reward" : "only" };
  }

  const first = probed[0];
  return { plaza: first.plaza, rules: first.rules, probed, reason: "fallback" };
}

function describeProbes(probed) {
  if (!probed || !probed.length) return "无";
  return probed
    .map((item) => {
      const rules = item.rules || {};
      const flags = [];
      if (rules.signed === true) flags.push("已签");
      else if (rules.activityEnabled === false) flags.push("无活动");
      if (rules.rewardPoint) flags.push(`奖励${rules.rewardPoint}`);
      return `${item.plaza}${flags.length ? `（${flags.join("/")}）` : ""}`;
    })
    .join(" / ");
}

function checkRules(state, plaza, callback) {
  // 2026-12-29 抓包：rules 只带 memberId，不再带 phoneNumber。
  const url = `${PATH_RULES}?memberId=${encodeURIComponent(state.memberId)}`;
  sendGet(state, plaza, url, CHECK_TIMEOUT, (result) => {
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

function getMember(state, plaza, callback) {
  // 2026-12-29 抓包：小程序用 GET /api/v1/index 拿会员信息与积分（nowIntegral）。
  sendGet(state, plaza, PATH_INDEX, CHECK_TIMEOUT, (result) => {
    const data = result.json && result.json.data;
    callback(data && typeof data === "object" ? data : null);
  });
}

// 抓包时会先后经过多个商场，把它们记下来当兜底候选。
function mergePlazas(previous, plazaCode) {
  const list = [];
  const push = (value) => {
    const code = value == null ? "" : String(value).trim();
    if (!code || list.indexOf(code) >= 0) return;
    list.push(code);
  };
  (Array.isArray(previous) ? previous : []).forEach(push);
  push(plazaCode);
  return list.slice(-5);
}

function classifySign(sign) {
  if (sign.error) return { ok: false, message: `网络请求失败：${sign.error}` };
  const json = sign.json || {};
  const message = String(json.message || "").trim();
  // 先把业务语义判完，再看 status：限流也可能回 200 或别的 envelope。
  if (json.status === -2 || ALREADY_SIGNED_PATTERN.test(message)) return { ok: true, alreadySigned: true };
  // 限流与凭证失效是两回事：提示稍后重试，不要再连着重跑。
  if (RATE_LIMIT_PATTERN.test(message)) {
    return { ok: false, message: `服务端限流（${message}），过一会儿再手动运行一次` };
  }
  if (json.status === 100002 || TOKEN_EXPIRED_PATTERN.test(message)) {
    return { ok: false, message: `token 已过期（${message || "100002"}），请在微信中打开印享星小程序任意页面重新抓取` };
  }
  if (json.status === 100001) {
    return { ok: false, message: "token 已失效（服务端返回 100001），请重新打开小程序抓取" };
  }
  if (json.status === 303) {
    return { ok: false, message: "签到异常（服务端返回 303）：商场参数 plazaCode 缺失或不匹配，请重新打开要签到的小程序页面后重试" };
  }
  // 接口没有业务 code，status=200 即视为已受理；是否真的签上由后续复查判定。
  if (json.status === 200) return { ok: true };
  if (TOKEN_INVALID_PATTERN.test(message)) {
    return { ok: false, message: `token 已失效（${message}），请重新打开小程序抓取` };
  }
  if (!sign.json) return { ok: false, message: `HTTP ${sign.status || "未知"}：${preview(sign.text)}` };
  return { ok: false, message: `status ${json.status == null ? "未知" : json.status}：${message || preview(sign.text)}` };
}

// 通知标题已经说明结论，正文只放细节，不要把结论再重复一遍。
function buildSummary(check, member, plazaLabel, gained) {
  const parts = [];
  if (plazaLabel) parts.push(plazaLabel);
  const points = readPoints(member);
  if (points != null) parts.push(`积分 ${points}${gained > 0 ? `（+${gained}）` : ""}`);
  // 只有在拿不到积分变化时才退回展示规则里的固定奖励值，避免两处重复。
  if (!(gained > 0) && check && check.rewardPoint) parts.push(`签到奖励 ${check.rewardPoint}`);
  return parts.join("，");
}

function readPoints(member) {
  if (!member) return null;
  const raw = member.nowIntegral != null && member.nowIntegral !== "" ? member.nowIntegral : member.points;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function finish(logMessage, patch, title, body, openShortcut) {
  log(String(logMessage).replace(/\n/g, " / "));
  patchState(Object.assign({ lastResult: logMessage, lastRunAt: new Date().toISOString() }, patch));
  const state = readStateRaw();
  const hint = state && tokenExpiresWithin(state, 4 * 3600 * 1000) ? "⚠️ token 今天到期，点此通知打开小程序更新" : "";
  const text = hint ? `${body}\n${hint}` : body;
  if (openShortcut || hint) {
    $notification.post(SCRIPT_NAME, title, text, SHORTCUT_OPTS);
  } else {
    $notification.post(SCRIPT_NAME, title, text);
  }
  $done();
}

// token 剩余有效期小于给定毫秒数时返回 true。
function tokenExpiresWithin(state, ms) {
  const exp = Number(state && state.tokenExp) || readTokenExp(state && state.token);
  if (!exp) return false;
  return exp - Date.now() < ms;
}

/* ------------------------------ 请求 ------------------------------ */

function buildHeaders(state, plazaCode) {
  const headers = Object.assign({}, (state && state.headers) || {});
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

function sendGet(state, plazaCode, path, timeoutSeconds, callback) {
  const url = ORIGIN + path;
  log(`→ GET [${plazaCode}] ${truncate(path, 120)}`);
  $httpClient.get({ url, headers: buildHeaders(state, plazaCode), timeout: timeoutSeconds }, (error, response, data) => {
    adoptTokenFromResponse(state, response);
    callback(wrapResponse(error, response, data));
  });
}

// 2026-12-29 起 POST 必须带签名与 AES 密文 body（空 body 会被判 -99 系统异常）。
function sendPost(state, plazaCode, path, timeoutSeconds, callback, payload) {
  const url = ORIGIN + path;
  const signed = signRequest(url, payload || {});
  const headers = Object.assign(buildHeaders(state, plazaCode), {
    nonce: signed.nonce,
    timestamp: signed.timestamp,
    sign: signed.sign,
  });
  const body = JSON.stringify({ data: signed.data, iv: signed.iv });
  log(`→ POST [${plazaCode}] ${truncate(path, 120)}（已签名加密）`);
  $httpClient.post({ url, headers, body, timeout: timeoutSeconds }, (error, response, data) => {
    adoptTokenFromResponse(state, response);
    callback(wrapResponse(error, response, data));
  });
}

/* ------------------------------ 签名与加密 ------------------------------ */

// 生成小程序同款签名与密文：{nonce, timestamp, sign, data, iv}。
function signRequest(url, payload) {
  const timestamp = String(Date.now());
  const nonce = randomNonce();
  const params = mergeQuery(url, payload || {});
  const signInput = Object.assign({}, params, { timestamp, nonce });
  const sign = hmacSha256Hex(SIGN_SECRET, buildSignString(signInput));
  const iv = `${timestamp}000`;
  const data = aesCbcEncryptBase64(utf8Bytes(JSON.stringify(params)), utf8Bytes(AES_SECRET), utf8Bytes(iv));
  return { nonce, timestamp, sign, data, iv };
}

function mergeQuery(url, payload) {
  const merged = Object.assign({}, payload);
  const query = parseQuery(url);
  Object.keys(query).forEach((key) => {
    merged[key] = query[key];
  });
  return merged;
}

// 还原小程序里的 de(obj, "&", true)：key 按字母序、去空值、数组/对象递归展开，最后去掉空格。
function buildSignString(input) {
  const cleaned = sortSignKeys(input);
  return Object.keys(cleaned)
    .map((key) => `${key}=${formatSignValue(cleaned[key])}`)
    .join("&")
    .replace(/ +/g, "");
}

function sortSignKeys(input) {
  const out = {};
  Object.keys(input || {})
    .filter((key) => input[key] != null && input[key] !== "")
    .sort()
    .forEach((key) => {
      out[key] = input[key];
    });
  return out;
}

function formatSignValue(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item && typeof item === "object" ? formatSignValue(item) : String(item))).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const cleaned = sortSignKeys(value);
    return `{${Object.keys(cleaned)
      .map((key) => `${key}=${formatSignValue(cleaned[key])}`)
      .join(",")}}`;
  }
  return String(value);
}

function randomNonce() {
  const chars = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 8; i += 1) out += chars.charAt(Math.floor(Math.random() * 16));
  return out;
}

// 以下为纯 JS 的 SHA-256 / HMAC-SHA256 / AES-128-CBC / Base64 实现（JSCore 没有 crypto/Buffer）。
const AES_SBOX = [
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
];

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Bytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      i += 1;
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return bytes;
}

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function sha256Bytes(message) {
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLen = message.length * 8;
  const padded = message.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const high = Math.floor(bitLen / 0x100000000);
  const low = bitLen >>> 0;
  padded.push((high >>> 24) & 0xff, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff);
  padded.push((low >>> 24) & 0xff, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff);
  const w = new Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = ((padded[offset + i * 4] << 24) | (padded[offset + i * 4 + 1] << 16) | (padded[offset + i * 4 + 2] << 8) | padded[offset + i * 4 + 3]) | 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
    h[5] = (h[5] + f) | 0;
    h[6] = (h[6] + g) | 0;
    h[7] = (h[7] + hh) | 0;
  }
  const out = [];
  for (let i = 0; i < 8; i += 1) {
    out.push((h[i] >>> 24) & 0xff, (h[i] >>> 16) & 0xff, (h[i] >>> 8) & 0xff, h[i] & 0xff);
  }
  return out;
}

function toHex(bytes) {
  return bytes.map((b) => (b < 16 ? "0" : "") + b.toString(16)).join("");
}

function hmacSha256Hex(key, message) {
  let keyBytes = utf8Bytes(key);
  if (keyBytes.length > 64) keyBytes = sha256Bytes(keyBytes);
  while (keyBytes.length < 64) keyBytes.push(0);
  const iKey = keyBytes.map((b) => b ^ 0x36);
  const oKey = keyBytes.map((b) => b ^ 0x5c);
  const inner = sha256Bytes(iKey.concat(utf8Bytes(message)));
  return toHex(sha256Bytes(oKey.concat(inner)));
}

function xtime(value) {
  return ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff;
}

function aesKeyExpansion(keyBytes) {
  const w = keyBytes.slice();
  let rcon = 1;
  for (let i = 4; i < 44; i += 1) {
    let t = w.slice((i - 1) * 4, i * 4);
    if (i % 4 === 0) {
      t = [AES_SBOX[t[1]], AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]];
      t[0] ^= rcon;
      rcon = xtime(rcon);
    }
    for (let j = 0; j < 4; j += 1) w.push(w[(i - 4) * 4 + j] ^ t[j]);
  }
  return w;
}

function aesEncryptBlock(block, w) {
  const state = block.slice();
  const addRoundKey = (round) => {
    for (let i = 0; i < 16; i += 1) state[i] ^= w[round * 16 + i];
  };
  addRoundKey(0);
  for (let round = 1; round <= 10; round += 1) {
    for (let i = 0; i < 16; i += 1) state[i] = AES_SBOX[state[i]];
    const shifted = state.slice();
    for (let r = 1; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) shifted[4 * c + r] = state[4 * ((c + r) % 4) + r];
    }
    for (let i = 0; i < 16; i += 1) state[i] = shifted[i];
    if (round !== 10) {
      for (let c = 0; c < 4; c += 1) {
        const s0 = state[4 * c];
        const s1 = state[4 * c + 1];
        const s2 = state[4 * c + 2];
        const s3 = state[4 * c + 3];
        const all = s0 ^ s1 ^ s2 ^ s3;
        state[4 * c] = s0 ^ all ^ xtime(s0 ^ s1);
        state[4 * c + 1] = s1 ^ all ^ xtime(s1 ^ s2);
        state[4 * c + 2] = s2 ^ all ^ xtime(s2 ^ s3);
        state[4 * c + 3] = s3 ^ all ^ xtime(s3 ^ s0);
      }
    }
    addRoundKey(round);
  }
  return state;
}

function base64Encode(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet[b0 >> 2];
    out += alphabet[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? alphabet[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? alphabet[b2 & 63] : "=";
  }
  return out;
}

function aesCbcEncryptBase64(plainBytes, keyBytes, ivBytes) {
  const w = aesKeyExpansion(keyBytes);
  const padLen = 16 - (plainBytes.length % 16);
  const padded = plainBytes.concat(new Array(padLen).fill(padLen));
  let prev = ivBytes.slice();
  const out = [];
  for (let i = 0; i < padded.length; i += 16) {
    const block = padded.slice(i, i + 16).map((b, j) => b ^ prev[j]);
    const enc = aesEncryptBlock(block, w);
    for (let j = 0; j < 16; j += 1) out.push(enc[j]);
    prev = enc;
  }
  return base64Encode(out);
}

// cron 的 $httpClient 请求不经过 MITM，所以响应头里的轮换 token 要在这里自己接住；
// 接住后直接改内存里的 state，后续请求立刻用新 token。
function adoptTokenFromResponse(state, response) {
  const headers = (response && response.headers) || {};
  rememberSetCookie(headers);
  const fresh = findResponseToken(headers);
  if (!fresh || !state || state.token === fresh) return;
  state.token = fresh;
  state.tokenExp = readTokenExp(fresh);
  state.tokenUpdatedAt = new Date().toISOString();
  patchState({ token: fresh, tokenExp: state.tokenExp, tokenUpdatedAt: state.tokenUpdatedAt });
  log(`响应头下发新 token，已更新（过期时间 ${formatTime(state.tokenExp) || "未知"}）`);
}

function wrapResponse(error, response, data) {
  const headers = (response && response.headers) || {};
  if (error) return { error: String(error), status: 0, text: "", json: null, headers };
  const status = Number((response && (response.status || response.statusCode)) || 0);
  const text = typeof data === "string" ? data : String(data == null ? "" : data);
  return { error: "", status, text, json: safeParse(text), headers };
}

/* ------------------------------ 工具 ------------------------------ */

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  const text = Array.isArray(value) ? value[0] : value;
  return text == null ? "" : String(text);
}

// 打印剩余有效期；不足 4 小时时明确提示需要重新抓取，免得第二天突然失败。
function logTokenLifetime(state) {
  const exp = Number(state && state.tokenExp) || readTokenExp(state && state.token);
  if (!exp) {
    log("token 过期时间未知（不是 JWT 或 payload 里没有 exp）");
    return;
  }
  const leftMs = exp - Date.now();
  const leftHours = (leftMs / 3600000).toFixed(1);
  if (leftMs <= 0) {
    log(`token 已于 ${formatTime(exp)} 过期`);
    return;
  }
  log(`token 剩余有效期 ${leftHours} 小时（过期时间 ${formatTime(exp)}）`);
  if (leftMs < 4 * 3600000) {
    log("token 快过期，请在微信中打开一次印享星小程序以更新 token");
  }
}

// JWT payload 里有 iat/exp，直接解出过期时间（毫秒）；解不出来返回 0。
function readTokenExp(token) {
  const text = String(token || "").trim();
  const parts = text.split(".");
  if (parts.length !== 3) return 0;
  const payload = safeParse(base64UrlDecode(parts[1]));
  const exp = payload && Number(payload.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

// 已过期返回过期时间（毫秒），未过期或不知道返回 0。
function tokenExpiredAt(state) {
  const exp = Number(state && state.tokenExp) || readTokenExp(state && state.token);
  if (!exp) return 0;
  return Date.now() >= exp - TOKEN_EXPIRED_KEY_MS ? exp : 0;
}

function formatTime(ms) {
  const value = Number(ms);
  if (!value) return "";
  const d = new Date(value + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

// JSCore 里没有 Buffer/atob，自己解 base64url。
function base64UrlDecode(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let text = String(input || "").replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/=]/g, "");
  while (text.length % 4) text += "=";
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === "=") break;
    const value = alphabet.indexOf(ch);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      const byte = (buffer >> bits) & 0xff;
      output += String.fromCharCode(byte);
    }
  }
  // payload 是 UTF-8
  try {
    return decodeURIComponent(
      output
        .split("")
        .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
        .join("")
    );
  } catch (error) {
    return output;
  }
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

if (typeof $response !== "undefined") {
  captureResponse();
} else if (typeof $request !== "undefined") {
  captureRequest();
} else {
  runSignIn();
}
