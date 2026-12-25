const { TaskError } = require("../../utils/taskCredentials");
const { validateSession, responseError, unconfirmed, amount } = require("./checkinClient");
const { gateway, name } = require("./minimaxClient");
const { refresh } = require("./minimaxLogin");

function validateCredentials(input) {
  const session = validateSession(input);
  if (
    !session.refreshToken ||
    !Number.isSafeInteger(input.expiresAt) ||
    typeof input.userId !== "string" ||
    !input.userId.trim() ||
    input.userId.length > 128
  )
    throw new TaskError("请重新授权 MiniMax Code", "INVALID_DAILY_CREDENTIALS", 400);
  return { ...session, userId: input.userId.trim(), expiresAt: input.expiresAt };
}

function today(panel) {
  if (!Array.isArray(panel?.days)) throw responseError(name);
  const matches = panel.days.filter((item) => item?.is_today === true);
  const day = matches[0];
  if (
    matches.length > 1 ||
    (day &&
      (![1, 2, 3, 4].includes(day.status) ||
        !Number.isInteger(day.day_no) ||
        day.day_no < 1 ||
        day.day_no > 7))
  )
    throw responseError(name);
  return day;
}

async function run({ credentials, saveCredentials, signal, fetchImpl }) {
  const options = { signal, fetchImpl };
  const api = gateway(options);
  const { userId, expiresAt, refreshToken, accessToken } = validateCredentials(credentials);
  let token = accessToken;
  async function renew() {
    const next = await refresh(options, refreshToken);
    // 刷新令牌立即轮换。先持久化，再查询身份，避免后续短暂网络错误丢失登录。
    await saveCredentials({ ...next, userId });
    token = next.accessToken;
  }
  async function read() {
    if ((await api.identity(token)) !== userId)
      throw new TaskError("MiniMax 授权账号不一致，请重新登录", "DAILY_IDENTITY_CHANGED");
    return today(await api.status(token, userId));
  }
  let current;
  if (expiresAt <= Date.now() + 60000) {
    await renew();
    current = await read();
  } else {
    try {
      current = await read();
    } catch (error) {
      if (error.code !== "DAILY_AUTH") throw error;
      await renew();
      current = await read();
    }
  }
  const done = { status: "already_done", summary: "今日已签到" };
  if (current?.status === 3) return done;
  if (current?.status !== 2) return { status: "inactive", summary: "今日暂无可领取积分" };

  const claim = await api.claim(token, userId);
  if (![1, 2].includes(claim.claim_result) || claim.day_no !== current.day_no)
    throw responseError(name);
  const after = today(claim.panel ?? (await api.status(token, userId)));
  if (after?.status !== 3 || after.day_no !== current.day_no) throw unconfirmed(name);
  if (claim.claim_result === 2) return done;
  const points = amount(claim.points) ?? amount(after.points);
  return {
    status: "success",
    summary: points === null ? "签到成功" : `签到成功，获得 ${points} 积分`,
  };
}

module.exports = { id: "minimax", name, timeZone: "Asia/Shanghai", validateCredentials, run };
