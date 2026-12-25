const { createHash, randomBytes } = require("node:crypto");
const { setTimeout: wait } = require("node:timers/promises");
const { TaskError } = require("../../utils/taskCredentials");
const { createClient, authError, responseError, validateSession } = require("./checkinClient");
const { name, gateway } = require("./minimaxClient");

const origin = "https://account.minimax.cn";
const client = { client_id: "mcode-public", scope: "agent.default", audience: "agent-backend" };
const trustedOrigins = new Set([origin, "https://agent.minimax.cn", "https://agent.minimaxi.com"]);

function oauth(options) {
  const request = createClient({ ...options, name, origin });
  return (path, values) =>
    request("/oauth2/" + path, {
      body: new URLSearchParams(values),
      accept: (data, status) => status === 400 && typeof data?.error === "string",
    });
}

function session(data, previous) {
  const expiresAt = Date.now() + Number(data.expires_in) * 1000;
  if (
    data.error ||
    !data.access_token ||
    (!data.refresh_token && !previous) ||
    typeof data.token_type !== "string" ||
    data.token_type.toLowerCase() !== "bearer" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now()
  )
    throw authError(name);
  return {
    ...validateSession({
      accessToken: data.access_token,
      refreshToken: data.refresh_token || previous,
    }),
    expiresAt,
  };
}

async function refresh(options, refreshToken) {
  const grant = await oauth(options)("token", {
    ...client,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  return session(grant, refreshToken);
}

// 独立的设备授权，不和桌面应用竞争轮换令牌。PKCE 校验值只在本次请求中保留。
async function authorize({ onReady, signal, fetchImpl, sleep = wait }) {
  const post = oauth({ signal, fetchImpl });
  const verifier = randomBytes(32).toString("base64url");
  const grant = await post("device/code", {
    ...client,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  });
  const url = grant.verification_uri_complete || grant.verification_uri || grant.verification_url;
  const userCode = grant.user_code;
  const address = URL.canParse(url) && new URL(url);
  if (
    !address ||
    !trustedOrigins.has(address.origin) ||
    address.username ||
    address.password ||
    typeof userCode !== "string" ||
    !userCode ||
    userCode.length > 128
  )
    throw responseError(name);

  // 两种官方响应分别使用 device_code + 秒、user_code + 毫秒时间戳。
  const byUserCode = !grant.device_code && grant.expired_in != null;
  if (!grant.device_code && !byUserCode) throw responseError(name);
  const seconds = Number(grant.expires_in ?? grant.expired_in);
  const expiresAt = seconds >= 1e12 ? seconds : Date.now() + seconds * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw responseError(name);
  const deadline = Math.min(expiresAt, Date.now() + 220000);
  let interval = Math.max(1000, Number(grant.interval) * (byUserCode ? 1 : 1000) || 5000);
  onReady(url, userCode);
  while (Date.now() + interval < deadline) {
    await sleep(interval, undefined, { signal });
    signal?.throwIfAborted();
    const body = await post("token", {
      client_id: client.client_id,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      code_verifier: verifier,
      ...(byUserCode ? { user_code: userCode } : { device_code: grant.device_code }),
    });
    const state = body.error ?? body.status;
    if (state === "authorization_pending" || state === "pending") continue;
    if (state === "slow_down") {
      interval += 5000;
      continue;
    }
    if (state === "access_denied" || state === "denied")
      throw new TaskError("已取消 MiniMax 授权", "MINIMAX_DENIED");
    if (state === "expired" || state === "expired_token") break;
    const tokens = session(body);
    const userId = await gateway({ signal, fetchImpl }).identity(tokens.accessToken);
    return { ...tokens, userId };
  }
  throw new TaskError("MiniMax 授权已超时，请重新登录", "MINIMAX_TIMEOUT");
}

module.exports = { authorize, refresh };
