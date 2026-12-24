const { randomUUID } = require("node:crypto");
const { TaskError } = require("../../utils/taskCredentials");

const BASE = "https://www.workbuddy.cn";
const REFRESH = "https://copilot.tencent.com/v2/plugin/auth/token/refresh";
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

function createClient({
  credentials,
  saveCredentials,
  signal,
  fetchImpl = fetch,
}) {
  let current = validateCredentials(credentials);
  let refreshed = false;

  async function request(url, { method = "POST", body = {} } = {}) {
    signal.throwIfAborted();
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${current.accessToken}`,
      "X-User-Id": subject(current.accessToken),
      Origin: BASE,
      Referer: `${BASE}/profile/growth-center`,
    };
    if (url === REFRESH)
      Object.assign(headers, {
        "X-Refresh-Token": current.refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Domain": "www.workbuddy.cn",
        "X-Request-ID": randomUUID(),
      });
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: method === "GET" ? undefined : JSON.stringify(body),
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
    const { response, payload } = await request(REFRESH);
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
    // 先持久化轮换令牌，再继续执行，避免下次冷启动使用旧令牌。
    await saveCredentials(next);
    signal.throwIfAborted();
    current = next;
  }

  return {
    request,
    refresh,
    get refreshed() {
      return refreshed;
    },
  };
}

module.exports = { BASE, ok, createClient, validateCredentials };
