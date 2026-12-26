const test = require("node:test");
const assert = require("node:assert/strict");
const { Op } = require("sequelize");
const {
  encryptCredentials,
  decryptCredentials,
  encryptionKey,
  TaskError,
} = require("../utils/taskCredentials");
const { createDailyTaskService, dayKey } = require("../services/daily");
const { notifyTaskFailures } = require("../services/daily/notify");
const { createMorningAlerts } = require("../services/daily/morning");
const mail = require("../utils/mail");
const recipients = require("../utils/notificationRecipients");
const workbuddy = require("../services/daily/workbuddy");

const token = (sub = "test-user", nonce = "a") =>
  `e30.${Buffer.from(JSON.stringify({ sub, nonce })).toString("base64url")}.signature`;
const credentials = {
  accessToken: token(),
  refreshToken: "test-refresh-token",
};
function key(t) {
  const previous = process.env.DAILY_ENCRYPTION_KEY;
  process.env.DAILY_ENCRYPTION_KEY = "ab".repeat(32);
  t.after(() => {
    if (previous === undefined) delete process.env.DAILY_ENCRYPTION_KEY;
    else process.env.DAILY_ENCRYPTION_KEY = previous;
  });
}
function reply(data, code = 0, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ code, data }),
  };
}
async function runProvider(responses, saveCredentials = async () => {}) {
  const calls = [];
  const result = await workbuddy.run({
    credentials,
    signal: new AbortController().signal,
    saveCredentials,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const next = responses.shift();
      assert.ok(next, `unexpected request ${url}`);
      return next;
    },
  });
  return { result, calls };
}

test("凭据加密具有随机性，并绑定账号和服务；错误密钥或篡改不能解密", (t) => {
  key(t);
  const a = encryptCredentials(credentials, "id", "provider");
  const b = encryptCredentials(credentials, "id", "provider");
  assert.notEqual(a, b);
  assert.ok(!a.includes(credentials.refreshToken));
  assert.deepEqual(decryptCredentials(a, "id", "provider"), credentials);
  assert.throws(() => decryptCredentials(a, "another", "provider"), /无法解密/);
  assert.throws(() => decryptCredentials(a, "id", "another"), /无法解密/);
  const parts = a.split(".");
  const data = Buffer.from(parts[3], "base64");
  data[0] ^= 1;
  parts[3] = data.toString("base64");
  assert.throws(
    () => decryptCredentials(parts.join("."), "id", "provider"),
    /无法解密/,
  );
  process.env.DAILY_ENCRYPTION_KEY = "cd".repeat(32);
  assert.throws(() => decryptCredentials(a, "id", "provider"), /无法解密/);
});

test("缺失和非法加密密钥拒绝保存，不回退为明文", (t) => {
  key(t);
  for (const value of [undefined, "", "short", "zz".repeat(32)]) {
    if (value === undefined) delete process.env.DAILY_ENCRYPTION_KEY;
    else process.env.DAILY_ENCRYPTION_KEY = value;
    assert.throws(encryptionKey, /密钥未配置或格式错误/);
  }
});

test("WorkBuddy 今日已签或活动未开放时，不发领取及活跃请求", async () => {
  for (const state of [
    { active: false },
    { active: true, today_checked_in: true },
  ]) {
    const { result, calls } = await runProvider([reply(state)]);
    assert.equal(calls.length, 1);
    assert.equal(result.status, state.active ? "already_done" : "inactive");
  }
});

test("WorkBuddy 使用真实状态回读确认，且只访问签到相关接口", async () => {
  const { result, calls } = await runProvider([
    reply({ active: true, today_checked_in: false }),
    reply({ credit: 10 }),
    reply({ active: true, today_checked_in: true }),
  ]);
  assert.equal(result.status, "success");
  assert.deepEqual(
    calls.map((c) => new URL(c.url).pathname),
    [
      "/v2/billing/meter/checkin-activity-status",
      "/v2/billing/meter/daily-checkin",
      "/v2/billing/meter/checkin-activity-status",
    ],
  );
  for (const { options } of calls) {
    assert.equal(
      options.headers.Authorization,
      `Bearer ${credentials.accessToken}`,
    );
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test("空 200 和未回读确认不能冒充签到成功", async () => {
  await assert.rejects(
    () =>
      runProvider([
        reply({ active: true, today_checked_in: false }),
        reply({}),
        reply({ active: true, today_checked_in: false }),
      ]),
    /尚未确认/,
  );
  await assert.rejects(() => runProvider([reply({})]), /字段不完整/);
});

test("401 续期后先保存新令牌，后续请求使用新 AT", async () => {
  const fresh = {
    accessToken: token("test-user", "new"),
    refreshToken: "rotated-refresh",
  };
  let saved = false;
  const responses = [
    reply({}, 401, 401),
    reply(fresh),
    reply({ active: true, today_checked_in: true }),
  ];
  const calls = [];
  const result = await workbuddy.run({
    credentials,
    signal: new AbortController().signal,
    saveCredentials: async (value) => {
      assert.deepEqual(value, fresh);
      saved = true;
    },
    fetchImpl: async (url, options) => {
      calls.push(url);
      if (calls.length === 3) {
        assert.equal(saved, true);
        assert.equal(
          options.headers.Authorization,
          `Bearer ${fresh.accessToken}`,
        );
      }
      return responses.shift();
    },
  });
  assert.equal(result.status, "already_done");
  assert.equal(
    calls[1],
    "https://copilot.tencent.com/v2/plugin/auth/token/refresh",
  );
});

test("网关返回 HTML 401 页面时走续期分支，而不是报网络错误", async () => {
  // 真实上游：AT 失效时 APISIX/openresty 在业务接口之前拦截，
  // 返回 text/html 的 401 页面，response.json() 会抛 SyntaxError。
  const html401 = (status = 401) => ({
    ok: false,
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token \'<\', "<html>" is not valid JSON');
    },
  });
  const fresh = {
    accessToken: token("test-user", "new"),
    refreshToken: "rotated-refresh",
  };
  const calls = [];
  const result = await workbuddy.run({
    credentials,
    signal: new AbortController().signal,
    saveCredentials: async () => {},
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 1) return html401();
      if (calls.length === 2) return reply(fresh);
      return reply({ active: true, today_checked_in: true });
    },
  });
  assert.equal(result.status, "already_done");
  assert.equal(
    calls[1],
    "https://copilot.tencent.com/v2/plugin/auth/token/refresh",
  );
});

test("HTML 401 且续期后仍失败时，报登录失效而不是网络错误", async () => {
  const html401 = {
    ok: false,
    status: 401,
    json: async () => {
      throw new SyntaxError('Unexpected token \'<\', "<html>" is not valid JSON');
    },
  };
  await assert.rejects(
    () =>
      workbuddy.run({
        credentials,
        signal: new AbortController().signal,
        saveCredentials: async () => {},
        fetchImpl: async (url) => {
          if (url.includes("copilot.tencent.com"))
            return reply({ accessToken: token(), refreshToken: "new" });
          return html401;
        },
      }),
    (error) =>
      error.code === "WORKBUDDY_AUTH_EXPIRED" &&
      !error.message.includes("超时"),
  );
});

test("传输层失败才报网络错误，且区分超时与网络不可用", async () => {
  const timeout = new Error("aborted");
  timeout.name = "TimeoutError";
  await assert.rejects(
    () =>
      workbuddy.run({
        credentials,
        signal: new AbortController().signal,
        saveCredentials: async () => {},
        fetchImpl: async () => {
          throw timeout;
        },
      }),
    (error) =>
      error.code === "WORKBUDDY_NETWORK_ERROR" && /超时/.test(error.message),
  );
  await assert.rejects(
    () =>
      workbuddy.run({
        credentials,
        signal: new AbortController().signal,
        saveCredentials: async () => {},
        fetchImpl: async () => {
          throw new TypeError("fetch failed");
        },
      }),
    (error) =>
      error.code === "WORKBUDDY_NETWORK_ERROR" && /网络不可用/.test(error.message),
  );
});

test("非 401 的非 JSON 响应报格式异常，不误判成网络错误", async () => {
  await assert.rejects(
    () =>
      workbuddy.run({
        credentials,
        signal: new AbortController().signal,
        saveCredentials: async () => {},
        fetchImpl: async () => ({
          ok: false,
          status: 502,
          json: async () => {
            throw new SyntaxError("Unexpected token '<'");
          },
        }),
      }),
    (error) => error.code === "WORKBUDDY_INVALID_RESPONSE",
  );
});

test("轮换令牌持久化失败时停止，不继续发签到请求", async () => {
  let count = 0;
  await assert.rejects(
    () =>
      workbuddy.run({
        credentials,
        signal: new AbortController().signal,
        saveCredentials: async () => {
          throw new Error("write failed");
        },
        fetchImpl: async () =>
          ++count === 1
            ? reply({}, 401, 401)
            : reply({ accessToken: token(), refreshToken: "new" }),
      }),
    /write failed/,
  );
  assert.equal(count, 2);
});

test("账号受限不刷新、不重试，且错误不回显上游内容", async () => {
  let count = 0;
  await assert.rejects(
    () =>
      workbuddy.run({
        credentials,
        signal: new AbortController().signal,
        saveCredentials: async () => {},
        fetchImpl: async () => {
          count++;
          return reply({ secret: "do-not-log" }, 11140, 403);
        },
      }),
    (error) =>
      error.code === "WORKBUDDY_RESTRICTED" &&
      !error.message.includes("do-not-log"),
  );
  assert.equal(count, 1);
});

test("刷新到不同账号时拒绝保存", async () => {
  await assert.rejects(
    () =>
      runProvider(
        [
          reply({}, 401, 401),
          reply({ accessToken: token("another"), refreshToken: "new" }),
        ],
        () => assert.fail("must not save"),
      ),
    /不同账号/,
  );
});

function matches(row, where) {
  return Reflect.ownKeys(where).every((k) => {
    const value = where[k];
    if (k === Op.and) return value.every((item) => matches(row, item));
    if (k === Op.or) return value.some((item) => matches(row, item));
    if (value && typeof value === "object" && !(value instanceof Date)) {
      if (Op.in in value) return value[Op.in].includes(row[k]);
      if (Op.ne in value) return row[k] !== value[Op.ne];
      if (Op.lte in value)
        return row[k] != null && new Date(row[k]) <= value[Op.lte];
    }
    return row[k] === value;
  });
}
function fixture(run, count = 1) {
  const ownerId = 1;
  const registry = Array.from({ length: count }, (_, i) => ({
    id: String(i),
    name: `站点 ${i}`,
    timeZone: "Asia/Shanghai",
    run,
    validateCredentials: (v) => v,
  }));
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${ownerId}:${i}`,
    ownerId,
    taskId: String(i),
    lastCompletedDate: null,
    leaseUntil: null,
    leaseToken: null,
    credentials: encryptCredentials(
      credentials,
      `${ownerId}:${i}`,
      String(i),
    ),
  }));
  const logs = [];
  const State = {
    findOrCreate: async ({ where, defaults }) => {
      const row = rows.find((r) => r.id === where.id);
      if (row) return [row, false];
      const created = {
        id: where.id,
        lastCompletedDate: null,
        leaseUntil: null,
        leaseToken: null,
        ...defaults,
      };
      rows.push(created);
      return [created, true];
    },
    findByPk: async (id) => {
      const row = rows.find((r) => r.id === id);
      return row ? { ...row } : null;
    },
    findAll: async ({ where }) => rows.filter((row) => matches(row, where)),
    update: async (values, { where }) => {
      const matched = rows.filter((row) => matches(row, where));
      matched.forEach((row) => Object.assign(row, values));
      return [matched.length];
    },
    destroy: async ({ where }) => {
      const matched = rows.filter((row) => matches(row, where));
      for (const row of matched) rows.splice(rows.indexOf(row), 1);
      return matched.length;
    },
  };
  const deps = {
    State,
    Run: {
      findAll: async ({ where }) => logs.filter((row) => matches(row, where)),
      create: async (v) => {
        logs.push(v);
      },
    },
    registry,
    notify: async () => {},
  };
  return { rows, logs, deps, service: createDailyTaskService(deps) };
}

function morningFixture(t, date = "2026-12-25") {
  key(t);
  const f = fixture(undefined, 0);
  const site = {
    ...workbuddy,
    run: async () => {
      throw new TaskError("签到超时");
    },
  };
  f.deps.registry.push(site, require("../services/daily/juejin"));
  f.rows.push({
    id: "1:workbuddy-cn",
    ownerId: 1,
    taskId: site.id,
    credentials: encryptCredentials(credentials, "1:workbuddy-cn", site.id),
    lastCompletedDate: null,
    leaseToken: null,
    leaseUntil: null,
  });
  f.rows.push({ id: "1:juejin", ownerId: 1, taskId: "juejin", enabled: true });
  const alerts = [];
  const deps = {
    ...f.deps,
    now: () => Date.parse(date + "T00:30:00Z"),
    recipients: async () => [{ ownerId: 1 }],
    notify: async (alert) => {
      alerts.push(alert);
      return true;
    },
  };
  const morning = createMorningAlerts(deps);
  const service = createDailyTaskService({ ...deps, morning });
  return { ...f, deps, morning, service, alerts, site };
}

test("工作日三个定时入口合并失败，独立实例并发完成、重复上报和兜底均不重发", async (t) => {
  const { deps, morning, service, alerts } = morningFixture(t);
  const report = () =>
    service.report(1, "juejin", {
      scheduled: true,
      status: "failed",
      summary: "登录失效",
    });
  await report();
  await service.report(1, "juejin", { scheduled: true, status: "skipped" });
  assert.equal(alerts.length, 0);
  await Promise.all([
    service.runAll({ scheduled: true }),
    createMorningAlerts(deps).stock({ success: false, error: "private error" }),
  ]);
  assert.deepEqual(alerts, [
    {
      ownerId: 1,
      failures: [
        { id: "workbuddy-cn", name: workbuddy.name, summary: "签到超时" },
        { id: "juejin", name: "掘金", summary: "登录失效" },
        { id: "stock-digest", name: "策略选股日报", summary: "策略日报生成失败，请查看执行日志" },
      ],
    },
  ]);
  await report();
  await morning.flush();
  assert.equal(alerts.length, 1);
});

test("周末只等启用的来源，下午领奖和手动补跑独立通知", async (t) => {
  const { service, site, alerts } = morningFixture(t, "2026-12-26");
  site.collectLater = true;
  await service.runAll({ scheduled: true });
  assert.equal(alerts.length, 0);
  await service.report(1, "juejin", { scheduled: true, status: "success" });
  assert.equal(alerts.length, 1);
  await service.runAll({ collectOnly: true });
  await service.catchUp(1, [{ id: site.id }]);
  assert.equal(alerts.length, 3);
  assert.ok(alerts.every((a) => a.failures.length === 1 && a.failures[0].id === site.id));
});

test("暂停掘金和日报不等待、不报警，全部正常时不发邮件", async (t) => {
  const { service, site, rows, alerts } = morningFixture(t);
  rows.find((row) => row.taskId === "juejin").enabled = false;
  rows.push({ ownerId: 1, taskId: "stock-digest", enabled: false });
  site.run = async () => ({ status: "success", summary: "签到成功" });
  await service.runAll({ scheduled: true });
  await service.flushMorning();
  assert.equal(alerts.length, 0);
});

test("定时掘金缺失时兜底合并提示，手动上报不充当定时结果，迟到的失败不重发", async (t) => {
  const { morning, service, alerts } = morningFixture(t);
  await service.runAll({ scheduled: true });
  await morning.stock({ success: true });
  await service.report(1, "juejin", { status: "success" });
  assert.equal(alerts.length, 0);
  await service.flushMorning();
  await service.report(1, "juejin", { scheduled: true, status: "failed" });
  assert.equal(alerts.length, 1);
  assert.deepEqual(
    alerts[0].failures.map((f) => f.summary),
    ["签到超时", "未收到本轮执行结果"],
  );
});

test("只通知日报投递失败的归属人，邮件服务返回失败可在兜底时重试", async (t) => {
  const { deps, rows, alerts } = morningFixture(t);
  rows.splice(0);
  const morning = createMorningAlerts({
    ...deps,
    recipients: async () => [{ ownerId: 1 }, { ownerId: 2 }],
    notify: async (payload) => {
      alerts.push(payload);
      return alerts.length > 1;
    },
  });
  await morning.stock({
    success: false,
    result: {
      mails: [
        { ownerId: 1, success: true },
        { ownerId: 2, success: false },
      ],
    },
  });
  assert.deepEqual(
    alerts.map((a) => a.ownerId),
    [2],
  );
  await morning.flush();
  await morning.flush();
  assert.deepEqual(
    alerts.map((a) => a.ownerId),
    [2, 2],
  );
});

test("失败邮件只查询当前归属人，列出所有失败项并转义摘要", async (t) => {
  const recipient = t.mock.method(recipients, "ownerRecipient", async () => ({
    email: "owner@example.test",
  }));
  const send = t.mock.method(mail, "sendHtmlMail", async () => ({ success: true }));
  await notifyTaskFailures({ ownerId: 7, failures: [] });
  assert.equal(recipient.mock.callCount(), 0);
  await notifyTaskFailures({
    ownerId: 7,
    failures: [
      { id: "first", name: "站点 A", summary: "超时 <retry>" },
      { id: "second", name: "站点 B & C", summary: "登录过期" },
    ],
  });
  assert.equal(recipient.mock.callCount(), 1);
  assert.deepEqual(recipient.mock.calls[0].arguments, [7]);
  assert.equal(send.mock.callCount(), 1);
  const [{ to, subject, html }] = send.mock.calls[0].arguments;
  assert.equal(to, "owner@example.test");
  assert.match(subject, /2 项失败/);
  assert.match(html, /站点 A.*超时 &lt;retry&gt;.*站点 B &amp; C.*登录过期/s);
  assert.doesNotMatch(html, /<retry>/);
  await notifyTaskFailures({
    ownerId: 7,
    failures: [{ id: "juejin", name: "掘金", missing: true, summary: "未收到本轮执行结果" }],
  });
  assert.match(send.mock.calls[1].arguments[0].subject, /掘金 未上报/);
});

test("新令牌验证失败不覆盖已有凭据，也不保存新账号", async (t) => {
  key(t);
  const f = fixture(async () => assert.fail("验证时不能领取"));
  const original = f.rows[0].credentials;
  f.deps.registry[0].verifyCredentials = async ({ credentials }) => {
    assert.equal(credentials.accessToken, "invalid");
    throw new TaskError("登录失效", "DAILY_AUTH");
  };
  for (const owner of [1, 2]) {
    await assert.rejects(f.service.configure(owner, "0", { accessToken: "invalid" }), { code: "DAILY_AUTH" });
  }
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0].credentials, original);
  assert.equal(f.logs.length, 0);
});

test("需官网验证时释放租约、不标记完成，手动核对后恢复当天幂等", async (t) => {
  key(t);
  let checked = false;
  const f = fixture(async () => ({status: checked ? "already_done" : "manual", summary: "核对结果"}));
  const result = await f.service.runAll();
  assert.equal(result.success, true);
  assert.equal(result.results[0].status, "manual");
  assert.equal(f.rows[0].lastCompletedDate, null);
  assert.equal(f.rows[0].leaseToken, null);
  assert.match(f.logs[0].detail, /^manual: /);
  checked = true;
  assert.equal((await f.service.runOne(1, "0")).results[0].status, "already_done");
  assert.equal((await f.service.runAll()).results[0].status, "skipped");
});

test("整轮调度仅批量读取一次账号开关，不加载凭据", async (t) => {
  key(t);
  const f = fixture(async () => ({ status: "success", summary: "ok" }), 8);
  const find = t.mock.method(f.deps.State, "findAll");
  const { results } = await f.service.runAll();
  assert.equal(results.length, 8);
  assert.equal(find.mock.callCount(), 1);
  assert.deepEqual(find.mock.calls[0].arguments[0].attributes, ["taskId", "ownerId", "enabled"]);
});

test("同日重复触发与并发实例只允许一次账号任务执行", async (t) => {
  key(t);
  let count = 0;
  const f = fixture(async () => {
    count++;
    await new Promise((r) => setTimeout(r, 10));
    return { status: "success", summary: "完成" };
  });
  await Promise.all([
    f.service.runAll(),
    createDailyTaskService(f.deps).runAll(),
  ]);
  await f.service.runAll();
  assert.equal(count, 1);
  assert.equal(f.logs.length, 1);
  assert.equal(f.rows[0].leaseToken, null);
  assert.ok(f.rows[0].lastCompletedDate);
});

test("失败账号不影响其他任务，错误摘要不包含凭据，失败允许重试", async (t) => {
  key(t);
  let count = 0;
  const f = fixture(async () => {
    if (++count === 1) throw new Error(credentials.refreshToken);
    return { status: "success", summary: "完成" };
  }, 2);
  const result = await f.service.runAll();
  assert.equal(result.success, false);
  assert.deepEqual(
    result.results.map((r) => r.status),
    ["failed", "success"],
  );
  assert.ok(!JSON.stringify(f.logs).includes(credentials.refreshToken));
  assert.equal((await f.service.runAll()).success, true);
  assert.equal(count, 3);
});

test("定时任务结束后只发一封，包含执行失败和调度异常，下一轮不重复通知", async (t) => {
  key(t);
  const f = fixture(async () => ({ status: "success", summary: "完成" }), 6);
  const { registry, State } = f.deps;
  const alerts = [];
  const service = createDailyTaskService({
    ...f.deps,
    notify: async (payload) => alerts.push({ ...payload, logs: f.logs.length }),
  });
  registry[0].run = async () => {
    throw new TaskError("站点超时");
  };
  registry[1].run = async () => ({ status: "manual", summary: "待验证" });
  registry[2].run = async () => ({ status: "pending", summary: "在途" });
  registry[3].run = async () => ({ status: "inactive", summary: "未开放" });
  const find = State.findByPk;
  State.findByPk = async (id) => {
    if (id === "1:4") throw new Error("private error");
    return find(id);
  };
  t.mock.method(console, "error", () => {});
  const result = await service.runAll();
  assert.equal(result.success, false);
  assert.deepEqual(
    result.results.map((r) => r.status),
    ["failed", "manual", "pending", "inactive", "failed", "success"],
  );
  assert.deepEqual(alerts, [
    {
      ownerId: 1,
      logs: 5,
      failures: [
        { id: "0", name: "站点 0", summary: "站点超时" },
        { id: "4", name: "站点 4", summary: "任务执行失败，请检查数据库或上游服务后重试" },
      ],
    },
  ]);
  registry[0].run = registry[5].run;
  State.findByPk = find;
  assert.equal((await service.runAll()).success, true);
  assert.equal(alerts.length, 1);
});

test("同轮失败按超管隔离，一人邮件异常不影响其他人和任务结果", async (t) => {
  key(t);
  const f = fixture(async ({ credentials }) => {
    throw new TaskError(credentials.reason || "归属人一");
  }, 2);
  await f.service.configure(2, "0", { reason: "归属人二" });
  const alerts = [];
  const service = createDailyTaskService({
    ...f.deps,
    notify: async (payload) => {
      alerts.push(payload);
      if (payload.ownerId === 1) throw new Error("邮件服务异常");
    },
  });
  t.mock.method(console, "error", () => {});
  const result = await service.runAll();
  assert.equal(result.success, false);
  assert.deepEqual(
    result.results.map((r) => r.summary),
    ["归属人一", "归属人二", "归属人一"],
  );
  assert.equal(f.logs.length, 3);
  assert.deepEqual(
    alerts.map(({ ownerId, failures }) => [ownerId, failures.map((f) => f.summary)]),
    [
      [1, ["归属人一", "归属人一"]],
      [2, ["归属人二"]],
    ],
  );
});

test("批量补跑串行执行，保留仅领奖和当日去重，部分失败也只汇总一次", async (t) => {
  key(t);
  const events = [];
  const f = fixture(async () => ({ status: "success", summary: "已完成" }), 4);
  const { registry } = f.deps;
  registry[0].collectLater = true;
  registry[0].run = async ({ collectOnly }) => {
    events.push(collectOnly ? "领奖" : "派出");
    throw new TaskError("领取失败");
  };
  registry[1].run = async () => {
    events.push("签到");
    throw new TaskError("签到失败");
  };
  f.rows[2].lastCompletedDate = dayKey(Date.now(), "Asia/Shanghai");
  const service = createDailyTaskService({
    ...f.deps,
    notify: async ({ failures }) => events.push(failures.map((f) => f.summary)),
  });
  for (const items of [
    null,
    [],
    [{ id: "0" }, { id: "0" }],
    [{ id: "1", collectOnly: true }],
    [{ id: "0" }, { id: "stock-digest" }],
  ])
    await assert.rejects(() => service.catchUp(1, items), { status: 400 });
  assert.equal(f.logs.length, 0);
  const result = await service.catchUp(1, [
    { id: "1" },
    { id: "0", collectOnly: true },
    { id: "2", force: true },
    { id: "3" },
  ]);
  assert.equal(result.success, false);
  assert.deepEqual(
    result.results.map((r) => r.status),
    ["failed", "failed", "skipped", "success"],
  );
  assert.deepEqual(events, ["签到", "领奖", ["签到失败", "领取失败"]]);
  assert.equal(f.logs.length, 3);
});

test("租约覆盖整段单任务超时，执行未结束前不会被并发实例抢占", async (t) => {
  key(t);
  let leaseUntil = 0;
  let holder;
  holder = fixture(async () => {
    leaseUntil = new Date(holder.rows[0].leaseUntil).getTime()
    return { status: "success", summary: "完成" }
  });
  await holder.service.runAll();
  // 默认单任务超时 60s；租约必须比它更长（含固定余量），否则任务没跑完就会过期
  assert.ok(
    leaseUntil - Date.now() > 60000,
    `租约只剩 ${leaseUntil - Date.now()}ms`,
  );
});

test("进程遗留租约到期后可恢复，未到期时不执行", async (t) => {
  key(t);
  let count = 0;
  const f = fixture(async () => {
    count++;
    return { status: "inactive", summary: "未开放" };
  });
  f.rows[0].leaseUntil = new Date(Date.now() + 90000);
  await f.service.runAll();
  assert.equal(count, 0);
  f.rows[0].leaseUntil = new Date(Date.now() - 1);
  await f.service.runAll();
  assert.equal(count, 1);
});

test("超时释放租约，迟到的凭据回写被拒绝", async (t) => {
  key(t);
  let save;
  const f = fixture(async (ctx) => {
    save = ctx.saveCredentials;
    return new Promise(() => {});
  });
  const before = f.rows[0].credentials;
  const result = await createDailyTaskService({ ...f.deps, taskMs: 15 }).runAll();
  assert.equal(result.results[0].status, "failed");
  assert.equal(f.rows[0].leaseToken, null);
  await assert.rejects(() =>
    save({ accessToken: "late", refreshToken: "late" }),
  );
  assert.equal(f.rows[0].credentials, before);
});

test("时间不足显式标记未执行任务，不能返回全部成功", async (t) => {
  key(t);
  const f = fixture(() => assert.fail("not enough time"));
  const result = await createDailyTaskService({
    ...f.deps,
    budgetMs: 100,
  }).runAll();
  assert.equal(result.success, false);
  assert.equal(result.results[0].status, "deferred");
});

test("环境变量可覆盖默认时间预算", async (t) => {
  key(t);
  const previous = process.env.DAILY_BUDGET_MS;
  process.env.DAILY_BUDGET_MS = "100";
  t.after(() => {
    if (previous === undefined) delete process.env.DAILY_BUDGET_MS;
    else process.env.DAILY_BUDGET_MS = previous;
  });
  const f = fixture(() => assert.fail("not enough time"));
  const result = await f.service.runAll();
  assert.equal(result.success, false);
  assert.equal(result.results[0].status, "deferred");
});

test("任务成功但执行记录保存失败时如实报告，不重复签到", async (t) => {
  key(t);
  let count = 0;
  const f = fixture(async () => {
    count++;
    return { status: "success", summary: "完成" };
  });
  f.deps.Run.create = async () => {
    throw new Error("database unavailable");
  };
  const result = await f.service.runAll();
  assert.equal(result.success, false);
  assert.equal(result.results[0].recorded, false);
  await f.service.runAll();
  assert.equal(count, 1);
});

test("完成日期按服务时区计算，而非服务器默认时区", () => {
  assert.equal(
    dayKey(Date.parse("2026-11-03T16:01:00Z"), "Asia/Shanghai"),
    "2026-11-04",
  );
});

test("租约归属改变后不能覆盖新执行者的凭据或释放其租约", async (t) => {
  key(t);
  let f;
  f = fixture(async ({ saveCredentials }) => {
    f.rows[0].leaseToken = "new-owner";
    await saveCredentials({ accessToken: "new", refreshToken: "new" });
    return { status: "success", summary: "完成" };
  });
  const before = f.rows[0].credentials;
  const result = await f.service.runAll();
  assert.equal(result.success, false);
  assert.equal(f.rows[0].leaseToken, "new-owner");
  assert.equal(f.rows[0].credentials, before);
  assert.equal(f.rows[0].lastCompletedDate, null);
});

test("领取时失效，续期后发现今日已签就不再次领取", async () => {
  const fresh = { accessToken: token("test-user", "new"), refreshToken: "new" };
  const { result, calls } = await runProvider([
    reply({ active: true, today_checked_in: false }),
    reply({}, 401, 401),
    reply(fresh),
    reply({ active: true, today_checked_in: true }),
    reply({ active: true, today_checked_in: true }),
  ]);
  assert.equal(result.status, "success");
  assert.equal(calls.filter((c) => c.url.endsWith("/daily-checkin")).length, 1);
});

test("第二天直接读取数据库中轮换后的令牌", async (t) => {
  key(t);
  const fresh = {
    accessToken: "rotated-access",
    refreshToken: "rotated-refresh",
  };
  const seen = [];
  const f = fixture(async ({ credentials: value, saveCredentials }) => {
    seen.push(value);
    await saveCredentials(fresh);
    return { status: "success", summary: "完成" };
  });
  let date = Date.parse("2026-11-03T01:00:00Z");
  const service = createDailyTaskService({ ...f.deps, now: () => date });
  await service.runAll();
  date += 86400000;
  await service.runAll();
  assert.deepEqual(seen, [credentials, fresh]);
});

test("重新录入凭据后，当日也可重新核对上游", async (t) => {
  key(t);
  const seen = [];
  const f = fixture(async ({ credentials: value }) => {
    seen.push(value);
    return { status: "success", summary: "完成" };
  });
  await f.service.runAll();
  const changed = {
    accessToken: "relogin-access",
    refreshToken: "relogin-refresh",
  };
  await f.service.configure(1, "0", changed);
  await f.service.runAll();
  assert.deepEqual(seen, [credentials, changed]);
});

test("未录入凭据的个人任务直接跳过，不要求加密密钥", async (t) => {
  key(t);
  const f = fixture(() => assert.fail("not configured"));
  delete process.env.DAILY_ENCRYPTION_KEY;
  f.rows.splice(0);
  f.deps.State.findOrCreate = () => assert.fail("must not access storage");
  const result = await f.service.runAll();
  assert.equal(result.success, true);
  assert.equal(result.results[0].status, "unconfigured");
});

test("首次录入按服务保存密文，响应只有状态；未知服务不能创建记录", async (t) => {
  key(t);
  const f = fixture(() => assert.fail("只录入，不执行"));
  f.rows.splice(0);
  assert.deepEqual(await f.service.configure(1, "0", credentials), {
    task: "0",
    ownerId: 1,
    configured: true,
  });
  assert.equal(f.rows.length, 1);
  assert.ok(!f.rows[0].credentials.includes(credentials.refreshToken));
  assert.deepEqual(
    decryptCredentials(f.rows[0].credentials, "1:0", "0"),
    credentials,
  );
  await assert.rejects(
    () => f.service.configure(1, "unknown", credentials),
    (e) => e.status === 400,
  );
  assert.equal(f.rows.length, 1);
});

test("录入凭据不覆盖运行中的任务；租约过期后重新录入使旧租约失效", async (t) => {
  key(t);
  const f = fixture(() => assert.fail("只录入，不执行"));
  const before = f.rows[0].credentials;
  f.rows[0].leaseToken = "old-owner";
  f.rows[0].leaseUntil = new Date(Date.now() + 90000);
  await assert.rejects(
    () => f.service.configure(1, "0", credentials),
    (e) => e.status === 409,
  );
  assert.equal(f.rows[0].credentials, before);
  f.rows[0].leaseUntil = new Date(Date.now() - 1);
  f.rows[0].lastCompletedDate = "2026-11-03";
  await f.service.configure(1, "0", credentials);
  assert.equal(f.rows[0].leaseToken, null);
  assert.equal(f.rows[0].leaseUntil, null);
  assert.equal(f.rows[0].lastCompletedDate, null);
});

test("加密密钥缺失时不写入凭据，不生成明文记录", async (t) => {
  key(t);
  const f = fixture(() => assert.fail());
  f.rows.splice(0);
  delete process.env.DAILY_ENCRYPTION_KEY;
  await assert.rejects(
    () => f.service.configure(1, "0", credentials),
    /密钥未配置/,
  );
  assert.equal(f.rows.length, 0);
});

test("适配器额外返回的凭据字段不进入执行响应", async (t) => {
  key(t);
  const f = fixture(async () => ({
    status: "success",
    summary: "完成",
    credentials,
  }));
  const result = await f.service.runAll();
  assert.equal(result.results[0].status, "success");
  assert.equal(result.results[0].credentials, undefined);
  assert.ok(!JSON.stringify(result).includes(credentials.refreshToken));
});

test("立即执行只跑指定任务；force 可忽略当日幂等但仍受租约保护", async (t) => {
  key(t);
  let count = 0;
  const f = fixture(async () => {
    count++;
    return { status: "success", summary: "完成" };
  }, 2);
  f.rows[0].lastCompletedDate = dayKey(Date.now(), "Asia/Shanghai");

  const skipped = await f.service.runOne(1, "0");
  assert.equal(skipped.results[0].status, "skipped");
  assert.equal(count, 0);

  const forced = await f.service.runOne(1, "0", { force: true });
  assert.equal(forced.success, true);
  assert.equal(forced.results[0].status, "success");
  assert.equal(count, 1);
  assert.equal(f.rows[1].lastCompletedDate, null);

  f.rows[0].leaseUntil = new Date(Date.now() + 90000);
  const busy = await f.service.runOne(1, "0", { force: true });
  assert.equal(busy.success, true);
  assert.equal(busy.results[0].status, "skipped");
  assert.equal(count, 1);
});

test("清除凭据删除配置记录；执行中拒绝清除；未知任务报 400", async (t) => {
  key(t);
  const f = fixture(() => assert.fail("只清除，不执行"));
  f.rows[0].leaseUntil = new Date(Date.now() + 90000);
  await assert.rejects(
    () => f.service.clear(1, "0"),
    (error) => error.status === 409 && error.code === "DAILY_BUSY",
  );
  assert.equal(f.rows.length, 1);

  f.rows[0].leaseUntil = new Date(Date.now() - 1);
  assert.deepEqual(await f.service.clear(1, "0"), {
    task: "0",
    ownerId: 1,
    configured: false,
  });
  assert.equal(f.rows.length, 0);
  assert.deepEqual(await f.service.clear(1, "0"), {
    task: "0",
    ownerId: 1,
    configured: false,
  });
  await assert.rejects(
    () => f.service.clear(1, "unknown"),
    (error) => error.status === 400,
  );
});

test("同一站点的多个超管凭据互相隔离，定时轮次逐个执行", async (t) => {
  key(t);
  const seen = [];
  const f = fixture(async ({ credentials: value }) => {
    seen.push(value.accessToken);
    return { status: "success", summary: "完成" };
  });
  const otherCredentials = {
    accessToken: token("second-owner", "b"),
    refreshToken: "second-refresh",
  };
  f.rows.push({
    id: "2:0",
    ownerId: 2,
    taskId: "0",
    lastCompletedDate: null,
    leaseUntil: null,
    leaseToken: null,
    credentials: encryptCredentials(otherCredentials, "2:0", "0"),
  });

  const result = await f.service.runAll();
  assert.equal(result.success, true);
  assert.deepEqual(
    result.results.map((item) => item.ownerId),
    [1, 2],
  );
  assert.deepEqual(seen.sort(), [
    credentials.accessToken,
    otherCredentials.accessToken,
  ].sort());

  const changed = {
    accessToken: token("second-owner", "c"),
    refreshToken: "rotated-second",
  };
  await f.service.configure(2, "0", changed);
  assert.deepEqual(
    decryptCredentials(f.rows[1].credentials, "2:0", "0"),
    changed,
  );
  assert.deepEqual(
    decryptCredentials(f.rows[0].credentials, "1:0", "0"),
    credentials,
  );

  await f.service.clear(1, "0");
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0].ownerId, 2);
});

function sharedFixture(checkin, travel) {
  const f = fixture(checkin);
  f.deps.registry.push({
    id: "travel",
    credentialSource: "0",
    timeZone: "Asia/Shanghai",
    collectLater: true,
    run: travel,
  });
  return f;
}

test("共用凭据的任务顺序执行，下午只领奖，签到和旅行各自按日去重", async (t) => {
  key(t);
  const fresh = { accessToken: token("test-user", "b"), refreshToken: "new" };
  const events = [];
  const f = sharedFixture(
    async ({ saveCredentials }) => {
      events.push("签到");
      await saveCredentials(fresh);
      return { status: "success", summary: "签到成功" };
    },
    async ({ credentials: value, collectOnly }) => {
      assert.deepEqual(value, fresh);
      events.push(collectOnly ? "领奖" : "派出");
      return collectOnly
        ? { status: "success", summary: "已领取" }
        : { status: "pending", summary: "在途" };
    },
  );
  const morning = await f.service.runAll();
  assert.deepEqual(
    morning.results.map((r) => r.status),
    ["success", "pending"],
  );
  assert.ok(f.rows[0].lastCompletedDate);
  assert.equal(f.rows[1].lastCompletedDate, null);
  assert.equal(f.rows[1].credentials, "");
  const afternoon = await f.service.runAll({ collectOnly: true });
  assert.deepEqual(
    afternoon.results.map((r) => r.task),
    ["travel"],
  );
  assert.equal(f.rows[1].lastCompletedDate, f.rows[0].lastCompletedDate);
  assert.ok(f.rows.every((r) => !r.leaseToken));
  await f.service.runAll({ collectOnly: true });
  await f.service.runAll();
  assert.deepEqual(events, ["签到", "派出", "领奖"]);
  assert.deepEqual(
    f.logs.map((r) => r.job),
    ["daily:0", "daily:travel", "daily:travel"],
  );
  assert.ok(f.logs[1].detail.startsWith("pending: "));
});

test("旅行与签到不能并发续期，共享凭据按原账号加密写回", async (t) => {
  key(t);
  const fresh = { accessToken: token("test-user", "b"), refreshToken: "new" };
  let f;
  f = sharedFixture(
    () => assert.fail("共用租约时不能同时签到"),
    async ({ saveCredentials }) => {
      const other = createDailyTaskService(f.deps);
      const concurrent = await other.runOne(1, "0", { force: true });
      assert.equal(concurrent.results[0].status, "skipped");
      await assert.rejects(() => other.clear(1, "0"), { code: "DAILY_BUSY" });
      await assert.rejects(() => other.configure(1, "0", fresh), {
        code: "DAILY_BUSY",
      });
      await saveCredentials(fresh);
      return { status: "success", summary: "已领取" };
    },
  );
  const result = await f.service.runOne(1, "travel");
  assert.equal(result.success, true);
  assert.deepEqual(
    decryptCredentials(f.rows[0].credentials, "1:0", "0"),
    fresh,
  );
  assert.equal(f.rows[0].lastCompletedDate, null);
  assert.ok(f.rows[1].lastCompletedDate);
  await f.service.configure(1, "0", credentials);
  assert.equal(f.rows[1].lastCompletedDate, null);
});

test("派猫可独立暂停，不能通过派猫接口改写凭据，清除主凭据后不执行", async (t) => {
  key(t);
  const f = sharedFixture(
    async () => ({ status: "already_done", summary: "已签" }),
    () => assert.fail("已暂停或未配置"),
  );
  await f.service.setEnabled(1, "travel", false);
  const round = await f.service.runAll();
  assert.deepEqual(
    round.results.map((r) => r.task),
    ["0"],
  );
  assert.deepEqual((await f.service.runAll({ collectOnly: true })).results, []);
  await assert.rejects(() => f.service.configure(1, "travel", credentials), {
    code: "DAILY_SHARED_CREDENTIALS",
  });
  await assert.rejects(() => f.service.clear(1, "travel"), {
    code: "DAILY_SHARED_CREDENTIALS",
  });
  await f.service.clear(1, "0");
  const manual = await f.service.runOne(1, "travel");
  assert.equal(manual.results[0].status, "unconfigured");
  assert.equal(
    (await f.service.runAll({ collectOnly: true })).results[0].status,
    "unconfigured",
  );
  await assert.rejects(() => f.service.setEnabled(1, "travel", true), {
    code: "DAILY_UNCONFIGURED",
  });
});

test("共用账号初始沿用签到开关，旅行失败不清除签到成功状态", async (t) => {
  key(t);
  const f = sharedFixture(
    async () => ({ status: "success", summary: "签到成功" }),
    async () => {
      throw new TaskError("派猫失败");
    },
  );
  await f.service.setEnabled(1, "0", false);
  assert.deepEqual((await f.service.runAll()).results, []);
  await f.service.setEnabled(1, "0", true);
  const round = await f.service.runAll();
  assert.equal(round.success, false);
  assert.deepEqual(
    round.results.map((r) => r.status),
    ["success", "failed"],
  );
  assert.ok(f.rows[0].lastCompletedDate);
  assert.equal(f.rows[1].lastCompletedDate, null);
  assert.ok(f.rows.every((r) => !r.leaseToken));
});
