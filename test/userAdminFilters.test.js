const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { Op } = require("sequelize");

test("超管按账号状态筛选时保留角色、搜索和分页条件", async (t) => {
  const filters = [];
  const mocks = {
    "../models/user": {
      findAndCountAll: async (query) => {
        filters.push(query);
        return { rows: [], count: 1 };
      },
    },
    "../middleware/auth": {
      authMiddleware(req, _res, next) {
        req.user = { role: req.headers.authorization === "Bearer root" ? "super_admin" : "admin" };
        next();
      },
    },
  };

  for (const [id, exports] of Object.entries(mocks)) {
    const path = require.resolve(id);
    const previous = require.cache[path];
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
    t.after(() => {
      if (previous) require.cache[path] = previous;
      else delete require.cache[path];
    });
  }

  const route = require.resolve("../routes/users");
  const app = express();
  app.use("/api/users", require(route));
  t.after(() => delete require.cache[route]);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/users`;
  const headers = { Authorization: "Bearer root" };

  assert.equal((await fetch(`${url}?active=false`)).status, 403);
  assert.equal(filters.length, 0);
  assert.equal((await fetch(`${url}?active=false&role=user&keyword=alice&page=2&limit=10`, { headers })).status, 200);
  const query = filters.at(-1);
  assert.equal(query.where.isActive, false);
  assert.equal(query.where.role, "user");
  assert.deepEqual(query.where[Op.or], [
    { username: { [Op.like]: "%alice%" } },
    { email: { [Op.like]: "%alice%" } },
  ]);
  assert.equal(query.offset, 10);
  assert.equal((await fetch(`${url}?active=true`, { headers })).status, 200);
  assert.equal(filters.at(-1).where.isActive, true);
  for (const suffix of ["", "?active=unexpected"]) {
    assert.equal((await fetch(url + suffix, { headers })).status, 200);
    assert.equal(Object.hasOwn(filters.at(-1).where, "isActive"), false);
  }
});
