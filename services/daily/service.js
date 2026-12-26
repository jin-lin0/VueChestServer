const { Op } = require("sequelize");
const {
  TaskError,
  encryptCredentials,
  decryptCredentials,
} = require("../../utils/taskCredentials");
const { executionJob } = require("../../utils/cronJobs");
const { positiveInt } = require("../westock/limiter");
const { notifyTaskFailures } = require("./notify");
const { dayKey } = require("./schedule");
const { createMorningAlerts } = require("./morning");
const {
  leaseDuration,
  claimLease,
  releaseLease,
  assertLeaseHeld,
} = require("./lease");
const { tasks: defaultRegistry } = require("./registry");

// 开启 Fluid Compute 后 Hobby 的默认与上限均为 300s（vercel.json maxDuration），
// 预算给冷启动、数据库连接和响应留出余量。预算只是上限，不预占时长。
const DEFAULT_BUDGET_MS = 240000;
const DEFAULT_TASK_MS = 60000;

// worker 任务只接受外部上报，服务器不直接执行，也不参与定时轮次。
const WORKER_STATUSES = new Set(["success", "already_done", "skipped", "failed"]);
// pending 等待领奖，manual 等待用户到站点完成验证，都不写当日完成时间。
const SERVER_STATUSES = ["success", "already_done", "inactive", "pending", "manual"];
const COMPLETED_STATUSES = ["success", "already_done"];

function accountId(ownerId, taskId) {
  return `${ownerId}:${taskId}`;
}

/**
 * 非 TaskError 是程序或数据库异常：对外只给通用摘要，
 * 但必须把原始错误留在函数日志里，否则执行记录无法定位。
 */
function safeSummary(error) {
  if (error instanceof TaskError) return error.message;
  console.error("[daily] 任务执行异常:", error);
  return "任务执行失败，请检查数据库或上游服务后重试";
}

function enabledOwners(rows) {
  return rows.filter((row) => row.enabled !== false).map((row) => row.ownerId);
}

function requireOwnerId(ownerId) {
  const id = Number(ownerId);
  if (!Number.isInteger(id) || id < 1)
    throw new TaskError("缺少有效的任务归属用户", "DAILY_OWNER_REQUIRED", 400);
  return id;
}

/**
 * worker 只关心"该站点是谁的凭据"，不该在 CI 里硬编码超管 ID。
 * 只有一个超管配置了该站点时自动归属；多个时才要求显式指定，避免写错账号。
 */
async function resolveWorkerOwner(State, ownerId, taskId) {
  if (ownerId !== undefined && ownerId !== null && ownerId !== "")
    return requireOwnerId(ownerId);
  const rows = await State.findAll({
    where: { taskId },
    attributes: ["ownerId"],
    order: [["ownerId", "ASC"]],
  });
  if (rows.length === 0)
    throw new TaskError(
      "尚未录入该站点的凭据，请先在超管后台配置",
      "DAILY_UNCONFIGURED",
      404,
    );
  if (rows.length > 1)
    throw new TaskError(
      `有 ${rows.length} 个超管配置了该站点，请显式指定 ownerId`,
      "DAILY_OWNER_REQUIRED",
      400,
    );
  return rows[0].ownerId;
}

function createDailyTaskService({
  State,
  Run,
  registry = defaultRegistry,
  now = Date.now,
  budgetMs = positiveInt(process.env.DAILY_BUDGET_MS, DEFAULT_BUDGET_MS),
  taskMs = positiveInt(process.env.DAILY_TASK_TIMEOUT_MS, DEFAULT_TASK_MS),
  notify = notifyTaskFailures,
  morning = createMorningAlerts({ State, Run, notify, now }),
}) {
  async function ensureSharedState(task, ownerId, enabled) {
    await State.findOrCreate({
      where: { id: accountId(ownerId, task.id) },
      defaults: { ownerId, taskId: task.id, credentials: "", enabled },
    });
  }

  async function execute(task, ownerId, deadline, options = {}) {
    const owner = requireOwnerId(ownerId);
    const source = task.credentialSource
      ? findTask(task.credentialSource)
      : task;
    const id = accountId(owner, source.id);
    const configured = await State.findByPk(id, {
      attributes: ["id", "enabled"],
    });
    if (!configured)
      return {
        task: task.id,
        ownerId: owner,
        status: "unconfigured",
        summary: "未录入凭据，跳过",
      };
    if (source === task) return executeTask(task, owner, deadline, options);

    // 共用登录态的任务共用凭据行的租约，防止并发续期。完成日期只写各自的任务行。
    const started = now();
    const sharedDeadline = Math.min(deadline, started + taskMs);
    const leaseToken = await claimLease(State, {
      id,
      leaseMs: leaseDuration(sharedDeadline - started),
      now: started,
      force: true,
    });
    if (!leaseToken)
      return {
        task: task.id,
        ownerId: owner,
        status: "skipped",
        summary: "共用账号正在执行",
      };
    const sourceLease = { id, leaseToken };
    try {
      await ensureSharedState(task, owner, configured.enabled !== false);
      return await executeTask(
        task,
        owner,
        sharedDeadline,
        options,
        sourceLease,
      );
    } finally {
      await releaseLease(State, sourceLease, { completed: false });
    }
  }

  async function executeTask(
    task,
    owner,
    deadline,
    { force = false, collectOnly = false },
    sourceLease,
  ) {
    const id = accountId(owner, task.id);
    const day = dayKey(now(), task.timeZone);
    // 单次执行的实际超时由「单任务上限」和「本轮剩余预算」共同决定；
    // 租约必须比它更长，否则任务还没结束就会被别的实例抢走。
    const leaseStart = now();
    const taskDeadline = Math.min(deadline, leaseStart + taskMs);
    const leaseToken = await claimLease(State, {
      id,
      day,
      leaseMs: leaseDuration(taskDeadline - leaseStart),
      now: leaseStart,
      force,
    });
    if (!leaseToken)
      return {
        task: task.id,
        ownerId: owner,
        status: "skipped",
        summary: "今日已完成或正在执行",
      };
    const owned = { id, leaseToken };
    const credentialLease = sourceLease || owned;
    const source = task.credentialSource
      ? findTask(task.credentialSource)
      : task;
    const started = now();
    const controller = new AbortController();
    let timer, result;
    try {
      const latest = await assertLeaseHeld(
        State,
        credentialLease,
        now(),
        "任务锁已失效，已停止执行",
      );
      const runMs = taskDeadline - now();
      if (runMs <= 0)
        throw new TaskError("本轮时间已耗尽，请稍后重试", "DAILY_TIMEOUT");
      const credentials = decryptCredentials(
        latest.credentials,
        credentialLease.id,
        source.id,
      );
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new TaskError("任务执行超时，可稍后重试", "DAILY_TIMEOUT"));
        }, runMs);
      });
      const running = Promise.resolve().then(() =>
        task.run({
          credentials,
          day,
          collectOnly,
          signal: controller.signal,
          saveCredentials: async (next) => {
            controller.signal.throwIfAborted();
            const encrypted = encryptCredentials(
              source.validateCredentials(next),
              credentialLease.id,
              source.id,
            );
            const [saved] = await State.update(
              { credentials: encrypted },
              { where: credentialLease },
            );
            if (!saved)
              throw new TaskError(
                "任务锁已失效，停止更新凭据",
                "DAILY_LEASE_LOST",
              );
            controller.signal.throwIfAborted();
          },
        }),
      );
      // 超时后适配器仍可能在跑，它的迟到失败属于已放弃的执行，不能再冒泡。
      running.catch(() => {});
      result = await Promise.race([running, timeout]);
      if (
        !SERVER_STATUSES.includes(result?.status) ||
        typeof result.summary !== "string" ||
        result.summary.length > 500
      )
        throw new Error("Invalid task result");
      result = { status: result.status, summary: result.summary };
    } catch (error) {
      result = { status: "failed", summary: safeSummary(error) };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    const completed = COMPLETED_STATUSES.includes(result.status);
    const released = await releaseLease(State, owned, { day, completed });
    if (!released)
      return {
        task: task.id,
        ownerId: owner,
        status: "failed",
        summary: "执行状态未能确认，稍后重试将回读上游状态",
      };
    let recorded = true;
    try {
      await Run.create({
        job: executionJob(task.id),
        ownerId: owner,
        success: result.status !== "failed",
        durationMs: now() - started,
        detail: `${result.status}: ${result.summary}`,
      });
    } catch {
      recorded = false;
    }
    return { task: task.id, ownerId: owner, ...result, recorded };
  }

  function findTask(taskId) {
    const task = registry.find((item) => item.id === taskId);
    if (!task)
      throw new TaskError("未注册的每日任务", "UNKNOWN_DAILY_TASK", 400);
    return task;
  }

  function credentialTask(taskId) {
    const task = findTask(taskId);
    if (task.credentialSource)
      throw new TaskError(
        "请在共用账号的主任务中管理凭据",
        "DAILY_SHARED_CREDENTIALS",
        400,
      );
    return task;
  }

  async function configure(ownerId, taskId, value) {
    const owner = requireOwnerId(ownerId);
    const task = credentialTask(taskId);
    const id = accountId(owner, task.id);
    const validated = task.validateCredentials(value);
    const credentials = encryptCredentials(validated, id, task.id);
    // 校验新凭据期间不占用数据库连接，校验失败保留原配置。
    if (task.verifyCredentials) await task.verifyCredentials({ credentials: validated });
    const [, created] = await State.findOrCreate({
      where: { id },
      defaults: { ownerId: owner, taskId: task.id, credentials },
    });
    if (!created) {
      const [updated] = await State.update(
        {
          credentials,
          lastCompletedDate: null,
          leaseToken: null,
          leaseUntil: null,
        },
        {
          where: {
            id,
            [Op.or]: [
              { leaseUntil: null },
              { leaseUntil: { [Op.lte]: new Date(now()) } },
            ],
          },
        },
      );
      if (!updated)
        throw new TaskError(
          "任务正在执行，请稍后更新凭据",
          "DAILY_BUSY",
          409,
        );
    }
    for (const linked of registry.filter(
      (item) => item.credentialSource === task.id,
    )) {
      await State.update(
        { lastCompletedDate: null },
        { where: { id: accountId(owner, linked.id) } },
      );
    }
    return { task: task.id, ownerId: owner, configured: true };
  }

  /**
   * 清除凭据等同于停用该任务：删除记录后定时轮次会以 unconfigured 跳过。
   * 执行中的任务拒绝清除，避免适配器写回凭据时把记录重新创建出来。
   */
  async function clear(ownerId, taskId) {
    const owner = requireOwnerId(ownerId);
    const task = credentialTask(taskId);
    const id = accountId(owner, task.id);
    const removed = await State.destroy({
      where: {
        id,
        [Op.or]: [
          { leaseUntil: null },
          { leaseUntil: { [Op.lte]: new Date(now()) } },
        ],
      },
    });
    if (removed) return { task: task.id, ownerId: owner, configured: false };
    const existing = await State.findByPk(id, { attributes: ["id"] });
    if (!existing)
      return { task: task.id, ownerId: owner, configured: false };
    throw new TaskError("任务正在执行，请稍后清除凭据", "DAILY_BUSY", 409);
  }

  /**
   * 暂停/恢复只影响定时轮次和 worker 账号列表，不动凭据。
   * 手动执行仍然放行，方便排查「关了之后是不是站点本身的问题」。
   */
  async function setEnabled(ownerId, taskId, enabled) {
    const owner = requireOwnerId(ownerId);
    const task = findTask(taskId);
    if (task.requiresCredentials === false)
      throw new TaskError(
        "全局任务的开关键由每日任务路由维护",
        "DAILY_NOT_DAILY_TASK",
        400,
      );
    const id = accountId(owner, task.id);
    const row = await State.findByPk(
      accountId(owner, task.credentialSource || task.id),
      { attributes: ["id"] },
    );
    if (!row)
      throw new TaskError(
        "该任务尚未配置凭据，无法启用",
        "DAILY_UNCONFIGURED",
        400,
      );
    const on = enabled === true;
    if (task.credentialSource) await ensureSharedState(task, owner, on);
    await State.update({ enabled: on }, { where: { id } });
    return { task: task.id, ownerId: owner, enabled: on };
  }

  /**
   * 只对 worker 任务开放：worker 需要用同一份加密凭据执行浏览器流程。
   * 服务器自执行的任务（如 WorkBuddy 的 AT/RT）永远不能通过这里读出。
   */
  async function workerCredentials(ownerId, taskId) {
    const task = findTask(taskId);
    if (task.executor !== "worker")
      throw new TaskError(
        "该任务由服务器执行，不向 worker 提供凭据",
        "DAILY_NOT_WORKER_TASK",
        400,
      );
    const owner = await resolveWorkerOwner(State, ownerId, task.id);
    const row = await State.findByPk(accountId(owner, task.id));
    if (!row)
      throw new TaskError(
        "尚未录入该站点的凭据，请先在超管后台配置",
        "DAILY_UNCONFIGURED",
        404,
      );
    return {
      task: task.id,
      ownerId: owner,
      credentials: decryptCredentials(row.credentials, row.id, task.id),
    };
  }

  /**
   * 列出某个 worker 任务下所有已配置凭据的归属，让一次 worker 运行
   * 就能覆盖全部超管，新增超管时不用改 workflow。
   */
  async function workerAccounts(taskId) {
    const task = findTask(taskId);
    if (task.executor !== "worker")
      throw new TaskError(
        "该任务由服务器执行，没有 worker 账号列表",
        "DAILY_NOT_WORKER_TASK",
        400,
      );
    const rows = await State.findAll({
      where: { taskId: task.id },
      attributes: ["ownerId", "enabled"],
      order: [["ownerId", "ASC"]],
    });
    return {
      task: task.id,
      ownerIds: enabledOwners(rows),
    };
  }

  /**
   * 外部 worker 的结果上报：只落 cron_runs，成功时标记当日已完成，
   * 避免超管后台把它显示成"待执行"。
   */
  async function report(ownerId, taskId, { status, summary, durationMs, scheduled = false } = {}) {
    const task = findTask(taskId);
    if (task.executor !== "worker")
      throw new TaskError(
        "该任务由服务器执行，不接受外部上报",
        "DAILY_NOT_WORKER_TASK",
        400,
      );
    const normalized = typeof status === "string" ? status.trim() : "";
    if (!WORKER_STATUSES.has(normalized))
      throw new TaskError(
        "上报状态不合法，只能是 success / already_done / skipped / failed",
        "INVALID_DAILY_STATUS",
        400,
      );
    const owner = await resolveWorkerOwner(State, ownerId, task.id);
    const text =
      typeof summary === "string" ? summary.trim().slice(0, 500) : "";
    const duration =
      Number.isInteger(durationMs) && durationMs >= 0
        ? Math.min(durationMs, 3600000)
        : null;
    const success = normalized !== "failed";
    if (COMPLETED_STATUSES.includes(normalized)) {
      await State.update(
        { lastCompletedDate: dayKey(now(), task.timeZone) },
        { where: { id: accountId(owner, task.id) } },
      );
    }
    await Run.create({
      job: executionJob(task.id),
      ownerId: owner,
      success,
      // cron_runs.durationMs 非空；worker 没上报耗时就记 0
      durationMs: duration ?? 0,
      detail: `${normalized}: ${text || "无摘要"}`,
    });
    const failures = success ? [] : [{ id: task.id, name: task.name, summary: text || normalized }];
    if (scheduled && task.id === "juejin") await morning.juejin(owner, failures);
    else if (!success) await sendAlert(owner, failures);
    return { task: task.id, ownerId: owner, status: normalized, recorded: true };
  }

  // 在轮次结束后按结果顺序汇总。只使用本次调用的结果，避免并发轮次串信。
  async function finishRound(results, scheduled = false) {
    const byOwner = new Map();
    for (const { ownerId, task, status, summary } of results) {
      if (status !== "failed") continue;
      if (!byOwner.has(ownerId)) byOwner.set(ownerId, []);
      byOwner.get(ownerId).push({ id: task, name: findTask(task).name, summary });
    }
    if (scheduled) await morning.server(byOwner);
    else {
      for (const [ownerId, failures] of byOwner) await sendAlert(ownerId, failures);
    }
    return {
      success: results.every(
        (r) =>
          !["failed", "deferred"].includes(r.status) && r.recorded !== false,
      ),
      results,
    };
  }

  async function sendAlert(ownerId, failures) {
    try {
      await notify({ ownerId, failures });
    } catch (error) {
      console.error("[daily] 失败告警发送失败:", error.message);
    }
  }

  function serverTask(taskId) {
    const task = findTask(taskId);
    if (task.executor === "worker")
      throw new TaskError(
        "该任务由外部 worker 执行，服务器无法直接运行",
        "DAILY_REQUIRES_WORKER",
        400,
      );
    return task;
  }

  async function runSlot({ task, ownerId }, deadline, options) {
    if (ownerId === null)
      return {
        task: task.id,
        status: "unconfigured",
        summary: "未录入凭据，跳过",
      };
    if (deadline - now() < 5000)
      return {
        task: task.id,
        ownerId,
        status: "deferred",
        summary: "本轮时间预算不足，请手动补跑",
      };
    try {
      return await execute(task, ownerId, deadline, options);
    } catch (error) {
      return {
        task: task.id,
        ownerId,
        status: "failed",
        summary: safeSummary(error),
        recorded: false,
      };
    }
  }

  // 只有单项「立即执行」允许显式忽略当日幂等，租约始终生效。
  async function runOne(ownerId, taskId, { force = false, collectOnly = false } = {}) {
    const owner = requireOwnerId(ownerId);
    const task = serverTask(taskId);
    const result = await runSlot({ task, ownerId: owner }, now() + budgetMs, {
      force: force === true,
      collectOnly: task.collectLater === true && collectOnly === true,
    });
    return finishRound([result]);
  }

  async function catchUp(ownerId, items) {
    const owner = requireOwnerId(ownerId);
    if (!Array.isArray(items) || !items.length || items.length > registry.length)
      throw new TaskError("补跑任务列表无效", "INVALID_DAILY_BATCH", 400);
    // 全部校验通过后再执行，避免部分执行后才发现列表有误。
    const seen = new Set();
    const slots = items.map((item) => {
      const task = serverTask(item?.id);
      if (seen.has(task.id) ||
          (item.collectOnly !== undefined && typeof item.collectOnly !== "boolean") ||
          (item.collectOnly && !task.collectLater))
        throw new TaskError("补跑任务参数无效", "INVALID_DAILY_BATCH", 400);
      seen.add(task.id);
      return { task, ownerId: owner, collectOnly: item.collectOnly === true };
    });
    const deadline = now() + budgetMs;
    const results = [];
    // 沿用后台确认的执行顺序，共用凭据的任务可读取上一项轮换后的令牌。
    for (const slot of slots)
      results.push(await runSlot(slot, deadline, { collectOnly: slot.collectOnly }));
    return finishRound(results);
  }

  async function runAll({ collectOnly = false, scheduled: morningRun = false } = {}) {
    const deadline = now() + budgetMs;
    // 定时入口要跑所有超管已配置的账号；某站点完全没有配置时仍给出一条
    // unconfigured 结果，便于从 cron_runs/响应中看出「没配」而非「漏跑」。
    const slots = [];
    const scheduled = registry.filter(
      (task) => task.executor !== "worker" && (!collectOnly || task.collectLater),
    );
    // 按任务批量读取调度开关，避免 Vercel 单连接每加一个站点多一次往返。
    const ids = new Set(scheduled.flatMap((task) => [task.id, task.credentialSource || task.id]));
    const byTask = new Map();
    if (ids.size) {
      const states = await State.findAll({
        where: { taskId: { [Op.in]: [...ids] } },
        attributes: ["taskId", "ownerId", "enabled"],
        order: [["ownerId", "ASC"]],
      });
      for (const row of states) {
        if (!byTask.has(row.taskId)) byTask.set(row.taskId, []);
        byTask.get(row.taskId).push(row);
      }
    }
    for (const task of scheduled) {
      const rows = byTask.get(task.credentialSource || task.id) || [];
      if (task.credentialSource && rows.length) {
        // 已配置的老账号无需重复录入。首次运行前沿用主任务的开关。
        const switches = byTask.get(task.id) || [];
        const byOwner = new Map(
          switches.map((row) => [row.ownerId, row.enabled]),
        );
        for (const row of rows) {
          if ((byOwner.get(row.ownerId) ?? row.enabled) !== false)
            slots.push({ task, ownerId: row.ownerId });
        }
        continue;
      }
      if (rows.length === 0) slots.push({ task, ownerId: null });
      else
        for (const ownerId of enabledOwners(rows))
          slots.push({ task, ownerId });
    }
    const results = new Array(slots.length);
    // 相同账号的任务在队列内串行，避免签到和派猫争抢同一把登录态锁。
    const groups = new Map();
    slots.forEach(({ task, ownerId }, index) => {
      const key = accountId(ownerId, task.credentialSource || task.id);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(index);
    });
    const queue = groups.values();
    // 并发 2 个账号：Vercel 函数内多个账号并行执行，同时给每个账号留出
    // 单任务超时预算；预算不足时后续账号以 deferred 结束、等手动补跑。
    async function worker() {
      for (const group of queue) {
        for (const i of group)
          results[i] = await runSlot(slots[i], deadline, { collectOnly });
      }
    }
    await Promise.all([worker(), worker()]);
    return finishRound(results, morningRun && !collectOnly);
  }

  return {
    runAll,
    flushMorning: morning.flush,
    runOne,
    catchUp,
    configure,
    clear,
    setEnabled,
    workerCredentials,
    workerAccounts,
    report,
  };
}

module.exports = {
  createDailyTaskService,
  dayKey,
  accountId,
};
