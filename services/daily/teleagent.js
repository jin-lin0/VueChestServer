const { randomUUID } = require("node:crypto");
const {
  secret,
  amount,
  authError,
  responseError,
  unconfirmed,
  createClient,
} = require("./checkinClient");

const name = "天翼 AI";
const origin = "https://agent.teleai.com.cn";
const store = "/user/portal/companyStore";
const web = "/meter/super-agent" + store;

function validateCredentials(input) {
  return { operationToken: secret(input?.operationToken, "operationToken") };
}

// 只认登录日奖的两个已知入口，绝不把账号凭据发往活动返回的任意跳转链接。
function dailyPath(value) {
  if (typeof value !== "string" || !value) return null;
  if (!URL.canParse(value, origin)) return null;
  const url = new URL(value, origin);
  if (url.origin !== origin || url.username || url.password || url.hash)
    return null;
  const path = url.pathname.replace(
    /^\/(superCowork\/sapi|meter\/super-agent)\//,
    "/",
  );
  if (path === store + "/checkTask" && url.search === "?type=daily_login")
    return web + "/checkTask?type=daily_login";
  if (path === store + "/claimDaily" && url.search === "?task=daily_login")
    return web + "/claimDaily?task=daily_login";
  return null;
}

async function run({ credentials, signal, fetchImpl }) {
  const { operationToken } = validateCredentials(credentials);
  const request = createClient({ origin, name, signal, fetchImpl });
  async function get(path) {
    const json = await request(path, {
      headers: {
        "X-Token": operationToken,
        Cookie: `operationToken=${operationToken}`,
        Origin: origin,
        Referer: origin + "/teleagent",
        "X-OS-Type": "web",
        "X-Channel-Id": "web",
        "X-Runtime-Env": "prod",
        "X-Timestamp": String(Math.floor(Date.now() / 1000)),
        "X-Nonce": randomUUID(),
      },
    });
    const code = json.code ?? json.status;
    if ([401, "401"].includes(code)) throw authError(name);
    if (
      json.success === false ||
      (json.success !== true && ![0, 200, "0", "200"].includes(code))
    )
      throw responseError(name);
    return json.data;
  }

  async function read(activityId) {
    const data = await get(web + "/v3/checkDayTask?theme=light");
    const activities = data?.activity_data ?? data?.activityData ?? data;
    if (!Array.isArray(activities)) throw responseError(name);
    const visible = activities.filter(
      (item) =>
        item &&
        item.visible !== false &&
        item.action_type !== "web" &&
        (activityId == null || item.activity_id === activityId),
    );
    const item =
      visible.find((entry) => dailyPath(entry.jump_url)) ||
      visible.find((entry) =>
        /每日签到|每日领取|每日登录|每日登陆/.test(entry.activity_title),
      );
    if (!item) return null;
    const status = item.action_status || item.status_text || item.status;
    const text = item.action_text || item.button_text || "";
    if (
      item.claimed === true ||
      ["completed", "claimed", "received", "done"].includes(status) ||
      (!status && /已领|已完成|明日再来/.test(text))
    )
      return { claimed: true };
    if (
      !["incomplete", "not_joined", "fixed"].includes(status) &&
      (status || !/^(立即领取|领取|未领取)$/.test(text))
    )
      return null;
    const path = dailyPath(item.jump_url);
    if (!path) throw responseError(name);
    return {
      path,
      activityId: item.activity_id,
      points: amount(item.points_amount ?? item.points ?? item.reward_points),
    };
  }

  const before = await read();
  if (!before) return { status: "inactive", summary: "暂无可领取的每日积分" };
  if (before.claimed)
    return { status: "already_done", summary: "今日积分已领取" };
  const result = await get(before.path);
  const after = await read(before.activityId);
  if (!after?.claimed) throw unconfirmed(name);
  const points = amount(result?.points) ?? before.points;
  return {
    status: "success",
    summary: points === null ? "已领取每日积分" : `已领取 ${points} 积分`,
  };
}

module.exports = {
  id: "teleagent",
  name,
  timeZone: "Asia/Shanghai",
  credentialFields: [
    {
      key: "operationToken",
      label: "登录 Cookie（operationToken）",
      type: "password",
      required: true,
    },
  ],
  validateCredentials,
  run,
};
