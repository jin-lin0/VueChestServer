const { setTimeout: delay } = require("node:timers/promises");
const { TaskError } = require("../../utils/taskCredentials");

const BASE = "https://modelscope.cn";
const TIME_ZONE = "Asia/Shanghai";
const LEDGER =
  "/openapi/v1/magicubes/transactions?type=EARN&page=1&page_size=50";

function validateCredentials(input) {
  const token = typeof input?.token === "string" ? input.token.trim() : "";
  if (!/^ms-[a-zA-Z0-9._~-]{1,4093}$/.test(token))
    throw new TaskError(
      "请填写魔搭国内站的 ms- 访问令牌",
      "INVALID_DAILY_CREDENTIALS",
      400,
    );
  return { token };
}

function amount(value) {
  if (
    typeof value !== "number" &&
    !(typeof value === "string" && /^\d+(\.\d+)?$/.test(value))
  )
    return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// 账单无时区的时间是北京时间，有明确偏移量时换算后再比较。
function recordDay(value) {
  if (typeof value !== "string") return "";
  if (!/(Z|[+-]\d\d:?\d\d)$/i.test(value)) return value.slice(0, 10);
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString("en-CA", { timeZone: TIME_ZONE })
    : "";
}

async function run({
  credentials,
  signal,
  day = new Date().toLocaleDateString("en-CA", { timeZone: TIME_ZONE }),
  fetchImpl = fetch,
  wait = delay,
}) {
  const { token } = validateCredentials(credentials);
  async function get(path) {
    signal.throwIfAborted();
    let response;
    try {
      response = await fetchImpl(BASE + path, {
        headers: {
          Accept: "application/json",
          Cookie: `m_session_id=${token}`,
        },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
    } catch {
      throw new TaskError("魔搭网络请求失败，请稍后重试", "MODELSCOPE_NETWORK");
    }
    const payload = await response.json().catch(() => null);
    const code = payload?.Code ?? payload?.code;
    if (response.status === 401 || Number(code) === 401)
      throw new TaskError("魔搭访问令牌无效或已过期", "MODELSCOPE_AUTH");
    if (response.status === 403 || Number(code) === 403)
      throw new TaskError(
        "魔搭拒绝访问，请检查账号权限",
        "MODELSCOPE_FORBIDDEN",
      );
    const success =
      payload?.Success ?? payload?.success ?? Number(code) === 200;
    const data = payload?.Data ?? payload?.data;
    if (
      !response.ok ||
      success !== true ||
      !data ||
      typeof data !== "object" ||
      Array.isArray(data)
    )
      throw new TaskError("魔搭接口返回异常", "MODELSCOPE_RESPONSE");
    return data;
  }

  async function earnings() {
    const { records } = await get(LEDGER);
    if (records === null) return 0;
    if (!Array.isArray(records))
      throw new TaskError("魔粒账单格式异常", "MODELSCOPE_LEDGER");
    let login = 0,
      bonus = 0;
    for (const row of records) {
      if (row?.type !== "EARN" || recordDay(row.gmt_created) !== day) continue;
      const n = amount(row.total_amount);
      if (row.rule_key === "daily_active") login += n ?? 0;
      if (row.rule_key === "aliyun_bindlogin") bonus += n ?? 0;
    }
    return login > 0 ? login + bonus : 0;
  }

  const before = await earnings();
  let earned = before;
  if (!before) {
    // 登录信息请求会触发当日发放。到账延迟时只重查账单，不重复提交。
    await get("/api/v1/users/login/info");
    earned = await earnings();
    if (!earned) {
      await wait(2000, undefined, { signal });
      earned = await earnings();
    }
    if (!earned)
      throw new TaskError(
        "账单尚未确认今日登录魔粒到账",
        "MODELSCOPE_UNCONFIRMED",
      );
  }
  // 今日发放由账单确认，余额是附加信息，查询失败不撤销已核验的结果。
  const balance = await get("/openapi/v1/magicubes/balance")
    .then((data) => amount(data.available_balance))
    .catch(() => null);
  return {
    status: before ? "already_done" : "success",
    summary:
      `今日到账 ${earned} 魔粒` +
      (balance === null ? "" : `，可用 ${balance} 魔粒`),
  };
}

module.exports = {
  id: "modelscope",
  name: "魔搭 ModelScope",
  timeZone: TIME_ZONE,
  credentialFields: [
    {
      key: "token",
      label: "国内站访问令牌（ms-）",
      type: "password",
      required: true,
    },
  ],
  validateCredentials,
  run,
};
