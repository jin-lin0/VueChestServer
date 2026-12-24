const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const { ConnectionAcquireTimeoutError } = require("sequelize");
const db = require("../config/database");
const auth = require("../routes/auth");
const notifications = require("../routes/notifications");
const { authMiddleware, optionalAuth } = require("../middleware/auth");

async function fixture(t) {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "fixture-only";
  t.after(() => {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  });
  const token = jwt.sign(
    { id: 7, username: "old", role: "super_admin", sessionId: "session-7" },
    process.env.JWT_SECRET,
    { expiresIn: "1h" },
  );
  const queries = [];
  const state = { active: true, session: true, expires: new Date(Date.now() + 60000) };
  // 保留真实 Sequelize 的关联 SQL 生成与结果组装，只替换数据库 I/O。
  t.mock.method(db, "query", async (sql, options) => {
    queries.push(sql);
    if (state.failure) throw new ConnectionAcquireTimeoutError(new Error("test failure"));
    if (sql.includes("FROM `notifications` AS `Notification`")) {
      return options.plain ? { count: 0 } : [];
    }
    const row = {
      id: 7,
      username: "current",
      role: "user",
      isActive: state.active,
      "sessions.id": state.session ? "session-7" : null,
      "sessions.lastActiveAt": new Date(),
      "sessions.expiresAt": state.expires,
    };
    if (sql.includes("AS `unreadCount`")) row.unreadCount = "4";
    if (sql.includes("`User`.`installedApps`")) row.installedApps = "[1,3]";
    if (sql.includes("`User`.`email`")) row.email = "test@example.org";
    if (sql.includes("AS `workspace`")) {
      row["workspace.id"] = state.noWorkspace ? null : 2;
      row["workspace.updatedAt"] = new Date("2026-12-01T11:00:00Z");
      row["workspace.config"] = JSON.stringify({
        version: 2,
        workspace: { layout: "sample" },
        selectiveSync: { selection: ["workspace"] },
      });
    }
    return new db.dialect.Query({}, db, options).handleSelectQuery([row]);
  });

  const app = express();
  app.use("/auth", auth);
  app.use("/notifications", notifications);
  app.get("/private", authMiddleware, (req, res) => res.json(req.user));
  app.get("/optional", optionalAuth, (req, res) => res.json({ user: req.user || null }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  t.diagnostic(`auth test pid=${process.pid} port=${port}`);
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  async function request(path, authorization = "Bearer " + token) {
    queries.length = 0;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization } });
    return { status: response.status, body: await response.json() };
  }
  return { request, queries, state };
}

test("账号、当前会话与首屏需要的字段只查一次，响应不包含会话和密码", async (t) => {
  const { request, queries, state } = await fixture(t);
  const me = await request("/auth/me");
  assert.equal(me.status, 200);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /`User`\.`id` = `sessions`\.`userId`/);
  assert.match(queries[0], /`sessions`\.`id` = 'session-7'/);
  assert.match(queries[0], /`sessions`\.`revokedAt` IS NULL/);
  assert.doesNotMatch(queries[0], /installedApps|password|user_workspaces/);
  assert.deepEqual(me.body.data, {
    id: 7,
    username: "current",
    role: "user",
    isActive: true,
    email: "test@example.org",
  });

  const apps = await request("/auth/installed-apps");
  assert.equal(queries.length, 1);
  assert.deepEqual(apps.body.data, [1, 3]);
  for (const [path, expected] of [
    ["/auth/workspace", { layout: "sample" }],
    ["/auth/sync", { selection: ["workspace"] }],
  ]) {
    const result = await request(path);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /`User`\.`id` = `workspace`\.`userId`/);
    assert.deepEqual(result.body.data, { config: expected, updatedAt: "2026-12-01T11:00:00.000Z" });
  }
  state.noWorkspace = true;
  assert.equal((await request("/auth/sync")).body.data, null);

  const badge = await request("/notifications/unread-count");
  assert.equal(queries.length, 1);
  assert.match(queries[0], /n\.userId = `User`\.id AND n\.readAt IS NULL/);
  assert.deepEqual(badge.body.data, { count: 4 });
  const list = await request("/notifications?category=comment&unread=true");
  assert.equal(list.status, 200);
  assert.equal(queries.length, 3);
  assert.equal(list.body.pagination.total, 0);
  assert.equal(list.body.unreadCount, 4, "空分类不影响全局未读角标");

  const identity = await request("/private");
  assert.equal(queries.length, 1);
  assert.equal(identity.body.username, "current");
  assert.equal(identity.body.role, "user");
  assert.doesNotMatch(queries[0], /email|password|installedApps|user_workspaces|notifications/);
});

test("禁用、撤销和过期立即生效，连接池超时返回 503，防止误登出", async (t) => {
  const { request, queries, state } = await fixture(t);
  const log = t.mock.method(console, "error", () => {});
  assert.equal((await request("/auth/me", "")).status, 401);
  assert.equal(queries.length, 0);
  assert.equal((await request("/optional", "")).body.user, null);
  state.active = false;
  assert.equal((await request("/auth/me")).body.code, "ACCOUNT_DISABLED");
  state.active = true;
  state.session = false;
  assert.equal((await request("/auth/me")).body.code, "SESSION_REVOKED");
  state.session = true;
  state.expires = new Date(0);
  assert.equal((await request("/auth/me")).body.code, "SESSION_REVOKED");
  state.failure = true;
  for (const path of ["/auth/me", "/optional", "/notifications/unread-count"]) {
    const response = await request(path);
    assert.equal(response.status, 503);
    assert.equal(response.body.code, "AUTH_DATABASE_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(response), /test failure/);
  }
  assert.equal(log.mock.callCount(), 3);
});
