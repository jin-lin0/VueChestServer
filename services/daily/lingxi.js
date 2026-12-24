const {
  secret,
  amount,
  authError,
  responseError,
  unconfirmed,
  createClient,
} = require("./checkinClient");

const name = "WPS 灵犀";
const origin = "https://lingxi.wps.cn";
const path = "/api/public/v1/tasks";
const timeZone = "Asia/Shanghai";

function validateCredentials(input) {
  return { wps_sid: secret(input?.wps_sid, "wps_sid") };
}

async function run({
  credentials,
  signal,
  fetchImpl,
  day = new Date().toLocaleDateString("en-CA", { timeZone }),
}) {
  const { wps_sid } = validateCredentials(credentials);
  const request = createClient({ origin, name, signal, fetchImpl });
  async function api(path, body) {
    const json = await request(path, {
      headers: { Cookie: `wps_sid=${wps_sid}`, Referer: origin + "/" },
      body,
    });
    if (
      [
        "not_login",
        "not_logged_in",
        "invalid_session",
        "unauthorized",
      ].includes(json.result)
    )
      throw authError(name);
    if (json.result !== "ok" || !json.data) throw responseError(name);
    return json.data;
  }

  async function read() {
    const { tasks } = await api(path);
    if (!Array.isArray(tasks)) throw responseError(name);
    const task = tasks.find((item) => item?.task_key === "daily_check_in");
    if (!task) return null;
    const { today_day, check_in_days, consecutive_days } = task.extra || {};
    const today =
      Array.isArray(check_in_days) &&
      check_in_days.find(
        (item) => item && Number(item.day) === Number(today_day),
      );
    if (/^\d{4}-\d\d-\d\d$/.test(today?.date) && today.date !== day)
      throw responseError(name);
    // 外层任务可能显示 incomplete，当日格子才表示能否领取。
    const claimed =
      today?.status === "claimed" ||
      ["claimed", "done", "finished"].includes(task.status);
    if (!claimed && today?.status === "locked") return null;
    const available = today
      ? today.status === "available"
      : ["available", "claimable"].includes(task.status);
    if (!claimed && !available) throw responseError(name);
    return {
      claimed,
      streak: amount(consecutive_days),
      points: amount(today?.reward),
    };
  }

  const before = await read();
  if (!before) return { status: "inactive", summary: "暂无可领取的每日签到" };
  if (before.claimed) return { status: "already_done", summary: "今日已签到" };
  const result = await api(path + "/daily_check_in/claim", {});
  const after = await read();
  if (!after?.claimed) throw unconfirmed(name);
  const points = amount(result.reward_amount) ?? after.points;
  return {
    status: "success",
    summary: [
      "签到成功",
      points !== null && `获得 ${points} 积分`,
      after.streak > 0 && `连续 ${after.streak} 天`,
    ]
      .filter(Boolean)
      .join("，"),
  };
}

module.exports = {
  id: "wps-lingxi",
  name,
  timeZone,
  credentialFields: [
    {
      key: "wps_sid",
      label: "登录 Cookie（wps_sid）",
      type: "password",
      required: true,
    },
  ],
  validateCredentials,
  run,
};
