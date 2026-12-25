const {
  amount,
  createClient,
  panelSession,
  responseError,
  sessionFields,
  unconfirmed,
  validateSession,
} = require("./checkinClient");

const name = "星驰 API";
const origin = "https://api.xingchiapi.com";
const path = "/api/v1/user/checkin";

function valid(reply) {
  return reply?.success !== false && [0, "0", "SUCCESS", undefined].includes(reply?.code);
}

async function run({ credentials, saveCredentials, signal, fetchImpl }) {
  const request = createClient({ origin, name, signal, fetchImpl });
  const send = panelSession({ credentials, saveCredentials, name, request });

  async function read() {
    const reply = await send(path);
    const data = reply.data ?? reply;
    if (
      !valid(reply) ||
      typeof data.enabled !== "boolean" ||
      typeof data.claimed_today !== "boolean"
    )
      throw responseError(name);
    return data;
  }

  const before = await read();
  const done = { status: "already_done", summary: "今日已签到" };
  if (before.claimed_today) return done;
  if (!before.enabled) return { status: "inactive", summary: "站点未开启签到" };

  const duplicate = (json) => [json?.code, json?.reason].includes("CHECKIN_ALREADY_CLAIMED");
  let conflict = false;
  const result = await send(path, {
    body: {},
    accept(json, status) {
      conflict = status === 409 || duplicate(json);
      return conflict;
    },
  });
  if (!conflict && !valid(result)) throw responseError(name);
  const after = await read();
  if (!after.claimed_today) throw unconfirmed(name);
  if (conflict) return done;
  const data = result.data ?? result;
  const reward = amount(data.amount) ?? amount(data.status?.amount) ?? amount(after.amount);
  return {
    status: "success",
    summary: reward === null ? "签到成功" : `签到成功，获得 ${reward} 额度`,
  };
}

module.exports = {
  id: "xingchi",
  name,
  timeZone: "Asia/Shanghai",
  credentialFields: sessionFields("网页登录令牌（auth_token）", "刷新令牌（refresh_token）"),
  validateCredentials: validateSession,
  run,
};
