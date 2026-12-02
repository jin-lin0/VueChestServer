const { randomUUID } = require("node:crypto");
const { TaskError } = require("../../utils/taskCredentials");

const BASE = "https://www.workbuddy.cn";
const REFRESH = "https://copilot.tencent.com/v2/plugin/auth/token/refresh";
const STATUS = `${BASE}/v2/billing/meter/checkin-activity-status`;
const CLAIM = `${BASE}/v2/billing/meter/daily-checkin`;
const ok = (code) => [0, 200, "0", "200"].includes(code);

function subject(token) {
  try {
    const sub = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
    ).sub;
    return typeof sub === "string" && sub.length <= 200 && !/[\r\n]/.test(sub)
      ? sub
      : "";
  } catch {
    return "";
  }
}

function validateCredentials(input) {
  const accessToken =
    typeof input?.accessToken === "string" ? input.accessToken.trim() : "";
  const refreshToken =
    typeof input?.refreshToken === "string" ? input.refreshToken.trim() : "";
  if (
    !accessToken ||
    !refreshToken ||
    accessToken.length > 20000 ||
    refreshToken.length > 20000 ||
    /\s/.test(accessToken + refreshToken) ||
    !subject(accessToken)
  ) {
    throw new TaskError(
      "请提供国内版有效格式的 Access Token 和 Refresh Token",
      "INVALID_DAILY_CREDENTIALS",
      400,
    );
  }
  return { accessToken, refreshToken };
}

async function run({
  credentials,
  saveCredentials,
  signal,
  fetchImpl = fetch,
}) {
  let current = validateCredentials(credentials);
  let refreshed = false;

  async function request(url, refreshing = false) {
    signal.throwIfAborted();
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${current.accessToken}`,
      "X-User-Id": subject(current.accessToken),
      Origin: BASE,
      Referer: `${BASE}/profile/growth-center`,
    };
    if (refreshing)
      Object.assign(headers, {
        "X-Refresh-Token": current.refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Domain": "www.workbuddy.cn",
        "X-Request-ID": randomUUID(),
      });
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: "{}",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
    } catch (error) {
      // 只有真正的传输层失败才算网络错误：超时、连接被拒、DNS 失败。
      throw new TaskError(
        error?.name === "TimeoutError"
          ? "WorkBuddy 请求超时，请稍后重试"
          : "WorkBuddy 网络不可用，请稍后重试",
        "WORKBUDDY_NETWORK_ERROR",
      );
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      // 网关（APISIX/openresty）在令牌失效时拦在业务接口之前，
      // 返回的是 HTML 401 页面而不是 JSON。这种 401 必须原样上交，
      // 否则上层看不到状态码，自动续期分支永远进不去，
      // 任务会每天拿着过期令牌重试，并被误报成「请求超时」。
      if (response.status === 401) return { response, payload: { code: 401 } };
      throw new TaskError(
        "WorkBuddy 响应格式异常",
        "WORKBUDDY_INVALID_RESPONSE",
      );
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new TaskError(
        "WorkBuddy 响应格式异常",
        "WORKBUDDY_INVALID_RESPONSE",
      );
    }
    if ([11140, "11140"].includes(payload.code)) {
      throw new TaskError(
        "WorkBuddy 账号受限，请在官方客户端确认状态",
        "WORKBUDDY_RESTRICTED",
      );
    }
    return { response, payload };
  }

  async function refresh() {
    if (refreshed)
      throw new TaskError(
        "WorkBuddy 登录已失效，请重新录入凭据",
        "WORKBUDDY_AUTH_EXPIRED",
      );
    refreshed = true;
    const { response, payload } = await request(REFRESH, true);
    if (!response.ok || !ok(payload.code) || !payload.data?.accessToken) {
      throw new TaskError(
        "WorkBuddy 令牌续期失败，请重新登录",
        "WORKBUDDY_REFRESH_FAILED",
      );
    }
    const next = validateCredentials({
      accessToken: payload.data.accessToken,
      refreshToken: payload.data.refreshToken || current.refreshToken,
    });
    if (subject(next.accessToken) !== subject(current.accessToken)) {
      throw new TaskError(
        "WorkBuddy 续期返回了不同账号，已停止",
        "WORKBUDDY_IDENTITY_CHANGED",
      );
    }
    // 先持久化轮换令牌，再继续签到，避免下次冷启动使用旧令牌。
    await saveCredentials(next);
    signal.throwIfAborted();
    current = next;
  }

  async function status() {
    let result = await request(STATUS);
    if (result.response.status === 401 && !refreshed) {
      await refresh();
      result = await request(STATUS);
    }
    const { response, payload } = result;
    // 续期后仍是 401：令牌和刷新令牌都已失效，只能重新登录。
    if (response.status === 401) {
      throw new TaskError(
        "WorkBuddy 登录已失效，请重新录入凭据",
        "WORKBUDDY_AUTH_EXPIRED",
      );
    }
    if (!response.ok || !ok(payload.code)) {
      throw new TaskError(
        "WorkBuddy 签到状态查询失败，请确认账号权限和登录状态",
        "WORKBUDDY_STATUS_FAILED",
      );
    }
    const data = payload.data;
    if (!data || typeof data.active !== "boolean") {
      throw new TaskError(
        "WorkBuddy 签到状态字段不完整",
        "WORKBUDDY_INVALID_STATE",
      );
    }
    return data;
  }

  let state = await status();
  if (!state.active)
    return { status: "inactive", summary: "签到活动未开放，本次跳过" };
  if ([true, 1].includes(state.today_checked_in)) {
    return { status: "already_done", summary: "上游确认今日已经签到" };
  }
  if (![false, 0].includes(state.today_checked_in)) {
    throw new TaskError("无法确认今日是否已签到", "WORKBUDDY_INVALID_STATE");
  }
  const claim = await request(CLAIM);
  if (claim.response.status === 401 && !refreshed) {
    await refresh();
    state = await status();
    if (!state.active)
      return { status: "inactive", summary: "签到活动未开放，本次跳过" };
    if (![true, 1, false, 0].includes(state.today_checked_in)) {
      throw new TaskError(
        "无法确认今日是否已签到",
        "WORKBUDDY_INVALID_STATE",
      );
    }
    if ([false, 0].includes(state.today_checked_in)) await request(CLAIM);
  }
  state = await status();
  if (![true, 1].includes(state.today_checked_in)) {
    throw new TaskError(
      "WorkBuddy 尚未确认签到成功，可稍后手动重试",
      "WORKBUDDY_UNCONFIRMED",
    );
  }
  return { status: "success", summary: "上游回读确认今日签到成功" };
}

module.exports = {
  id: "workbuddy-cn",
  name: "WorkBuddy 国内版",
  description: "每日签到领积分，令牌过期时自动续期并加密写回",
  timeZone: "Asia/Shanghai",
  credentialFields: [
    {
      key: "accessToken",
      label: "Access Token",
      type: "password",
      required: true,
      placeholder: "eyJ...",
      help: "WorkBuddy 国内版访问令牌",
    },
    {
      key: "refreshToken",
      label: "Refresh Token",
      type: "password",
      required: true,
      placeholder: "eyJ...",
      help: "用于自动续期，请与 Access Token 成对提供",
    },
  ],
  validateCredentials,
  run,
};
