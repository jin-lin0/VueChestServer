const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { QueryTypes } = require("sequelize");

test("仪表盘汇总 UTC 日统计、缺日补零、地域排行和待办，并限制管理员访问", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T01:30:00Z") });
  const queries = [];
  const queryMocks = {
    "../middleware/auth": {
      authMiddleware: (req, res, next) => {
        if (!req.headers.authorization) return res.sendStatus(401);
        req.user = { role: req.headers.authorization === "Bearer admin" ? "admin" : "user" };
        next();
      },
    },
    "../config/database": {
      async query(sql, options) {
        queries.push(sql);
        assert.equal(options.type, QueryTypes.SELECT);
        if (options.plain) {
          assert.equal(options.replacements.today.toISOString(), "2026-12-01T00:00:00.000Z");
          assert.match(sql, /reviewStatus = 'pending'/);
          assert.match(sql, /status = 'open'/);
          assert.equal(sql.match(/createdAt >= :today/g).length, 2);
          return {
            totalApps: "35", todayNewApps: "2", totalQuestions: "280", todayNewQuestions: 4,
            totalCategories: 8, pendingVersions: "3", openReports: 1, totalVisits: "1532",
          };
        }
        assert.deepEqual(options.replacements, { from: "2026-11-02", to: "2026-12-01" });
        assert.equal(sql.match(/LIMIT 6/g).length, 2);
        for (const key of ["city", "country"]) {
          assert.ok(sql.includes(`WHERE ${key} <> '' GROUP BY ${key}`));
        }
        return [
          { kind: "day", label: "2026-11-02", total: "19" },
          { kind: "day", label: "2026-12-01", total: "13" },
          { kind: "countries", label: "中国", total: "100" },
          { kind: "cities", label: "上海", total: "100" },
        ];
      },
    },
  };

  for (const [key, exports] of Object.entries(queryMocks)) {
    const path = require.resolve(key);
    const original = require.cache[path];
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
    t.after(() => {
      if (original) require.cache[path] = original;
      else delete require.cache[path];
    });
  }

  const app = express();
  const route = require.resolve("../routes/stats");
  app.use("/api/stats", require(route));
  t.after(() => {
    delete require.cache[route];
    delete require.cache[require.resolve("../services/adminStats")];
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/stats/dashboard`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: "Bearer member" } })).status, 403);
  assert.equal(queries.length, 0);

  const response = await fetch(url, { headers: { Authorization: "Bearer admin" } });
  assert.equal(response.status, 200);
  const { data } = await response.json();
  const { visitTrend, geo, ...counts } = data;
  assert.deepEqual(counts, {
    totalApps: 35,
    todayNewApps: 2,
    totalQuestions: 280,
    todayNewQuestions: 4,
    totalCategories: 8,
    pendingVersions: 3,
    openReports: 1,
    todayVisits: 13,
    totalVisits: 1532,
  });
  assert.equal(visitTrend.length, 30);
  assert.deepEqual(visitTrend.slice(0, 2), [
    { date: "2026-11-02", count: 19 },
    { date: "2026-11-03", count: 0 },
  ]);
  assert.deepEqual(visitTrend.at(-1), { date: "2026-12-01", count: 13 });
  assert.deepEqual(geo, {
    countries: [{ name: "中国", total: 100 }],
    cities: [{ name: "上海", total: 100 }],
  });
  assert.equal(queries.length, 2);
});

test("市场后台一次读出应用总数、待审核和未处理举报", async (t) => {
  const db = require("../config/database");
  const { marketCounts } = require("../services/adminStats");
  const query = t.mock.method(db, "query", async (sql, options) => {
    assert.equal(options.type, QueryTypes.SELECT);
    assert.equal(options.plain, true);
    assert.match(sql, /FROM market_apps/);
    assert.match(sql, /market_app_versions WHERE reviewStatus = 'pending'/);
    assert.match(sql, /app_reports WHERE status = 'open'/);
    return { totalApps: "10", pendingVersions: "3", openReports: "0" };
  });
  assert.deepEqual(await marketCounts(), { catalog: 10, reviews: 3, reports: 0 });
  assert.equal(query.mock.callCount(), 1);
});
