const { randomUUID } = require("node:crypto");
const {
  amount,
  authError,
  responseError,
  unconfirmed,
  createClient,
  sessionFields,
  validateSession,
  withSession,
} = require("./checkinClient");

const name = "有道 LobsterAI";
const origin = "https://lobsterai-server.youdao.com";
const path = "/api/client-activities";
const inactive = { status: "inactive", summary: "暂无可领取的签到活动" };

async function run({ credentials, saveCredentials, signal, fetchImpl }) {
  const request = createClient({ origin, name, signal, fetchImpl });
  const query = new URLSearchParams({
    placement: "desktop_sidebar",
    clientVersion: "2026.12.17",
    containerApiVersion: "2",
    platform: process.platform,
  });
  const slot = await request(`${path}/slot?${query}`);
  if (slot.code !== 0 || !slot.data?.slotState) throw responseError(name);
  if (slot.data.slotState !== "available") return inactive;
  const activity = slot.data.activity;
  if (
    typeof activity?.activityCode !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(activity.activityCode) ||
    !Number.isSafeInteger(activity.configRevision)
  )
    throw responseError(name);
  const base = path + "/" + activity.activityCode;
  const send = withSession({
    credentials,
    saveCredentials,
    name,
    async request(url, options) {
      const res = await request(url, {
        ...options,
        accept: (json) =>
          [40100, 51100, 51101, 51102, 51104].includes(json?.code),
      });
      if (
        [40100, 51102].includes(res.code) ||
        res.data?.authenticated === false
      )
        throw authError(name);
      return res;
    },
    async refresh(refreshToken) {
      const res = await request("/api/auth/refresh", {
        body: { refreshToken },
      });
      if (res.code !== 0) throw authError(name);
      return res.data;
    },
  });

  async function read(revision) {
    const { code, data } = await send(
      `${base}/context?configRevision=${revision}`,
    );
    if ([51100, 51101].includes(code)) return null;
    if (code !== 0 || !data?.lifecycleState) throw responseError(name);
    if (data.lifecycleState !== "active" && !data.state?.claimedToday)
      return null;
    if (
      data.authenticated !== true ||
      typeof data.state?.claimedToday !== "boolean"
    )
      throw responseError(name);
    return data;
  }

  const context = await read(activity.configRevision);
  if (!context) return inactive;
  if (context.state.claimedToday)
    return { status: "already_done", summary: "今日已签到" };
  if (
    context.state.completed ||
    !Array.isArray(context.actions) ||
    !context.actions.includes("check_in")
  )
    return inactive;
  const configRevision = context.configRevision ?? activity.configRevision;
  if (!Number.isSafeInteger(configRevision)) throw responseError(name);
  const { code, data } = await send(base + "/actions/check_in", {
    body: { configRevision, idempotencyKey: randomUUID(), payload: {} },
  });
  if ([51100, 51101].includes(code)) return inactive;
  if (code !== 0 && code !== 51104) throw responseError(name);
  const after = await read(configRevision);
  if (!after?.state.claimedToday) throw unconfirmed(name);
  if (code === 51104 || data?.replayed === true)
    return { status: "already_done", summary: "今日已签到" };
  const credits = amount(data?.result?.creditsGranted);
  return {
    status: "success",
    summary: credits === null ? "签到成功" : `签到成功，获得 ${credits} 积分`,
  };
}

module.exports = {
  id: "lobsterai",
  name,
  timeZone: "Asia/Shanghai",
  credentialFields: sessionFields(
    "登录令牌（accessToken）",
    "刷新令牌（refreshToken）",
  ),
  validateCredentials: validateSession,
  run,
};
