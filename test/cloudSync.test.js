const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { registerCloudRoutes } = require("../routes/cloudSync");
const { describeError } = require("../middleware/errorHandler");
const {
  createCloudWriter,
  mergeCloudSelection,
  mergeSelectiveSync,
  mergeWorkspace,
  splitCloudEnvelope,
  createCloudEnvelope,
  sanitizeSelectiveSyncConfig,
} = require("../utils/cloudSync");

test("旧版工作区配置可透明升级为云端信封", () => {
  const workspace = {
    version: 1,
    workspaces: [{ id: "one", name: "工作区", items: [] }],
    updatedAt: 10,
  };

  assert.deepEqual(splitCloudEnvelope(workspace), {
    workspace,
    selectiveSync: null,
  });
});

test("工作区和选择性同步数据可以共存", () => {
  const workspace = { version: 1, workspaces: [], updatedAt: 1 };
  const selectiveSync = {
    version: 1,
    selection: ["toolbox"],
    categories: {},
    updatedAt: 2,
  };

  const envelope = createCloudEnvelope(workspace, selectiveSync);
  assert.deepEqual(splitCloudEnvelope(envelope), { workspace, selectiveSync });
});

test("选择性同步只接受白名单类别并限制数据形状", () => {
  const result = sanitizeSelectiveSyncConfig({
    selection: ["workspace", "toolbox", "unknown", "toolbox"],
    categories: {
      toolbox: { updatedAt: 20, data: { localStorage: { preset: "[]" } } },
      workspace: { updatedAt: 20, data: { ignored: true } },
      unknown: { updatedAt: 20, data: { ignored: true } },
    },
    updatedAt: 30,
  });

  assert.deepEqual(result.selection, ["workspace", "toolbox"]);
  assert.deepEqual(Object.keys(result.categories), ["toolbox"]);
  assert.equal(result.categories.toolbox.updatedAt, 20);
});

test("单个类别超过大小限制时拒绝保存", () => {
  assert.throws(
    () =>
      sanitizeSelectiveSyncConfig({
        selection: ["toolbox"],
        categories: {
          toolbox: { data: { value: "x".repeat(330 * 1024) } },
        },
      }),
    (error) => error.code === "PAYLOAD_TOO_LARGE" && error.status === 413,
  );
});

// 仅 findByPk 的行锁能串行化事务，模拟工作区行尚未创建时的并发。
function memoryWriter() {
  let row = null;
  let tail = Promise.resolve();
  const User = {
    sequelize: {
      async transaction(run) {
        const transaction = { LOCK: { UPDATE: "UPDATE" } };
        try {
          return await run(transaction);
        } finally {
          transaction.release?.();
        }
      },
    },
    async findByPk(id, { transaction, lock, attributes }) {
      assert.equal(lock, "UPDATE");
      assert.deepEqual(attributes, ["id"]);
      const waiting = tail;
      tail = new Promise((resolve) => { transaction.release = resolve; });
      await waiting;
      transaction.locked = id;
      return { id };
    },
  };
  const UserWorkspace = {
    async findOne({ where, transaction, lock }) {
      assert.equal(lock, "UPDATE");
      assert.equal(transaction.locked, where.userId);
      return row;
    },
    async create({ userId, config }, { transaction }) {
      assert.equal(transaction.locked, userId);
      assert.equal(row, null);
      row = {
        config,
        updatedAt: new Date(),
        async update(changes, options) {
          assert.equal(options.transaction.locked, userId);
          row.config = changes.config;
        },
        async destroy(options) {
          assert.equal(options.transaction.locked, userId);
          row = null;
        },
      };
      return row;
    },
  };
  const commit = createCloudWriter(User, UserWorkspace);
  return {
    commit,
    write: (id, key, change) => commit(id, (previous) => ({
      ...previous, [key]: change(previous[key]),
    })),
    read: () => splitCloudEnvelope(row?.config),
    readRow: () => row,
  };
}

function category(id, data) {
  return sanitizeSelectiveSyncConfig({
    selection: [id], categories: { [id]: { data: { storage: data } } },
  });
}

test("同时首次保存布局、游戏和收藏，删除布局不影响分类", async () => {
  const { write, read } = memoryWriter();
  const games = category("games", { "games:profile": { version: 2 } });
  const favorites = category("interview", { interview_favorites: [12] });
  const save = (patch, base) => write(1, "selectiveSync", (previous) =>
    mergeSelectiveSync(previous, patch, base));
  await Promise.all([
    write(1, "workspace", () => ({ updatedAt: 1 })),
    save(games, { games: null }),
    save(favorites, { interview: null }),
  ]);
  assert.equal(read().workspace.updatedAt, 1);
  const { categories } = read().selectiveSync;
  assert.deepEqual(Object.keys(categories).sort(), ["games", "interview"]);
  const base = { games: categories.games.updatedAt };
  await Promise.all([
    write(1, "workspace", () => null),
    write(1, "selectiveSync", (prev) => mergeSelectiveSync(prev, games, base, true)),
  ]);
  assert.equal(read().workspace, null);
  assert.deepEqual(read().selectiveSync.categories, { interview: categories.interview });
  await Promise.all([
    write(1, "selectiveSync", () => null),
    write(1, "workspace", () => ({ updatedAt: 2 })),
  ]);
  assert.deepEqual(read(), { workspace: { updatedAt: 2 }, selectiveSync: null });
});

test("同一版本并发上传或删除同一分类时拒绝过期写入", async () => {
  const { write, read } = memoryWriter();
  const games = category("games", { "games:profile": { version: 2 } });
  const save = () => write(1, "selectiveSync", (previous) =>
    mergeSelectiveSync(previous, games, { games: null }));
  const [first, second] = await Promise.allSettled([save(), save()]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.reason.status, 409);
  assert.throws(() => mergeSelectiveSync(read().selectiveSync, games, { games: null }, true),
    { code: "SYNC_CONFLICT" });
  assert.ok(read().selectiveSync.categories.games);
});

test("布局与分类同时上传或删除，有任意一项版本过期就全部保留", async () => {
  const { commit, read } = memoryWriter();
  const patch = category("games", { best: 88 });
  patch.selection.push("workspace");
  const submit = (base, remove = false) => commit(1, (previous) =>
    mergeCloudSelection(previous, patch, base, remove, { updatedAt: 123 }));
  const first = await submit({ workspace: null, games: null });
  const current = {
    workspace: first.workspace.updatedAt,
    games: first.selectiveSync.categories.games.updatedAt,
  };
  const before = read();
  for (const remove of [true, false]) {
    for (const id of ["workspace", "games"]) {
      await assert.rejects(submit({ ...current, [id]: null }, remove), { status: 409 });
      assert.deepEqual(read(), before);
    }
  }
  await submit(current, true);
  assert.deepEqual(read(), { workspace: null, selectiveSync: null });
});

test("同一版本的并发布局写入只接受一次，删除后拒绝过期重建", async () => {
  const { commit, read } = memoryWriter();
  const save = (base, name) => commit(1, (previous) => ({
    ...previous, workspace: mergeWorkspace(previous.workspace, name ? { name } : null, base),
  }));
  const first = await save(null, "原布局");
  const base = first.workspace.updatedAt;
  const [saved, stale] = await Promise.allSettled([save(base, "新布局"), save(base, "另一台")]);
  assert.equal(saved.status, "fulfilled");
  assert.equal(stale.reason.code, "SYNC_CONFLICT");
  assert.ok(read().workspace.updatedAt > base);
  assert.equal(read().workspace.name, "新布局");
  await save(read().workspace.updatedAt, null);
  await assert.rejects(save(saved.value.workspace.updatedAt, "过期"), { status: 409 });
  assert.equal(read().workspace, null);
});

async function cloudApi(t) {
  const { commit, readRow } = memoryWriter();
  const app = express();
  const router = express.Router();
  registerCloudRoutes(router, {
    writeCloud: commit,
    authMiddleware(req, _res, next) {
      req.user = { id: 1 };
      next();
    },
    withWorkspace(_req, res, next) {
      res.locals.account = { workspace: readRow() };
      next();
    },
  });
  app.use("/api/auth", express.json(), router);
  app.use((err, _req, res, _next) => {
    const { status, message, code } = describeError(err);
    res.status(status).json({ success: false, error: message, code });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/api/auth/";
  return async (path, body, method = body ? "PUT" : "GET") => {
    const response = await fetch(url + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  };
}

test("HTTP 手动同步与自动布局保存共用版本，过期的整批删除保留所有分类", async (t) => {
  const request = await cloudApi(t);
  assert.equal((await request("sync")).data, null);
  const workspace = { workspaces: [{ id: "one", name: "工作台", items: [] }] };
  const config = category("games", { "games:survivor:best-score": 42 });
  config.selection.unshift("workspace");
  const uploaded = await request("sync", {
    config, workspace, base: { workspace: null, games: null }, remove: false,
  });
  assert.equal(uploaded.status, 200);
  const games = uploaded.data.config.categories.games;
  const base = { workspace: uploaded.workspaceUpdatedAt, games: games.updatedAt };
  assert.equal((await request("workspace")).data.config.updatedAt, base.workspace);
  assert.deepEqual((await request("sync")).data.config.categories.games, games);

  const automatic = await request("workspace", { config: workspace, base: base.workspace });
  assert.ok(automatic.data.config.updatedAt > base.workspace);
  const remove = { config: { selection: config.selection, categories: {} }, base, remove: true };
  const conflict = await request("sync", remove);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, "SYNC_CONFLICT");
  assert.deepEqual((await request("workspace")).data, automatic.data);
  assert.deepEqual((await request("sync")).data.config.categories.games, games);

  base.workspace = automatic.data.config.updatedAt;
  const deleted = await request("sync", remove);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data, null);
  assert.equal(deleted.workspaceUpdatedAt, null);
  assert.equal((await request("workspace")).data, null);
  assert.equal((await request("sync", { config, workspace, base })).status, 409);
});

test("HTTP 同版本并发上传只成功一次，错误的布局和过期删除均不改动游戏成绩", async (t) => {
  const request = await cloudApi(t);
  const upload = (score) => request("sync", {
    config: category("games", { "games:survivor:best-score": score }),
    base: { games: null },
  });
  const responses = await Promise.all([upload(100), upload(200)]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
  const { categories } = responses.find((r) => r.success).data.config;
  const base = { workspace: null, games: categories.games.updatedAt };
  const config = category("games", { "games:survivor:best-score": 300 });
  config.selection.push("workspace");
  assert.equal((await request("sync", { config, base, workspace: {} })).status, 400);
  assert.equal((await request("sync", { base: { games: null } }, "DELETE")).status, 409);
  assert.deepEqual((await request("sync")).data.config.categories, categories);
  assert.equal((await request("sync", { base }, "DELETE")).status, 200);
  assert.equal((await request("sync")).data, null);
});
