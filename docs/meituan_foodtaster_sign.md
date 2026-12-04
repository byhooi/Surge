# 美团外卖「吃货福利」签到

## 模块说明

微信小程序 **美团外卖吃货福利**（`appid=wxfdba1f3193621ebf`，埋点里叫 `com.sankuai.hoae.miniprogram.foodtaster`，请求里的 `utmSource=foodtaster`）的 7 天签到活动。接口宿主域 `offsiteact.meituan.com`：

```text
POST https://offsiteact.meituan.com/wmpact/xcx/activity/list?yodaReady=wx&csecappid=wxfdba1f3193621ebf&csecplatform=3&csecversionname=0.3.30&csecversion=1.4.0
POST https://offsiteact.meituan.com/wmpact/mission/check/in?<同上 query>
```

| 接口 | 作用 | 关键字段 |
| --- | --- | --- |
| `/wmpact/xcx/activity/list` | 首页数据。`queryModel` 决定查哪些：`["POINTS","INVITE","CHECK_IN","FREE_MEAL_HISTORY"]` 是整页，`["CHECK_IN"]` 只要签到卡 | `data.points.amount` 积分；`data.checkIn` 签到状态 |
| `/wmpact/mission/check/in` | 签到 | 请求 `{day, missionSecretId}`；响应 `{"ret":0,"msg":"成功","data":{"awardType":"POINTS","awardValue":100}}` |

`data.checkIn` 结构（2026-12-03 抓包）：

```json
{
  "missionSecretId": "100000020241016",
  "isReceiveMission": true,
  "days": 7,
  "daysCheckedIn": 1,
  "isTodayCheckedIn": true,
  "checkInList": [
    {"day":1,"status":true,"isCanCheckIn":false,"checkInDate":"2026-12-03","awardType":"POINTS","awardValue":100,"type":"DIRECT","currentCard":true},
    {"day":2,"status":false,"isCanCheckIn":false,"awardType":"POINTS","awardValue":100,"type":"DIRECT"},
    {"day":3,"status":false,"isCanCheckIn":false,"awardType":"POINTS","awardValue":150,"type":"DIRECT"},
    {"day":4,"status":false,"isCanCheckIn":false,"awardType":"POINTS","awardValue":150,"type":"DIRECT"},
    {"day":5,"status":false,"isCanCheckIn":false,"awardType":"POINTS","awardValue":200,"type":"DIRECT"},
    {"day":6,"status":false,"isCanCheckIn":false,"awardType":"POINTS","awardValue":200,"type":"DIRECT"},
    {"day":7,"status":false,"isCanCheckIn":false,"awardType":null,"type":"ORDER","orderRuleList":[{"ruleTimes":1,"awardType":"WALLET","awardValue":100}]}
  ]
}
```

第 1–6 天是 `DIRECT`（直接签到给积分），第 7 天是 `ORDER`（要下单才给，签到接口管不到）。**今天该签第几天**取 `checkInList` 里 `isCanCheckIn=true` 的 `day`；没有时退回 `currentCard=true && status!=true` 的 `day`。

## 为什么不能本地重算签名

同一批 9 个 `offsiteact` 请求，除 `token`/`openId`/`openIdCipher`/`csecuuid`/`csecuserid`/`deviceid` 外还带：

| 位置 | 字段 | 观察 |
| --- | --- | --- |
| Header | `mtgsig` | 1448 字节 JSON `{"a1":"1.2","a2":<毫秒时间戳>,"a3":<会话串>,"a4":<40 hex>,"a5":<base64 163B>,"a6":<988 字符>,"a7":"wxfdba1f3193621ebf","x0":3,"d1":<32 hex>}`。a3 为「13 位毫秒时间戳 + 固定前缀 + 会话串」，会话内恒定；a2/a4/a5/a6/d1 **9 个请求 9 个不同值**，a2 就是当次请求时间戳 |
| Body | `riskParams.appletsFingerprint` | 2730 字节，同一页面会话内所有请求完全相同（设备指纹） |
| Body | `riskParams.expoId` | 188 字节，同一会话内不变 |
| Body | `pagePvId` / `wxp` | 页面级常量，会话内不变 |

`mtgsig` 是美团风控（MTGuard / yoda）的签名，`a3` 是会话级串（同一页面会话内恒定），其余字段每请求重算。签名算法与密钥只存在于小程序包内，**不逆向 `.wxapkg` 就复现不了**，本模块不做这件事（也不该做）。

所以模块只能：**保存小程序自己发出的请求快照 → 原样重放**。快照里 `mtgsig` 的时效性、是否与 path/body 绑定，只能靠实机结果判断，见下。

## 签到策略

```text
signature：headers 原样带 mtgsig，body 带完整 riskParams
nosig    ：删掉 mtgsig 头，riskParams 只留 version + openId
```

默认 `auto`：先 `signature`，被拒再 `nosig`；哪个成功就把 `state.lastStrategy` 记下来，下次优先用它（BoxJS 里可以用 `signature` / `nosig` 强制只试一种）。

`ret===0` 视为成功；`msg` 命中「已签/重复/明天再来/已领取」视为今日已签；命中「未登录/登录失效/token 失效」视为凭证失效（直接收工，不再换策略）；命中「风控/频繁/校验/拒绝/异常」视为被拦，也不再换策略。

## 执行流程

### 打开小程序时（http-request + http-response）

| 步骤 | 触发 | 动作 |
| --- | --- | --- |
| 1 | `http-request` 命中 `/wmpact/xcx/activity/list` | 保存 `url` + 白名单 header + 完整 body 到 state；token 变化时推「已获取凭证」 |
| 2 | `http-response` 命中同一请求 | 解析 `data.checkIn`；今日已签 / 今天已成功 / 失败冷却 10 分钟内 → 直接放行 |
| 3 | 未签且有待签卡片 | 用刚保存的快照（**本次请求的 mtgsig，最新鲜**）发签到 |
| 4 | 成功 | 推「签到成功 ✅ 第 N 天 +X 积分」；state 记 `lastSignDate`，当天不再重复 |

不修改原响应，所以签到瞬间页面仍显示「立即签到」，切 tab 或重进福利页就变成已签。手动再点一次签到也只会收到服务端的「已签到」提示，不会重复加分。

### 定时（cron，默认 8:35）

```text
state 无快照                 → 通知「缺少凭证」
今日已签成功                 → 静默退出（0 请求）
快照超过 30 分钟             → 不发请求，通知「需要打开小程序签到」（0 请求）
探测 POST /wmpact/xcx/activity/list  queryModel ["CHECK_IN"]
  ├ 403 / 网关拒绝           → 秒停，不再试第二种策略，通知「需要打开小程序签到」
  ├ ret≠0                  → 按策略换一次
  ├ 凭证失效                → 通知「凭证已失效」
  ├ isTodayCheckedIn=true  → 记录，静默退出
  └ 有待签卡片              → 用同一策略发签到
```

探测用的是快照里**上次的** `mtgsig`，实测过期后网关直接 403（见「已知限制」）。30 分钟的 `SNAPSHOT_TTL_MS` 就是为此设的：旧快照不再发请求，只提醒你打开一次小程序。

## 日志与请求频率

打开一次福利页，小程序自己会并发十几到几十次 `activity/list`（切 tab、下拉刷新、页面轮询都会重拉）。模块只是被动接手这些请求，**不会主动刷新或轮询**，自己发出的只有签到（`check/in`）和定时探测（`activity/list`，`queryModel=["CHECK_IN"]`）两种，每天个位数。

为了避免日志刷屏，以下情况静默不记录：

| 情况 | 行为 |
| --- | --- |
| 快照变化但 token 未变 | 写库，不 log、不通知 |
| 连续响应的签到状态没变 | 不写库、不 log（只比 `isTodayCheckedIn`/`daysCheckedIn`/`canCheckInDay`/`missionSecretId`） |
| 响应里没有 `checkIn`（只查积分等） | 60 秒内最多 log 一行摘要，便于确认脚本在工作 |
| 今天已签成功 | 直接退出，0 请求、0 通知 |

真正会出现在日志/通知里的只有：首次或换号时的「已获取凭证」、签到状态发生变化、「打开小程序触发签到」、签到成功/失败/凭证失效。

小程序并发到达的多个响应带同一份签到状态，模块用 `state.signLockAt` 做 60 秒短锁，保证只发一次签到；失败后另有 10 分钟冷却，避免反复打接口。

## 递归与自身请求

脚本自己发出的请求也会过 MITM。`sendRequest` 每次先把 `{url, at}` 写进 `_inflight`，`http-request` / `http-response` 遇到 20 秒内同 URL 的请求就跳过，避免「响应触发签到 → 签到响应又触发签到」的循环。代价是 cron 探测后 20 秒内用户打开福利页，本次不更新快照、也不触发自动签到（无害）。

## 安装与首次抓取

```text
https://raw.githubusercontent.com/byhooi/Surge/main/Module/meituan_foodtaster_sign.sgmodule
```

1. Surge 开启 MITM 并安装、信任证书，确认 `offsiteact.meituan.com` 被解密（模块用 `%APPEND%` 追加）。
2. 微信里打开「美团外卖吃货福利」小程序，进福利页/福利中心（会请求 `activity/list`）。
3. 收到「已获取凭证」后即为抓取成功；同一次打开就会自动签到一次。
4. 之后每次打开福利页都会自动签到（不用点按钮）。打开时页面数据是签到前的，切一下 tab 或重进一次就能看到已签。

模块参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| 禁用定时 | `吃货福利签到` | 填 `#` 可停用 8:35 的定时任务，只保留「打开福利页自动签到」。既然打开就签，这个任务大部分时候只是提醒 |
| 定时签到 | `35 8 * * *` | Cron 表达式（设备时区） |
| 禁用抓取 | `吃货福利获取凭证` | 填 `#` 停用快照捕获与自动签到 |
| 禁用MITM | `hostname` | 填 `#` 停用 MITM 主机名 |

快照只保留 `openId`、`openIdCipher`、`csecuuid`、`csecuserid`、`deviceid`、`token`、`mt-c-token`、`mtgsig`、`content-type`、`referer`、`user-agent`、`accept-language`；`Host`、`Connection`、`Content-Length`、`Accept-Encoding` 由 Surge 重新生成。

## BoxJS

| Key | 说明 |
| --- | --- |
| `byhooi_mtfoodtaster_state` | 自动维护：`url`/`headers`/`body` 请求快照、`checkIn` 最近状态、`lastSignDate`/`lastSignOk`/`lastStrategy`/`lastResult`。含 token 与设备指纹，请勿分享；清空为 `{}` 可重新抓取。 |
| `byhooi_mtfoodtaster_strategy` | `auto`（默认）/ `signature` / `nosig`，见「签到策略」。 |
| `byhooi_mtfoodtaster_last_result` | **只读**，最近一次签到结论，例如：<br>`2026-12-04 08:35:12  签到成功`<br>`第 2 天 +100 积分，策略：去签名，来源：定时，连签 2/7` |

另有「手动执行吃货福利签到」按钮，等价于跑一次定时任务。

## 结果在哪里看

三个地方内容一致，按方便选：

1. **通知**。签到成功时正文直接写策略与来源：`第 2 天 +100 积分（去签名 · 定时）`。
2. **BoxJS** → 美团外卖吃货福利签到 → 「最近一次签到结果（只读）」。时间、结论、第几天、奖励、策略、来源都在，通知被划掉也能回看。
3. **Surge 日志**。搜 `签到成功` 或 `签到尝试`，日志里有每次尝试的策略与被拒原因（`ret`/`msg` 为服务端原话）。

## 结果判定

| 通知标题 | 含义 |
| --- | --- |
| 已获取凭证 | 首次抓到快照，或 token 变了（重新登录/换号）。不签到，只提示 |
| 签到成功 ✅ | `ret=0`，正文是「第 N 天 +X 积分（策略 · 来源）」，实际只会是「带签名」 |
| 缺少凭证 | 还没有快照就跑了定时任务，打开一次小程序即可 |
| 查询签到状态失败 | 两种策略都拿不到 `checkIn`，正文带最后一次的原始响应片段 |
| 凭证已失效 | 服务端回未登录/token 失效，重新打开一次小程序即可 |
| 被风控拦截 | 返回里带风控/校验类提示，已停止后续尝试 |
| 需要打开小程序签到 | 网关返回 `403`（openresty）。快照太旧、`mtgsig` 时间戳已过期，定时任务无法代签，需在微信里打开一次福利页 |
| 今天没有可签的卡片 | `checkInList` 里没有 `isCanCheckIn=true`（例如第 7 天要下单） |
| 签到失败 | 所有策略都被拒，正文是每种策略的 `ret`/`msg` |
| 今日已签到 | **不发**：定时探测到已签或今天已成功过时静默退出 |

## 已知限制（含 2026-12-04 实机结论）

抓包能确认的：接口地址、query、body 字段、`mtgsig` 每次不同、设备指纹会话内恒定、签到返回结构与奖励值、第 7 天是下单任务。

### 已实机验证

**1. `mtgsig` 不绑 path/body，只校验时间窗口（秒级）。**

| 时间 | 场景 | 结果 |
| --- | --- | --- |
| 12-04 08:44 | 打开福利页，用**本次** `activity/list` 请求的 `mtgsig` 发 `check/in` | 签到成功，第 2 天 +100 积分，策略「带签名」 |
| 12-04 08:35 | 定时任务用**20 小时前**的快照 | openresty 直接 `403 Forbidden`；去掉 `mtgsig` 也是 403 |

即：同一个签名换 path、换 body 都能用，但只能在生成后的那几秒内用。所以：

- 「打开福利页自动签到」是**主路径**，已验证可用，签到耗时约 300ms；
- 定时任务只能在「30 分钟内刚抓过快照」时尝试（`SNAPSHOT_TTL_MS`），否则 0 请求、只提醒——隔夜签名必然被网关拒；
- 想不打开小程序就签到，不可能（除非逆向小程序包里的签名算法，本模块不做）。

**2. 并发去重有效。** 同一次打开会并发多个 `activity/list`，实测只发出 1 个 `check/in`，其余被 60 秒短锁挡住。

### 还没验证的

1. **`token` 有效期**。它是 152 字符的密文，看不出过期时间；失效时会通知「凭证已失效」，重新打开小程序即可。
2. **积分是否即时到账**。签到响应只给 `awardType/awardValue`，模块不复查积分余额，避免多打一次请求。
3. **连续 7 天中断后的 `day`**。当前用 `isCanCheckIn` 取待签天数，断签后服务端怎么重置未观察过；如果某天提示「今天没有可签的卡片」但你确定没签，把日志发回来。

## 本地验证

```bash
node --check Script/meituan_foodtaster_sign.js
```

没有写单元测试：能测的只有 JSON 组装和 `checkInList` 解析，真正决定成败的是签名能否复用，只能实机跑。本地已用抓包里的真实请求/响应做过离线回放（签到前、已签、`ret≠0`、网关 403、凭证失效、无可签卡片、打开小程序自动签到、策略降级、并发锁、快照过期零请求），确认请求体和分支走向与抓包一致。

验收已完成（2026-12-04）：打开福利页 → 第 2 天 +100 积分（带签名）；定时任务隔夜快照 → 网关 403，已改为 0 请求提醒。
