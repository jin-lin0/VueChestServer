const test = require("node:test");
const assert = require("node:assert/strict");
const { tasks } = require("../services/daily/registry");
const providers = require("../services/daily/newApi");

const day = "2026-12-25";
const token = "nap_personal_example";
const ready = {
  success: true,
  data: { enabled: true, stats: { checked_in_today: false, records: [] } },
};
const record = { checkin_date: day, quota_awarded: 50000 };
const claimed = { success: true, data: record };
const done = {
  success: true,
  data: { enabled: true, stats: { checked_in_today: true, records: [record] } },
};
const settings = (extra = {}) => ({
  success: true,
  data: {
    checkin_enabled: true,
    quota_display_type: "USD",
    quota_per_unit: 500000,
    ...extra,
  },
});

function fixture(...responses) {
  const calls = [];
  return {
    day,
    calls,
    credentials: { accessToken: token },
    async fetchImpl(url, options) {
      calls.push({ url: new URL(url), ...options });
      const next = responses.shift();
      if (!next || next instanceof Error) throw new Error("network error " + token);
      return next instanceof Response ? next : Response.json(next);
    },
  };
}

const sites = [
  ["zfb", "ai.zfb.la", "/profile"],
  ["rplay", "rplay.cc", "/security"],
  ["bytejump", "ai.ajaxws.xyz", "/security"],
];

for (const [slug, host, entry] of sites) {
  test(host + " 独立配置与单次领取，复查后记录成功", async () => {
    const task = tasks.find((t) => t.id === "newapi-" + slug);
    assert.ok(providers.includes(task));
    assert.equal(task.site.href, "https://" + host + "/wallet");
    assert.equal(task.site.credentialHref, "https://" + host + entry);
    assert.equal(task.timeZone, "Asia/Shanghai");
    const f = fixture(settings(), ready, claimed, done);
    f.credentials = task.validateCredentials({
      accessToken: " Bearer " + token + " ",
      origin: "https://example.org",
    });
    assert.deepEqual(f.credentials, { accessToken: token });
    assert.deepEqual(await task.run(f), { status: "success", summary: "签到成功，获得 $0.1" });
    assert.deepEqual(
      f.calls.map((c) => [c.method, c.url.pathname + c.url.search]),
      [
        ["GET", "/api/status"],
        ["GET", "/api/user/checkin?month=2026-12"],
        ["POST", "/api/user/checkin"],
        ["GET", "/api/user/checkin?month=2026-12"],
      ],
    );
    for (const c of f.calls) {
      assert.equal(c.url.origin, "https://" + host);
      assert.equal(c.redirect, "error");
      assert.equal(
        c.headers.Authorization,
        c.url.pathname === "/api/status" ? undefined : "Bearer " + token,
      );
      assert.equal(c.url.href.includes(token), false);
    }
    assert.equal(f.calls[2].body, "{}");
  });
}

test("ByteJump 开启验证码时只读取状态，官网签到后核对为已完成", async () => {
  const bytejump = providers.find((item) => item.id === "newapi-bytejump");
  for (const [state, status] of [
    [ready, "manual"],
    [done, "already_done"],
  ]) {
    const f = fixture(settings({ captcha_enabled: true }), state);
    assert.equal((await bytejump.run(f)).status, status);
    assert.deepEqual(
      f.calls.map((c) => c.method),
      ["GET", "GET"],
    );
  }
});

const [task] = providers;
test("校验面板令牌只读签到状态，不接受模型密钥或 Cookie", async () => {
  for (const accessToken of ["", "sk-fake", "Bearer sk-fake", "session=example", "x\r\ny"]) {
    assert.throws(() => task.validateCredentials({ accessToken }), {
      code: "INVALID_DAILY_CREDENTIALS",
    });
  }
  const f = fixture(ready);
  await task.verifyCredentials(f);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["GET"],
  );
  await assert.rejects(task.verifyCredentials(fixture(Response.json({}, { status: 401 }))), {
    code: "DAILY_AUTH",
  });
  await assert.rejects(
    task.verifyCredentials(fixture({ success: false, message: "insufficient scope " + token })),
    (e) => e.code === "DAILY_FORBIDDEN" && !e.message.includes(token),
  );
});

test("New API 明确停用账号时不提示更新令牌", async () => {
  const f = fixture(
    settings(),
    Response.json({ code: "AUTH_USER_DISABLED", message: token }, { status: 401 }),
  );
  await assert.rejects(task.run(f), {
    code: "DAILY_ACCOUNT_DISABLED",
    message: task.name + " 账号已被禁用",
  });
  assert.ok(f.calls.every((call) => call.method === "GET"));
});

test("按站点当前单位换算奖励，已签只查询，不重复提交", async () => {
  for (const [currency, expected] of [
    [{ quota_display_type: "CNY", usd_exchange_rate: 7.2 }, "¥0.72"],
    [
      {
        quota_display_type: "CUSTOM",
        custom_currency_exchange_rate: 1,
        custom_currency_symbol: "🕯",
      },
      "0.1 🕯",
    ],
    [
      {
        quota_display_type: "CUSTOM",
        custom_currency_exchange_rate: 2,
        custom_currency_symbol: "credits",
      },
      "0.2 credits",
    ],
    [{ quota_per_unit: 0 }, "50000 原始额度"],
  ]) {
    const f = fixture(settings(currency), done);
    assert.deepEqual(await task.run(f), {
      status: "already_done",
      summary: "今日已签到，获得 " + expected,
    });
    assert.ok(f.calls.every((c) => c.method === "GET"));
  }
});

test("站点下线、签到状态异常或验证未完成都不算领取成功", async () => {
  const disabled = fixture(settings({ checkin_enabled: false }));
  assert.equal((await task.run(disabled)).status, "inactive");
  assert.equal(disabled.calls.length, 1);
  const invalid = fixture(settings(), { success: true, data: { enabled: true, stats: {} } });
  await assert.rejects(task.run(invalid), { code: "DAILY_RESPONSE" });
  assert.equal(invalid.calls.length, 2);
  const verify = fixture(settings({ turnstile_check: true }), ready);
  assert.equal((await task.run(verify)).status, "manual");
  assert.ok(verify.calls.every((c) => c.method === "GET"));
  assert.equal(
    (await task.run(fixture(settings({ turnstile_check: true }), done))).status,
    "already_done",
  );
  const challenge = fixture(
    settings({ captcha_enabled: true }),
    ready,
    Response.json({ success: false, message: "请先完成人机验证" }, { status: 403 }),
  );
  assert.equal((await task.run(challenge)).status, "manual");
  assert.equal(challenge.calls.length, 3);
});

test("签到记录和今日状态冲突时停止核对，不重复领取", async () => {
  const inconsistent = {
    ...ready,
    data: { enabled: true, stats: { checked_in_today: false, records: [record] } },
  };
  const f = fixture(settings(), inconsistent);
  await assert.rejects(task.run(f), { code: "DAILY_UNCONFIRMED" });
  assert.equal(f.calls.length, 2);
});

test("重复签到、网络中断都只复查，不重试领取或输出上游原文", async () => {
  for (const reply of [
    Response.json({ success: false, message: "已签到" }, { status: 409 }),
    { success: false, message: "already checked in" },
    new Error("lost response"),
  ]) {
    const f = fixture(settings(), ready, reply, done);
    assert.equal((await task.run(f)).status, "already_done");
    assert.equal(f.calls.filter((c) => c.method === "POST").length, 1);
  }
  await assert.rejects(task.run(fixture(settings(), ready, claimed, ready)), {
    code: "DAILY_UNCONFIRMED",
  });
  await assert.rejects(task.run(fixture(settings(), ready, new Error(), ready)), {
    code: "DAILY_UNCONFIRMED",
  });
  await assert.rejects(
    task.run(fixture(settings(), ready, { success: false, message: token }, ready)),
    (e) => !e.message.includes(token),
  );
  const yesterday = { ...record, checkin_date: "2026-12-24" };
  await assert.rejects(
    task.run(fixture(settings(), ready, { success: true, data: yesterday }, done)),
    { code: "DAILY_UNCONFIRMED" },
  );
  await assert.rejects(
    task.run(
      fixture(settings(), {
        success: true,
        data: { enabled: true, stats: { checked_in_today: true, records: [yesterday] } },
      }),
    ),
    { code: "DAILY_UNCONFIRMED" },
  );
});
