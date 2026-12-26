const express = require("express");
const { Op, literal } = require("sequelize");
const State = require("../models/dailyTaskState");
const Run = require("../models/cronRun");
const cronAuth = require("../middleware/cronAuth");
const { authMiddleware } = require("../middleware/auth");
const { superAdminOnly } = require("../middleware/superAdmin");
const { TaskError } = require("../utils/taskCredentials");
const { isWeekday } = require("../services/daily/schedule");
const lobsteraiLogin = require("../services/daily/lobsteraiLogin");
const minimaxLogin = require("../services/daily/minimaxLogin");
const {
  executionJob,
  configJob,
  taskIdFromJob,
  executionWhere,
  configWhere,
} = require("../utils/cronJobs");
const {
  tasks,
  globalTasks,
  dayKey,
  accountId,
  createDailyTaskService,
} = require("../services/daily");

const service = createDailyTaskService({ State, Run });
const router = express.Router();
const registry = [...tasks, ...globalTasks];
const globalTaskIds = globalTasks.map((task) => task.id);

function findTask(taskId) {
  const task = registry.find((item) => item.id === taskId);
  if (!task)
    throw new TaskError("未注册的每日任务", "UNKNOWN_DAILY_TASK", 400);
  return task;
}

async function run(req, res) {
  const result = await service.runAll({ scheduled: req.method === "GET" });
  res.status(result.success ? 200 : 502).json(result);
}

// 个人运维入口：定时触发和手动补跑都只使用 Cron 密钥。
router.route("/run").get(cronAuth, run).post(cronAuth, run);

router.get("/morning-alerts", cronAuth, async (_req, res) => {
  await service.flushMorning();
  res.json({ success: true });
});

// 只收取已到达的旅行奖励，不重复签到或派出。
router.get("/collect", cronAuth, async (req, res) => {
  const result = await service.runAll({ collectOnly: true });
  res.status(result.success ? 200 : 502).json(result);
});

// 机器写入凭据；与定时入口使用同一运维密钥。读取只开放给 worker 任务，见下方 GET。
// 多超管模式下必须用 ownerId 指明凭据归属，
// 日常使用请优先走下面的超管后台接口。
router.put("/credentials/:task", cronAuth, async (req, res) => {
  const ownerId = req.body?.ownerId;
  const value = { ...(req.body || {}) };
  delete value.ownerId;
  const data = await service.configure(ownerId, req.params.task, value);
  res.json({ success: true, data });
});

// worker 专用：按任务提供本轮使用的浏览器凭据。
// 服务器自执行的任务永远不经过这个接口，避免一对 Cron 密钥就能拖走所有令牌。
router.get("/credentials/:task", cronAuth, async (req, res) => {
  const ownerId = req.query.ownerId;
  const data = await service.workerCredentials(ownerId, req.params.task);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data });
});

// 一次 worker 运行覆盖所有已配置的超管：先取账号列表，再逐个跑。
router.get("/workers/:task/owners", cronAuth, async (req, res) => {
  const data = await service.workerAccounts(req.params.task);
  res.json({ success: true, data });
});

// worker 结果上报：只写 cron_runs，成功时更新当日完成状态。
router.post("/report", cronAuth, async (req, res) => {
  const ownerId = req.body?.ownerId;
  const data = await service.report(ownerId, req.body?.task, {
    status: req.body?.status,
    summary: req.body?.summary,
    durationMs: req.body?.durationMs,
    scheduled: req.body?.scheduled === true,
  });
  res.json({ success: true, data });
});

const SKIPPED_STATUSES = ["inactive", "skipped"];
const INCOMPLETE_STATUSES = ["pending", "manual", ...SKIPPED_STATUSES];

function serializeRun(row) {
  if (!row) return null;
  const prefix =
    /^(success|already_done|pending|manual|failed|inactive|skipped): /.exec(
      row.detail,
    );
  const status = row.success ? prefix?.[1] || "success" : "failed";
  return {
    id: row.id,
    success: row.success,
    status,
    pending: status === "pending",
    ownerId: row.ownerId ?? null,
    durationMs: row.durationMs,
    detail: prefix ? row.detail.slice(prefix[0].length) : row.detail,
    createdAt: row.createdAt,
  };
}

// 待领奖、待验证和跳过都没有报错，但不计入已完成。
function resultFilter(result) {
  if (result === "failed") return { success: false };
  const startsWith = (key) => ({ detail: { [Op.like]: `${key}: %` } });
  if (result === "pending" || result === "manual")
    return { success: true, ...startsWith(result) };
  if (result === "skipped")
    return { success: true, [Op.or]: SKIPPED_STATUSES.map(startsWith) };
  if (result === "completed")
    return {
      success: true,
      [Op.or]: [
        { detail: null },
        {
          [Op.and]: INCOMPLETE_STATUSES.map((key) => ({
            detail: { [Op.notLike]: `${key}: %` },
          })),
        },
      ],
    };
  throw new TaskError("执行结果筛选无效", "INVALID_DAILY_FILTER", 400);
}

// 北京时间，测试会与 Vercel 和 GitHub Actions 的 UTC 计划核对。
function scheduleMeta(task, today) {
  if (task.id === "stock-digest") {
    return {
      schedule: "周一至周五 08:30",
      scheduledToday: isWeekday(today),
    };
  }
  if (task.id === "juejin")
    return { schedule: "每天 08:30", scheduledToday: true };
  if (task.executor === "worker" || task.requiresCredentials === false)
    return {};
  return {
    schedule: task.collectLater ? "08:30 派猫 · 15:00 领奖" : "每天 08:30",
    scheduledToday: true,
  };
}

function taskMeta(task) {
  return {
    id: task.id,
    name: task.name,
    ...(task.site && { site: task.site }),
    description: task.description || "",
    timeZone: task.timeZone,
    executor:
      task.executor === "worker"
        ? "worker"
        : task.executor === "global"
          ? "global"
          : "server",
    requiresCredentials: task.requiresCredentials !== false,
    credentialSource: task.credentialSource,
    credentialSourceName: task.credentialSource
      ? findTask(task.credentialSource).name
      : undefined,
    credentialFields: Array.isArray(task.credentialFields)
      ? task.credentialFields.map((field) => ({ ...field }))
      : [],
  };
}

/** 配置变更审计：落库失败只记日志，不能让已经生效的配置请求失败。 */
async function audit(task, user, action) {
  try {
    await Run.create({
      job: configJob(task),
      ownerId: user.id,
      success: true,
      durationMs: 0,
      detail: `admin#${user.id} ${action}`,
    });
  } catch (error) {
    console.error("[daily] 操作审计落库失败:", error.message);
  }
}

function parseTaskParam(value) {
  if (value === undefined) return "";
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,40}$/.test(value))
    throw new TaskError("任务标识不合法", "INVALID_DAILY_TASK", 400);
  return value;
}

function parseSuccess(value) {
  if (value === undefined || value === "") return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new TaskError(
    "success 只能是 true 或 false",
    "INVALID_DAILY_FILTER",
    400,
  );
}

function parsePaging(query) {
  const rawLimit = query.limit === undefined ? 30 : Number(query.limit);
  const rawOffset = query.offset === undefined ? 0 : Number(query.offset);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100)
    throw new TaskError(
      "limit 必须是 1 到 100 之间的整数",
      "INVALID_DAILY_PAGING",
      400,
    );
  if (!Number.isInteger(rawOffset) || rawOffset < 0)
    throw new TaskError(
      "offset 必须是非负整数",
      "INVALID_DAILY_PAGING",
      400,
    );
  return { limit: rawLimit, offset: rawOffset };
}

/**
 * 全局任务没有 owner 凭据，启用状态用同一张表里 credentials 为空的行承载。
 * 关掉只影响「谁还收」和定时轮次，凭据型任务才走 service.setEnabled。
 */
async function setGlobalEnabled(taskId, ownerId, enabled) {
  const id = accountId(ownerId, taskId);
  const [, created] = await State.findOrCreate({
    where: { id },
    defaults: { ownerId, taskId, credentials: "", enabled },
  });
  if (!created) await State.update({ enabled }, { where: { id } });
  return { task: taskId, ownerId, enabled };
}

// ===== 超管后台 =====
// 与上面的 Cron 入口完全分离：这里使用 VueChest 登录态和超级管理员角色。

function canLoginLocally(req) {
  return !process.env.VERCEL &&
    ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname) &&
    !req.headers["x-forwarded-for"] && !req.headers.forwarded;
}

// 有道回调本机环回地址，MiniMax 使用设备授权。令牌不经过前端。
router.post(["/admin/login/lobsterai", "/admin/login/minimax"], authMiddleware, superAdminOnly, async (req, res) => {
  const minimax = /\/minimax\/?$/i.test(req.path);
  const id = minimax ? "minimax" : "lobsterai";
  if (!minimax && !canLoginLocally(req))
    throw new TaskError("请在本机运行有道授权登录", "LOBSTERAI_LOCAL_ONLY", 403);
  const controller = new AbortController();
  const { signal } = controller;
  res.once("close", () => controller.abort());
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const keepAlive = setInterval(() => {
    if (!signal.aborted) res.write(": keep-alive\n\n");
  }, 15000);
  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  try {
    const credentials = await (minimax ? minimaxLogin : lobsteraiLogin).authorize({
      signal,
      onReady: (url, userCode) => {
        signal.throwIfAborted();
        send({ type: "authorize", url, userCode });
      },
    });
    signal.throwIfAborted();
    await service.configure(req.user.id, id, credentials);
    await audit(id, req.user, "授权登录");
    if (!signal.aborted) send({ type: "saved" });
  } catch (error) {
    if (!signal.aborted)
      send({ type: "error", message: error instanceof TaskError ? error.message : "授权登录失败，请重试" });
  } finally {
    clearInterval(keepAlive);
    res.end();
  }
});

// 与 resultFilter("completed") 共用未完成状态。SQL 片段只来自固定状态名。
const completedDetail = INCOMPLETE_STATUSES.map(
  (status) => `detail NOT LIKE '${status}: %'`,
).join(" AND ");

// 按原先的 id 倒序语义挑选三条记录，只回查这些主键，不加载全量历史日志。
async function loadTaskRuns(ownerId) {
  const scope = {
    [Op.or]: [
      { ownerId, job: { [Op.in]: tasks.map((task) => executionJob(task.id)) } },
      { job: { [Op.in]: globalTaskIds.map(executionJob) } },
    ],
  };
  const groups = await Run.findAll({
    where: scope,
    attributes: [
      "job",
      [literal("MAX(id)"), "latestId"],
      [
        literal(
          `MAX(CASE WHEN success = 1 AND (detail IS NULL OR (${completedDetail})) THEN id END)`,
        ),
        "completedId",
      ],
      [literal("MAX(CASE WHEN success = 0 THEN id END)"), "failedId"],
    ],
    group: ["job"],
    raw: true,
  });
  if (!groups.length) return new Map();
  const ids = new Set();
  for (const { latestId, completedId, failedId } of groups) {
    ids.add(latestId);
    if (completedId != null) ids.add(completedId);
    if (failedId != null) ids.add(failedId);
  }
  const rows = await Run.findAll({
    where: { id: { [Op.in]: [...ids] } },
    attributes: ["id", "ownerId", "success", "durationMs", "detail", "createdAt"],
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return new Map(
    groups.map(({ job, latestId, completedId, failedId }) => [
      job,
      {
        lastRun: byId.get(latestId),
        lastSuccess: byId.get(completedId),
        lastFailure: byId.get(failedId),
      },
    ]),
  );
}

router.get("/admin/tasks", authMiddleware, superAdminOnly, async (req, res) => {
  const ownerId = req.user.id;
  // Vercel 每个实例只有一个连接。按批次串行读取，避免按站点并发申请连接。
  const rows = await State.findAll({
    where: { id: { [Op.in]: registry.map((task) => accountId(ownerId, task.id)) } },
    attributes: ["id", "enabled", "lastCompletedDate", "leaseUntil"],
  });
  const states = new Map(rows.map((row) => [row.id, row]));
  const runs = await loadTaskRuns(ownerId);
  const now = Date.now();
  const items = registry.map((task) => {
    const global = task.requiresCredentials === false;
    const state = states.get(accountId(ownerId, task.id));
    const source = task.credentialSource
      ? states.get(accountId(ownerId, task.credentialSource))
      : null;
    const { lastRun, lastSuccess, lastFailure } = runs.get(executionJob(task.id)) || {};
    const today = dayKey(now, task.timeZone);
    const latest = serializeRun(lastRun);
    const ranToday = !!latest && dayKey(latest.createdAt, task.timeZone) === today;
    const configured = global || !!(task.credentialSource ? source : state);
    // 全局任务没有 lastCompletedDate：以最近一次成功记录的业务日期判断今日是否已执行。
    const todayCompleted = global
      ? ranToday && latest.success && latest.status !== "skipped"
      : configured && state?.lastCompletedDate === today;
    return {
      ...taskMeta(task),
      ...(task.id === "lobsterai" && { localLogin: canLoginLocally(req) }),
      ...scheduleMeta(task, today),
      ranToday,
      ownerId,
      configured,
      enabled: state?.enabled ?? source?.enabled ?? true,
      running: !!(
        (state?.leaseUntil &&
          new Date(state.leaseUntil).getTime() > now) ||
        (source?.leaseUntil &&
          new Date(source.leaseUntil).getTime() > now)
      ),
      pending: configured && !todayCompleted && ranToday && latest.pending,
      todayCompleted,
      lastCompletedDate: global
        ? todayCompleted
          ? today
          : null
        : state?.lastCompletedDate || null,
      lastRun: latest,
      lastSuccessAt: lastSuccess?.createdAt || null,
      lastFailureAt: lastFailure?.createdAt || null,
    };
  });
  res.json({ success: true, data: { items } });
});

router.put(
  "/admin/credentials/:task",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const data = await service.configure(
      req.user.id,
      req.params.task,
      req.body,
    );
    await audit(req.params.task, req.user, "更新凭据");
    res.json({ success: true, data });
  },
);

router.delete(
  "/admin/credentials/:task",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const data = await service.clear(req.user.id, req.params.task);
    await audit(req.params.task, req.user, "清除凭据");
    res.json({ success: true, data });
  },
);

router.put(
  "/admin/tasks/:task/enabled",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const taskId = parseTaskParam(req.params.task);
    if (typeof req.body?.enabled !== "boolean")
      throw new TaskError(
        "enabled 必须是布尔值",
        "INVALID_DAILY_ENABLED",
        400,
      );
    const enabled = req.body.enabled;
    const task = findTask(taskId);
    const data =
      task.requiresCredentials === false
        ? await setGlobalEnabled(task.id, req.user.id, enabled)
        : await service.setEnabled(req.user.id, task.id, enabled);
    await audit(task.id, req.user, enabled ? "恢复定时执行" : "暂停定时执行");
    res.json({ success: true, data });
  },
);

router.post(
  "/admin/tasks/catch-up",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const data = await service.catchUp(req.user.id, req.body?.tasks);
    res.json({ success: true, data });
  },
);

router.post(
  "/admin/tasks/:task/run",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const task = findTask(parseTaskParam(req.params.task));
    let data;
    if (task.requiresCredentials === false) {
      const result = await runGlobalTask(task);
      data = {
        success: result.status !== "failed" && result.recorded !== false,
        results: [result],
      };
    } else {
      data = await service.runOne(req.user.id, task.id, {
        force: req.body?.force === true,
        ...(task.collectLater && req.body?.collectOnly === true
          ? { collectOnly: true }
          : {}),
      });
    }
    // 请求本身成功，单个任务的执行结果放在 data.success 中，避免前端
    // 统一请求层把失败结果整体丢掉、看不到具体原因。
    res.json({ success: true, data });
  },
);

/** 全局任务自己的 run() 已经把结果收敛成 {success,status,summary}。 */
async function runGlobalTask(task) {
  try {
    const outcome = await task.run();
    return {
      task: task.id,
      ownerId: null,
      status: outcome.status,
      summary: outcome.summary,
      recorded: true,
    };
  } catch (error) {
    return {
      task: task.id,
      ownerId: null,
      status: "failed",
      summary: error.message || "任务执行失败",
      recorded: false,
    };
  }
}

router.get(
  "/admin/logs",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const task = parseTaskParam(req.query.task);
    const success = parseSuccess(req.query.success);
    const { limit, offset } = parsePaging(req.query);
    let where = executionWhere({
      taskId: task,
      ownerId: req.user.id,
      globalTaskIds,
    });
    if (success !== undefined) where.success = success;
    if (req.query.result)
      where = { [Op.and]: [where, resultFilter(req.query.result)] };
    const [rows, total] = await Promise.all([
      Run.findAll({ where, order: [["id", "DESC"]], limit, offset }),
      Run.count({ where }),
    ]);
    res.json({
      success: true,
      data: {
        items: rows.map((row) => ({
          ...serializeRun(row),
          task: taskIdFromJob(row.job),
        })),
        total,
        limit,
        offset,
      },
    });
  },
);

router.get(
  "/admin/audits",
  authMiddleware,
  superAdminOnly,
  async (req, res) => {
    const task = parseTaskParam(req.query.task);
    const { limit, offset } = parsePaging(req.query);
    const where = configWhere(task);
    where.ownerId = req.user.id;
    const [rows, total] = await Promise.all([
      Run.findAll({ where, order: [["id", "DESC"]], limit, offset }),
      Run.count({ where }),
    ]);
    res.json({
      success: true,
      data: {
        items: rows.map((row) => ({
          ...serializeRun(row),
          task: taskIdFromJob(row.job),
        })),
        total,
        limit,
        offset,
      },
    });
  },
);

module.exports = router;
