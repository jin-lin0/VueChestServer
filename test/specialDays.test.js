const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Op } = require("sequelize");
const express = require("express");
const AppData = require("../models/appData");
const User = require("../models/user");
const MarketApp = require("../models/marketApp");
const State = require("../models/dailyTaskState");
const Run = require("../models/cronRun");
const mail = require("../utils/mail");
const {
  REMINDER_KEY,
  calendarToday,
  isDue,
  prepareReminderWrite,
} = require("../services/specialDays");
const { runSpecialDays } = require("../services/specialDaysJob");

const today = Date.parse("2026-09-24T16:00:00Z");
const day = {
  id: 1234,
  name: "中秋节 🌕",
  createdAt: "2026-08-01T00:00:00Z",
  repeatType: "yearly",
  calendarType: "lunar",
  solarYear: null,
  solarMonth: 9,
  solarDay: 25,
  lunarMonth: 8,
  lunarDay: 15,
  message: "记得给家里打电话",
};

test("按北京日界处理阳历、农历与一次性日期，闰月不重复，闰日不顺延", () => {
  const at = calendarToday(today);
  assert.equal(at.day, "2026-09-25");
  assert.equal(isDue(day, calendarToday(today - 1)), false);
  assert.equal(isDue({ ...day, solarDay: 23 }, at), true);
  assert.equal(isDue({ ...day, calendarType: "solar" }, at), true);
  assert.equal(isDue({ ...day, repeatType: "once", solarYear: 2025 }, at), false);
  assert.equal(isDue({ ...day, repeatType: "once", solarYear: 2026 }, at), true);
  const date = (text) => calendarToday(Date.parse(text));
  const lunarSix = { ...day, lunarMonth: 6, lunarDay: 1 };
  assert.equal(isDue(lunarSix, date("2025-06-25")), true);
  assert.equal(isDue(lunarSix, date("2025-07-25")), false);
  const leap = { ...day, calendarType: "solar", solarMonth: 2, solarDay: 29 };
  assert.equal(isDue(leap, date("2026-03-01")), false);
  assert.equal(isDue(leap, date("2028-02-29")), true);
});

function setup(t) {
  const owner = { id: 7, isActive: true, installedApps: [42], email: "user@example.com" };
  const author = { role: "admin" };
  const app = { id: 42, uploadedBy: 2, permissions: '["cloud"]' };
  t.mock.method(MarketApp, "findAll", async ({ where }) => {
    assert.deepEqual(where, { name: "特殊日子", status: "approved" });
    return [app];
  });
  t.mock.method(User, "findByPk", async (id) => (id === 2 ? author : id === 7 ? owner : null));
  for (const name of ["CRON_SECRET", "RESEND_KEY", "RESEND_DOMAIN"]) {
    const old = process.env[name];
    process.env[name] = "test-only";
    t.after(() => {
      if (old == null) delete process.env[name];
      else process.env[name] = old;
    });
  }
  const write = (items, revision = 1, existing = null) =>
    prepareReminderWrite({ value: { revision, items }, existing, owner, appId: 42 });
  return { owner, author, app, write };
}

test("写入时校验日期、版本、授权和账号，并剔除自带的地址与模板", async (t) => {
  const { owner, author, app, write } = setup(t);
  t.mock.method(Date, "now", () => today);
  const value = await write([{ ...day, to: "other@example.com", html: "<p>bad</p>" }]);
  assert.deepEqual(JSON.parse(value), { revision: 1, items: [day] });
  await assert.rejects(write([day], 1, { value }), { status: 409 });
  await assert.rejects(write([day, day]), { status: 400 });
  await assert.rejects(write([{ ...day, name: "换行\n标题" }]), { status: 400 });
  await assert.rejects(write([{ ...day, message: "x".repeat(501) }]), { status: 400 });
  await assert.rejects(write([{ ...day, solarMonth: 2, solarDay: 30 }]), { status: 400 });
  await assert.rejects(write([{ ...day, repeatType: "once", solarYear: 2026, solarDay: 26 }]), {
    status: 400,
  });
  await assert.rejects(
    write([{ ...day, calendarType: "solar", repeatType: "once", solarYear: 2025 }]),
    /时间已过/,
  );
  await write([{ ...day, repeatType: "once", solarYear: 2026 }]);
  app.permissions = "[]";
  await assert.rejects(write([day]), { status: 403 });
  app.permissions = '["cloud"]';
  author.role = "user";
  await assert.rejects(write([day]), { status: 403 });
  author.role = "admin";
  owner.installedApps = [];
  await assert.rejects(write([day]), { status: 403 });
  owner.installedApps = [42];
  delete process.env.CRON_SECRET;
  await assert.rejects(write([day]), { status: 503 });
  owner.email = null;
  await assert.rejects(write([day]), /注册邮箱/);
  assert.deepEqual(JSON.parse(await write([], 2, { value })), { revision: 2, items: [] });
});

function jobMocks(t) {
  const fixture = setup(t);
  t.mock.method(Date, "now", () => today);
  const row = {
    id: 12,
    userId: 7,
    appId: 42,
    dataKey: REMINDER_KEY,
    value: JSON.stringify({ revision: 1, items: [day] }),
  };
  t.mock.method(AppData, "findAll", async ({ where }) => {
    assert.equal(where.dataKey, REMINDER_KEY);
    assert.deepEqual(where.appId[Op.in], [42]);
    return [row];
  });
  t.mock.method(AppData, "findByPk", async () => row);
  const logs = [];
  t.mock.method(Run, "create", async (record) => logs.push(record));
  const states = new Map();
  t.mock.method(State, "findOrCreate", async ({ where: { id }, defaults }) => {
    if (!states.has(id)) states.set(id, { ...defaults, leaseToken: null, lastCompletedDate: null });
  });
  t.mock.method(State, "update", async (patch, { where }) => {
    const record = states.get(where.id);
    if (where[Op.and]) {
      const date = where[Op.and][1][Op.or][1].lastCompletedDate[Op.ne];
      if (record.leaseToken || record.lastCompletedDate === date) return [0];
    } else if (record.leaseToken !== where.leaseToken) return [0];
    Object.assign(record, patch);
    return [1];
  });
  const sent = [];
  t.mock.method(mail, "sendHtmlMail", async (message) => {
    sent.push(message);
    return { success: true };
  });
  return { ...fixture, row, sent, logs };
}

test("取发信时的账号邮箱，转义正文，并发和当日重跑都只发送一次", async (t) => {
  const { owner, row, sent, logs, write } = jobMocks(t);
  row.value = await write([
    { ...day, name: "<中秋> 🌕", message: "<img>\n团圆 & 快乐", to: "bad@other.com" },
  ]);
  owner.email = "current@example.com";
  await Promise.all([runSpecialDays(), runSpecialDays()]);
  assert.equal((await runSpecialDays()).skipped, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, owner.email);
  assert.match(sent[0].html, /农历八月十五/);
  assert.equal(sent[0].subject, "【VueChest】今天是<中秋> 🌕");
  assert.match(sent[0].html, /<h2[^>]*>今天是&lt;中秋&gt; 🌕<\/h2>/);
  assert.match(sent[0].html, /&lt;img&gt;\n团圆 &amp; 快乐/);
  assert.doesNotMatch(JSON.stringify(logs), /团圆|中秋|example.com/);
});

test("早间失败可以补发，使用同一个投递标识，成功后不再发送", async (t) => {
  const { sent } = jobMocks(t);
  mail.sendHtmlMail.mock.mockImplementationOnce(async (message) => {
    sent.push(message);
    return { success: false };
  });
  assert.equal((await runSpecialDays()).failed, 1);
  assert.equal((await runSpecialDays()).sent, 1);
  assert.equal((await runSpecialDays()).sent, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].idempotencyKey, sent[1].idempotencyKey);
  assert.match(sent[0].idempotencyKey, /2026-09-25/);
});

test("停用、未安装、缺邮箱、发送前已删除的提醒均跳过", async (t) => {
  const { owner, sent } = jobMocks(t);
  owner.isActive = false;
  assert.equal((await runSpecialDays()).skipped, 1);
  owner.isActive = true;
  owner.installedApps = [];
  assert.equal((await runSpecialDays()).skipped, 1);
  owner.installedApps = [42];
  owner.email = null;
  assert.equal((await runSpecialDays()).skipped, 1);
  owner.email = "valid@example.com";
  AppData.findByPk.mock.mockImplementation(async () => null);
  assert.equal((await runSpecialDays()).skipped, 1);
  assert.deepEqual(sent, []);
});

test("两个定时入口和手动补发均校验 Cron 密钥，响应不含提醒内容", async (t) => {
  const { sent } = jobMocks(t);
  const routes = require("../vercel.json").crons.filter((c) =>
    c.path.startsWith("/api/special-days/"),
  );
  assert.deepEqual(
    routes.map((c) => c.schedule),
    ["0 1 * * *", "0 10 * * *"],
  );
  const app = express();
  app.use("/api/special-days", require("../routes/specialDays"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const { path } of routes) assert.equal((await fetch(base + path)).status, 401);
  assert.equal((await fetch(base + routes[0].path, { method: "POST" })).status, 401);
  assert.equal(sent.length, 0);
  for (const { path } of routes) {
    const res = await fetch(base + path, { headers: { Authorization: "Bearer test-only" } });
    assert.equal(res.status, 200);
    assert.doesNotMatch(await res.text(), /example.com|中秋|打电话/);
  }
  assert.equal(sent.length, 1);
});

test("云端读写按登录账号隔离，新增当天提醒后可以投递，关闭后不再投递", async (t) => {
  const { row, sent } = jobMocks(t);
  const auth = require("../middleware/auth");
  t.mock.method(auth, "authMiddleware", (req, _res, next) => {
    req.user = { id: 7 };
    next();
  });
  const where = { userId: 7, appId: 42, dataKey: REMINDER_KEY };
  const transaction = { LOCK: { UPDATE: "UPDATE" } };
  t.mock.method(AppData.sequelize, "transaction", (run) => run(transaction));
  let saved;
  t.mock.method(AppData, "findOne", async (query) => {
    assert.deepEqual(query.where, where);
    return saved;
  });
  t.mock.method(AppData, "count", async () => 0);
  t.mock.method(AppData, "create", async (data) => {
    const { value, ...scope } = data;
    assert.deepEqual(scope, where);
    row.value = value;
    row.update = async (patch) => Object.assign(row, patch);
    saved = row;
    return saved;
  });
  const app = express();
  app.use(express.json());
  app.use("/api/app-data", require("../routes/appData"));
  app.use((error, _req, res, _next) =>
    res.status(error.status || 500).json({ error: error.message }),
  );
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/app-data/42/${REMINDER_KEY}`;
  const get = async () => (await (await fetch(url)).json()).data.value;
  const put = (value) =>
    fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: 99, appId: 99, value }),
    });

  assert.deepEqual(await get(), { revision: 0, items: [] });
  const change = { revision: 1, items: [day] };
  assert.equal((await put(change)).status, 200);
  assert.deepEqual(await get(), change);
  assert.equal((await put(change)).status, 409);
  assert.equal((await runSpecialDays()).sent, 1);
  assert.equal((await put({ revision: 2, items: [] })).status, 200);
  assert.deepEqual((await get()).items, []);
  assert.deepEqual(await runSpecialDays(), { day: "2026-09-25", sent: 0, skipped: 0, failed: 0 });
  assert.equal(sent.length, 1);
});
