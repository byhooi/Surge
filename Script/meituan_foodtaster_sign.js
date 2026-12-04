/**
 * 美团外卖「吃货福利」小程序签到
 *
 * 小程序：wxfdba1f3193621ebf（com.sankuai.hoae.miniprogram.foodtaster）
 * 接口：
 *   POST https://offsiteact.meituan.com/wmpact/xcx/activity/list   积分 / 邀请 / 7 天签到卡状态
 *   POST https://offsiteact.meituan.com/wmpact/mission/check/in    签到，body 里带 day + missionSecretId
 *
 * 这两个接口除 header 里的 token/openId 外，还带 mtgsig（美团风控签名，每次请求都不同）
 * 和 body 里的 appletsFingerprint / expoId 设备指纹。签名算法与密钥在小程序包里，
 * 本地算不出来，所以脚本不签名，只做两件事：
 *   1. 抓取小程序自己发出的请求快照（URL + headers + body）；
 *   2. 用快照重放签到接口。
 *
 * 签名是否与 path/body 绑定、能否被复用，只能实机确认。因此签到按策略依次尝试：
 *   signature：原样带 mtgsig 与完整 riskParams
 *   nosig    ：去掉 mtgsig，riskParams 只留 version + openId
 * 哪个策略成功就记住，下次优先用它。
 */
const SCRIPT_NAME = "美团外卖吃货福利签到";
const SCRIPT_VERSION = "1.0.0";
const STATE_KEY = "byhooi_mtfoodtaster_state";
const STRATEGY_KEY = "byhooi_mtfoodtaster_strategy";
const INFLIGHT_KEY = "byhooi_mtfoodtaster_inflight";
const LOG_KEY = "byhooi_mtfoodtaster_logat";
const RESULT_KEY = "byhooi_mtfoodtaster_last_result";

const PATH_LIST = "/wmpact/xcx/activity/list";
const PATH_CHECK_IN = "/wmpact/mission/check/in";

const LIST_TIMEOUT = 12;
const CHECKIN_TIMEOUT = 18;
// 签到失败后的重试冷却，避免每次刷新活动页都打签到接口。
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
// 签到进行中的短锁：小程序会并发多个 activity/list，防止同时触发多次签到。
const SIGN_LOCK_MS = 60 * 1000;
// 定时任务只在快照这个时限内才发请求。mtgsig 带毫秒时间戳，过期后网关直接 403，
// 旧快照发请求只有坏处（白白触发风控），能用的场景本来就只有「刚打开过小程序」。
const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
// 脚本自己发出的请求在这个窗口内按内部请求处理，防止 http-response 递归签到。
const INFLIGHT_WINDOW_MS = 20 * 1000;

// 只保留重放需要的头；Host/Content-Length/Accept-Encoding 由 Surge 重新生成。
const KEEP_HEADERS = [
  "openid",
  "openidcipher",
  "csecuuid",
  "csecuserid",
  "deviceid",
  "token",
  "mt-c-token",
  "mtgsig",
  "content-type",
  "referer",
  "user-agent",
  "accept-language",
];

const ALREADY_SIGNED_PATTERN = /已签|重复签|请勿重复|今天已经|明天再来|已领取/;
const TOKEN_INVALID_PATTERN = /未登录|请登录|登录(?:已)?(?:失效|过期)|token.*(?:失效|过期|非法)|未授权|401/i;
const RISK_PATTERN = /风控|频繁|校验|验证|安全|拒绝|异常/;

// Surge 的 http-response 脚本同样带 $request，必须先判断 $response，否则会把响应当成请求。
if (typeof $response !== "undefined") {
  handleListResponse();
} else if (typeof $request !== "undefined") {
  handleRequest();
} else {
  runCron();
}

/* ------------------------------ 请求抓取 ------------------------------ */

function handleRequest() {
  const url = String($request.url || "");
  if (pathOf(url) !== PATH_LIST) return done();
  if (isInternal(url)) return done();

  const bodyText = typeof $request.body === "string" ? $request.body : "";
  if (!bodyText) return done();

  try {
    saveSnapshot(url, $request.headers, bodyText);
  } catch (error) {
    log(`保存快照失败：${errorMessage(error)}`);
  }
  done();
}

function saveSnapshot(url, headers, bodyText) {
  const body = safeParse(bodyText);
  if (!body || typeof body !== "object") {
    log("活动列表请求体不是 JSON，跳过快照");
    return;
  }

  const kept = pickHeaders(headers);
  const token = getHeader(kept, "token");
  const previous = readState();
  const tokenChanged = !previous || !previous.token || previous.token !== token;

  const next = Object.assign({}, previous || {}, {
    version: SCRIPT_VERSION,
    capturedAt: new Date().toISOString(),
    token,
    openId: getHeader(kept, "openId") || (body.riskParams && body.riskParams.openId) || "",
    url,
    headers: kept,
    body,
  });
  if (!writeState(next)) {
    log("写入快照失败（$persistentStore.write 返回 false）");
    return;
  }
  // 小程序一次打开会并发几十次 activity/list，逐条记日志会刷屏；只报 token 变化。
  if (tokenChanged) {
    log(`已保存凭证：openId=${maskToken(next.openId)}`);
    $notification.post(SCRIPT_NAME, "已获取凭证", "之后打开吃货福利页会自动签到，定时任务也能跑了。");
  }
}

function pickHeaders(headers) {
  const output = {};
  Object.keys(headers || {}).forEach((name) => {
    const lower = name.toLowerCase();
    if (KEEP_HEADERS.indexOf(lower) < 0) return;
    const value = headers[name];
    if (value === undefined || value === null || value === "") return;
    output[name] = Array.isArray(value) ? value[0] : String(value);
  });
  return output;
}

/* ------------------------------ 状态响应 ------------------------------ */

function handleListResponse() {
  // Surge 的 http-response 脚本不保证带 $request，拿不到时不能因此跳过处理
  // （pattern 已经限定是 activity/list），只用它做内部请求判定。
  const url = String(($request && $request.url) || "");
  if (url && pathOf(url) !== PATH_LIST) return done();
  if (isInternal(url)) return done();

  const text = typeof $response.body === "string" ? $response.body : "";
  const json = safeParse(text);
  if (!json || !json.data) {
    logThrottled("response", `响应无法解析：${preview(text) || "空 body"}`);
    return done();
  }

  const checkIn = json.data.checkIn;
  // 这次请求的 queryModel 里没有 CHECK_IN 时不会有签到信息。
  if (!checkIn || typeof checkIn !== "object") {
    logThrottled("response", `本次响应不含签到卡片（checkIn=${checkIn === null ? "null" : typeof checkIn}），一般是该请求的 queryModel 只查了积分/邀请，跳过`);
    return done();
  }

  const state = readState();
  if (!state) return done();

  const summary = summarizeCheckIn(checkIn, json.data.points);
  // 同一页面会反复拉 activity/list，状态没变就不写库也不打日志。
  if (checkInChanged(state.checkIn, summary)) {
    patchState({ checkIn: summary, lastSeenAt: Date.now() });
    log(`签到状态：${summary.isTodayCheckedIn ? "今日已签到" : "今日未签到"}，连签 ${summary.daysCheckedIn}/${summary.days} 天${summary.points != null ? `，积分 ${summary.points}` : ""}`);
  }

  if (summary.isTodayCheckedIn) return done();

  const today = todayInChina();
  if (state.lastSignDate === today && state.lastSignOk === true) return done();
  if (Date.now() - Number(state.lastAttemptAt || 0) < RETRY_COOLDOWN_MS) {
    log("上次签到失败还在冷却中，跳过");
    return done();
  }

  const day = pickCheckInDay(checkIn);
  if (!day) {
    logThrottled("noday", `活动列表里没有可签的卡片（daysCheckedIn=${summary.daysCheckedIn}/${summary.days}）`);
    return done();
  }

  if (Date.now() - Number(state.signLockAt || 0) < SIGN_LOCK_MS) {
    logThrottled("lock", "已有签到请求在执行，跳过");
    return done();
  }
  // 先占坑再发请求，并发到达的其它响应会被上面的锁挡住。
  patchState({ signLockAt: Date.now() });

  log(`打开小程序触发签到：第 ${day} 天`);
  signIn(
    { day, missionSecretId: summary.missionSecretId, source: "小程序", preferredStrategy: state.lastStrategy },
    () => done()
  );
}

function summarizeCheckIn(checkIn, points) {
  return {
    missionSecretId: checkIn.missionSecretId || "",
    days: Number(checkIn.days) || 0,
    daysCheckedIn: Number(checkIn.daysCheckedIn) || 0,
    isTodayCheckedIn: checkIn.isTodayCheckedIn === true,
    currentDay: pickCurrentDay(checkIn),
    canCheckInDay: pickCheckInDay(checkIn),
    points: points && typeof points.amount === "number" ? points.amount : null,
    updatedAt: new Date().toISOString(),
  };
}

// 只比会影响决策的字段：updatedAt/points 每次都变，不能算变化。
function checkInChanged(previous, next) {
  if (!previous) return true;
  return (
    previous.missionSecretId !== next.missionSecretId ||
    previous.days !== next.days ||
    previous.daysCheckedIn !== next.daysCheckedIn ||
    previous.isTodayCheckedIn !== next.isTodayCheckedIn ||
    previous.currentDay !== next.currentDay ||
    previous.canCheckInDay !== next.canCheckInDay
  );
}

// 卡片上「今天该签第几天」：优先 isCanCheckIn，其次未完成的 currentCard。
function pickCheckInDay(checkIn) {
  const list = Array.isArray(checkIn && checkIn.checkInList) ? checkIn.checkInList : [];
  const can = list.find((item) => item && item.isCanCheckIn === true);
  if (can) return Number(can.day) || 0;
  const current = list.find((item) => item && item.currentCard === true && item.status !== true);
  if (current) return Number(current.day) || 0;
  return 0;
}

function pickCurrentDay(checkIn) {
  const list = Array.isArray(checkIn && checkIn.checkInList) ? checkIn.checkInList : [];
  const current = list.find((item) => item && item.currentCard === true);
  return current ? Number(current.day) || 0 : 0;
}

/* ------------------------------ 定时签到 ------------------------------ */

function runCron() {
  const state = readState();
  if (!state || !state.url || !state.headers) {
    log("缺少请求快照");
    $notification.post(SCRIPT_NAME, "缺少凭证", "请在微信里打开一次美团外卖「吃货福利」小程序。");
    record("缺少凭证", "还没有请求快照，打开一次吃货福利小程序即可。");
    return done();
  }

  const today = todayInChina();
  if (state.lastSignDate === today && state.lastSignOk === true) {
    log(`今日（${today}）已签到成功，跳过`);
    return done();
  }
  if (state.capturedAt) {
    const ageHours = (Date.now() - new Date(state.capturedAt).getTime()) / 3600000;
    if (Number.isFinite(ageHours) && ageHours > 24) {
      log(`快照已 ${ageHours.toFixed(1)} 小时未更新，token 可能已失效`);
    }
  }

  const snapshotAge = state.capturedAt ? Date.now() - new Date(state.capturedAt).getTime() : Number.POSITIVE_INFINITY;
  if (!(snapshotAge < SNAPSHOT_TTL_MS)) {
    const message = `快照${snapshotAgeText(state) || "已过期"}，mtgsig 的时间戳早已失效，网关会直接 403。请在微信里打开一次吃货福利小程序，打开时会自动签到。`;
    log(message);
    patchState({ lastResult: message });
    report("需要打开小程序签到", message);
    return done();
  }

  const strategies = strategyOrder(state);
  log(`v${SCRIPT_VERSION} 开始，策略：${strategies.map(strategyLabel).join(" → ")}`);

  probeList(state, strategies, (probe) => {
    if (probe.blocked) {
      const age = snapshotAgeText(state);
      const message = `查询签到状态被网关拒绝（${probe.message}${age ? `，快照${age}` : ""}）。签名字段带毫秒时间戳，过期后网关直接 403，定时任务无法拿旧快照签到；请在微信里打开一次吃货福利小程序，打开时会自动签到。`;
      log(message);
      patchState({ lastResult: message });
      report("需要打开小程序签到", message);
      return done();
    }

    if (probe.tokenInvalid) {
      const message = `凭证已失效：${probe.message}`;
      log(message);
      patchState({ lastResult: message });
      report("凭证已失效", "请在微信里重新打开一次吃货福利小程序。");
      return done();
    }

    if (!probe.ok) {
      const message = `查询签到状态失败：${probe.message}`;
      log(message);
      patchState({ lastResult: message });
      report("查询签到状态失败", probe.message);
      return done();
    }

    if (probe.alreadySigned) {
      const message = `今日已签到，连签 ${probe.checkIn.daysCheckedIn}/${probe.checkIn.days} 天`;
      log(message);
      patchState({ lastSignDate: today, lastSignOk: true, lastStrategy: probe.strategy, lastResult: message });
      report("今日已签到", `定时任务无需提交，连签 ${probe.checkIn.daysCheckedIn}/${probe.checkIn.days} 天（探测策略：${strategyLabel(probe.strategy)}）`);
      return done();
    }

    if (!probe.day) {
      const message = "今天没有可签的卡片（可能需要先完成下单类任务）";
      log(message);
      patchState({ lastResult: message });
      report("今天没有可签的卡片", message);
      return done();
    }

    log(`查询成功：第 ${probe.day} 天待签到（策略 ${strategyLabel(probe.strategy)}）`);
    signIn(
      { day: probe.day, missionSecretId: probe.missionSecretId, source: "定时", probeStrategy: probe.strategy },
      () => done()
    );
  });
}

function probeList(state, strategies, callback) {
  let index = 0;
  const next = () => {
    if (index >= strategies.length) {
      callback({ ok: false, message: "所有策略都被拒绝" });
      return;
    }
    const strategy = strategies[index];
    index += 1;
    log(`查询签到状态（${strategyLabel(strategy)}）`);
    sendRequest(buildListRequest(state, strategy), LIST_TIMEOUT, (error, status, text) => {
      if (error) {
        log(`  网络错误：${error}`);
        next();
        return;
      }
      const outcome = classifyCheckIn("", status, text);
      if (outcome.tokenInvalid) {
        callback({ ok: false, tokenInvalid: true, message: outcome.message });
        return;
      }
      // 403 是网关/WAF 直接挡掉，换策略也是同一个结果，不再浪费请求。
      if (outcome.blocked) {
        callback({ ok: false, blocked: true, message: outcome.message });
        return;
      }
      const json = safeParse(text);
      if (!json || Number(json.ret) !== 0) {
        log(`  被拒绝：${preview(text)}`);
        next();
        return;
      }
      const checkIn = json.data && json.data.checkIn;
      if (!checkIn) {
        log("  响应里没有签到信息");
        next();
        return;
      }
      const summary = summarizeCheckIn(checkIn, json.data.points);
      patchState({ checkIn: summary });
      callback({
        ok: true,
        strategy,
        checkIn: summary,
        alreadySigned: summary.isTodayCheckedIn,
        day: summary.canCheckInDay,
        missionSecretId: summary.missionSecretId,
      });
    });
  };
  next();
}

/* ------------------------------ 签到主流程 ------------------------------ */

function signIn(task, callback) {
  const state = readState();
  if (!state) {
    callback();
    return;
  }

  const strategies = strategyOrder(state, task.probeStrategy || task.preferredStrategy);
  const failures = [];
  let index = 0;

  const next = () => {
    if (index >= strategies.length) {
      const message = `签到失败：${failures.join(" / ")}`;
      log(message);
      patchState({
        lastAttemptAt: Date.now(),
        lastSignDate: "",
        lastSignOk: false,
        lastResult: message,
      });
      report("签到失败", `第 ${task.day} 天，${task.source}触发\n${failures.join("\n")}`);
      callback();
      return;
    }

    const strategy = strategies[index];
    index += 1;
    log(`签到尝试（${strategyLabel(strategy)}）第 ${task.day} 天`);

    sendRequest(buildCheckInRequest(state, task, strategy), CHECKIN_TIMEOUT, (error, status, text) => {
      const outcome = classifyCheckIn(error, status, text);

      if (outcome.ok) {
        const award = describeAward(outcome.data);
        const message = `签到成功：第 ${task.day} 天 +${award}（${strategyLabel(strategy)}）`;
        const today = todayInChina();
        log(message);
        patchState({
          lastAttemptAt: Date.now(),
          lastSignDate: today,
          lastSignOk: true,
          lastStrategy: strategy,
          lastResult: message,
          checkIn: Object.assign({}, state.checkIn || {}, {
            isTodayCheckedIn: true,
            daysCheckedIn: task.day,
            canCheckInDay: 0,
            updatedAt: new Date().toISOString(),
          }),
        });
        $notification.post(SCRIPT_NAME, "签到成功 ✅", `第 ${task.day} 天 +${award}（${strategyLabel(strategy)} · ${task.source}）`);
        record("签到成功", `第 ${task.day} 天 +${award}，策略：${strategyLabel(strategy)}，来源：${task.source}，连签 ${task.day}/${(state.checkIn && state.checkIn.days) || 7}`);
        callback();
        return;
      }

      if (outcome.alreadySigned) {
        const today = todayInChina();
        const message = `今日已签到：${outcome.message}`;
        log(message);
        patchState({
          lastAttemptAt: Date.now(),
          lastSignDate: today,
          lastSignOk: true,
          lastStrategy: strategy,
          lastResult: message,
        });
        callback();
        return;
      }

      if (outcome.blocked) {
        const message = `签到被网关拒绝（${outcome.message}）`;
        log(message);
        patchState({ lastAttemptAt: Date.now(), lastResult: message });
        report(
          "需要打开小程序签到",
          `${message}。快照可能是几十小时前抓的，mtgsig 的时间戳已过期；请在微信里打开一次吃货福利小程序，打开时会自动签到。`
        );
        callback();
        return;
      }

      if (outcome.tokenInvalid) {
        const message = `凭证失效：${outcome.message}`;
        log(message);
        patchState({ lastAttemptAt: Date.now(), lastResult: message });
        report("凭证已失效", "请在微信里重新打开一次吃货福利小程序。");
        callback();
        return;
      }

      log(`  失败：${outcome.message}`);
      failures.push(`${strategyLabel(strategy)} → ${outcome.message}`);
      // 风控类错误继续换策略只会加重，直接收工。
      if (RISK_PATTERN.test(outcome.message) && !/已签/.test(outcome.message)) {
        patchState({ lastAttemptAt: Date.now(), lastResult: failures.join(" / ") });
        report("被风控拦截", `${strategyLabel(strategy)}：${outcome.message}`);
        callback();
        return;
      }
      next();
    });
  };

  next();
}

function classifyCheckIn(error, status, text) {
  if (error) return { ok: false, message: `网络错误：${error}` };
  const json = safeParse(text);
  if (!json) {
    // openresty 网关/WAF 的 403 是 HTML，与业务层的 JSON ret 不同。
    if (Number(status) === 403 || /403\s*Forbidden/i.test(text)) {
      return { ok: false, blocked: true, message: "HTTP 403（openresty 网关拒绝）" };
    }
    return { ok: false, message: `HTTP ${status || "?"}：${preview(text)}` };
  }

  const ret = Number(json.ret);
  const msg = String(json.msg || json.showMsg || "").trim();
  if (ret === 0) return { ok: true, data: json.data, message: msg || "成功" };
  if (ALREADY_SIGNED_PATTERN.test(msg)) return { ok: false, alreadySigned: true, message: msg || `ret=${json.ret}` };
  if (TOKEN_INVALID_PATTERN.test(msg) || ret === 401) {
    return { ok: false, tokenInvalid: true, message: msg || `ret=${json.ret}` };
  }
  return { ok: false, message: msg ? `ret=${json.ret} ${msg}` : `ret=${json.ret}` };
}

/* ------------------------------ 请求构造 ------------------------------ */

function buildListRequest(state, strategy) {
  const body = Object.assign({}, state.body, { queryModel: ["CHECK_IN"] });
  return {
    url: state.url,
    headers: buildHeaders(state.headers, strategy),
    body: JSON.stringify(body),
  };
}

function buildCheckInRequest(state, task, strategy) {
  const body = Object.assign({}, state.body);
  delete body.queryModel;
  body.day = task.day;
  body.missionSecretId = task.missionSecretId;
  if (strategy === "nosig" && body.riskParams) {
    body.riskParams = {
      version: body.riskParams.version,
      openId: body.riskParams.openId,
    };
  }
  return {
    url: state.url.replace(/\/wmpact\/xcx\/activity\/list/, PATH_CHECK_IN),
    headers: buildHeaders(state.headers, strategy),
    body: JSON.stringify(body),
  };
}

function buildHeaders(base, strategy) {
  const headers = {};
  Object.keys(base || {}).forEach((name) => {
    const lower = name.toLowerCase();
    if (lower === "content-length") return;
    if (strategy === "nosig" && lower === "mtgsig") return;
    headers[name] = base[name];
  });
  headers["content-type"] = "application/json";
  return headers;
}

function strategyOrder(state, preferred) {
  const configured = String($persistentStore.read(STRATEGY_KEY) || "auto").trim();
  if (configured === "signature") return ["signature"];
  if (configured === "nosig") return ["nosig"];

  // 探测成功的策略优先，其次是上次签到成功的策略。
  const first = preferred || (state && state.lastStrategy);
  if (first === "nosig") return ["nosig", "signature"];
  return ["signature", "nosig"];
}

function strategyLabel(strategy) {
  if (strategy === "nosig") return "去签名";
  return "带签名";
}

function sendRequest(options, timeoutSeconds, callback) {
  // 先记一笔内部请求标记：脚本自己发出的 activity/list 会再次经过 MITM，
  // 不加标记的话 http-response 会再次触发签到，形成递归。
  markInternal(options.url);

  const headers = Object.assign({}, options.headers);
  delete headers["content-length"];
  delete headers["Content-Length"];

  $httpClient.post(
    { url: options.url, headers, body: options.body, timeout: timeoutSeconds },
    (error, response, data) => {
      const status = Number((response && (response.status || response.statusCode)) || 0);
      const text = typeof data === "string" ? data : String(data == null ? "" : data);
      callback(error ? String(error) : "", status, text);
    }
  );
}

function markInternal(url) {
  $persistentStore.write(JSON.stringify({ url, at: Date.now() }), INFLIGHT_KEY);
}

function isInternal(url) {
  const raw = $persistentStore.read(INFLIGHT_KEY);
  if (!raw) return false;
  const item = safeParse(raw);
  if (!item || typeof item.at !== "number") return false;
  if (Date.now() - item.at > INFLIGHT_WINDOW_MS) return false;
  // http-response 里拿不到 $request.url 时，退化为只看时间窗：宁可漏一次处理，也不能递归。
  if (!url) return true;
  return item.url === url;
}

/* ------------------------------ 工具 ------------------------------ */

// 取 URL 的 path 部分（不含域名与 query），用于匹配接口。
function pathOf(url) {
  const matched = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+(\/[^?#]*)/i.exec(String(url || ""));
  return matched ? matched[1] : "";
}

function getHeader(headers, name) {
  const lower = String(name).toLowerCase();
  const key = Object.keys(headers || {}).find((item) => String(item).toLowerCase() === lower);
  const value = key ? headers[key] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

function describeAward(data) {
  if (!data || typeof data !== "object") return "奖励未知";
  if (data.awardType === "POINTS") return `${data.awardValue} 积分`;
  if (data.awardType === "WALLET") return `${(Number(data.awardValue) || 0) / 100} 元`;
  return `${data.awardType || "奖励"} ${data.awardValue == null ? "" : data.awardValue}`.trim();
}

function todayInChina() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${now.getUTCFullYear()}-${month}-${day}`;
}

function readState() {
  const raw = $persistentStore.read(STATE_KEY);
  if (!raw) return null;
  const state = safeParse(raw);
  if (!state || typeof state !== "object") return null;
  return state;
}

function writeState(state) {
  return $persistentStore.write(JSON.stringify(state), STATE_KEY) !== false;
}

function patchState(patch) {
  const state = readState() || {};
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

function maskToken(value) {
  const text = String(value || "");
  if (text.length <= 8) return "***";
  return `${text.slice(0, 4)}...${text.slice(-4)}（长度 ${text.length}）`;
}

function preview(value) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ");
  return text.length > 160 ? `${text.slice(0, 160)}...` : text;
}

function errorMessage(error) {
  return String((error && error.message) || error);
}

function log(message) {
  console.log(`[${SCRIPT_NAME}] ${message}`);
}

// 推通知 + 写「最近一次签到结果」。
function report(title, body) {
  $notification.post(SCRIPT_NAME, title, body);
  record(title, body);
}

// 不推通知，只写「最近一次签到结果」，让静默分支也能在 BoxJS 里回看。
function record(title, body) {
  const text = `${nowText()}  ${title}\n${body || ""}`.trim();
  $persistentStore.write(text, RESULT_KEY);
}

// 把 2026-12-04 09:15:03 这类时间写成更适合人类看的一行。
function snapshotAgeText(state) {
  if (!state || !state.capturedAt) return "";
  const ms = Date.now() - new Date(state.capturedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "刚刚抓取";
  if (minutes < 60) return `已抓取 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `已抓取 ${hours} 小时 ${minutes % 60} 分钟`;
  return `已抓取 ${Math.floor(hours / 24)} 天`;
}

function nowText() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
}

// 同一个 tag 在 intervalMs 内只打一次，用来避免小程序并发请求刷屏。
function logThrottled(tag, message, intervalMs) {
  const raw = $persistentStore.read(LOG_KEY);
  const marks = safeParse(raw) || {};
  const last = Number(marks[tag] || 0);
  if (Date.now() - last < (intervalMs || 60000)) return;
  marks[tag] = Date.now();
  $persistentStore.write(JSON.stringify(marks), LOG_KEY);
  log(message);
}

function done() {
  $done({});
}
