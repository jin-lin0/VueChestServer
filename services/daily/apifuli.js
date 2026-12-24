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

const name = "AI 福利站";
const origin = "https://apifuli.com";
const path = "/api/v1/redeem/checkin";
const timeZone = "Asia/Shanghai";

async function run({
  credentials,
  saveCredentials,
  signal,
  fetchImpl,
  day = new Date().toLocaleDateString("en-CA", { timeZone }),
}) {
  const request = createClient({ origin, name, signal, fetchImpl });
  const send = withSession({
    credentials,
    saveCredentials,
    name,
    request,
    async refresh(token) {
      const json = await request("/api/v1/auth/refresh", {
        body: { refresh_token: token },
      });
      if (json.code !== 0) throw authError(name);
      return {
        accessToken: json.data?.access_token,
        refreshToken: json.data?.refresh_token,
      };
    },
  });

  async function read() {
    const { code, data } = await send(
      `${path}?month=${day.slice(0, 7)}&page=1&page_size=1`,
    );
    if (
      code !== 0 ||
      typeof data?.enabled !== "boolean" ||
      typeof data.checked_in !== "boolean" ||
      data.date !== day
    )
      throw responseError(name);
    return data;
  }

  let state = await read();
  let already = state.checked_in;
  let reward;
  if (!already) {
    if (!state.enabled)
      return { status: "inactive", summary: "站点未开启签到" };
    const result = await send(path, {
      body: {},
      accept: (json, status) =>
        status === 409 && json?.reason === "CHECKIN_ALREADY_DONE",
    });
    already = result.reason === "CHECKIN_ALREADY_DONE";
    if (!already && result.code !== 0) throw responseError(name);
    if (!already) reward = amount(result.data?.reward);
    state = await read();
    if (!state.checked_in) throw unconfirmed(name);
  }

  const streak = amount(state.streak_day);
  return {
    status: already ? "already_done" : "success",
    summary: [
      already ? "今日已签到" : "签到成功",
      reward != null && `获得 ¥${reward} 额度`,
      streak > 0 && `连续 ${streak} 天`,
    ]
      .filter(Boolean)
      .join("，"),
  };
}

module.exports = {
  id: "apifuli",
  name,
  timeZone,
  credentialFields: sessionFields(
    "网页登录令牌（auth_token）",
    "刷新令牌（refresh_token）",
  ),
  validateCredentials: validateSession,
  run,
};
