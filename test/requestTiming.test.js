const test = require("node:test");
const assert = require("node:assert/strict");
const { requestTiming } = require("../middleware/requestTiming");

test("并行请求的 Server-Timing 相互独立，数据库计时仅管理员可见", async (t) => {
  const hooks = {};
  const timing = requestTiming({
    addHook: (name, fn) => {
      hooks[name] = fn;
    },
  });
  let now = 0;
  t.mock.method(performance, "now", () => now);

  async function request(role, count) {
    const req = {};
    let timingHeader;
    const res = {
      append(name, value) {
        assert.equal(name, "Server-Timing");
        timingHeader = value;
      },
      writeHead() {},
    };
    await timing(req, res, async () => {
      await Promise.resolve();
      req.user = { role };
      for (let i = 0; i < count; i++) {
        const options = {};
        hooks.beforePoolAcquire(options);
        now += i + 1;
        hooks.afterPoolAcquire({}, options);
        const query = {};
        hooks.beforeQuery(options, query);
        now += 3;
        hooks.afterQuery(options, query);
        await Promise.resolve();
      }
      res.writeHead(200);
    });
    return timingHeader;
  }

  const [first, second, member, visitor] = await Promise.all([
    request("admin", 1),
    request("super_admin", 2),
    request("user", 3),
    request(null, 0),
  ]);
  assert.match(first, /pool;dur=1\.0.*sql;dur=3\.0;desc="1 query"/);
  assert.match(second, /pool;dur=2\.0.*sql;dur=6\.0;desc="2 queries"/);
  assert.match(member, /^app;dur=\d+\.\d$/);
  assert.match(visitor, /^app;dur=\d+\.\d$/);
});
