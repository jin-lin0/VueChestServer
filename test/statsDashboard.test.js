const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { Op } = require("sequelize");

test("仪表盘汇总 UTC 日统计、缺日补零、地域排行和待办，并限制管理员访问", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T01:30:00Z") });
  const createdSince = [];
  const queries = [];
  const pendingFilters = [];
  const content = (total, today) => ({
    count: async (options) => {
      if (!options) return total;
      createdSince.push(options.where.createdAt[Op.gte].toISOString());
      return today;
    },
  });
  const queryMocks = {
    "../middleware/auth": {
      authMiddleware: (req, res, next) => {
        if (!req.headers.authorization) return res.sendStatus(401);
        req.user = { role: req.headers.authorization === "Bearer admin" ? "admin" : "user" };
        next();
      },
    },
    "../models/marketApp": content(35, 2),
    "../models/question": content(280, 4),
    "../models/category": { count: async () => 8 },
    "../models/marketAppVersion": {
      count: async ({ where }) => {
        pendingFilters.push(where);
        return 3;
      },
    },
    "../models/appReport": {
      count: async ({ where }) => {
        pendingFilters.push(where);
        return 1;
      },
    },
    "../models/visitLog": {
      sum: async () => "1532",
      findAll: async (options) => {
        queries.push(options);
        if (options.group[0] === "date") {
          assert.deepEqual(options.where.date[Op.between], ["2026-11-02", "2026-12-01"]);
          return [
            { date: "2026-11-02", total: "19" },
            { date: new Date("2026-12-01T00:00:00Z"), total: "13" },
          ];
        }
        const [dimension] = options.group;
        assert.equal(options.where[dimension][Op.ne], "");
        assert.equal(options.limit, 6);
        return [{ [dimension]: dimension === "country" ? "中国" : "上海", total: "100" }];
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
  t.after(() => delete require.cache[route]);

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
  assert.deepEqual(createdSince, ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"]);
  assert.deepEqual(pendingFilters, [{ reviewStatus: "pending" }, { status: "open" }]);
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
  assert.equal(queries.length, 3);
});
