const test = require("node:test");
const assert = require("node:assert/strict");
const modelscope = require("../services/daily/modelscope");
const travel = require("../services/daily/workbuddyTravel");
const { tasks } = require("../services/daily");

const day = "2026-12-24";
const ms = { token: "ms-example_token" };
const token = (nonce) =>
  `e30.${Buffer.from(JSON.stringify({ sub: "owner", nonce })).toString("base64url")}.sig`;
const wb = { accessToken: token(1), refreshToken: "refresh-1" };
const active = {
  type: "EARN",
  gmt_created: day + " 09:00:00",
  rule_key: "daily_active",
  total_amount: "200",
};
const bonus = { ...active, rule_key: "aliyun_bindlogin", total_amount: 50 };
const ledger = (...records) => ({ records });
const idle = { state: "idle", daily_limit_reached: false };
const arrived = { state: "arrived", record_id: "trip-1" };
const done = { state: "idle", daily_limit_reached: true };
const traveling = {
  state: "traveling",
  arrive_at: Date.parse(day + "T04:30:00Z") / 1000,
};
const visible = { buddy_visible: true, has_buddy: true };
const locations = { locations: [{ id: 2, enabled: false }, { id: 3 }] };

function simulate(task, replies, overrides = {}) {
  const calls = [];
  const actions = [];
  const isMS = task === modelscope;
  const context = {
    credentials: isMS ? ms : wb,
    day,
    signal: new AbortController().signal,
    saveCredentials: async () => assert.fail("不应轮换令牌"),
    wait: async () => actions.push("delay"),
    fetchImpl: async (url, options) => {
      const { pathname, origin } = new URL(url);
      calls.push({ origin, pathname, ...options });
      actions.push(pathname.split("/").pop());
      const data = replies.shift();
      assert.notEqual(data, undefined, `意外请求 ${pathname}`);
      if (data instanceof Error) throw data;
      if (data instanceof Response) return data;
      return Response.json(
        isMS ? { Code: 200, Data: data } : { code: 0, data },
      );
    },
    ...overrides,
  };
  return { run: () => task.run(context), calls, actions };
}

test("注册魔搭与共用国内版凭据的派猫任务", () => {
  assert.ok(tasks.includes(modelscope));
  assert.ok(tasks.includes(travel));
  assert.equal(travel.credentialSource, "workbuddy-cn");
  assert.equal(modelscope.credentialFields[0].type, "password");
  assert.deepEqual(
    modelscope.validateCredentials({
      token: " ms-example_token ",
      cookie: "unused",
    }),
    ms,
  );
  for (const value of [
    "",
    "abc",
    "ms-x; other=y",
    "ms-x\nother",
    "ms-" + "a".repeat(4094),
  ])
    assert.throws(() => modelscope.validateCredentials({ token: value }), {
      code: "INVALID_DAILY_CREDENTIALS",
    });
});

test("魔搭仅请求登录与账单余额，按东八区过滤入账类型、日期与正数金额", async () => {
  const unrelated = [
    { ...active, gmt_created: "2026-12-23T15:59:59Z" },
    { ...active, type: "SPEND_CONFIRM" },
    { ...active, rule_key: "interaction_comment" },
    { ...active, total_amount: 0 },
    { ...active, total_amount: "bad" },
  ];
  const { run, calls, actions } = simulate(modelscope, [
    ledger(...unrelated),
    { Name: "private" },
    ledger(bonus),
    Response.json({
      success: true,
      data: ledger(
        ...unrelated,
        { ...active, gmt_created: "2026-12-23T16:00:00Z" },
        bonus,
      ),
    }),
    { available_balance: 0 },
  ]);
  assert.deepEqual(await run(), {
    status: "success",
    summary: "今日到账 250 魔粒，可用 0 魔粒",
  });
  assert.deepEqual(actions, [
    "transactions",
    "info",
    "transactions",
    "delay",
    "transactions",
    "balance",
  ]);
  for (const call of calls) {
    assert.equal(call.origin, "https://modelscope.cn");
    assert.equal(call.headers.Cookie, "m_session_id=ms-example_token");
    assert.equal(call.method ?? "GET", "GET");
    assert.equal(call.redirect, "error");
    assert.ok(call.signal instanceof AbortSignal);
  }
});

test("魔搭首次查账为空时触发登录，核实新账单后才完成", async () => {
  const { run, actions } = simulate(modelscope, [
    { records: null },
    {},
    ledger(active),
    { available_balance: 200 },
  ]);
  assert.equal((await run()).status, "success");
  assert.deepEqual(actions, [
    "transactions",
    "info",
    "transactions",
    "balance",
  ]);
});

test("魔搭已有账单不重复触发，余额失败不影响已核验的收入", async () => {
  const { run, actions } = simulate(modelscope, [
    ledger(active),
    new Error("network"),
  ]);
  assert.deepEqual(await run(), {
    status: "already_done",
    summary: "今日到账 200 魔粒",
  });
  assert.deepEqual(actions, ["transactions", "balance"]);
});

test("魔搭只返回绑定奖励或登录成功都不代表到账", async () => {
  const { run } = simulate(modelscope, [
    ledger(),
    {},
    ledger(bonus),
    ledger(bonus),
  ]);
  await assert.rejects(run, { code: "MODELSCOPE_UNCONFIRMED" });
});

test("魔搭鉴权、风控和响应异常分开处理，不泄露令牌或上游信息", async () => {
  for (const [reply, code] of [
    [new Response(ms.token, { status: 401 }), "MODELSCOPE_AUTH"],
    [Response.json({ Code: 403, Message: ms.token }), "MODELSCOPE_FORBIDDEN"],
    [
      Response.json({ Success: false, Code: 200, Data: ledger(active) }),
      "MODELSCOPE_RESPONSE",
    ],
    [new Response("invalid"), "MODELSCOPE_RESPONSE"],
    [{ records: "bad" }, "MODELSCOPE_LEDGER"],
    [new Error(ms.token), "MODELSCOPE_NETWORK"],
  ]) {
    await assert.rejects(
      simulate(modelscope, [reply]).run,
      (error) => error.code === code && !error.message.includes(ms.token),
    );
  }
});

test("派猫只选择可用目的地，派出后回读在途状态", async () => {
  const { run, calls, actions } = simulate(travel, [
    visible,
    idle,
    locations,
    {},
    traveling,
  ]);
  const result = await run();
  assert.equal(result.status, "pending");
  assert.match(result.summary, /12:30/);
  assert.deepEqual(actions, [
    "visible",
    "status",
    "config",
    "depart",
    "status",
  ]);
  assert.deepEqual(JSON.parse(calls[3].body), { location_id: 3 });
  assert.equal(calls[3].method, "POST");
  for (const call of calls) {
    assert.equal(call.origin, "https://www.workbuddy.cn");
    assert.ok(call.pathname.startsWith("/v2/activity/growth/buddy/"));
    assert.equal(call.redirect, "error");
    if (call.method === "GET") assert.equal(call.body, undefined);
  }
});

test("未领养、在途、已达上限、下午无奖励时不提交写请求", async () => {
  for (const [replies, expected] of [
    [[{ has_buddy: false }], "inactive"],
    [[{ buddy_visible: 0 }], "inactive"],
    [[visible, traveling], "pending"],
    [[visible, done], "already_done"],
    [[visible, { state: "idle", daily_limit_reached: 1 }], "already_done"],
    [[visible, idle], "inactive"],
  ]) {
    const { run, calls } = simulate(travel, replies, { collectOnly: true });
    assert.equal((await run()).status, expected);
    assert.ok(calls.every((c) => c.method === "GET"));
  }
});

test("到站按记录编号领奖，确认已空闲，下午不再派出", async () => {
  const { run, calls, actions } = simulate(
    travel,
    [visible, arrived, { reward_credit: 8 }, idle],
    { collectOnly: true },
  );
  assert.deepEqual(await run(), {
    status: "success",
    summary: "已领取 8 积分",
  });
  assert.deepEqual(JSON.parse(calls[2].body), { record_id: "trip-1" });
  assert.deepEqual(actions, ["visible", "status", "claim", "status"]);
});

test("早上先领上一趟，按回读的当日名额决定是否再次派出", async () => {
  const { run, actions } = simulate(travel, [
    visible,
    arrived,
    { reward_credit: "7" },
    idle,
    locations,
    {},
    traveling,
  ]);
  const result = await run();
  assert.equal(result.status, "pending");
  assert.match(result.summary, /领取 7 积分/);
  assert.deepEqual(actions, [
    "visible",
    "status",
    "claim",
    "status",
    "config",
    "depart",
    "status",
  ]);
  const limited = simulate(travel, [
    visible,
    arrived,
    { reward_credit: 6 },
    done,
  ]);
  assert.equal((await limited.run()).status, "success");
  assert.equal(limited.calls.length, 4);
});

test("不明状态、缺失记录、失败回执和派出未确认均不得记为成功", async () => {
  for (const [replies, code] of [
    [[{}], "WORKBUDDY_TRAVEL_STATE"],
    [[{ state: "idle" }], "WORKBUDDY_TRAVEL_LIMIT"],
    [[{ state: "arrived" }], "WORKBUDDY_TRAVEL_RECORD"],
    [[arrived, {}], "WORKBUDDY_TRAVEL_REWARD"],
    [[arrived, { reward_credit: 7 }, arrived], "WORKBUDDY_TRAVEL_STATE"],
    [[idle, locations, {}, idle], "WORKBUDDY_TRAVEL_STATE"],
    [
      [idle, locations, Response.json({ code: 400, data: traveling })],
      "WORKBUDDY_TRAVEL_FAILED",
    ],
  ]) {
    const { run, calls } = simulate(travel, [visible, ...replies]);
    await assert.rejects(run, { code });
    assert.ok(calls.filter((c) => c.method === "POST").length <= 1);
  }
});

test("派猫遇到 401 先保存新凭据，再查状态，不盲目重发写请求", async () => {
  const fresh = { accessToken: token(2), refreshToken: "new-refresh" };
  let saved;
  const { run, calls, actions } = simulate(
    travel,
    [
      visible,
      idle,
      locations,
      new Response("Unauthorized", { status: 401 }),
      fresh,
      visible,
      traveling,
    ],
    {
      saveCredentials: async (value) => {
        saved = value;
        actions.push("save");
      },
    },
  );
  assert.equal((await run()).status, "pending");
  assert.deepEqual(saved, fresh);
  assert.deepEqual(actions, [
    "visible",
    "status",
    "config",
    "depart",
    "refresh",
    "save",
    "visible",
    "status",
  ]);
  assert.equal(calls[5].headers.Authorization, "Bearer " + fresh.accessToken);
});
