const test = require("node:test");
const assert = require("node:assert/strict");
const { tasks } = require("../services/daily/registry");
const music = require("../services/daily/neteaseMusic");
const rain = require("../services/daily/rainyun");
const twelveZX = require("../services/daily/12zx");
const nodeloc = require("../services/daily/nodeloc");

const day = "2026-12-25";
const cases = new Map([
  [music, [{ cookie: "MUSIC_U=example==; __csrf=csrf" }, "https://music.163.com"]],
  [rain, [{ apiKey: "example" }, "https://api.v2.rainyun.com"]],
  [twelveZX, [{ accessToken: "example" }, "https://api.12zx.net"]],
  [nodeloc, [{ nl_session: "example" }, "https://www.nodeloc.com"]],
]);

function setup(task, ...responses) {
  const [credentials, origin] = cases.get(task);
  const calls = [];
  const options = {
    day,
    credentials,
    async fetchImpl(href, init) {
      const url = new URL(href);
      calls.push({ url, ...init });
      if (!responses.length) throw new Error("unexpected call");
      const data = responses.shift();
      if (data instanceof Error) throw data;
      return data instanceof Response ? data : Response.json(data);
    },
  };
  return {
    calls,
    options,
    verify: () => task.verifyCredentials(options),
    async run() {
      const result = await task.run(options);
      assert.equal(responses.length, 0);
      for (const call of calls) {
        assert.equal(call.url.origin, origin);
        assert.equal(call.redirect, "error");
        assert.ok(call.signal instanceof AbortSignal);
      }
      assert.doesNotMatch(result.summary, /example/);
      return result;
    },
  };
}

const calendarTime = Date.parse("2026-12-24T16:01:00Z");
const musicState = (signed, extra = {}) => ({
  code: 200,
  data: {
    curTimeStamp: calendarTime,
    signStr: "1" + "0".repeat(23) + (signed ? "1" : "0") + "0".repeat(6),
    ...extra,
  },
});
const rainState = (Status) => ({
  code: 200,
  data: [
    { Name: "其他任务", Status: 1, Points: 9000 },
    { Name: "每日签到", Status, Points: 500 },
  ],
});
const zxState = (checked, extra = {}) => ({
  success: true,
  data: {
    date: day,
    enabled: true,
    today_checked_in: checked,
    records: checked ? [{ checkin_date: day }] : [],
    reward_points: 49,
    continuous_days: checked ? 1 : 0,
    total_days: checked ? 1 : 0,
    ...extra,
  },
});
const nlReady = { checked_in_today: false, today_points: 0, streak: 2 };
const nlDone = { checked_in_today: true, today_points: 5, streak: 3 };
const nlReceipt = { day, points: 5, balance: 100 };
const nlError = (status, code) => Response.json({ error: { code, message: "example" } }, { status });

test("常用站点注册为服务器任务，保存前只校验登录或签到状态", async () => {
  for (const [task, response, endpoint] of [
    [music, { code: 200, account: { id: 23 } }, "/weapi/w/nuser/account/get"],
    [rain, rainState(1), "/user/reward/tasks"],
    [twelveZX, zxState(false), "/api/user/checkin"],
    [nodeloc, nlReady, "/api/v1/checkin"],
  ]) {
    assert.ok(tasks.includes(task));
    assert.equal(task.timeZone, "Asia/Shanghai");
    assert.ok(task.credentialFields.every((f) => f.required && f.type === "password"));
    const f = setup(task, response);
    await f.verify();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url.pathname, endpoint);
    assert.equal(f.calls[0].method, task === music ? "POST" : "GET");
  }
});

test("登录失效时拒绝保存，日志不含凭据", async () => {
  for (const [task, response] of [
    [music, { code: 200, account: null, profile: null }],
    [rain, Response.json({ code: 30002, message: "example" }, { status: 403 })],
    [twelveZX, Response.json({ success: false, message: "example" }, { status: 401 })],
    [nodeloc, nlError(401, "unauthorized")],
  ]) {
    await assert.rejects(
      setup(task, response).verify(),
      (e) => e.code === "DAILY_AUTH" && !e.message.includes("example"),
    );
    assert.throws(() => task.validateCredentials({}), { code: "INVALID_DAILY_CREDENTIALS" });
    const f = setup(task, new Error("https://example.com/?secret=example"));
    await assert.rejects(
      f.verify(),
      (e) => e.code === "DAILY_NETWORK" && !e.message.includes("example"),
    );
  }
});

test("网易云仅保留指定 Cookie 字段，拒绝跨站或换行注入", () => {
  assert.deepEqual(music.validateCredentials({ cookie: "Cookie: MUSIC_U=abc==; other=2" }), {
    cookie: "MUSIC_U=abc==",
  });
  assert.deepEqual(music.validateCredentials({ cookie: "abc123" }), { cookie: "MUSIC_U=abc123" });
  for (const cookie of ["DICT_SESS=wrong", "MUSIC_U=B\r\nInjected: 1"]) {
    assert.throws(() => music.validateCredentials({ cookie }), {
      code: "INVALID_DAILY_CREDENTIALS",
    });
  }
});

test("网易云只领取一次云贝，以北京时间的签到日历确认到账", async () => {
  const receipt = { code: 200, data: { sign: true, yunbeiNum: 4 } };
  const f = setup(music, musicState(false), receipt, musicState(true));
  assert.deepEqual(await f.run(), {
    status: "success",
    summary: "云贝签到成功，获得 4 云贝，本月已签 2 天",
  });
  assert.deepEqual(
    f.calls.map((c) => c.url.pathname),
    [
      "/weapi/pointmall/sign/calendar",
      "/weapi/pointmall/user/sign",
      "/weapi/pointmall/sign/calendar",
    ],
  );
  assert.ok(
    f.calls.every(
      (c) =>
        c.method === "POST" &&
        c.headers.Cookie === "MUSIC_U=example==; __csrf=csrf" &&
        new URLSearchParams(c.body).has("params"),
    ),
  );
  const done = setup(music, musicState(true));
  assert.deepEqual(await done.run(), {
    status: "already_done",
    summary: "今日云贝已签到，本月已签 2 天",
  });
  assert.equal(done.calls.length, 1);
  for (const duplicate of [{ code: -2 }, { code: 200, data: { sign: false, yunbeiNum: 4 } }]) {
    const result = await setup(music, musicState(false), duplicate, musicState(true)).run();
    assert.deepEqual(result, { status: "already_done", summary: "今日云贝已签到，本月已签 2 天" });
  }
});

test("网易云日历延迟时只复查，回执或旧任务的积分不能代替当日签到记录", async () => {
  const before = musicState(false);
  const receipt = { code: 200, data: { sign: true } };
  const cases = [
    [receipt, before, false],
    [{ code: 200, point: 3 }, before, false],
    [receipt, musicState(true), true],
  ];
  await Promise.all(
    cases.map(async ([reply, after, confirmed]) => {
      const f = setup(music, before, reply, before, after);
      if (confirmed) assert.equal((await f.run()).status, "success");
      else await assert.rejects(f.run(), { code: "DAILY_UNCONFIRMED" });
      assert.equal(f.calls.filter((c) => c.url.pathname.endsWith("/user/sign")).length, 1);
    }),
  );
});

test("网易云日历无效、跨日或登录失效时不提交签到", async () => {
  for (const data of [
    { code: 200, data: null },
    { code: 200, data: { today: { todaySignedIn: true } } },
    musicState(false, { signStr: "1" }),
    musicState(false, { signStr: "x".repeat(31) }),
  ]) {
    const f = setup(music, data);
    await assert.rejects(f.run(), { code: "DAILY_RESPONSE" });
    assert.equal(f.calls.length, 1);
  }
  await assert.rejects(
    setup(music, musicState(true, { curTimeStamp: calendarTime - 86400000 })).run(),
    { code: "DAILY_UNCONFIRMED" },
  );
  await assert.rejects(setup(music, { code: 301 }).run(), { code: "DAILY_AUTH" });
});

test("雨云仅选每日签到的积分，复查完成后记录奖励", async () => {
  const f = setup(rain, rainState("1"), { code: 200 }, rainState("2"));
  f.options.credentials = { apiKey: "Bearer example" };
  assert.deepEqual(await f.run(), { status: "success", summary: "签到成功，获得 500 积分" });
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["GET", "POST", "GET"],
  );
  assert.equal(f.calls[1].headers.Authorization, "Bearer example");
  assert.deepEqual(JSON.parse(f.calls[1].body), { task_name: "每日签到", reward: "point" });
  assert.equal((await setup(rain, rainState(2)).run()).status, "already_done");
  assert.equal((await setup(rain, { code: 200, data: [] }).run()).status, "inactive");
});

test("雨云条件未满足、验证码和领取权限不足均保持待手动，未确认时不算成功", async () => {
  assert.equal((await setup(rain, rainState(0)).run()).status, "manual");
  for (const reply of [
    { code: 30010, message: "请完成验证码 example" },
    Response.json({ code: 30088, message: "权限不足" }, { status: 403 }),
    new Response("", { status: 403 }),
    new Response("", { status: 405 }),
  ]) {
    assert.equal((await setup(rain, rainState(1), reply).run()).status, "manual");
  }
  await assert.rejects(setup(rain, rainState(1), { code: 200 }, rainState(1)).run(), {
    code: "DAILY_UNCONFIRMED",
  });
  await assert.rejects(setup(rain, rainState(1), { code: 30011 }, rainState(1)).run(), {
    code: "DAILY_UNCONFIRMED",
  });
});

test("雨云读取权限不足时阻止保存，只有领取受限时才引导去官网", async () => {
  const denied = () => Response.json({ code: 30088, message: "权限不足 example" }, { status: 403 });
  await assert.rejects(setup(rain, denied()).verify(), {
    code: "DAILY_FORBIDDEN",
    message: "请为雨云密钥开启积分任务读取权限",
  });
  const result = await setup(rain, rainState(1), denied()).run();
  assert.equal(result.status, "manual");
  assert.match(result.summary, /仅能查询/);
});

test("领取超时只复查，禁止自动重发签到", async () => {
  for (const [task, before, after] of [
    [music, musicState(false), musicState(true)],
    [rain, rainState(1), rainState(2)],
    [twelveZX, zxState(false), zxState(true)],
    [nodeloc, nlReady, nlDone],
  ]) {
    const f = setup(task, before, new Error("example"), after);
    assert.equal((await f.run()).status, "already_done");
    assert.equal(f.calls.length, 3);
  }
});

test("12ZX 已在全站签到时只读当天记录，未签时仅向钱包签到接口空提交一次", async () => {
  const done = setup(twelveZX, zxState(true));
  assert.deepEqual(await done.run(), {
    status: "already_done",
    summary: "今日已签到，获得 49 算力，连续 1 天",
  });
  assert.deepEqual(done.calls.map((c) => c.method), ["GET"]);

  const receipt = { success: true, data: { awarded_points: 50 } };
  const f = setup(twelveZX, zxState(false), receipt, zxState(true));
  f.options.credentials = { accessToken: " Bearer example ", origin: "https://example.org" };
  assert.deepEqual(await f.run(), {
    status: "success",
    summary: "签到成功，获得 50 算力，连续 1 天",
  });
  assert.deepEqual(f.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  for (const c of f.calls) {
    assert.equal(c.url.href, "https://api.12zx.net/api/user/checkin");
    assert.equal(c.headers.Authorization, "example");
    assert.equal(c.body, undefined);
    assert.equal(c.headers["Content-Type"], undefined);
  }
});

test("12ZX 拒绝模型密钥、异常状态与跨日记录，活动关闭不提交", async () => {
  for (const accessToken of ["sk-model", "session=example", "x\r\ny"]) {
    assert.throws(() => twelveZX.validateCredentials({ accessToken }), {
      code: "INVALID_DAILY_CREDENTIALS",
    });
  }
  const disabled = { success: true, data: { enabled: false } };
  assert.equal((await setup(twelveZX, disabled).run()).status, "inactive");
  await assert.rejects(setup(twelveZX, disabled).verify(), { code: "DAILY_INACTIVE" });
  for (const [state, code] of [
    [zxState(false, { today_checked_in: "false" }), "DAILY_RESPONSE"],
    [zxState(false, { date: "2026-12-24" }), "DAILY_UNCONFIRMED"],
    [zxState(false, { records: [{ checkin_date: day }] }), "DAILY_UNCONFIRMED"],
    [zxState(true, { records: [] }), "DAILY_UNCONFIRMED"],
  ]) {
    const f = setup(twelveZX, state);
    await assert.rejects(f.run(), { code });
    assert.equal(f.calls.length, 1);
  }
});

test("12ZX 并发签到、丢失回执都以复查为准，验证或权限不足不报成功", async () => {
  const ready = zxState(false);
  const duplicate = { success: false, message: "今日已签到" };
  for (const reply of [
    new Response(null, { status: 409 }),
    duplicate,
    { success: true, data: { awarded_points: 0 } },
  ]) {
    const f = setup(twelveZX, ready, reply, zxState(true));
    assert.equal((await f.run()).status, "already_done");
    assert.deepEqual(f.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  }
  for (const reply of [duplicate, { success: true }, new Error("timeout")]) {
    const f = setup(twelveZX, ready, reply, ready);
    await assert.rejects(f.run(), { code: "DAILY_UNCONFIRMED" });
    assert.deepEqual(f.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  }
  const forbidden = (message) => Response.json({ success: false, message }, { status: 403 });
  const manual = setup(twelveZX, ready, forbidden("人机验证 example"));
  assert.equal((await manual.run()).status, "manual");
  await assert.rejects(
    setup(twelveZX, ready, forbidden("权限不足 example")).run(),
    (e) => e.code === "DAILY_FORBIDDEN" && !e.message.includes("example"),
  );
});

test("NodeLoc 只使用 nl_session，已签到时只读取今日能量和连续天数", async () => {
  const f = setup(nodeloc, nlDone);
  f.options.credentials = nodeloc.validateCredentials({
    nl_session: " nl_session=example== ",
    origin: "https://example.org",
    password: "ignored",
  });
  assert.deepEqual(f.options.credentials, { nl_session: "example==" });
  assert.deepEqual(await f.run(), {
    status: "already_done",
    summary: "今日已签到，获得 5 能量，连续 3 天",
  });
  assert.deepEqual(f.calls.map((c) => c.method), ["GET"]);
  assert.equal(f.calls[0].headers.Cookie, "nl_session=example==");
  for (const nl_session of ["nl_session=", "example; other=private", "example\r\nX-Other: text"]) {
    assert.throws(() => nodeloc.validateCredentials({ nl_session }), {
      code: "INVALID_DAILY_CREDENTIALS",
    });
  }
});

test("NodeLoc 仅向社区签到接口提交一次，复查后确认入账", async () => {
  const f = setup(nodeloc, nlReady, nlReceipt, nlDone);
  assert.deepEqual(await f.run(), {
    status: "success",
    summary: "签到成功，获得 5 能量，连续 3 天",
  });
  assert.deepEqual(f.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  for (const c of f.calls) {
    assert.equal(c.url.href, "https://www.nodeloc.com/api/v1/checkin");
    assert.equal(c.headers.Cookie, "nl_session=example");
    assert.equal(c.body, undefined);
    assert.equal(Boolean(c.headers["Idempotency-Key"]), c.method === "POST");
  }
  const partial = setup(nodeloc, nlReady, nlReceipt, { checked_in_today: true });
  assert.equal((await partial.run()).summary, "签到成功，获得 5 能量");
});

test("NodeLoc 并发签到和超时只复查，日期或状态异常不报成功", async () => {
  const duplicate = () => nlError(409, "already_checked_in");
  assert.equal((await setup(nodeloc, nlReady, duplicate(), nlDone).run()).status, "already_done");
  for (const reply of [duplicate(), nlReceipt, new Error("timeout")]) {
    const f = setup(nodeloc, nlReady, reply, nlReady);
    await assert.rejects(f.run(), { code: "DAILY_UNCONFIRMED" });
    assert.deepEqual(f.calls.map((c) => c.method), ["GET", "POST", "GET"]);
  }
  await assert.rejects(setup(nodeloc, nlReady, { ...nlReceipt, day: "2026-12-26" }).run(), {
    code: "DAILY_UNCONFIRMED",
  });
  const invalid = setup(nodeloc, { checked_in_today: "false" });
  await assert.rejects(invalid.run(), { code: "DAILY_RESPONSE" });
  assert.equal(invalid.calls.length, 1);
});

test("NodeLoc 要求验证时转人工，权限不足和会话失效保留脱敏错误", async () => {
  for (const reply of [nlError(403, "reauth_required"), nlError(422, "captcha_required")]) {
    const f = setup(nodeloc, nlReady, reply);
    assert.equal((await f.run()).status, "manual");
    assert.equal(f.calls.length, 2);
  }
  for (const [reply, code] of [
    [nlError(403, "forbidden"), "DAILY_FORBIDDEN"],
    [nlError(401, "unauthorized"), "DAILY_AUTH"],
    [nlError(409, "other_conflict"), "DAILY_RESPONSE"],
  ]) {
    const f = setup(nodeloc, nlReady, reply);
    await assert.rejects(f.run(), (e) => e.code === code && !e.message.includes("example"));
    assert.equal(f.calls.length, 2);
  }
});
