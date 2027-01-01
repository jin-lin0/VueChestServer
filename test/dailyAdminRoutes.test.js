const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { Op } = require("sequelize");

const task = {
  id: "workbuddy-cn",
  name: "WorkBuddy 国内版",
  description: "每日签到领积分",
  timeZone: "Asia/Shanghai",
  credentialFields: [
    { key: "accessToken", label: "Access Token", type: "password", required: true },
    { key: "refreshToken", label: "Refresh Token", type: "password", required: true },
  ],
};

// 未配置凭据的任务：列表里必须显示 configured=false，不能因为同页有已配置任务而误报。
const unconfiguredTask = {
  id: "juejin",
  name: "掘金",
  description: "每日签到 + 免费抽奖",
  timeZone: "Asia/Shanghai",
  executor: "worker",
  credentialFields: [{ key: "cookie", label: "Cookie", type: "textarea", required: true }],
};

function sortRuns(rows) {
  return [...rows].sort((a, b) => b.id - a.id);
}

function escapeLike(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function likeMatcher(pattern) {
  const body = String(pattern)
    .split("%")
    .map(escapeLike)
    .join(".*");
  return new RegExp(`^${body}$`);
}

function matches(row, where) {
  for (const key of Reflect.ownKeys(where)) {
    const cond = where[key];
    if (key === Op.and) {
      if (!cond.every((item) => matches(row, item))) return false;
      continue;
    }
    if (key === Op.or) {
      if (!cond.some((item) => matches(row, item))) return false;
      continue;
    }
    const value = row[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      for (const op of Reflect.ownKeys(cond)) {
        const arg = cond[op];
        if (op === Op.like && !likeMatcher(arg).test(String(value))) return false;
        if (op === Op.notLike && likeMatcher(arg).test(String(value))) return false;
        if (op === Op.ne && value === arg) return false;
        if (op === Op.in && !arg.includes(value)) return false;
      }
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

async function withRouter(run) {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "test-cron-secret";

  const runRows = [
    {
      id: 8,
      job: "daily-config:workbuddy-cn",
      ownerId: 2,
      success: true,
      durationMs: 0,
      detail: "admin#2 更新凭据",
      createdAt: "2026-11-08T02:00:00.000Z",
    },
    {
      id: 7,
      job: "daily:workbuddy-cn",
      ownerId: 2,
      success: true,
      durationMs: 100,
      detail: "success: 另一个超管完成",
      createdAt: "2026-11-08T01:30:00.000Z",
    },
    {
      id: 6,
      job: "daily:workbuddy-cn",
      ownerId: 1,
      success: false,
      durationMs: 800,
      detail: "failed: 上游超时",
      createdAt: "2026-11-08T01:00:00.000Z",
    },
    {
      id: 5,
      job: "daily-config:workbuddy-cn",
      ownerId: 1,
      success: true,
      durationMs: 0,
      detail: "admin#1 更新凭据",
      createdAt: "2026-11-07T01:00:00.000Z",
    },
    {
      id: 4,
      job: "daily:workbuddy-cn",
      ownerId: 1,
      success: false,
      durationMs: 700,
      detail: "failed: 网络错误",
      createdAt: "2026-11-06T01:00:00.000Z",
    },
    {
      id: 3,
      job: "daily:other-site",
      ownerId: 1,
      success: true,
      durationMs: 300,
      detail: "success: 完成",
      createdAt: "2026-11-05T01:00:00.000Z",
    },
    {
      id: 2,
      job: "daily-config:other-site",
      ownerId: 1,
      success: true,
      durationMs: 0,
      detail: "admin#1 更新凭据",
      createdAt: "2026-11-04T01:00:00.000Z",
    },
    {
      id: 1,
      job: "daily:workbuddy-cn",
      ownerId: 1,
      success: true,
      durationMs: 500,
      detail: "success: 完成",
      createdAt: "2026-11-03T01:00:00.000Z",
    },
  ];
  let nextId = 100;
  const configurations = [];
  const cleared = [];
  const executed = [];
  const toggled = [];
  const globalStates = [];
  const listReads = [];
  const stateRows = [
    {
      id: "1:workbuddy-cn",
      lastCompletedDate: "2026-11-08",
      leaseUntil: null,
    },
  ];

  const State = {
    async findAll({ where, attributes }) {
      listReads.push({ type: "states", where, attributes });
      return stateRows.filter((row) => matches(row, where));
    },
    async findOrCreate({ where, defaults }) {
      const created = { id: where.id, ...defaults };
      globalStates.push(created);
      return [created, true];
    },
    async update() {
      return [0];
    },
  };

  const Run = {
    async create(value) {
      const row = {
        id: nextId++,
        createdAt: new Date().toISOString(),
        ...value,
      };
      runRows.unshift(row);
      return row;
    },
    async findAll({ where, limit, offset, group, attributes }) {
      const rows = sortRuns(runRows.filter((row) => matches(row, where)));
      if (group) {
        listReads.push({ type: "groups", group, attributes });
        const groups = new Map();
        for (const row of rows) {
          const current = groups.get(row.job) || {
            job: row.job, latestId: row.id, completedId: null, failedId: null,
          };
          if (!row.success) current.failedId ??= row.id;
          else if (!/^(pending|manual|inactive|skipped): /.test(row.detail))
            current.completedId ??= row.id;
          groups.set(row.job, current);
        }
        return [...groups.values()];
      }
      if (limit === undefined) {
        listReads.push({ type: "runs", where });
        return rows;
      }
      return rows.slice(offset, offset + limit);
    },
    async count({ where }) {
      return runRows.filter((row) => matches(row, where)).length;
    },
  };

  const service = {
    configure: async (ownerId, id, value) => {
      configurations.push({ ownerId, id, value });
      return { task: id, ownerId, configured: true };
    },
    clear: async (ownerId, id) => {
      cleared.push({ ownerId, id });
      return { task: id, ownerId, configured: false };
    },
    setEnabled: async (ownerId, id, enabled) => {
      toggled.push({ ownerId, id, enabled });
      return { task: id, ownerId, enabled };
    },
    catchUp: async (ownerId, tasks) => {
      executed.push({ ownerId, tasks });
      return { success: false, results: [{ task: tasks[0].id, status: "failed" }] };
    },
    runOne: async (ownerId, id, options) => {
      executed.push({ ownerId, id, options });
      return {
        success: false,
        results: [
          {
            task: id,
            ownerId,
            status: "failed",
            summary: "上游超时",
            recorded: true,
          },
        ],
      };
    },
    runAll: async () => {
      throw new Error("admin 路由不应触发整轮执行");
    },
  };

  const modules = {
    "../models/dailyTaskState": State,
    "../models/cronRun": Run,
    "../services/daily": {
      tasks: [
        task,
        unconfiguredTask,
        require("../services/daily/workbuddyTravel"),
        require("../services/daily/modelscope"),
        require("../services/daily/apifuli"),
        require("../services/daily/xingchi"),
        require("../services/daily/12zx"),
        require("../services/daily/minimax"),
        require("../services/daily/lingxi"),
        require("../services/daily/lobsterai"),
        require("../services/daily/teleagent"),
        ...require("../services/daily/newApi"),
        require("../services/daily/neteaseMusic"),
        require("../services/daily/rainyun"),
        require("../services/daily/nodeloc"),
      ],
      globalTasks: [
        {
          id: "stock-digest",
          name: "策略选股日报",
          description: "工作日生成策略报告并发送到每个超管邮箱",
          timeZone: "Asia/Shanghai",
          executor: "global",
          requiresCredentials: false,
          credentialFields: [],
          run: async () => ({
            success: true,
            status: "success",
            summary: "发送 1 封",
          }),
        },
      ],
      dayKey: () => "2026-11-08",
      accountId: (ownerId, taskId) => `${ownerId}:${taskId}`,
      createDailyTaskService: () => service,
    },
    "../middleware/auth": {
      authMiddleware(req, res, next) {
        const authorization = req.headers.authorization;
        if (authorization === "Bearer super") {
          req.user = { id: 1, username: "root", role: "super_admin" };
          return next();
        }
        if (authorization === "Bearer admin") {
          req.user = { id: 2, username: "manager", role: "admin" };
          return next();
        }
        return res.status(401).json({ success: false, error: "未授权" });
      },
    },
    "../middleware/superAdmin": {
      superAdminOnly(req, res, next) {
        if (req.user?.role !== "super_admin")
          return res.status(403).json({ success: false, error: "需要超级管理员权限" });
        next();
      },
    },
  };

  const routerPath = require.resolve("../routes/daily");
  const previous = new Map([[routerPath, require.cache[routerPath]]]);
  for (const [name, exports] of Object.entries(modules)) {
    const path = require.resolve(name);
    previous.set(path, require.cache[path]);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  }
  delete require.cache[routerPath];

  const app = express();
  app.use(express.json());
  app.use("/api/daily", require(routerPath));
  app.use((error, req, res, next) => {
    res.status(error.status || 500).json({
      success: false,
      error: error.message,
      code: error.code,
    });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/daily`;
  try {
    await run({
      request: (path, options = {}) =>
        fetch(`${base}${path}`, {
          ...options,
          headers: {
            Authorization: "Bearer super",
            ...(options.headers || {}),
          },
        }),
      runRows,
      stateRows,
      listReads,
      configurations,
      cleared,
      executed,
      toggled,
      globalStates,
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const [path, value] of previous) {
      if (value) require.cache[path] = value;
      else delete require.cache[path];
    }
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  }
}

test("超管后台要求登录且只允许超级管理员", async () => {
  await withRouter(async ({ request }) => {
    assert.equal((await request("/admin/tasks", { headers: { Authorization: "" } })).status, 401);
    assert.equal(
      (await request("/admin/tasks", { headers: { Authorization: "Bearer admin" } })).status,
      403,
    );
    assert.equal((await request("/admin/tasks")).status, 200);
  });
});

test("任务列表只返回状态与字段元数据，不泄露凭据", async () => {
  await withRouter(async ({ request }) => {
    const response = await request("/admin/tasks");
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes("credentials"));
    const body = JSON.parse(text);
    const item = body.data.items[0];
    assert.equal(item.id, "workbuddy-cn");
    assert.equal(item.configured, true);
    assert.equal(item.ownerId, 1);
    assert.equal(item.todayCompleted, true);
    assert.equal(item.lastRun.id, 6);
    assert.equal(item.lastRun.success, false);
    assert.equal(item.lastRun.status, "failed");
    assert.equal(item.lastRun.detail, "上游超时");
    assert.equal(item.ranToday, true);
    assert.equal(item.lastRun.durationMs, 800);
    assert.equal(item.lastSuccessAt, "2026-11-03T01:00:00.000Z");
    assert.equal(item.lastFailureAt, "2026-11-08T01:00:00.000Z");
    assert.deepEqual(item.credentialFields, task.credentialFields);

    const unconfigured = body.data.items.find((row) => row.id === "juejin");
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.enabled, true);
    const ms = body.data.items.find((row) => row.id === "modelscope");
    assert.equal(ms.configured, false);
    assert.equal(ms.credentialFields[0].type, "password");
    const travel = body.data.items.find((row) => row.id === "workbuddy-travel");
    assert.equal(travel.configured, true);
    assert.equal(travel.credentialSourceName, task.name);
    assert.equal(travel.credentialSource, task.id);
    assert.equal(travel.todayCompleted, false);
    assert.deepEqual(travel.credentialFields, []);
  });
});

test("任务列表只查三批，复用凭据状态，按归属与任务挑选记录", async () => {
  await withRouter(async ({ request, runRows, stateRows, listReads }) => {
    Object.assign(stateRows[0], { enabled: false, leaseUntil: new Date(Date.now() + 60000) });
    stateRows.push({ id: "2:apifuli", enabled: true });
    for (const [i, detail] of [null, "inactive: 暂停", "skipped: 跳过", "pending: 进行中"].entries()) {
      runRows.push({
        id: 11 + i,
        job: "daily:apifuli",
        ownerId: 1,
        success: true,
        detail,
        createdAt: `2026-11-0${i + 1}T00:00:00.000Z`,
      });
    }
    runRows.push({ id: 15, job: "daily:apifuli", ownerId: 2, success: false, detail: "其他账号" });
    const { data } = await (await request("/admin/tasks")).json();
    assert.equal(data.items.length, 18);
    assert.deepEqual(listReads.map((read) => read.type), ["states", "groups", "runs"]);
    assert.deepEqual(listReads[0].attributes, ["id", "enabled", "lastCompletedDate", "leaseUntil"]);
    assert.equal(new Set(listReads[0].where.id[Op.in]).size, data.items.length);
    assert.deepEqual(listReads[1].group, ["job"]);
    assert.deepEqual(listReads[2].where.id[Op.in].sort((a, b) => a - b), [1, 6, 11, 14]);
    const travel = data.items.find((item) => item.id === "workbuddy-travel");
    assert.equal(travel.running, true);
    assert.equal(travel.enabled, false);
    const fuli = data.items.find((item) => item.id === "apifuli");
    assert.equal(fuli.configured, false);
    assert.equal(fuli.lastRun.id, 14);
    assert.equal(fuli.lastFailureAt, null);
    assert.equal(fuli.lastSuccessAt, "2026-11-01T00:00:00.000Z");
  });
});

test("没有日志时只读状态和分组，不回查空主键集", async () => {
  await withRouter(async ({ request, runRows, listReads }) => {
    runRows.length = 0;
    const { data } = await (await request("/admin/tasks")).json();
    assert.deepEqual(listReads.map((read) => read.type), ["states", "groups"]);
    assert.ok(data.items.every((item) => item.lastRun === null && item.lastSuccessAt === null && item.lastFailureAt === null));
  });
});

test("后台展示的北京时间与两个调度器的计划一致，周日不要求日报完成", async () => {
  await withRouter(async ({ request }) => {
    const { data } = await (await request("/admin/tasks")).json();
    const tasks = Object.fromEntries(data.items.map((row) => [row.id, row]));
    const crons = require("../vercel.json").crons;
    const schedule = (path) => crons.find((row) => row.path === path).schedule;
    assert.equal(schedule("/api/daily/run"), "30 0 * * *");
    assert.equal(schedule("/api/daily/morning-alerts"), "0 2 * * *");
    assert.equal(schedule("/api/daily/collect"), "0 7 * * *");
    assert.equal(schedule("/api/stock-digest/run"), "30 0 * * 1-5");
    const workflow = require("node:fs").readFileSync(
      require("node:path").join(
        __dirname,
        "../.github/workflows/juejin-checkin.yml",
      ),
      "utf8",
    );
    assert.match(workflow, /cron: "30 0 \* \* \*"/);
    assert.equal(tasks["workbuddy-cn"].schedule, "每天 08:30");
    assert.equal(tasks.modelscope.schedule, "每天 08:30");
    assert.equal(tasks["12zx"].site.href, "https://api.12zx.net/topup");
    assert.equal(tasks["12zx"].site.credentialHref, "https://api.12zx.net/settings?tab=tokens");
    assert.equal(tasks.nodeloc.site.href, "https://www.nodeloc.com/points");
    const sites = Object.values(tasks).filter(item => item.id.startsWith("newapi-"));
    assert.deepEqual(sites.map((site) => site.id), [
      "newapi-zfb", "newapi-rplay", "newapi-bytejump",
    ]);
    assert.deepEqual(sites.filter(item => item.site.manualCheckin).map(item => item.id), ["newapi-bytejump"]);
    for (const item of sites) {
      assert.equal(item.executor, "server");
      assert.equal(item.schedule, "每天 08:30");
      assert.equal(item.configured, false);
      assert.match(item.site.href, /^https:\/\/[^/]+\/wallet$/);
      assert.equal(new URL(item.site.href).origin, new URL(item.site.credentialHref).origin);
      assert.deepEqual(item.credentialFields.map(f => [f.key, f.type, f.required]), [["accessToken", "password", true]]);
    }
    for (const [id, keys] of Object.entries({
      apifuli: ["accessToken", "refreshToken"],
      xingchi: ["accessToken", "refreshToken"],
      "12zx": ["accessToken"],
      minimax: [],
      "wps-lingxi": ["wps_sid"],
      lobsterai: ["accessToken", "refreshToken"],
      teleagent: ["operationToken"],
      "netease-music": ["cookie"],
      rainyun: ["apiKey"],
      nodeloc: ["nl_session"],
    })) {
      const item = tasks[id];
      assert.equal(item.schedule, "每天 08:30");
      assert.equal(item.executor, "server");
      assert.equal(item.configured, false);
      assert.deepEqual(item.credentialFields.map((field) => field.key), keys);
      for (const field of item.credentialFields) {
        assert.equal(field.type, "password");
        assert.equal(field.required, field.key !== "refreshToken");
      }
    }
    assert.equal(tasks["workbuddy-travel"].schedule, "08:30 派猫 · 15:00 领奖");
    assert.equal(tasks.juejin.schedule, "每天 08:30");
    assert.equal(tasks.juejin.executor, "worker");
    assert.match(workflow, /node run\.js juejin/);
    assert.equal(tasks["stock-digest"].schedule, "周一至周五 08:30");
    assert.equal(tasks["stock-digest"].scheduledToday, false);
    assert.equal(tasks["workbuddy-travel"].scheduledToday, true);
  });
});

test("执行日志按完成、待领奖、待验证、跳过和失败分别计数并保留账号隔离", async () => {
  await withRouter(async ({ request, runRows }) => {
    for (const [i, status] of [
      "pending",
      "inactive",
      "skipped",
      "manual",
      "already_done",
    ].entries()) {
      runRows.push({
        id: 100 + i,
        job: "daily:workbuddy-travel",
        ownerId: 1,
        success: true,
        detail: status + ": 测试摘要",
        createdAt: "2026-11-08T01:30:00.000Z",
      });
    }
    for (const [result, total] of Object.entries({
      completed: 3,
      skipped: 2,
      manual: 1,
      pending: 1,
      failed: 2,
    })) {
      const { data } = await (
        await request("/admin/logs?result=" + result + "&limit=1")
      ).json();
      assert.equal(data.total, total, result);
      assert.equal(data.items.length, 1);
      assert.equal(data.items[0].ownerId, 1);
    }
    const { data } = await (await request("/admin/tasks")).json();
    assert.equal(
      data.items.find((row) => row.id === "workbuddy-travel").lastRun.detail,
      "测试摘要",
    );
    assert.equal((await request("/admin/logs?result=other")).status, 400);
  });
});

test("新站点待验证不计入已完成或派猫待领奖", async () => {
  await withRouter(async ({ request, runRows, stateRows }) => {
    stateRows.push({ id: "1:newapi-bytejump", enabled: true });
    runRows.push({
      id: 37, job: "daily:newapi-bytejump", ownerId: 1, success: true, durationMs: 120,
      detail: "manual: 请在官网完成验证", createdAt: "2026-11-08T01:30:00.000Z",
    });
    const { data } = await (await request("/admin/tasks")).json();
    const item = data.items.find(row => row.id === "newapi-bytejump");
    assert.equal(item.lastRun.status, "manual");
    assert.equal(item.todayCompleted, false);
    assert.equal(item.pending, false);
    assert.equal(item.lastSuccessAt, null);
    assert.equal(item.lastFailureAt, null);
  });
});

test("旅行待领奖可以和签到当日已完成同时显示", async () => {
  await withRouter(async ({ request, runRows }) => {
    runRows.push({
      id: 21,
      job: "daily:workbuddy-travel",
      ownerId: 1,
      success: true,
      durationMs: 100,
      detail: "pending: 猫咪已出发",
      createdAt: "2026-11-08T01:30:00.000Z",
    });
    const { data } = await (await request("/admin/tasks")).json();
    const travel = data.items.find((item) => item.id === "workbuddy-travel");
    assert.equal(travel.pending, true);
    assert.equal(travel.lastRun.pending, true);
    assert.equal(travel.lastSuccessAt, null);
    assert.equal(travel.todayCompleted, false);
    assert.equal(data.items[0].todayCompleted, true);
  });
});

test("后台检查旅行奖励仅传入领奖选项", async () => {
  await withRouter(async ({ request, executed }) => {
    const response = await request("/admin/tasks/workbuddy-travel/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collectOnly: true }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(executed, [
      {
        ownerId: 1,
        id: "workbuddy-travel",
        options: { force: false, collectOnly: true },
      },
    ]);
  });
});

test("股票日报作为全局任务出现在每日任务列表和执行日志里", async () => {
  await withRouter(async ({ request, runRows }) => {
    runRows.unshift({
      id: 50,
      job: "daily:stock-digest",
      ownerId: null,
      success: true,
      durationMs: 1200,
      detail: "评估 7 批，发送 1 封",
      createdAt: "2026-11-08T02:30:00.000Z",
    });

    const body = await (await request("/admin/tasks")).json();
    const digest = body.data.items.find((item) => item.id === "stock-digest");
    assert.ok(digest, "全局任务必须出现在任务列表");
    assert.equal(digest.requiresCredentials, false);
    assert.equal(digest.executor, "global");
    assert.equal(digest.todayCompleted, true);
    assert.equal(digest.lastRun.detail, "评估 7 批，发送 1 封");

    const all = await (await request("/admin/logs")).json();
    assert.ok(all.data.items.some((row) => row.task === "stock-digest"));

    const filtered = await (await request("/admin/logs?task=stock-digest")).json();
    assert.equal(filtered.data.total, 1);
    assert.equal(filtered.data.items[0].detail, "评估 7 批，发送 1 封");
  });
});

test("全局任务的开关与立即执行走自己的分支，不经过凭据服务", async () => {
  await withRouter(async ({ request, globalStates, executed }) => {
    const put = await request("/admin/tasks/stock-digest/enabled", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(put.status, 200);
    const toggledBody = await put.json();
    assert.equal(toggledBody.data.enabled, false);
    assert.deepEqual(globalStates, [
      {
        id: "1:stock-digest",
        ownerId: 1,
        taskId: "stock-digest",
        credentials: "",
        enabled: false,
      },
    ]);
    assert.equal(executed.length, 0, "全局任务不该被当作凭据任务执行");

    const run = await request("/admin/tasks/stock-digest/run", {
      method: "POST",
    });
    assert.equal(run.status, 200);
    const runBody = await run.json();
    assert.equal(runBody.data.success, true);
    assert.equal(runBody.data.results[0].task, "stock-digest");
    assert.equal(runBody.data.results[0].status, "success");
    assert.equal(runBody.data.results[0].ownerId, null);
  });
});

test("任务开关只接受布尔值，并把状态交给签到服务", async () => {
  await withRouter(async ({ request, toggled }) => {
    const bad = await request("/admin/tasks/workbuddy-cn/enabled", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: "yes" }),
    });
    assert.equal(bad.status, 400);

    const ok = await request("/admin/tasks/workbuddy-cn/enabled", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(toggled, [
      { ownerId: 1, id: "workbuddy-cn", enabled: false },
    ]);
  });
});

test("有道授权仅对本机超管开放，保存后发送完成事件并记录审计", async (t) => {
  const login = require("../services/daily/lobsteraiLogin");
  const value = { accessToken: "secret-access", refreshToken: "secret-refresh" };
  const authorize = t.mock.method(login, "authorize", async ({ onReady }) => {
    onReady("https://lobsterai.youdao.com/portal#/login?state=test");
    return value;
  });
  await withRouter(async ({ request, configurations, runRows }) => {
    const path = "/admin/login/lobsterai";
    for (const headers of [
      { Authorization: "Bearer admin" },
      { "X-Forwarded-For": "203.0.113.10" },
    ]) {
      assert.equal((await request(path, { method: "POST", headers })).status, 403);
    }
    assert.equal(authorize.mock.callCount(), 0);
    const { data } = await (await request("/admin/tasks")).json();
    assert.equal(data.items.find((item) => item.id === "lobsterai").localLogin, true);
    const response = await request(path, { method: "POST" });
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const text = await response.text();
    assert.doesNotMatch(text, /secret|accessToken|refreshToken/);
    assert.match(text, /"type":"authorize".*\n\ndata: {"type":"saved"}/);
    assert.deepEqual(configurations, [{ ownerId: 1, id: "lobsterai", value }]);
    const audit = runRows.find((row) => row.job === "daily-config:lobsterai");
    assert.equal(audit.detail, "admin#1 授权登录");
  });
});

test("MiniMax 设备授权支持线上超管，事件流只传确认码、网址和结果", async (t) => {
  const value = { accessToken: "secret-access", refreshToken: "secret-refresh", userId: "private", expiresAt: Date.now() + 3600000 };
  const url = "https://account.minimax.cn/device";
  const authorize = t.mock.method(require("../services/daily/minimaxLogin"), "authorize", async ({ onReady }) => {
    onReady(url, "AB-CD");
    return value;
  });
  await withRouter(async ({ request, configurations, runRows }) => {
    const path = "/admin/login/minimax";
    const headers = { "X-Forwarded-For": "203.0.113.10" };
    const denied = await request(path, { method: "POST", headers: { ...headers, Authorization: "Bearer admin" } });
    assert.equal(denied.status, 403);
    assert.equal(authorize.mock.callCount(), 0);
    const response = await request(path, { method: "POST", headers });
    assert.match(response.headers.get("cache-control"), /no-store/);
    const events = (await response.text()).trim().split("\n\n").map((line) => JSON.parse(line.slice(6)));
    assert.deepEqual(events, [{ type: "authorize", url, userCode: "AB-CD" }, { type: "saved" }]);
    assert.deepEqual(configurations, [{ ownerId: 1, id: "minimax", value }]);
    assert.equal(runRows.find((row) => row.job === "daily-config:minimax").detail, "admin#1 授权登录");
  });
});

test("授权失败时不覆盖凭据，后台响应隐藏内部错误", async (t) => {
  t.mock.method(require("../services/daily/lobsteraiLogin"), "authorize", async () => {
    throw new Error("sensitive details");
  });
  await withRouter(async ({ request, configurations }) => {
    const response = await request("/admin/login/lobsterai", { method: "POST" });
    const text = await response.text();
    assert.match(text, /"type":"error"/);
    assert.doesNotMatch(text, /sensitive details/);
    assert.deepEqual(configurations, []);
  });
});

test("超管保存凭据并写入审计，响应不回显密钥", async () => {
  await withRouter(async ({ request, configurations, runRows }) => {
    const value = { accessToken: "secret-access", refreshToken: "secret-refresh" };
    const response = await request("/admin/credentials/workbuddy-cn", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(value.accessToken) && !text.includes(value.refreshToken));
    assert.deepEqual(configurations, [
      { ownerId: 1, id: "workbuddy-cn", value },
    ]);
    const audit = runRows.find((row) => row.job === "daily-config:workbuddy-cn");
    assert.ok(audit);
    assert.equal(audit.detail, "admin#1 更新凭据");
  });
});

test("超管清除凭据并写入审计", async () => {
  await withRouter(async ({ request, cleared, runRows }) => {
    const response = await request("/admin/credentials/workbuddy-cn", { method: "DELETE" });
    assert.equal(response.status, 200);
    assert.deepEqual(cleared, [{ ownerId: 1, id: "workbuddy-cn" }]);
    const audit = runRows.find((row) => row.detail === "admin#1 清除凭据");
    assert.ok(audit);
    assert.equal(audit.job, "daily-config:workbuddy-cn");
  });
});

test("后台批量补跑只使用当前超管身份，整批交给服务处理", async () => {
  await withRouter(async ({ request, executed }) => {
    const tasks = [{ id: "workbuddy-cn" }, { id: "workbuddy-travel", collectOnly: true }];
    const submit = (Authorization) => request("/admin/tasks/catch-up", {
      method: "POST",
      headers: { Authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ ownerId: 2, tasks }),
    });
    assert.equal((await submit("")).status, 401);
    assert.equal((await submit("Bearer admin")).status, 403);
    const response = await submit("Bearer super");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.data.success, false);
    assert.deepEqual(executed, [{ ownerId: 1, tasks }]);
  });
});

test("立即执行只跑指定任务，并原样返回失败原因", async () => {
  await withRouter(async ({ request, executed }) => {
    const response = await request("/admin/tasks/workbuddy-cn/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.data.success, false);
    assert.equal(body.data.results[0].status, "failed");
    assert.equal(body.data.results[0].summary, "上游超时");
    assert.deepEqual(executed, [
      { ownerId: 1, id: "workbuddy-cn", options: { force: true } },
    ]);
  });
});

test("执行日志按站点与结果过滤，并排除配置审计", async () => {
  await withRouter(async ({ request }) => {
    const filtered = await request("/admin/logs?task=workbuddy-cn&success=false&limit=1");
    assert.equal(filtered.status, 200);
    const body = await filtered.json();
    assert.equal(body.data.total, 2);
    assert.equal(body.data.items.length, 1);
    assert.equal(body.data.items[0].task, "workbuddy-cn");
    assert.equal(body.data.items[0].success, false);

    const all = await (await request("/admin/logs")).json();
    assert.equal(all.data.total, 4);
    assert.ok(all.data.items.every((item) => !item.task.includes("config")));
  });
});

test("操作记录只读取配置审计任务", async () => {
  await withRouter(async ({ request }) => {
    const response = await request("/admin/audits");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.total, 2);
    assert.ok(body.data.items.every((item) => item.detail.startsWith("admin#1")));
  });
});

test("分页参数非法时返回 400", async () => {
  await withRouter(async ({ request }) => {
    assert.equal((await request("/admin/logs?limit=0")).status, 400);
    assert.equal((await request("/admin/logs?offset=-1")).status, 400);
    assert.equal((await request("/admin/logs?success=maybe")).status, 400);
    assert.equal((await request("/admin/logs?task=bad%20id")).status, 400);
  });
});
