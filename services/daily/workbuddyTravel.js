const { TaskError } = require("../../utils/taskCredentials");
const { BASE, ok, createClient } = require("./workbuddyClient");

const BUDDY = `${BASE}/v2/activity/growth/buddy`;

function validId(id) {
  return typeof id === "string"
    ? id.trim().length > 0 && id !== "0" && id.length <= 128
    : Number.isSafeInteger(id) && id > 0;
}

function pending(state, message) {
  const arrival = new Date(Number(state.arrive_at) * 1000);
  if (state.arrive_at && Number.isFinite(arrival.getTime())) {
    const time = arrival.toLocaleTimeString("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      minute: "2-digit",
    });
    message += `，预计 ${time} 到达`;
  }
  return { status: "pending", summary: message };
}

async function run(context) {
  const client = createClient(context);

  async function call(path, action, body) {
    const { response, payload } = await client.request(
      BUDDY + path,
      body ? { body } : { method: "GET" },
    );
    if (response.status === 401 || Number(payload.code) === 401)
      throw new TaskError(
        "WorkBuddy 登录已失效，请重新录入凭据",
        "WORKBUDDY_AUTH_EXPIRED",
      );
    if (!response.ok || !ok(payload.code))
      throw new TaskError(`WorkBuddy ${action}失败`, "WORKBUDDY_TRAVEL_FAILED");
    return payload.data;
  }

  async function status() {
    const data = await call("/travel/status", "查询旅行状态");
    if (!["idle", "traveling", "arrived"].includes(data?.state))
      throw new TaskError("无法确认猫咪旅行状态", "WORKBUDDY_TRAVEL_STATE");
    return data;
  }

  async function cycle() {
    const visible = await call("/visible", "查询猫咪");
    if (
      [false, 0].includes(visible?.buddy_visible) ||
      [false, 0].includes(visible?.has_buddy)
    )
      return { status: "inactive", summary: "暂无可派出的猫咪" };

    let state = await status();
    if (state.state === "traveling") return pending(state, "猫咪旅行中");

    let reward = "";
    if (state.state === "arrived") {
      if (!validId(state.record_id))
        throw new TaskError(
          "旅行记录缺少编号，未领奖",
          "WORKBUDDY_TRAVEL_RECORD",
        );
      const receipt = await call("/travel/claim", "领取旅行奖励", {
        record_id: state.record_id,
      });
      const credit = receipt?.reward_credit;
      if (
        !(typeof credit === "number" || typeof credit === "string") ||
        !/^\d+(\.\d+)?$/.test(String(credit)) ||
        !Number.isFinite(Number(credit))
      )
        throw new TaskError("旅行奖励到账未确认", "WORKBUDDY_TRAVEL_REWARD");
      state = await status();
      if (state.state !== "idle")
        throw new TaskError("领奖后未确认猫咪已空闲", "WORKBUDDY_TRAVEL_STATE");
      reward = `已领取 ${Number(credit)} 积分`;
    }

    const limitReached = [true, 1].includes(state.daily_limit_reached);
    if (limitReached || context.collectOnly) {
      if (reward) return { status: "success", summary: reward };
      return limitReached
        ? { status: "already_done", summary: "今日旅行已结束" }
        : { status: "inactive", summary: "暂无待领的旅行奖励" };
    }
    if (![false, 0].includes(state.daily_limit_reached))
      throw new TaskError("未确认今日剩余旅行次数", "WORKBUDDY_TRAVEL_LIMIT");

    const config = await call("/travel/config", "查询旅行目的地");
    const location = Array.isArray(config?.locations)
      ? config.locations.find(
          (item) => ![false, 0].includes(item?.enabled) && validId(item?.id),
        )
      : null;
    if (!location)
      throw new TaskError("暂无可用的旅行目的地", "WORKBUDDY_TRAVEL_LOCATION");
    await call("/travel/depart", "派猫出发", { location_id: location.id });
    const after = await status();
    if (after.state !== "traveling")
      throw new TaskError("派猫后未确认出发", "WORKBUDDY_TRAVEL_STATE");
    return pending(after, reward ? `${reward}，已再次派出` : "猫咪已出发");
  }

  try {
    return await cycle();
  } catch (error) {
    if (error.code !== "WORKBUDDY_AUTH_EXPIRED") throw error;
    // 轮换后从状态重新判断，避免直接重放领奖或出发请求。
    await client.refresh();
    return cycle();
  }
}

module.exports = {
  id: "workbuddy-travel",
  name: "WorkBuddy 派猫旅行",
  timeZone: "Asia/Shanghai",
  credentialSource: "workbuddy-cn",
  collectLater: true,
  run,
};
