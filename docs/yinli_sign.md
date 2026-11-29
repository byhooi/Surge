# 印享星（印力）签到

## 模块说明

印享星 / 印力会员小程序（`appid=wxeee2a26f00bc7701`，宿主域 `crm.scpgroup.com.cn`）的签到接口：

```text
POST https://crm.scpgroup.com.cn/yinli-minapp/api/v1/signDay/sign?memberId=<memberId>
GET  https://crm.scpgroup.com.cn/yinli-minapp/api/v1/signDay/rules?memberId=<memberId>&phoneNumber=<phone>
```

会员身份完全靠请求头传（不是 Cookie，也不是 `Authorization`），关键字段：

| Header | 说明 |
| --- | --- |
| `token` | 登录令牌（JWT 形式） |
| `memberId` | 会员号 |
| `phoneNumber` | 手机号 |
| `appType` | 固定 `0` |
| `plazaCode` / `plazzaCode` | 商场代码，缺了会返回 `303 签到异常` |
| `orgCode`、`openId`、`version`、`sysType`、`vUnionCode`、`appid`、`title` | 小程序上下文，随抓包回放 |

## 抓包里那套加密与签名（本模块刻意绕开）

2026-11-29 的实机 HAR（242 条请求）里，所有**带 body** 的 POST 都长这样：

```json
{"data":"<AES/CBC 密文，base64>","iv":"<13 位毫秒时间戳>000"}
```

并附带三个 header：

```text
nonce     = 8 位 hex
timestamp = 13 位毫秒时间戳
sign      = 64 位 hex（SHA-256 长度）
```

实测结论：

- `iv` 就是 `timestamp` 拼 `"000"`（16 字节 ASCII），`data` 长度（`Content-Length: 99` → base64 64 字符 → 48 字节）说明是 3 个 AES 块的密文。
- **原样重放抓包里的这条签到请求 → `{"message":"非法请求","status":100001}`**，即使 nonce/timestamp/sign/密文全部一致。说明 `sign` 与时间/一次性 nonce 绑定，重放无效。
- 用 HAR 里 4 条带 `sign` 的请求（含 body 未脱敏的 `customs/template/subscript/list`）暴力枚举已知字段的组合与顺序（时间戳/nonce/token/appid/memberId/body/data/iv/path…，含 HMAC 变体，约 150 万种）**全部未命中**，说明 `sign` 的输入里含有只存在于小程序包内的常量（appSecret / AES key）。不拿到 `.wxapkg` 无法复现。

## 关键发现：空 body 会跳过签名校验

同一接口，**不发送请求体**时服务端不做那套签名校验，而是直接按 header 走业务逻辑：

```text
POST /yinli-minapp/api/v1/signDay/sign?memberId=...   （无 body、无 sign/nonce/timestamp）
→ 当天已签：{"message":"请勿重复签到","status":-2}
→ 当天未签：（服务端正常签到，返回 签到成功）
```

对照实验（2026-11-29 实机）：

| 请求 | 结果 |
| --- | --- |
| 带 body 但无 `sign` | `100001 非法请求` |
| 带抓包原样的 body + sign | `100001 非法请求`（重放被拒） |
| **完全不带 body** | `-2 请勿重复签到`（已走完业务逻辑） |
| 不带 body，缺 `appType` | `401 appType不能为空` |
| 不带 body，缺 `plazaCode` | `303 签到异常` |
| 不带 body，缺全部上下文 header（只留 token+memberId） | `100001 非法请求` |

所以模块只需要：**抓一次真实请求头 → 每天用同一套 header 发一个空 body 的 POST**。不需要小程序里的 AES key 与签名密钥，也就不会因为服务端换 key 而失效。

注意：`token` 非法时服务端同样返回 `100001 非法请求`，与「签名非法」的响应完全一致，无法从状态码区分，只能靠上下文（本模块只在空 body 请求上遇到即判 token 失效）。

## 商场选择：默认龙城万科里

不是每个印力商场都开签到活动：抓包里 `G002Z008C0010`（深圳龙城万科里）`status=Y`、`point=5`，而深圳印力中心 `status=N`、`point=null`。小程序**默认打开的是印力中心**，只有手动切到龙城万科里才有签到入口，所以抓包里的 `plazaCode` 往往是印力中心，不能直接拿来签到。

候选顺序（`candidatePlazas`）：

```text
BoxJS 商场覆盖  >  DEFAULT_PLAZA（G002Z008C0010 龙城万科里）  >  抓包商场  >  抓包里见过的其它商场
```

- 未填覆盖时，先用 `rules` 探龙城万科里：命中「`status=Y` 活动已开启」或「`isSign=Y` 已签到」就停，不再探后面的。
- 若龙城万科里活动关闭（`status=N`），才继续探抓包商场，最多探 3 个；全都不开活动时退回最后一个仍然提交（宁多签不漏签）。
- 商场名称（通知里显示）通过 `/api/v1/square/plazaInfo?plazaCode=<code>&appType=0` 查一次，结果缓存在 `state.plazaNames`，之后不再请求。注意 `appType=0` 是必填查询参数，缺失会返回 `304 小程序类型为空`。

## 签到是「按会员按天」，不是按商场

抓包里先后访问了两个商场（`G002Z008C0010`、`G001Z003C0002`，后者为深圳印力中心）：

- 在 `G002Z008C0010` 签到后，`G002Z008C0010` 的 `rules` 返回 `isSign=Y`；同时 `G001Z003C0002` 的 `rules` 仍是 `isSign=N`。
- 但对 `G001Z003C0002` 发空 body 签到请求，返回的也是 `请勿重复签到`。
- 会员积分从 128 变为 133（+5），与 `rules` 里的 `point=5` 一致。

即：**同一会员同一天只能签一次，积分只加一次**；`rules` 的 `isSign` 是按商场各自记录的展示位，`status` 是该商场签到活动是否开启（`Y`/`N`），与能否签到无关——这个字段只用来挑「签哪个商场」，不参与成败判定。

## 执行流程

| 步骤 | 请求 | 判定 | 结果 |
| --- | --- | --- | --- |
| 0. 令牌续期 | `GET /api/v1/login/wechat/user/authorizations?memberId=..&refreshFlag=1` | 忽略失败 | 与小程序启动时行为一致，仅用于续期 |
| 1. 选商场 | 依次 `GET /api/v1/signDay/rules`（每个候选商场一次） | `status=="Y"` 或 `isSign=="Y"` 即停 | 得到目标商场 |
| 1'. 商场名称 | `GET /api/v1/square/plazaInfo` | 首次才请求 | 写 `state.plazaNames` 缓存 |
| 2. 查状态 | 目标商场的 `rules` | `data.isSign == "Y"` | 通知「今日已签到」，**不提交** |
| 3. 取积分 | `GET /api/v1/member?phoneNumber=..` | 只取 `data.points` 作为差值基线 | 失败则不影响签到 |
| 4. 签到 | `POST /api/v1/signDay/sign`（**空 body**，header 带目标商场） | `status=200` / `-2` | 继续复查 |
| 5. 复查 | `GET /api/v1/signDay/rules` + `GET /api/v1/member` | `isSign == "Y"` | 通知「签到成功 ✅」，附积分与差值 |
| 5'. 复查 | 同上 | `isSign != "Y"` | 通知「签到未确认」，不谎报成功 |

**宁多签不漏签**：第 2 步凡是无法确认（接口异常、网络失败、字段缺失），一律继续提交；第 4 步服务端直接回 `请勿重复签到` 时视为已完成、不再复查，但通知写「今日已签到」而非「签到成功」。

## 安装与首次抓取

```text
https://raw.githubusercontent.com/byhooi/Surge/main/Module/yinli_sign.sgmodule
```

1. 在 Surge 中开启 MITM 并安装、信任证书，确认 `crm.scpgroup.com.cn` 被解密（模块已用 `%APPEND%` 追加）。
2. 在微信中打开「印享星」小程序任意页面。首页那批 `/api/v1/index`、`/api/v1/login/wechat/user/authorizations`、`/api/v1/member` 请求都带全量 header，会触发抓取。
3. 收到「已获取凭证」通知即完成，之后可关闭小程序，由定时任务签到。**不需要**为了抓包专门切到龙城万科里——默认就会签龙城万科里。
4. 默认每日 9:40（设备时区），可在模块参数「定时签到」中改 Cron。

抓取只保留白名单 header，`Cookie`、`sign`、`nonce`、`timestamp`、`Content-Length`、`Accept-Encoding`、`Host`、`Connection` 一律不落盘。

## BoxJS

| Key | 说明 |
| --- | --- |
| `byhooi_yinli_state` | 自动维护的 JSON：`token`、`memberId`、`phoneNumber`、`plazaCode`、`headers`、`lastResult`、`lastSignDate`。含凭证，请勿分享；清空为 `{}` 后重新打开小程序即可再次抓取。 |
| `byhooi_yinli_plaza_override` | 可选。签到用的 `plazaCode` 覆盖值，留空表示默认龙城万科里（`G002Z008C0010`）。填了就只签这个商场，不再探测候选。 |

## 结果判定

| 通知标题 | 含义 |
| --- | --- |
| 今日已签到 | 签到前查询确认今日已签（或服务端回「请勿重复签到」），未新增签到 |
| 签到成功 ✅ | 提交后复查 `isSign=Y`，附商场、积分与本次积分差值 |
| 签到未确认 | 已提交但复查未通过，需人工查看 |
| 签到失败 | token 失效（`100001`）、商场参数缺失（`303`）、HTTP 错误或网络失败 |
| 缺少凭证 | 未抓到 token/会员参数，按通知提示打开一次小程序 |

`token` 失效后无法自动续期（续期需要 `wx.login` 的 code，只能在微信里拿），重新打开小程序即可被捕获并覆盖。

## 本地验证

```bash
node --check Script/yinli_sign.js
node --test tests/yinli_sign.test.cjs
```

测试覆盖（20 项）：抓取写入与 header 白名单（丢弃 Cookie/sign/nonce/timestamp）、无 token 与缺少会员参数时不写库、凭证无变化不重复通知、换账号通知、缺少凭证不发请求、已签到不提交、未签到时空 body 提交并复查成功、`请勿重复签到` 视为已完成、状态查询失败仍提交、复查未签不谎报、`100001`/`303`/网络失败的区分、默认签龙城万科里、默认商场无活动时探测到抓包商场、商场名称只查一次后走缓存、商场覆盖生效、日志与通知不出现完整 token。

自动化测试不能替代实机验证。发布后请确认：

1. 打开小程序后是否收到「已获取凭证」；
2. 手动运行一次的通知结论是否符合当日实际状态（已签 → 「今日已签到」）；
3. **次日定时任务是否真正签上并加分**（抓包当天已签，空 body 提交只验证到「请勿重复签到」这一分支，首次真实加分的表现需次日确认）。

## 已知限制

- 依赖小程序把 token 与会员参数放在请求头（当前如此）。若改为 body 传参或强制全量签名，本模块即失效。
- `token` 有效期未知（小程序每次启动都调 `refreshFlag=1`，像是滑动续期）。失效时只会返回 `100001`，需重新打开小程序抓取。
- 默认商场 `G002Z008C0010`（龙城万科里）是硬编码常量。若哪天印力把签到活动挪到别的商场，改 `DEFAULT_PLAZA` 或用 BoxJS 覆盖项。
- 商场名称靠 `plazaInfo` 接口，某些商场可能没配名称，此时通知里退化为显示商场代码。
- 积分差值来自 `/api/v1/member` 前后对比，若签到奖励不是即时入账，通知里的「+N」可能为 0 或滞后。
