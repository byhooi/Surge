# AnyRouter 签到

## 模块说明

[AnyRouter](https://anyrouter.top) 是 New-API 系的中转站，签到接口 `POST /api/user/sign_in` 只认浏览器登录态的 `session` cookie，另外还要求两个自定义头：

```text
Cookie：带上登录后浏览器里的 session
New-API-User: <用户 ID>
User-Agent: <抓包时的原始 UA>
```

其中 `User-Agent` 会参与服务端校验，换成别的 UA 会被判登录态异常，所以必须把抓包时的原始 UA 一起存下来。

本模块参考上游 [zxc-1/Scripts 的 AnyRouter 自动签到](https://github.com/zxc-1/Scripts/blob/main/Surge/anyrouter.surge.js) 重写，脚本为 `Script/anyrouter_sign.js`，思路一致（抓 `/api/user/self` → 校验 → 保存 → 定时签到），差异见「与上游实现的差异」。

## 使用步骤

1. 安装 `Module/anyrouter_sign.sgmodule`，确认 Surge 已启用 MITM 并在设备上信任了证书。
2. 用浏览器登录 `anyrouter.top`，打开「个人设置」或刷新控制台页面。
3. 脚本拦截 `GET /api/user/self` 的响应，校验通过后通知「凭证获取成功」，并把账号写入 BoxJS「AnyRouter 签到 → 账号凭证」。
4. 之后每天 9:30 自动签到；多账号就在不同账号下重复第 2 步（最多 10 个）。

## 凭证校验规则

只有同时满足以下条件才保存，避免把错误页面或他人响应写进存储：

| 条件 | 说明 |
| --- | --- |
| URL 命中 `^https://anyrouter.top/api/user/self(\?.*)?$` 且方法为 GET | 与模块 `pattern` 一致 |
| HTTP 状态 200 且响应是 JSON | 非 JSON（如风控 HTML）直接放行 |
| `success === true` | New-API 统一结构 |
| `data.id` 为正安全整数 | 用户 ID |
| 请求头 `New-API-User` 唯一且等于 `data.id` | 防止串号 |
| 请求头 `User-Agent` 唯一且非空 | 参与服务端校验 |
| Cookie 里恰好一个 `session` | 多值视为异常 |

响应头 `Set-Cookie` 里的新 `session` 优先于请求里的旧值，避免保存已被服务端轮换掉的会话。

## 动态验证

AnyRouter 前置了阿里云 WAF，异常流量会返回一段混淆 JS，要求算出 `acw_sc__v2` cookie 后重试：

```text
arg1      = 页面里的 40 位十六进制串
shuffled  = arg1 按固定置换表（40 项）重排
cookie    = 每 2 位十六进制与固定掩码 XOR 后拼回，共 40 位
```

脚本只复现这套「置换 + XOR」变换，**不执行服务端下发的 JS**；置换表或掩码一变，`solveChallenge` 会直接报「动态验证格式已变化，请更新脚本」，不会盲发请求。每个接口最多重试 3 次。

## 与上游实现的差异

- 通知里补上用户 ID（上游 `signAccount` 返回值缺 `id`，多账号时通知显示 `账号 undefined`）。
- `TOTAL_BUDGET_MS` 内部预算：超出后剩余账号标记为「跳过」并提示手动重跑，不会静默丢弃。
- 额度单位（`/api/status` 的 `quota_per_unit`）失败后允许下一个账号重试；上游用 `||=` 会缓存 rejected promise，一个账号失败会拖累全部账号。
- 凭证遮蔽（`redact`）在每次通知前重新计算，轮换后的新 session 同样会被隐藏。
- 401 分支可达：`parseResponse` 先判状态码再判 JSON，登录失效会明确提示重新抓取。
- 支持 `#!arguments`（定时表达式 / 禁用抓取 / 禁用 MITM），与仓库其它签到模块一致。

## 额度展示

签到成功后查 `GET /api/user/self` 的 `quota`（剩余）与 `used_quota`（已用），单位取 `GET /api/status` 的 `quota_per_unit`，换算成美元展示：

```text
剩余额度: $x.xx｜已用: $y.yy｜总额度: $z.zz
```

多账号会追加合计行。额度查询失败只影响额度文案，不会把签到判成失败。

## 配置项

BoxJS「AnyRouter 签到」：

- **账号凭证**（`byhooi_anyrouter_accounts`）：自动维护的 JSON，`{version:1, accounts:[{id, session, userAgent}]}`。含凭证，勿分享；清空为 `{}` 可移除全部账号，之后重新登录抓取。

模块参数：

- **定时签到**：默认 `30 9 * * *`。
- **禁用抓取**：填 `#` 可停用 http-response 抓取（不影响定时签到）。
- **禁用MITM**：填 `#` 可停用 `anyrouter.top` 的 MITM。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 通知「没有已保存账号」 | 还没抓取，或清空了凭证；重新登录打开「个人设置」 |
| 通知「账号存储格式无效」 | BoxJS 里的 JSON 被改坏，清空为 `{}` 后重新抓取 |
| 通知「最多支持 10 个账号」 | 先删掉停用账号再抓新的 |
| 签到失败 HTTP 401 | session 失效，重新登录抓取 |
| 「动态验证格式异常」 | WAF 换了算法，需要更新脚本 |
| 「网络请求失败…结果未确认」 | 网络层错误，签到结果未知，稍后手动重跑 |

## 测试

```bash
node --test tests/anyrouter_sign.test.cjs
```

覆盖：凭证校验（串号 / 非 200 / 非 JSON / 缺头 / 非目标 URL）、会话轮换与覆盖、10 账号上限、动态验证解算与重试上限、格式变化报错、额度换算与合计、失败分类、凭证遮蔽、存储损坏提示。
