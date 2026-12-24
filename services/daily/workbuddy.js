const { TaskError } = require("../../utils/taskCredentials");
const {
  BASE,
  ok,
  createClient,
  validateCredentials,
} = require("./workbuddyClient");

const STATUS = `${BASE}/v2/billing/meter/checkin-activity-status`;
const CLAIM = `${BASE}/v2/billing/meter/daily-checkin`;

async function run(context) {
  const client = createClient(context);
  const { request, refresh } = client;

  async function status() {
    let result = await request(STATUS);
    if (result.response.status === 401 && !client.refreshed) {
      await refresh();
      result = await request(STATUS);
    }
    const { response, payload } = result;
    // 续期后仍是 401：令牌和刷新令牌都已失效，只能重新登录。
    if (response.status === 401) {
      throw new TaskError(
        "WorkBuddy 登录已失效，请重新录入凭据",
        "WORKBUDDY_AUTH_EXPIRED",
      );
    }
    if (!response.ok || !ok(payload.code)) {
      throw new TaskError(
        "WorkBuddy 签到状态查询失败，请确认账号权限和登录状态",
        "WORKBUDDY_STATUS_FAILED",
      );
    }
    const data = payload.data;
    if (!data || typeof data.active !== "boolean") {
      throw new TaskError(
        "WorkBuddy 签到状态字段不完整",
        "WORKBUDDY_INVALID_STATE",
      );
    }
    return data;
  }

  let state = await status();
  if (!state.active)
    return { status: "inactive", summary: "签到活动未开放，本次跳过" };
  if ([true, 1].includes(state.today_checked_in)) {
    return { status: "already_done", summary: "上游确认今日已经签到" };
  }
  if (![false, 0].includes(state.today_checked_in)) {
    throw new TaskError("无法确认今日是否已签到", "WORKBUDDY_INVALID_STATE");
  }
  const claim = await request(CLAIM);
  if (claim.response.status === 401 && !client.refreshed) {
    await refresh();
    state = await status();
    if (!state.active)
      return { status: "inactive", summary: "签到活动未开放，本次跳过" };
    if (![true, 1, false, 0].includes(state.today_checked_in)) {
      throw new TaskError("无法确认今日是否已签到", "WORKBUDDY_INVALID_STATE");
    }
    if ([false, 0].includes(state.today_checked_in)) await request(CLAIM);
  }
  state = await status();
  if (![true, 1].includes(state.today_checked_in)) {
    throw new TaskError(
      "WorkBuddy 尚未确认签到成功，可稍后手动重试",
      "WORKBUDDY_UNCONFIRMED",
    );
  }
  return { status: "success", summary: "上游回读确认今日签到成功" };
}

module.exports = {
  id: "workbuddy-cn",
  name: "WorkBuddy 国内版",
  description: "每日签到领积分，令牌过期时自动续期并加密写回",
  timeZone: "Asia/Shanghai",
  credentialFields: [
    {
      key: "accessToken",
      label: "Access Token",
      type: "password",
      required: true,
      placeholder: "eyJ...",
      help: "WorkBuddy 国内版访问令牌",
    },
    {
      key: "refreshToken",
      label: "Refresh Token",
      type: "password",
      required: true,
      placeholder: "eyJ...",
      help: "用于自动续期，请与 Access Token 成对提供",
    },
  ],
  validateCredentials,
  run,
};
