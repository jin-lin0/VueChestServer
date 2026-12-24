const test = require("node:test");
const assert = require("node:assert/strict");
const { createConnection } = require("node:net");
const { once } = require("node:events");
const { authorize } = require("../services/daily/lobsteraiLogin");
const provider = require("../scripts/site-login/lobsterai");

function callback(login, t) {
  const portal = new URL(login);
  assert.equal(portal.origin, "https://lobsterai.youdao.com");
  assert.equal(portal.pathname, "/portal");
  const [page, query] = portal.hash.split("?");
  assert.equal(page, "#/login");
  const params = new URLSearchParams(query);
  assert.equal(params.get("source"), "electron");
  const target = new URL(params.get("redirect_uri"));
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/auth/callback");
  assert.ok(target.port);
  const state = params.get("state");
  assert.match(state, /^[\w-]{32,}$/);
  target.searchParams.set("state", state);
  target.searchParams.set("code", "one-use-code");
  const port = Number(target.port);
  t.diagnostic(`callback pid=${process.pid} port=${port}`);
  t.after(async () => {
    const socket = createConnection({ host: "127.0.0.1", port });
    try {
      await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
    } finally {
      socket.destroy();
    }
  });
  return target;
}

test("有道登录只消费本轮回调，关闭端口后交换一次，终端不显示凭据", async (t) => {
  const logs = [],
    calls = [];
  const tokens = {
    accessToken: "secret-access",
    refreshToken: "secret-refresh",
  };
  const result = await provider.run([], {
    log: (line) => logs.push(line),
    open: async (login) => {
      const target = callback(login, t);
      for (const [key, value] of [
        ["state", "wrong"],
        ["code", ""],
      ]) {
        const invalid = new URL(target);
        invalid.searchParams.set(key, value);
        const rejected = await fetch(invalid);
        assert.equal(rejected.status, 400);
      }
      assert.equal((await fetch(target, { method: "POST" })).status, 404);
      assert.equal(calls.length, 0);
      const response = await fetch(target);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(await response.text(), /one-use-code|secret/);
    },
    fetchImpl: async (url, options) => {
      calls.push([
        url,
        options.method,
        options.redirect,
        JSON.parse(options.body),
      ]);
      return Response.json({ code: 0, data: { ...tokens, user: { id: 1 } } });
    },
  });
  assert.deepEqual(calls, [
    [
      "https://lobsterai-server.youdao.com/api/auth/exchange",
      "POST",
      "error",
      { authCode: "one-use-code" },
    ],
  ]);
  assert.deepEqual(result.credentials, tokens);
  assert.doesNotMatch(logs.join(""), /one-use-code|secret|state=/);
});

test("有道拒绝授权或缺少刷新令牌时不能保存半份凭据", async (t) => {
  for (const payload of [
    { code: 431, message: "sensitive" },
    { code: 0, data: { accessToken: "sensitive" } },
  ]) {
    await assert.rejects(
      authorize({
        onReady: (url) => fetch(callback(url, t)),
        fetchImpl: async () => Response.json(payload),
      }),
      (error) =>
        error.code === "LOBSTERAI_LOGIN_EXCHANGE" &&
        !error.message.includes("sensitive"),
    );
  }
});

test("退出、超时与打开浏览器失败均释放回调端口，不调用令牌接口", async (t) => {
  const controller = new AbortController();
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
  };
  await assert.rejects(
    authorize({
      signal: controller.signal,
      fetchImpl,
      onReady(url) {
        callback(url, t);
        controller.abort();
      },
    }),
    { name: "AbortError" },
  );
  await assert.rejects(
    authorize({
      timeoutMs: 30,
      fetchImpl,
      onReady(url) {
        callback(url, t);
      },
    }),
    { code: "LOBSTERAI_LOGIN_TIMEOUT" },
  );
  await assert.rejects(
    authorize({
      fetchImpl,
      onReady(url) {
        callback(url, t);
        throw new Error("cancelled");
      },
    }),
    /cancelled/,
  );
  assert.equal(calls, 0);
});
