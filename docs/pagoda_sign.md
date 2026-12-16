# 百果园签到

## 模块说明

百果园微信小程序（`appId=wx1f9ea355b47256dd`，接口域名 `dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn`）的每日签到接口：

```text
GET https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn/api/v1/wxmini/signIn/detail/{customerId}
GET https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn/api/v1/wxmini/signIn/customer/{customerId}
```

### 抓包确认事实（2026-12-16 HAR）

1. **无需加密体或动态签名**：虽然小程序首页的 `/exc/...` 接口带有 `accessToken`、`timeStamp`、`serverTimeStamp`、`timeDiff` 与加密 `data` 请求体，但签到查询（`signIn/detail`）和执行签到（`signIn/customer`）均为空体 `GET` 请求，请求头中**不带** `accessToken` 和时间戳参数。
2. **凭证共用**：同一次启动的 `/exc/wxapp/member/*`、`/exc/dskhd/*`、`/api/v1/customer/detail/information/*` 与 `/api/v1/wxmini/signIn/*` 全部携带同一个 64 位非 JWT 的 `userToken` 以及相同的 `x-memberId` / `x-userinfo` / `x-fruit-cityinfo` / `X-DEFINED-appinfo` 等上下文请求头。因此只要打开小程序首页即可抓全凭证，不必每次都点进签到页。
3. **签到返回结构**：
   - `GET /api/v1/wxmini/signIn/customer/{customerId}` 返回：
     ```json
     {
       "errorCode": 0,
       "success": true,
       "description": "success",
       "data": {
         "memberCoupon": null,
         "prizeBox": null,
         "prizeFruitCard": null,
         "prizeIntegral": "5"
       }
     }
     ```
   - `GET /api/v1/wxmini/signIn/detail/{customerId}` 返回：
     - `signInStatus`：签到后实测为 `1`
     - `continueDays`：连续签到天数
     - `amountIntegral`：当前累计积分
     - `ownTypeCount` / `allTypeCount`：果卡收集进度
     - `prizeIntegralDetails`：7 天奖励列表，含每日 `prizeIntegral`、`signInStatus` 与 `signInTimes`（如 `"2026-12-16 15:50"`）
4. **无法自动续期**：所有百果园接口响应头中均未下发新 `userToken` 或 `Set-Cookie`，且 `userToken` 不是 JWT、无法本地读取过期时间。失效时通知重新打开一次小程序即可自动接住新凭证。

### 推断与待实机验证项

- **未签状态值**：本次 HAR 是在点击签到后抓取的 `detail`（`signInStatus: 1`），未签到时 `data.signInStatus === 0` 系根据 `prizeIntegralDetails` 次日未签条目 `signInStatus: 0` 推断，需等次日首次自动签到实机确认。
- **异常/失效错误码**：本次抓包全部请求均为 `200` 且 `errorCode: 0`，`userToken` 失效或重复签到的服务端 `errorCode` 与报错文案尚未见过，脚本目前基于 HTTP `401/403` 与常见关键字做兜底识别。
- **门店签到**：`detail` 响应中有 `storeSignInStatus`（实测 `0`），本次未触发相关接口，不在本模块处理范围内。

## 执行流程

| 步骤 | 请求 | 判定 | 结果 |
| --- | --- | --- | --- |
| 0. 幂等 | 无 | `lastSignDate === 今日` 且 `lastCheck === true` | 直接跳过，不发请求不通知 |
| 1. 查状态 | `GET signIn/detail/{id}` | `errorCode === 0 && success === true` 且 `signInStatus > 0` | 通知「今日已签到」，不重复签到 |
| 2. 签到 | `GET signIn/customer/{id}` | `errorCode === 0 && success === true` | 再查一次 `detail` 补全连续天数与总积分，通知「签到成功 ✅」 |
| 3. 失败/失效 | 任一步 | HTTP 401/403 或文案命中失效关键词 | 通知「凭证已失效」（附快捷指令打开小程序） |

## 安装与使用

```text
https://raw.githubusercontent.com/byhooi/Surge/main/Module/pagoda_sign.sgmodule
```

1. 在 Surge 中开启 MITM 并信任证书，安装 `pagoda_sign.sgmodule`。
2. 在微信中打开一次「百果园」小程序任意页面（首页即可）。
3. 收到「已获取凭证」通知后即可关闭小程序，默认每日 9:20 与 21:20 自动执行（晚上一次用于白天重新抓包后的补签）。
