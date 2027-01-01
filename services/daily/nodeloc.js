const { randomUUID } = require("node:crypto");
const { createClient, secret, amount, responseError, unconfirmed } = require("./checkinClient");
const { checkAndClaim } = require("./checkinUtils");
const { dayKey } = require("./schedule");

const name = "NodeLoc";
const origin = "https://www.nodeloc.com";
const path = "/api/v1/checkin";
const timeZone = "Asia/Shanghai";
const verification = new Set(["captcha_required", "captcha_invalid", "reauth_required"]);

function validateCredentials(input) {
  const value = typeof input?.nl_session === "string" ? input.nl_session.trim() : "";
  return { nl_session: secret(value.replace(/^nl_session=/, ""), "nl_session") };
}

function client({ credentials, signal, fetchImpl, day = dayKey(Date.now(), timeZone) }) {
  const { nl_session } = validateCredentials(credentials);
  const headers = { Cookie: "nl_session=" + nl_session };
  const request = createClient({ origin, name, signal, fetchImpl });

  // 社区 API 的每日签到与能量星球的支付应用独立。
  // https://docs.nodeloc.com/api-reference/v1/routes/participation
  async function read() {
    const state = await request(path, { headers });
    if (state.error || typeof state.checked_in_today !== "boolean") throw responseError(name);
    return {
      checked: state.checked_in_today,
      points: amount(state.today_points),
      streak: amount(state.streak),
    };
  }

  async function claim() {
    const result = await request(path, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": randomUUID() },
      accept: (json, status) =>
        [400, 403, 409, 422].includes(status) &&
        (json?.error?.code === "already_checked_in" || verification.has(json?.error?.code)),
    });
    if (verification.has(result.error?.code))
      return { status: "manual", summary: "请在 NodeLoc 完成验证并签到" };
    if (result.error?.code === "already_checked_in") return { duplicate: true };
    if (result.error) throw responseError(name);
    if (result.day && result.day !== day) throw unconfirmed(name);
    return { points: amount(result.points) };
  }

  return { read, claim };
}

module.exports = {
  id: "nodeloc",
  name,
  timeZone,
  site: { href: origin + "/points", credentialTitle: "打开 NodeLoc" },
  credentialFields: [
    { key: "nl_session", label: "登录 Cookie（nl_session）", type: "password", required: true },
  ],
  validateCredentials,
  async verifyCredentials(options) {
    await client(options).read();
  },
  async run(options) {
    const { read, claim } = client(options);
    return checkAndClaim(name, read, claim, (already, state, receipt) => {
      const points = state.points ?? receipt?.points;
      return [
        already ? "今日已签到" : "签到成功",
        points > 0 && `获得 ${points} 能量`,
        state.streak > 0 && `连续 ${state.streak} 天`,
      ].filter(Boolean).join("，");
    });
  },
};
