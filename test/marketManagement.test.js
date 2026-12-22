const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const { Op } = require("sequelize");

const digest = "a".repeat(64);
const owner = { id: 2, username: "作者", role: "user" };
const admin = { id: 7, username: "管理员", role: "admin" };
const apps = [],
  versions = [],
  reviews = [],
  reports = [];
const cache = new Map();
function stub(path, exports) {
  const id = require.resolve(path);
  cache.set(id, require.cache[id]);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
after(() => {
  for (const [id, original] of cache) {
    if (original) require.cache[id] = original;
    else delete require.cache[id];
  }
});

// 仅替换数据库和外部服务，提交、审核、回退都走实际路由及版本服务。
function model(rows) {
  const findAll = async ({ where }) =>
    rows.filter((row) =>
      Object.entries(where).every(([key, value]) => {
        if (value?.[Op.in]) return value[Op.in].includes(row[key]);
        if (value?.[Op.ne] !== undefined) return value[Op.ne] !== row[key];
        return String(row[key]) === String(value);
      }),
    );
  return {
    findAll,
    findOne: async (options) => (await findAll(options))[0],
    findByPk: async (id) => rows.find((row) => row.id === Number(id)),
    async create(data) {
      const row = {
        id: rows.length + 1,
        ...data,
        async update(values) {
          return Object.assign(this, values);
        },
        async reload() {
          return this;
        },
        toJSON() {
          return { ...this };
        },
      };
      rows.push(row);
      return row;
    },
    async update(data, options) {
      const results = await findAll(options);
      for (const row of results) await row.update(data);
      return [results.length];
    },
  };
}
const appModel = {
  ...model(apps),
  sequelize: { transaction: (callback) => callback({}) },
  increment: async (field, options) => {
    const app = apps.find((item) => item.id === Number(options.where.id));
    app[field] += options.by;
    if (!options.silent) app.updatedAt = new Date();
  },
};
const reportModel = model(reports);
stub("../models/marketApp", appModel);
stub("../models/marketAppVersion", model(versions));
stub("../models/marketAppVersionReview", model(reviews));
stub("../models/appReport", reportModel);
for (const name of ["user", "appComment", "visitLog"])
  stub("../models/" + name, {});
stub("../middleware/auth", { authMiddleware() {}, optionalAuth() {} });
stub("../utils/r2", {
  headObject: async () => ({
    ContentLength: 123,
    Metadata: { sha256: digest },
  }),
  publicUrl: (key) => "https://assets.example.com/" + key,
});
stub("../services/notificationService", { safeNotify: async () => {} });
stub("../services/marketNotifications", {
  notifyReviewResult() {},
  notifyReportResolved() {},
});
const market = require("../routes/market");
const developer = require("../routes/developer");
const reportRouter = require("../routes/reports");
beforeEach(() => {
  for (const rows of [apps, versions, reviews, reports]) rows.length = 0;
});
async function invoke(
  method,
  path,
  { body = {}, user = admin, versionId = 1, query = {}, router = market } = {},
) {
  const { route } = router.stack.find(
    (r) => r.route?.path === path && r.route.methods[method],
  );
  const res = {
    code: 200,
    status(code) {
      this.code = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
    },
  };
  await route.stack
    .at(-1)
    .handle(
      { body, user, query, params: { id: "1", versionId: String(versionId) } },
      res,
    );
  return res;
}
function publish(version = "1.0.0", appId, user = owner) {
  return invoke("post", "/apps", {
    user,
    body: {
      name: "便签",
      icon: "📝",
      appId,
      version,
      sha256: digest,
      fileKey: "apps/" + user.id + "/" + version + ".js",
      permissions: ["cloud"],
      allowNetwork: ["api.example.com"],
    },
  });
}
const decide = (action, versionId = 1, body = {}) =>
  invoke("post", "/apps/:id/versions/:versionId/" + action, {
    versionId,
    body,
  });
const listing = (isListed) =>
  invoke("put", "/admin/apps/:id/listing", { body: { isListed } });

test("首次审核与更新按版本进行，编辑资料不发布版本，批准更新保留下架状态", async () => {
  assert.equal((await publish()).payload.data.status, "pending");
  await assert.rejects(listing(false), { status: 400 });
  await assert.rejects(
    invoke("put", "/apps/:id", { body: { version: "2.0.0" } }),
    { status: 400 },
  );
  await invoke("put", "/apps/:id", {
    body: { name: "灵感便签", isOfficial: true },
  });
  assert.equal(versions[0].reviewStatus, "pending");
  assert.equal(versions[0].publishedBy, owner.id);
  await decide("approve");
  await listing(false);
  await publish("1.1.0", 1);
  assert.equal(apps[0].version, "1.0.0");
  await decide("approve", 2, { submissionCount: 1 });
  assert.equal(apps[0].name, "灵感便签");
  assert.equal(apps[0].version, "1.1.0");
  assert.equal(apps[0].isListed, false);
  assert.equal(apps[0].isOfficial, true);
  await assert.rejects(decide("approve", 2), { status: 409 });
  await listing(true);
  assert.equal(apps[0].isListed, true);
});

test("更新不能按同名覆盖或跨作者提交，管理员代发保留归属和原资料", async () => {
  await publish();
  await assert.rejects(publish("2.0.0"), { status: 409 });
  await assert.rejects(publish("2.0.0", 1, { ...owner, id: 9 }), {
    status: 403,
  });
  await decide("approve");
  await listing(false);
  const result = await publish("2.0.0", 1, admin);
  assert.equal(result.payload.data.status, "approved");
  assert.equal(result.payload.data.isListed, false);
  assert.equal(apps[0].uploadedBy, owner.id);
  assert.equal(apps[0].author, owner.username);
  assert.equal(versions[1].publishedBy, admin.id);
  await assert.rejects(publish("1.9.0", 1, admin), { status: 409 });
});

test("拒绝更新保留线上包，重新提交后过期审核无效，详情含历史意见", async () => {
  await publish();
  await decide("approve");
  await publish("2.0.0", 1);
  await assert.rejects(decide("reject", 2), { status: 400 });
  await decide("reject", 2, { category: "security", message: "请减少权限" });
  assert.equal(apps[0].version, "1.0.0");
  assert.equal(apps[0].status, "approved");
  await publish("2.0.0", 1);
  await assert.rejects(decide("approve", 2, { submissionCount: 1 }), {
    status: 409,
  });
  const {
    payload: { data },
  } = await invoke("get", "/admin/apps/:id/versions/:versionId", {
    versionId: 2,
  });
  assert.deepEqual(data.permissions, ["cloud"]);
  assert.deepEqual(data.app.allowNetwork, ["api.example.com"]);
  assert.equal(data.reviews[1].message, "请减少权限");
  assert.equal(data.submissionCount, 2);
  await decide("approve", 2, { submissionCount: 2 });
});

test("撤回首发时切回剩余待审包，重提后可再次审核", async () => {
  await publish();
  await publish("2.0.0", 1);
  const change = (action) =>
    invoke("post", "/apps/:id/versions/:versionId/" + action, {
      router: developer,
      user: owner,
      versionId: 2,
    });
  await change("withdraw");
  assert.equal(apps[0].status, "pending");
  assert.equal(apps[0].version, "1.0.0");
  await change("resubmit");
  assert.equal(versions[1].submissionCount, 2);
  await decide("approve", 2);
  await assert.rejects(decide("approve", 1), { status: 409 });
});

test("下架当前版本回退到可用版本，保留最后一个包，恢复历史版本不切换线上包", async () => {
  await publish();
  await decide("approve");
  await publish("1.1.0", 1, admin);
  const set = (versionId, status) =>
    invoke("put", "/apps/:id/versions/:versionId/status", {
      versionId,
      body: { status },
    });
  await set(2, "yanked");
  assert.equal(apps[0].fileKey, versions[0].fileKey);
  await assert.rejects(set(1, "yanked"), { status: 400 });
  await set(2, "active");
  assert.equal(apps[0].version, "1.0.0");
});

test("后台可取待审包，市场不可取，只有市场下载增加下载量", async () => {
  await publish();
  apps[0].downloads = 0;
  const adminDownload = await invoke("get", "/admin/apps/:id/download", {
    query: { versionId: "1" },
  });
  assert.equal(adminDownload.payload.data.sha256, digest);
  assert.equal((await invoke("get", "/apps/:id/download")).code, 403);
  await decide("approve");
  await invoke("get", "/admin/apps/:id/download");
  assert.equal(apps[0].downloads, 0);
  const before = apps[0].updatedAt;
  await invoke("get", "/apps/:id/download");
  assert.equal(apps[0].downloads, 1);
  assert.equal(apps[0].updatedAt, before);
  await invoke("get", "/apps/:id/versions/:versionId/download", { versionId: 1 });
  assert.equal(apps[0].downloads, 2);
  assert.equal(apps[0].updatedAt, before);
});

test("举报处理须填写说明且仅能处理一次，不改变应用上下架状态", async () => {
  await publish("1.0.0", undefined, admin);
  await reportModel.create({ status: "open", appId: 1 });
  const resolve = (resolutionNote) =>
    invoke("put", "/admin/reports/:id", {
      router: reportRouter,
      body: { status: "resolved", resolutionNote },
    });
  assert.equal((await resolve(" ")).code, 400);
  assert.equal((await resolve("已修复")).code, 200);
  assert.equal((await resolve("重复处理")).code, 409);
  assert.equal(reports[0].reviewedBy, admin.id);
  assert.equal(reports[0].resolutionNote, "已修复");
  assert.equal(apps[0].isListed, true);
});
