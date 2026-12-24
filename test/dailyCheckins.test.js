const test = require("node:test");
const assert = require("node:assert/strict");
const { tasks } = require("../services/daily/registry");
const apifuli = require("../services/daily/apifuli");
const lingxi = require("../services/daily/lingxi");
const lobsterai = require("../services/daily/lobsterai");
const teleagent = require("../services/daily/teleagent");

const day = "2026-12-24";
const session = { accessToken: "access-1", refreshToken: "refresh-1" };
const providers = new Map([
  [apifuli, [session, "https://apifuli.com"]],
  [lingxi, [{ wps_sid: "wps-session" }, "https://lingxi.wps.cn"]],
  [lobsterai, [session, "https://lobsterai-server.youdao.com"]],
  [
    teleagent,
    [{ operationToken: "operation-token" }, "https://agent.teleai.com.cn"],
  ],
]);
const ok = (data) => ({ code: 0, data });
const expired = () => Response.json({ message: "access-1" }, { status: 401 });
const fuli = (checked_in, options) =>
  ok({
    enabled: true,
    date: day,
    checked_in,
    streak_day: 3,
    rewards: [1, 2, 3],
    ...options,
  });
const wps = (status, date = day) => ({
  result: "ok",
  data: {
    tasks: [
      { task_key: "other", status: "claimed" },
      {
        task_key: "daily_check_in",
        status: "incomplete",
        extra: {
          today_day: 2,
          consecutive_days: 2,
          check_in_days: [
            { day: 1, status: "claimed" },
            { day: 2, status, date, reward: 50 },
          ],
        },
      },
    ],
  },
});
const slot = ok({
  slotState: "available",
  activity: { activityCode: "daily-sign", configRevision: 1 },
});
const context = (claimedToday, options) =>
  ok({
    lifecycleState: "active",
    authenticated: true,
    configRevision: 2,
    actions: ["check_in"],
    state: { claimedToday, completed: false },
    ...options,
  });
const claimPath = "/user/portal/companyStore/checkTask?type=daily_login";
const tele = (action_status, options) =>
  ok({
    activity_data: [
      {
        action_status: "incomplete",
        action_type: "web",
        jump_url: "https://example.org/",
      },
      {
        action_status: "incomplete",
        action_type: "api",
        activity_title: "新人任务",
        jump_url: "/other",
      },
      {
        action_type: "api",
        action_status,
        activity_title: "每日签到",
        jump_url: "https://agent.teleai.com.cn/superCowork/sapi" + claimPath,
        points_amount: 100,
        ...options,
      },
    ],
  });

function simulate(task, replies, overrides = {}) {
  const [credentials, origin] = providers.get(task);
  const calls = [];
  const saved = [];
  const run = async () => {
    const result = await task.run({
      credentials,
      day,
      signal: new AbortController().signal,
      saveCredentials: async (value) => saved.push(value),
      fetchImpl: async (url, options) => {
        calls.push({ url, ...options });
        const payload = replies.shift();
        if (payload instanceof Error) throw payload;
        return payload instanceof Response ? payload : Response.json(payload);
      },
      ...overrides,
    });
    assert.equal(replies.length, 0);
    for (const call of calls) {
      assert.equal(new URL(call.url).origin, origin);
      assert.equal(call.redirect, "error");
      assert.ok(call.signal instanceof AbortSignal);
    }
    return result;
  };
  return { calls, saved, run };
}

test("各独立站点注册密码框，过滤无关字段和无效凭据", () => {
  for (const [task, [credentials]] of providers) {
    assert.ok(tasks.includes(task));
    assert.equal(task.timeZone, "Asia/Shanghai");
    assert.ok(
      task.credentialFields.every((field) => field.type === "password"),
    );
    assert.deepEqual(
      task.validateCredentials({ ...credentials, extra: "unused" }),
      credentials,
    );
    const key = task.credentialFields[0].key;
    for (const value of ["", "a;b", "a\r\nb", {}, null])
      assert.throws(() => task.validateCredentials({ [key]: value }), {
        status: 400,
      });
  }
  assert.throws(
    () => apifuli.validateCredentials({ accessToken: "sk-model-key" }),
    { status: 400 },
  );
  assert.deepEqual(apifuli.validateCredentials({ accessToken: " login " }), {
    accessToken: "login",
  });
});

test("AI 福利站按月读取，提交空对象并回查，奖励取自领取回执", async () => {
  const { run, calls } = simulate(apifuli, [
    fuli(false),
    ok({ reward: 0.25 }),
    fuli(true),
  ]);
  const result = await run();
  assert.equal(result.status, "success");
  assert.match(result.summary, /¥0\.25.*3 天/);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET", "POST", "GET"],
  );
  assert.equal(
    calls[0].url,
    "https://apifuli.com/api/v1/redeem/checkin?month=2026-12&page=1&page_size=1",
  );
  assert.equal(calls[1].url, "https://apifuli.com/api/v1/redeem/checkin");
  assert.equal(calls[1].body, "{}");
  assert.equal(calls[0].url, calls[2].url);
  assert.ok(
    calls.every((call) => call.headers.Authorization === "Bearer access-1"),
  );
});

test("AI 福利站只在登录过期后续期一次，新会话写回后再读取", async () => {
  const { run, calls, saved } = simulate(apifuli, [
    expired(),
    ok({ access_token: "access-2", refresh_token: "refresh-2" }),
    fuli(true),
  ]);
  assert.equal((await run()).status, "already_done");
  assert.deepEqual(saved, [
    { accessToken: "access-2", refreshToken: "refresh-2" },
  ]);
  assert.equal(calls[1].url, "https://apifuli.com/api/v1/auth/refresh");
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[1].body), { refresh_token: "refresh-1" });
  assert.equal(calls[2].headers.Authorization, "Bearer access-2");
  const stale = simulate(apifuli, [
    expired(),
    ok({ access_token: "access-2" }),
    expired(),
  ]);
  await assert.rejects(stale.run, { code: "DAILY_AUTH" });
  assert.equal(stale.calls.length, 3);
  const noRefresh = simulate(apifuli, [expired()], {
    credentials: { accessToken: "access-1" },
  });
  await assert.rejects(noRefresh.run, { code: "DAILY_AUTH" });
  assert.equal(noRefresh.calls.length, 1);
});

test("刷新后账号发生变化，或持久化失败时不继续签到", async () => {
  const token = (user_id) =>
    `e30.${Buffer.from(JSON.stringify({ user_id })).toString("base64url")}.sig`;
  const mismatch = simulate(
    apifuli,
    [expired(), ok({ access_token: token(2) })],
    {
      credentials: { accessToken: token(1), refreshToken: "refresh-1" },
    },
  );
  await assert.rejects(mismatch.run, { code: "DAILY_IDENTITY_CHANGED" });
  assert.deepEqual(mismatch.saved, []);
  assert.equal(mismatch.calls.length, 2);
  const failed = simulate(
    apifuli,
    [expired(), ok({ access_token: "access-2" })],
    {
      saveCredentials: async () => {
        throw new Error("lease lost");
      },
    },
  );
  await assert.rejects(failed.run, /lease lost/);
  assert.equal(failed.calls.length, 2);
});

test("AI 福利站重复签到也要回查，其他冲突不作为已签处理", async () => {
  const conflict = () =>
    Response.json({ reason: "CHECKIN_ALREADY_DONE" }, { status: 409 });
  assert.equal(
    (await simulate(apifuli, [fuli(false), conflict(), fuli(true)]).run())
      .status,
    "already_done",
  );
  await assert.rejects(
    simulate(apifuli, [fuli(false), conflict(), fuli(false)]).run,
    { code: "DAILY_UNCONFIRMED" },
  );
  await assert.rejects(
    simulate(apifuli, [
      fuli(false),
      Response.json({ reason: "OTHER" }, { status: 409 }),
    ]).run,
    { code: "DAILY_RESPONSE" },
  );
  const mismatch = simulate(apifuli, [fuli(false, { date: "2026-12-23" })]);
  await assert.rejects(mismatch.run, { code: "DAILY_RESPONSE" });
  assert.equal(mismatch.calls.length, 1);
});

test("WPS 灵犀依据当天格子领取，跳过别的任务及其他日期", async () => {
  const { run, calls } = simulate(lingxi, [
    wps("available"),
    { result: "ok", data: { reward_amount: 60 } },
    wps("claimed"),
  ]);
  assert.match((await run()).summary, /60 积分.*2 天/);
  assert.equal(calls[0].headers.Cookie, "wps_sid=wps-session");
  assert.equal(
    calls[1].url,
    "https://lingxi.wps.cn/api/public/v1/tasks/daily_check_in/claim",
  );
  assert.equal(calls[1].method, "POST");
  await assert.rejects(simulate(lingxi, [wps("available", "2026-12-23")]).run, {
    code: "DAILY_RESPONSE",
  });
});

test("有道只对明确开放的签到动作提交当前版本，续期保留未轮换的刷新令牌", async () => {
  const { run, calls, saved } = simulate(lobsterai, [
    slot,
    context(false, { authenticated: false }),
    ok({ accessToken: "access-2" }),
    context(false),
    ok({ result: { creditsGranted: 80 } }),
    context(true),
  ]);
  assert.match((await run()).summary, /80 积分/);
  assert.deepEqual(saved, [
    { accessToken: "access-2", refreshToken: "refresh-1" },
  ]);
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[2].body), { refreshToken: "refresh-1" });
  assert.equal(calls[4].headers.Authorization, "Bearer access-2");
  assert.match(calls[4].url, /daily-sign\/actions\/check_in$/);
  const body = JSON.parse(calls[4].body);
  assert.equal(body.configRevision, 2);
  assert.match(body.idempotencyKey, /^[a-f0-9-]{36}$/);
  assert.match(calls[5].url, /context\?configRevision=2$/);
});

test("天翼只领取日奖，忽略跳转、推广和非白名单链接", async () => {
  const { run, calls } = simulate(teleagent, [
    tele("incomplete"),
    { code: 200, data: [] },
    tele("completed"),
  ]);
  assert.equal((await run()).summary, "已领取 100 积分");
  assert.equal(
    calls[1].url,
    "https://agent.teleai.com.cn/meter/super-agent" + claimPath,
  );
  assert.equal(calls[1].method, "GET");
  assert.equal(calls[1].headers["X-Token"], "operation-token");
  for (const jump_url of [
    "https://example.org" + claimPath,
    "//evil.invalid" + claimPath,
    "/admin",
    claimPath + "&extra=1",
  ]) {
    const invalid = simulate(teleagent, [tele("incomplete", { jump_url })]);
    await assert.rejects(invalid.run, { code: "DAILY_RESPONSE" });
    assert.equal(invalid.calls.length, 1);
  }
});

for (const [task, already, inactive, unconfirmed] of [
  [
    apifuli,
    [fuli(true)],
    [fuli(false, { enabled: false })],
    [fuli(false), ok({ reward: 1 }), fuli(false)],
  ],
  [
    lingxi,
    [wps("claimed")],
    [wps("locked")],
    [wps("available"), { result: "ok", data: {} }, wps("available")],
  ],
  [
    lobsterai,
    [slot, context(true)],
    [slot, context(false, { actions: ["view"] })],
    [slot, context(false), { code: 51104 }, context(false)],
  ],
  [
    teleagent,
    [tele("completed")],
    [tele("incomplete", { visible: false })],
    [tele("fixed"), ok([]), tele("fixed")],
  ],
]) {
  test(`${task.name} 已签或活动未开放时不领取，未确认时不记成功`, async () => {
    assert.equal((await simulate(task, already).run()).status, "already_done");
    assert.equal((await simulate(task, inactive).run()).status, "inactive");
    await assert.rejects(simulate(task, unconfirmed).run, {
      code: "DAILY_UNCONFIRMED",
    });
  });
}

test("天翼日奖领取后活动变化不能据此判断已领", async () => {
  const { run } = simulate(teleagent, [
    tele("incomplete", { activity_id: "daily-1" }),
    ok([]),
    tele("completed", { activity_id: "daily-2" }),
  ]);
  await assert.rejects(run, { code: "DAILY_UNCONFIRMED" });
});

test("领取请求失败不会重发或把上游错误原文写入摘要", async () => {
  for (const error of [
    new Error("access-1"),
    expired(),
    new Response("access-1", { status: 403 }),
    { code: 400, message: "access-1" },
  ]) {
    const { run, calls } = simulate(apifuli, [fuli(false), error]);
    await assert.rejects(run, (e) => !e.message.includes("access-1"));
    assert.equal(calls.length, 2);
  }
});
