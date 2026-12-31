const { TaskError } = require("../../utils/taskCredentials");
const { secret, authError, responseError } = require("./checkinClient");

// 只在部署环境配置了代理时使用它，遵循 NO_PROXY，不改变其他任务的全局请求设置。
let dispatcher;
function siteFetch(url, options) {
  const { HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy } = process.env;
  if (!(https_proxy || HTTPS_PROXY || http_proxy || HTTP_PROXY)) return fetch(url, options);
  const { EnvHttpProxyAgent } = require("undici");
  dispatcher ??= new EnvHttpProxyAgent();
  return fetch(url, { ...options, dispatcher });
}

function validateCredentials(input) {
  const raw = typeof input?.accessToken === "string" ? input.accessToken.trim() : "";
  const accessToken = secret(raw.replace(/^Bearer\s+/i, ""), "面板访问令牌");
  if (/^sk-/i.test(accessToken) || /^(?:cookie:|session=|https?:)/i.test(accessToken))
    throw new TaskError("请使用面板访问令牌", "INVALID_DAILY_CREDENTIALS", 400);
  return { accessToken };
}

function requiresVerification(reply) {
  return [reply?.message, reply?.code].some(
    (value) =>
      typeof value === "string" &&
      /turnstile|captcha|人机验证|安全验证|验证码|真人验证|human verification/i.test(value),
  );
}

function requireSuccess(reply, name) {
  if (reply?.success === true && reply.data && typeof reply.data === "object") return reply.data;
  const message = [reply?.message, reply?.code].filter((v) => typeof v === "string").join(" ");
  if (/权限|scope|permission|forbidden|access.denied/i.test(message))
    throw new TaskError(name + " 访问被拒绝，请检查钱包权限", "DAILY_FORBIDDEN");
  if (/未登录|令牌|登录已|鉴权|unauthorized|auth_|token|not logged in/i.test(message))
    throw authError(name);
  throw responseError(name);
}

module.exports = { siteFetch, validateCredentials, requiresVerification, requireSuccess };
