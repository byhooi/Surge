const assert = require("node:assert/strict");
const { test } = require("node:test");

const {
  extractCustomerId,
  pickContextHeaders,
  buildHeaders,
  isBizSuccess,
  isAuthError,
  isAlreadySignedDetail,
  describeStatus,
  formatSignRewards,
  formatSignSuccess,
} = require("../Script/pagoda_sign.js");

test("extractCustomerId 优先取 x-memberId，其次 x-userinfo 与 URL", () => {
  assert.equal(
    extractCustomerId("https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn/exc/wxapp/member/v3/getMemberInfo", {
      "x-memberId": "1000001",
      "x-userinfo": '{"x-customerId":"999999"}',
    }),
    "1000001"
  );
  assert.equal(
    extractCustomerId("https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn/exc/wxapp/member/v3/getMemberInfo", {
      "x-userinfo": '{"x-customerId":"246810"}',
    }),
    "246810"
  );
  assert.equal(
    extractCustomerId("https://dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn/api/v1/wxmini/signIn/detail/778899", {}),
    "778899"
  );
});

test("pickContextHeaders 剔除 accessToken 与时间戳，保留并透传签到上下文头", () => {
  const picked = pickContextHeaders(
    {
      Host: "dskhd-middle-server-api.dskhd.tencent-prod.pagoda.com.cn",
      accessToken: "ephemeral-access",
      timeStamp: "1797407445314",
      serverTimeStamp: "1797407445314",
      timeDiff: "-23",
      userToken: "secret-user-token",
      "x-storeCode": "0100",
      "x-cityCode": "440300",
      appVersion: "5.7.1",
    },
    "1000001"
  );

  assert.equal(picked.accessToken, undefined);
  assert.equal(picked.timeStamp, undefined);
  assert.equal(picked.userToken, undefined);
  assert.equal(picked["x-storeCode"], "0100");
  assert.equal(picked["x-memberId"], "1000001");

  const built = buildHeaders({ token: "tok-123", customerId: "1000001", headers: picked });
  assert.equal(built.userToken, "tok-123");
  assert.equal(built["x-storeCode"], "0100");
});

test("isAlreadySignedDetail 与 describeStatus 正确识别已签/未签状态", () => {
  const signedData = {
    signInStatus: 1,
    continueDays: 3,
    amountIntegral: 25,
    prizeIntegralDetails: [
      { prizeIntegral: 5, signInStatus: 1, signInTimes: "2026-12-16 15:50" },
      { prizeIntegral: 6, signInStatus: 0, signInTimes: "2026-12-17 15:50" },
    ],
  };
  assert.equal(isAlreadySignedDetail(signedData, "2026-12-16"), true);
  assert.equal(describeStatus(signedData, "2026-12-16"), "今日已签到，今日 +5 积分，连续 3 天，累计 25 积分");

  const unsignedData = {
    signInStatus: 0,
    prizeIntegralDetails: [{ prizeIntegral: 6, signInStatus: 0, signInTimes: "2026-12-17 15:50" }],
  };
  assert.equal(isAlreadySignedDetail(unsignedData, "2026-12-17"), false);
});

test("isBizSuccess 与 isAuthError 严格区分成功与凭证失效", () => {
  assert.equal(isBizSuccess({ status: 200, json: { errorCode: 0, success: true } }), true);
  assert.equal(isBizSuccess({ status: 200, json: { errorCode: 1001, success: false } }), false);
  assert.equal(isAuthError({ status: 401, json: null, text: "" }), true);
  assert.equal(
    isAuthError({ status: 200, json: { errorCode: 401, success: false, description: "userToken已过期" } }),
    true
  );
  assert.equal(
    isAuthError({ status: 200, json: { errorCode: 0, success: true, description: "success" } }),
    false
  );
});

test("formatSignRewards 与 formatSignSuccess 正确拼接奖励与复查信息", () => {
  const reward = formatSignRewards({
    prizeIntegral: "5",
    prizeFruitCard: { fruitCardName: "冬至" },
    prizeBox: null,
    memberCoupon: null,
  });
  assert.equal(reward, "签到获得 +5 积分 + 果卡「冬至」");

  const msg = formatSignSuccess(reward, { continueDays: 1, amountIntegral: 15, ownTypeCount: 2, allTypeCount: 48 }, null);
  assert.equal(msg, "签到获得 +5 积分 + 果卡「冬至」\n连续 1 天，累计 15 积分，果卡 2/48");
});
