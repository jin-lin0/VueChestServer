const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const Document = require("../models/document");
const DocumentFolder = require("../models/documentFolder");
const User = require("../models/user");
const UserSession = require("../models/userSession");
const docs = require("../routes/docs");

test("document endpoints enforce visibility and persist admin Markdown edits", async (t) => {
  const secret = "docs-route-test-secret";
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  const folders = [
    { id: "help-root", title: "帮助文档", collection: "help", parentId: null },
    { id: "kb-group", title: "内部文档", collection: "kb", parentId: "kb-root" },
  ];
  const rows = [
    { id: "intro", title: "简介", folderId: "help-root", markdown: "# 简介", version: 0 },
    { id: "internal", title: "内部", folderId: "kb-group", markdown: "# 内部正文", version: 0 },
  ];
  const select = (row, fields) => Object.fromEntries(fields.map((key) => [key, row[key]]));
  const inCollection = (row, collection) => folders.some(
    (folder) => folder.id === row.folderId && folder.collection === collection,
  );
  const roles = { 1: "admin", 2: "user", 3: "super_admin" };
  t.mock.method(User, "findByPk", async (id) => ({ id, isActive: true, role: roles[id] }));
  t.mock.method(UserSession, "findOne", async () => ({
    expiresAt: new Date(Date.now() + 60_000), lastActiveAt: new Date(),
  }));
  t.mock.method(DocumentFolder, "findAll", async ({ where, attributes }) => folders
    .filter((folder) => folder.collection === where.collection)
    .map((folder) => select(folder, attributes)));
  t.mock.method(DocumentFolder, "findOne", async ({ where }) => folders.find(
    (folder) => folder.id === where.id && folder.collection === where.collection,
  ));
  t.mock.method(Document, "findAll", async ({ attributes, include }) => rows
    .filter((row) => inCollection(row, include[0].where.collection))
    .map((row) => select(row, attributes)));
  t.mock.method(Document, "findByPk", async (id, { attributes, include }) => {
    const row = rows.find((item) => item.id === id && inCollection(item, include[0].where.collection));
    if (!row) return null;
    if (attributes) return select(row, attributes);
    return Object.assign(row, {
      async update(values) { Object.assign(row, values, { version: row.version + 1 }); },
    });
  });
  t.mock.method(Document, "create", async (values) => {
    const row = { ...values, version: 0 };
    rows.push(row);
    return row;
  });
  t.mock.method(Document, "destroy", async ({ where }) => {
    const index = rows.findIndex((row) => Object.entries(where).every(([key, value]) => row[key] === value));
    if (index < 0) return 0;
    rows.splice(index, 1);
    return 1;
  });

  const app = express();
  app.use(express.json());
  app.use("/api/docs", docs);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  function request(path, { method = "GET", userId, body } = {}) {
    const headers = { "Content-Type": "application/json" };
    if (userId) headers.Authorization = `Bearer ${jwt.sign({ id: userId, sessionId: "docs" }, secret)}`;
    return fetch(`http://127.0.0.1:${server.address().port}/api/docs${path}`, {
      method, headers, body: body && JSON.stringify(body),
    });
  }

  const help = await (await request("/help")).json();
  assert.deepEqual(help.data.documents.map(({ id }) => id), ["intro"]);
  assert.equal("markdown" in help.data.documents[0], false);
  assert.equal((await request("/help/internal")).status, 404);
  assert.equal((await request("/kb")).status, 401);
  assert.equal((await request("/kb/internal", { userId: 2 })).status, 403);
  const privateResponse = await request("/kb/internal", { userId: 1 });
  assert.equal(privateResponse.headers.get("cache-control"), "no-store");
  assert.equal((await privateResponse.json()).data.markdown, "# 内部正文");

  const update = { folderId: "help-root", title: "新标题", markdown: "## 更新 👋\n\n", version: 0 };
  assert.equal((await request("/admin/help/intro", { method: "PUT", userId: 2, body: update })).status, 403);
  assert.equal((await request("/admin/help/internal", { method: "PUT", userId: 1, body: update })).status, 404);
  const saved = await request("/admin/help/intro", { method: "PUT", userId: 1, body: update });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).data.version, 1);
  assert.equal((await (await request("/help")).json()).data.documents[0].version, 1);
  const conflict = await request("/admin/help/intro", { method: "PUT", userId: 1, body: update });
  assert.equal(conflict.status, 409);
  assert.equal((await (await request("/help/intro")).json()).data.markdown, update.markdown);

  const newDoc = { folderId: "kb-group", title: "更多", markdown: "# 更多" };
  assert.equal((await request("/admin/help", { method: "POST", userId: 1, body: newDoc })).status, 400);
  const created = await request("/admin/help", {
    method: "POST", userId: 1, body: { ...newDoc, folderId: "help-root" },
  });
  assert.equal(created.status, 201);
  const { data: createdDoc } = await created.json();
  assert.match(createdDoc.id, /^[a-f0-9-]{36}$/);
  assert.equal((await request(`/help/${createdDoc.id}`)).status, 200);

  const deletion = { method: "DELETE", body: { version: createdDoc.version } };
  const deletionPath = `/admin/help/${createdDoc.id}`;
  assert.equal((await request(deletionPath, deletion)).status, 401);
  assert.equal((await request(deletionPath, { ...deletion, userId: 1 })).status, 403);
  assert.equal((await request(deletionPath, { ...deletion, userId: 2 })).status, 403);
  assert.equal((await request(`/admin/kb/${createdDoc.id}`, { ...deletion, userId: 3 })).status, 404);
  assert.equal((await request(deletionPath, { ...deletion, userId: 3, body: { version: 5 } })).status, 409);
  assert.equal((await request(deletionPath, { ...deletion, userId: 3 })).status, 200);
  assert.equal((await request(`/help/${createdDoc.id}`)).status, 404);
});
