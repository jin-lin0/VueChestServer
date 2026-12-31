const { TaskError } = require("../../utils/taskCredentials");

function secret(value, label) {
  const token = typeof value === "string" ? value.trim() : "";
  if (!/^[\x21-\x7e]{1,8192}$/.test(token) || token.includes(";"))
    throw new TaskError(
      `请填写有效的 ${label}`,
      "INVALID_DAILY_CREDENTIALS",
      400,
    );
  return token;
}

function amount(value) {
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value))
    value = Number(value);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function authError(name) {
  return new TaskError(`${name} 登录已失效，请更新凭据`, "DAILY_AUTH");
}

function responseError(name) {
  return new TaskError(`${name} 返回异常，请检查签到页`, "DAILY_RESPONSE");
}

function unconfirmed(name) {
  return new TaskError(
    `${name} 未确认今日签到，请稍后复查`,
    "DAILY_UNCONFIRMED",
  );
}

// 站点与路径由各适配器指定。外部响应、错误原文可能含有凭据，不能写进任务日志。
function createClient({ origin, name, signal, fetchImpl = fetch }) {
  return async (path, { headers, body, accept, method } = {}) => {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.username || url.password)
      throw responseError(name);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(8000);
    let response;
    try {
      response = await fetchImpl(url.href, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
          Accept: "application/json",
          ...(body !== undefined && {
            "Content-Type":
              body instanceof URLSearchParams
                ? "application/x-www-form-urlencoded"
                : "application/json",
          }),
          ...headers,
        },
        ...(body !== undefined && {
          body:
            body instanceof URLSearchParams
              ? body.toString()
              : JSON.stringify(body),
        }),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new TaskError(`${name} 网络请求失败，请稍后重试`, "DAILY_NETWORK");
    }
    const json = await response.json().catch(() => null);
    const { status } = response;
    if (json?.code === "AUTH_USER_DISABLED")
      throw new TaskError(`${name} 账号已被禁用`, "DAILY_ACCOUNT_DISABLED");
    if (status === 401 || [401, "401"].includes(json?.code))
      throw authError(name);
    if (accept?.(json, status)) return json;
    if (status === 403 || [403, "403"].includes(json?.code))
      throw new TaskError(
        `${name} 拒绝访问，请到站点检查权限或完成验证`,
        "DAILY_FORBIDDEN",
      );
    if (
      !response.ok ||
      !json ||
      typeof json !== "object" ||
      Array.isArray(json)
    )
      throw responseError(name);
    return json;
  };
}

function sessionFields(accessLabel, refreshLabel) {
  return [
    {
      key: "accessToken",
      label: accessLabel,
      type: "password",
      required: true,
    },
    {
      key: "refreshToken",
      label: refreshLabel,
      type: "password",
      required: false,
    },
  ];
}

function validateSession(input) {
  const accessToken = secret(input?.accessToken, "登录令牌");
  if (/^sk-/i.test(accessToken))
    throw new TaskError(
      "请填写登录令牌，不能使用模型 API Key",
      "INVALID_DAILY_CREDENTIALS",
      400,
    );
  const result = { accessToken };
  if (input.refreshToken !== undefined && input.refreshToken !== "")
    result.refreshToken = secret(input.refreshToken, "刷新令牌");
  return result;
}

// 只用于检查续期前后账号是否一致。登录有效性由站点判断。
function sessionOwner(token) {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
    );
    const id = payload.user_id ?? payload.userId ?? payload.sub;
    return typeof id === "string" || Number.isSafeInteger(id)
      ? String(id)
      : null;
  } catch {
    return null;
  }
}

// 只对明确失效的读取请求续期一次。领取请求即使超时也不自动重发。
function withSession({ credentials, saveCredentials, request, refresh, name }) {
  let { accessToken, refreshToken } = validateSession(credentials);
  let renewed = false;
  return async (path, options = {}) => {
    const send = () =>
      request(path, {
        ...options,
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    try {
      return await send();
    } catch (error) {
      if (
        error.code !== "DAILY_AUTH" ||
        options.body !== undefined ||
        renewed ||
        !refreshToken ||
        !saveCredentials
      )
        throw error;
      renewed = true;
      const next = await refresh(refreshToken);
      if (!next?.accessToken) throw authError(name);
      const session = validateSession({
        accessToken: next.accessToken,
        refreshToken: next.refreshToken || refreshToken,
      });
      const owner = sessionOwner(accessToken);
      if (owner && owner !== sessionOwner(session.accessToken))
        throw new TaskError(
          `${name} 续期后账号不一致，请更新凭据`,
          "DAILY_IDENTITY_CHANGED",
        );
      await saveCredentials(session);
      accessToken = session.accessToken;
      return send();
    }
  };
}

function panelSession({ credentials, saveCredentials, name, request }) {
  return withSession({
    credentials,
    saveCredentials,
    name,
    request,
    async refresh(token) {
      const json = await request("/api/v1/auth/refresh", {
        body: { refresh_token: token },
      });
      if (json.code !== 0) throw authError(name);
      return {
        accessToken: json.data?.access_token,
        refreshToken: json.data?.refresh_token,
      };
    },
  });
}

module.exports = {
  secret,
  amount,
  authError,
  responseError,
  unconfirmed,
  createClient,
  sessionFields,
  validateSession,
  withSession,
  panelSession,
};
