const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const xingchi = require("../services/daily/xingchi");
const minimax = require("../services/daily/minimax");
const login = require("../services/daily/minimaxLogin");

function mock(...replies) {
  const calls = [],
    saved = [];
  return {
    calls,
    saved,
    credentials: { accessToken: "old", refreshToken: "old-refresh" },
    saveCredentials: async (value) => saved.push(value),
    fetchImpl: async (url, init) => {
      calls.push({ url: new URL(url), ...init });
      const reply = replies.shift();
      if (!reply) throw new Error("unexpected request");
      return reply instanceof Response ? reply : Response.json(reply);
    },
  };
}

const unauthorized = () => Response.json({}, { status: 401 });
const ready = { code: 0, data: { enabled: true, claimed_today: false } };
const done = { code: 0, data: { enabled: true, claimed_today: true } };
const renewed = { code: 0, data: { access_token: "new", refresh_token: "new-refresh" } };

test("星驰只向签到接口提交一次，重新查询确认到账", async () => {
  const f = mock(ready, { code: 0, data: { amount: "1.25" } }, done);
  assert.deepEqual(await xingchi.run(f), {
    status: "success",
    summary: "签到成功，获得 1.25 额度",
  });
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["GET", "POST", "GET"],
  );
  for (const c of f.calls) {
    assert.equal(c.url.href, "https://api.xingchiapi.com/api/v1/user/checkin");
    assert.equal(c.redirect, "error");
    assert.equal(c.headers.Authorization, "Bearer old");
  }
  assert.equal(f.calls[1].body, "{}");
});

test("星驰已签或停用时不提交，冲突后以复查为准", async () => {
  for (const [data, state] of [
    [done.data, "already_done"],
    [{ ...ready.data, enabled: false }, "inactive"],
  ]) {
    const f = mock({ code: 0, data });
    assert.equal((await xingchi.run(f)).status, state);
    assert.equal(f.calls.length, 1);
  }
  const conflict = () => Response.json({ reason: "CHECKIN_ALREADY_CLAIMED" }, { status: 409 });
  assert.equal((await xingchi.run(mock(ready, conflict(), done))).status, "already_done");
  await assert.rejects(xingchi.run(mock(ready, conflict(), ready)), { code: "DAILY_UNCONFIRMED" });
  await assert.rejects(xingchi.run(mock({ code: 0, data: {} })), { code: "DAILY_RESPONSE" });
});

test("星驰只在读取时续期，一旦提交失败不重发", async () => {
  const f = mock(unauthorized(), renewed, ready, unauthorized());
  await assert.rejects(xingchi.run(f), { code: "DAILY_AUTH" });
  assert.deepEqual(f.saved, [{ accessToken: "new", refreshToken: "new-refresh" }]);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[3].headers.Authorization, "Bearer new");
});

const grant = {
  user_code: "AB-CD",
  device_code: "device",
  interval: 2,
  expires_in: 100,
  verification_uri_complete: "https://account.minimax.cn/device?user_code=AB-CD",
};
const identity = { data: { userInfo: { realUserID: "account" } } };
const tokens = {
  token_type: "Bearer",
  access_token: "active",
  refresh_token: "refresh",
  expires_in: 3600,
  scope: "agent.default",
};
const panel = (status) => ({ days: [{ day_no: 1, is_today: true, status, points: 400 }] });
const poll = (error) => Response.json({ error }, { status: 400 });
const authorized = (f) => ({
  ...f,
  credentials: { ...f.credentials, userId: "account", expiresAt: Date.now() + 3600000 },
});

test("MiniMax 设备授权使用 PKCE，遵守轮询退避，凭据绑定登录账号", async () => {
  const f = mock(grant, poll("authorization_pending"), poll("slow_down"), tokens, identity);
  const waits = [],
    events = [];
  const result = await login.authorize({
    ...f,
    sleep: async (ms) => waits.push(ms),
    onReady: (...args) => events.push(args),
  });
  assert.deepEqual(waits, [2000, 2000, 7000]);
  assert.deepEqual(events, [[grant.verification_uri_complete, grant.user_code]]);
  assert.equal(f.calls[0].headers["Content-Type"], "application/x-www-form-urlencoded");
  const start = new URLSearchParams(f.calls[0].body);
  const exchange = new URLSearchParams(f.calls[3].body);
  assert.equal(exchange.get("device_code"), grant.device_code);
  assert.equal(start.get("code_challenge_method"), "S256");
  assert.equal(
    start.get("code_challenge"),
    createHash("sha256").update(exchange.get("code_verifier")).digest("base64url"),
  );
  assert.equal(result.userId, "account");
  assert.equal(result.accessToken, "active");
  assert.equal(result.refreshToken, "refresh");
  assert.ok(result.expiresAt > Date.now());
});

test("MiniMax 拒绝非官方授权地址，取消后不会再交换令牌", async () => {
  await assert.rejects(
    login.authorize(
      mock({
        ...grant,
        verification_uri_complete: "https://account.minimax.cn.example.com/device",
      }),
    ),
    { code: "DAILY_RESPONSE" },
  );
  const f = mock(grant);
  const ctrl = new AbortController();
  await assert.rejects(
    login.authorize({ ...f, signal: ctrl.signal, onReady: () => ctrl.abort() }),
    { name: "AbortError" },
  );
  assert.equal(f.calls.length, 1);
  await assert.rejects(
    login.authorize({
      ...mock(grant, poll("access_denied")),
      sleep: async () => {},
      onReady: () => {},
    }),
    { code: "MINIMAX_DENIED" },
  );
});

test("MiniMax 临期先持久化轮换令牌，校验身份后只领取当天可用积分", async () => {
  const f = authorized(
    mock(
      tokens,
      identity,
      { data: panel(2) },
      { data: { claim_result: 1, day_no: 1, panel: panel(3), points: 400 } },
    ),
  );
  f.credentials.expiresAt = Date.now();
  assert.deepEqual(await minimax.run(f), { status: "success", summary: "签到成功，获得 400 积分" });
  assert.equal(f.saved[0].refreshToken, "refresh");
  assert.equal(f.saved[0].userId, "account");
  assert.equal(new URLSearchParams(f.calls[0].body).get("grant_type"), "refresh_token");
  assert.deepEqual(
    f.calls.map((c) => c.url.pathname),
    [
      "/oauth2/token",
      "/v1/api/user/info",
      "/minimax-cloud/api/v1/signin/status",
      "/minimax-cloud/api/v1/signin/claim",
    ],
  );
  assert.equal(f.calls[3].headers.Authorization, "Bearer active");
  assert.equal(f.calls[3].body, "{}");
});

test("MiniMax 身份变化、异常面板或当天已领取时不提交", async () => {
  const f = authorized(
    mock(unauthorized(), tokens, { data: { userInfo: { realUserID: "other" } } }),
  );
  await assert.rejects(minimax.run(f), { code: "DAILY_IDENTITY_CHANGED" });
  assert.equal(f.calls.length, 3);
  assert.equal(f.saved.length, 1);
  await assert.rejects(
    minimax.run(authorized(mock(identity, { data: { days: [{ is_today: true, status: 2 }] } }))),
    { code: "DAILY_RESPONSE" },
  );
  for (const [status, expected] of [
    [1, "inactive"],
    [3, "already_done"],
    [4, "inactive"],
  ]) {
    const state = authorized(mock(identity, { data: panel(status) }));
    assert.equal((await minimax.run(state)).status, expected);
    assert.equal(state.calls.length, 2);
  }
});

test("MiniMax 身份接口返回登录过期业务码时只续期一次", async () => {
  const expired = { statusInfo: { code: 1000048 } };
  const f = authorized(mock(expired, tokens, expired));
  await assert.rejects(minimax.run(f), { code: "DAILY_AUTH" });
  assert.equal(f.saved.length, 1);
  assert.equal(f.calls.length, 3);
});

test("MiniMax 领取失败或结果未确认时不重试、不标记成功", async () => {
  const f = authorized(mock(identity, { data: panel(2) }, unauthorized()));
  await assert.rejects(minimax.run(f), { code: "DAILY_AUTH" });
  assert.equal(f.calls.length, 3);
  const unconfirmed = authorized(
    mock(identity, { data: panel(2) }, { data: { claim_result: 1, day_no: 1, panel: panel(2) } }),
  );
  await assert.rejects(minimax.run(unconfirmed), { code: "DAILY_UNCONFIRMED" });
});
