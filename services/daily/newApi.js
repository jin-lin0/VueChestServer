const { TaskError } = require("../../utils/taskCredentials");
const {
  createClient,
  secret,
  amount,
  authError,
  responseError,
  unconfirmed,
} = require("./checkinClient");

// 只向各站自己的固定域名发送面板访问令牌。模型 Token 小店已从 bc.sn.cn 迁至 www.zdncp.com。
const sites = [
  ["zfb", "聚合 API", "ai.zfb.la", { securityPath: "/profile" }],
  ["token-shop", "模型 Token 小店", "www.zdncp.com"],
  ["xi", "汐のAPI", "api.203236.xyz"],
  ["krisphyn", "Krisphyn API", "api.krisphyn.cc"],
  ["rplay", "RPlay 灵感实验室", "rplay.cc"],
  ["bytejump", "ByteJump", "ai.ajaxws.xyz", { manualCheckin: true }],
];

const path = "/api/user/checkin";
const timeZone = "Asia/Shanghai";
const inactive = { status: "inactive", summary: "站点未开启签到" };
const manual = { status: "manual", summary: "请在官网钱包完成验证并签到" };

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

// 各站的 quota 单位、汇率和符号不同，无法换算时只显示原始额度。
function rewardText(quota, settings) {
  const raw = amount(quota);
  if (raw === null) return "";
  const fallback = raw + " 原始额度";
  const unit = amount(settings.quota_per_unit);
  if (!unit || settings.display_in_currency === false) return fallback;
  const type = settings.quota_display_type;
  let rate = 1,
    symbol = "$";
  if (type === "CNY") {
    rate = amount(settings.usd_exchange_rate);
    symbol = "¥";
  } else if (type === "CUSTOM") {
    rate = amount(settings.custom_currency_exchange_rate);
    symbol = settings.custom_currency_symbol;
    if (typeof symbol !== "string" || !/^[\p{L}\p{So}\p{Sc}\uFE0F]{1,10}$/u.test(symbol))
      return fallback;
  } else if (type !== "USD") return fallback;
  if (!rate) return fallback;
  const value = Number(((raw / unit) * rate).toFixed(8));
  if (!Number.isFinite(value) || (raw > 0 && !value)) return fallback;
  return type === "CUSTOM" ? value + " " + symbol : symbol + value;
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

function createTask([slug, name, host, siteOptions = {}]) {
  const { securityPath = "/security", manualCheckin = false } = siteOptions;
  const origin = "https://" + host;

  function client({
    credentials,
    signal,
    fetchImpl = siteFetch,
    day = new Date().toLocaleDateString("en-CA", { timeZone }),
  }) {
    const { accessToken } = validateCredentials(credentials);
    const request = createClient({ origin, name, signal, fetchImpl });
    const headers = { Authorization: "Bearer " + accessToken };
    const accept = (json, status) =>
      [400, 403, 409, 422].includes(status) && json?.success === false;
    async function read() {
      const reply = await request(path + "?month=" + day.slice(0, 7), { headers, accept });
      const data = requireSuccess(reply, name);
      if (data.enabled === false) return { enabled: false };
      const stats = data.stats;
      if (data.enabled !== true || typeof stats?.checked_in_today !== "boolean")
        throw responseError(name);
      const record = Array.isArray(stats.records)
        ? stats.records.find((item) => item?.checkin_date === day)
        : null;
      if (Array.isArray(stats.records) && stats.checked_in_today !== Boolean(record))
        throw unconfirmed(name);
      return {
        enabled: true,
        checked: stats.checked_in_today,
        quota: record?.quota_awarded,
      };
    }
    return {
      day,
      read,
      async settings() {
        const data = requireSuccess(await request("/api/status"), name);
        if (typeof data.checkin_enabled !== "boolean") throw responseError(name);
        return data;
      },
      claim: () => request(path, { headers, body: {}, accept }),
    };
  }

  async function run(options) {
    const api = client(options);
    const settings = await api.settings();
    if (!settings.checkin_enabled) return inactive;
    const before = await api.read();
    if (!before.enabled) return inactive;
    function completed(already, quota) {
      const reward = rewardText(quota, settings);
      const summary = already ? "今日已签到" : "签到成功";
      return {
        status: already ? "already_done" : "success",
        summary: reward ? summary + "，获得 " + reward : summary,
      };
    }
    if (before.checked) return completed(true, before.quota);
    // 标准 New API 的 Turnstile 校验位于签到提交路由。分支站点也可能在提交时单独提示验证。
    if (
      settings.turnstile_check === true ||
      settings.checkin_captcha_enabled === true ||
      (manualCheckin && settings.captcha_enabled === true)
    )
      return manual;

    // 每轮最多提交一次。并发签到、请求超时都只读回当日结果，不能据错误文案报成功。
    let reply;
    try {
      reply = await api.claim();
    } catch (error) {
      if (error.code !== "DAILY_NETWORK") throw error;
      const latest = await api.read();
      if (latest.checked) return completed(true, latest.quota);
      throw unconfirmed(name);
    }
    if (reply.success !== true && requiresVerification(reply)) return manual;
    const after = await api.read();
    if (reply.success !== true) {
      if (after.checked) return completed(true, after.quota);
      requireSuccess(reply, name);
    }
    if (!after.checked || (reply.data?.checkin_date && reply.data.checkin_date !== api.day))
      throw unconfirmed(name);
    return completed(false, after.quota ?? reply.data?.quota_awarded);
  }

  return {
    id: "newapi-" + slug,
    name,
    timeZone,
    site: {
      href: origin + "/wallet",
      manualCheckin,
      credentialHref: origin + securityPath,
      credentialTitle:
        securityPath === "/profile" ? "个人资料 · 获取令牌" : "安全与访问 · 创建令牌",
    },
    credentialFields: [
      { key: "accessToken", label: "面板访问令牌", type: "password", required: true },
    ],
    validateCredentials,
    async verifyCredentials(options) {
      const state = await client(options).read();
      if (!state.enabled) throw new TaskError(name + " 未开启签到", "DAILY_INACTIVE", 400);
    },
    run,
  };
}

module.exports = sites.map(createTask);
