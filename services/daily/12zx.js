const { TaskError } = require("../../utils/taskCredentials");
const { createClient, amount, responseError, unconfirmed } = require("./checkinClient");
const { checkAndClaim } = require("./checkinUtils");
const {
  siteFetch,
  validateCredentials,
  requiresVerification,
  requireSuccess,
} = require("./newApiClient");

const name = "12ZX AI中转";
const origin = "https://api.12zx.net";
const path = "/api/user/checkin";
const timeZone = "Asia/Shanghai";

function client({
  credentials,
  signal,
  fetchImpl = siteFetch,
  day = new Date().toLocaleDateString("en-CA", { timeZone }),
}) {
  const { accessToken } = validateCredentials(credentials);
  const request = createClient({ origin, name, signal, fetchImpl });
  const headers = { Authorization: accessToken };

  return {
    // 12ZX 的全站签到直接返回当天日期和算力，不使用月度额度统计。
    async read() {
      const data = requireSuccess(await request(path, { headers }), name);
      if (data.enabled === false) return { status: "inactive", summary: "站点未开启签到" };
      if (data.enabled !== true || typeof data.today_checked_in !== "boolean")
        throw responseError(name);
      if (data.date !== day) throw unconfirmed(name);
      if (Array.isArray(data.records)) {
        const recorded = data.records.some((item) => item?.checkin_date === day);
        if (recorded !== data.today_checked_in) throw unconfirmed(name);
      }
      return {
        checked: data.today_checked_in,
        points: amount(data.reward_points),
        streak: amount(data.continuous_days),
      };
    },
    async claim() {
      let conflict = false;
      const reply = await request(path, {
        headers,
        method: "POST",
        accept(json, status) {
          conflict = status === 409;
          return conflict || ([400, 403, 422].includes(status) && json?.success === false);
        },
      });
      if (conflict) return { duplicate: true };
      if (reply.success !== true) {
        if (requiresVerification(reply))
          return { status: "manual", summary: "请在 12ZX 钱包完成验证并签到" };
        if (/已经?签到|今日已签|already[ _-]checked[ _-]in/i.test(reply.message))
          return { duplicate: true };
        requireSuccess(reply, name);
      }
      const points = amount(reply.data?.awarded_points);
      return { duplicate: points === 0, points };
    },
  };
}

module.exports = {
  id: "12zx",
  name,
  timeZone,
  site: {
    href: origin + "/topup",
    credentialHref: origin + "/settings?tab=tokens",
    credentialTitle: "访问凭证 · 创建令牌",
  },
  credentialFields: [
    { key: "accessToken", label: "个人访问令牌（完整 API 权限）", type: "password", required: true },
  ],
  validateCredentials,
  async verifyCredentials(options) {
    const state = await client(options).read();
    if (state.status === "inactive") throw new TaskError(state.summary, "DAILY_INACTIVE", 400);
  },
  async run(options) {
    const { read, claim } = client(options);
    return checkAndClaim(name, read, claim, (already, state, receipt) => {
      const points = already ? state.points : receipt.points ?? state.points;
      return [
        already ? "今日已签到" : "签到成功",
        points > 0 && `获得 ${points} 算力`,
        state.streak > 0 && `连续 ${state.streak} 天`,
      ].filter(Boolean).join("，");
    });
  },
};
