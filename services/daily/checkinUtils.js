const { TaskError } = require("../../utils/taskCredentials");
const { secret, unconfirmed } = require("./checkinClient");

// 仅保留该站点签到需要的字段。Cookie 值可能含有 "="，不能直接 split("=")。
function loginCookie(input, keys, required) {
  const raw = typeof input === "string" ? input.trim().replace(/^Cookie:\s*/i, "") : "";
  const values = new Map();
  if (/[\r\n]/.test(raw) || raw.length > 32768)
    throw new TaskError("登录 Cookie 格式错误", "INVALID_DAILY_CREDENTIALS", 400);
  for (const entry of raw.split(";")) {
    const index = entry.indexOf("=");
    const key = entry.slice(0, index).trim();
    if (index <= 0 || !keys.includes(key)) continue;
    const value = entry.slice(index + 1).trim();
    if (value) values.set(key, secret(value, key));
  }
  if (!required.some((key) => values.has(key)))
    throw new TaskError("Cookie 缺少 " + required.join(" 或 "), "INVALID_DAILY_CREDENTIALS", 400);
  return [...values].map(([key, value]) => key + "=" + value).join("; ");
}

// 超时不重发领取请求。只有复查确认已签才能写入完成时间。
async function checkAndClaim(name, read, claim, summary) {
  const before = await read();
  if (before.status) return before;
  if (before.checked) return { status: "already_done", summary: summary(true, before) };
  let result;
  try {
    result = await claim();
  } catch (error) {
    if (error.code !== "DAILY_NETWORK") throw error;
  }
  if (result?.status === "manual") return result;
  const after = await read();
  if (!after.checked) throw unconfirmed(name);
  const already = !result || result.duplicate;
  return {
    status: already ? "already_done" : "success",
    summary: summary(!!already, after, result),
  };
}

module.exports = { loginCookie, checkAndClaim };
