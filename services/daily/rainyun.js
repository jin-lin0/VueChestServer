const { TaskError } = require("../../utils/taskCredentials");
const { secret, amount, authError, createClient, responseError } = require("./checkinClient");
const { checkAndClaim } = require("./checkinUtils");

const name = "雨云";
const origin = "https://api.v2.rainyun.com";
const path = "/user/reward/tasks";
const daily = "每日签到";
const manual = { status: "manual", summary: "请在雨云积分中心完成验证并签到" };
const readOnly = { status: "manual", summary: "密钥仅能查询，请在雨云积分中心签到" };

function validateCredentials(input) {
  const value = input?.apiKey;
  return {
    apiKey: secret(
      typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "",
      "雨云 API 密钥",
    ),
  };
}

function client({ credentials, signal, fetchImpl }) {
  const { apiKey } = validateCredentials(credentials);
  const headers = { Authorization: "Bearer " + apiKey };
  const request = createClient({ name, origin, signal, fetchImpl });
  async function api(body) {
    let denied = false;
    const json = await request(path, {
      headers,
      body,
      accept: (data, status) => {
        denied = status === 403 || status === 405;
        return (
          denied ||
          ([400, 409, 422].includes(status) && Number.isInteger(data?.code) && data.code !== 200)
        );
      },
    });
    if (json?.code === 30002 || /需要登录|未登录|密钥无效|密钥已过期/.test(json?.message))
      throw authError(name);
    if (denied || json.code !== 200) {
      if (body && /验证|人机|绑定|captcha/i.test(json?.message)) return manual;
      if (denied || /权限|scope|forbidden|不支持|permission/i.test(json?.message)) {
        if (body) return readOnly;
        throw new TaskError("请为雨云密钥开启积分任务读取权限", "DAILY_FORBIDDEN", 403);
      }
    }
    return json;
  }

  return {
    async read() {
      const json = await api();
      if (json.code !== 200 || !Array.isArray(json.data)) throw responseError(name);
      const task = json.data.find((item) => item?.Name === daily);
      if (!task) return { status: "inactive", summary: "雨云暂无每日签到" };
      if (![0, 1, 2, "0", "1", "2"].includes(task.Status)) throw responseError(name);
      if (Number(task.Status) === 0)
        return { status: "manual", summary: "请在雨云积分中心确认签到条件" };
      return { checked: Number(task.Status) === 2, points: amount(task.Points) };
    },
    async claim() {
      // 只选积分，绝不领取同一列表里的其他任务或消耗积分。
      const json = await api({ task_name: daily, reward: "point" });
      if (json === manual || json === readOnly) return json;
      if (json.code === 200) return { duplicate: false };
      if (json.code === 30011 || /已经?签到|已经?领取/.test(json.message))
        return { duplicate: true };
      throw responseError(name);
    },
  };
}

module.exports = {
  id: "rainyun",
  name,
  timeZone: "Asia/Shanghai",
  site: {
    href: "https://app.rainyun.com/account/reward/earn",
    credentialHref: "https://app.rainyun.com/account/settings/api-key",
    credentialTitle: "管理 API 密钥",
  },
  credentialFields: [{ key: "apiKey", label: "雨云 API 密钥", type: "password", required: true }],
  validateCredentials,
  async verifyCredentials(options) {
    const result = await client(options).read();
    if (result.status === "inactive") throw new TaskError(result.summary, "DAILY_INACTIVE", 400);
  },
  async run(options) {
    const { read, claim } = client(options);
    return checkAndClaim(name, read, claim, (already, state) => {
      if (already) return "今日已签到";
      return state.points ? "签到成功，获得 " + state.points + " 积分" : "签到成功";
    });
  },
};
