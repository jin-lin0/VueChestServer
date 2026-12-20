const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const DocumentCollection = require("../models/documentCollection");
const { Document } = require("../models/document");
const DocumentFolder = require("../models/documentFolder");
const User = require("../models/user");
const UserSession = require("../models/userSession");
const docs = require("../routes/docs");
const sequelize = require("../config/database");

test("document endpoints enforce visibility and persist admin Markdown edits", async (t) => {
  const secret = "docs-route-test-secret";
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  const folders = [
    {
      id: "help-root",
      title: "帮助文档",
      collection: "help",
      parentId: null,
      sortOrder: 0,
      version: 0,
    },
    {
      id: "kb-root",
      title: "知识库",
      collection: "kb",
      parentId: null,
      version: 0,
    },
    {
      id: "kb-group",
      title: "内部文档",
      collection: "kb",
      parentId: "kb-root",
      version: 0,
    },
  ];
  const levels = ["public", "user", "admin", "super_admin"];
  function record(values) {
    return {
      version: 0,
      ...values,
      async update(changes) {
        Object.assign(this, changes);
        this.version++;
        return this;
      },
    };
  }
  const help = record({
    id: "help",
    name: "帮助中心",
    visibility: "public",
    sortOrder: 0,
  });
  const kb = record({
    id: "kb",
    name: "知识库",
    visibility: "admin",
    sortOrder: 1,
  });
  const entries = [help, kb];
  const rows = levels.map((visibility, index) =>
    record({
      id: "doc-" + index,
      title: "文档" + index,
      markdown: "正文" + index,
      folderId: "help-root",
      visibility,
    }),
  );
  rows.push(
    record({
      id: "notes",
      title: "受限笔记",
      folderId: "kb-group",
      markdown: "私有正文",
      visibility: "super_admin",
    }),
  );
  const byOrder = (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  const inCollection = (row, collection) =>
    folders.some(
      (folder) =>
        folder.id === row.folderId && folder.collection === collection,
    );
  const roles = { 1: "admin", 2: "user", 3: "super_admin" };
  t.mock.method(User, "findByPk", async (id) => ({
    id,
    isActive: true,
    role: roles[id],
  }));
  t.mock.method(UserSession, "findOne", async () => ({
    expiresAt: new Date(Date.now() + 60_000),
    lastActiveAt: new Date(),
  }));
  t.mock.method(DocumentFolder, "findAll", async ({ where }) =>
    folders
      .filter((folder) => folder.collection === where.collection)
      .sort(byOrder),
  );
  t.mock.method(DocumentFolder, "findOne", async ({ where }) =>
    folders.find(
      (folder) =>
        folder.id === where.id &&
        [where.collection].flat().includes(folder.collection),
    ),
  );
  t.mock.method(sequelize, "transaction", async (run) =>
    run({ LOCK: { SHARE: "SHARE", UPDATE: "UPDATE" } }),
  );
  t.mock.method(DocumentCollection, "findAll", async ({ where, order }) => {
    assert.deepEqual(order, [
      ["sortOrder", "ASC"],
      ["id", "ASC"],
    ]);
    return entries
      .filter((entry) => where.visibility.includes(entry.visibility))
      .sort(byOrder);
  });
  t.mock.method(DocumentCollection, "findOne", async ({ where, order }) => {
    if (order) return [...entries].sort(byOrder).at(-1);
    return entries.find(
      (entry) =>
        entry.id === where.id && where.visibility.includes(entry.visibility),
    );
  });
  t.mock.method(
    DocumentCollection,
    "update",
    async (changes, { where, transaction }) => {
      assert.ok(transaction);
      assert.deepEqual(Object.keys(changes), ["sortOrder"]);
      Object.assign(
        entries.find(({ id }) => id === where.id),
        changes,
      );
      return [1];
    },
  );
  t.mock.method(
    DocumentCollection,
    "create",
    async (values, { transaction }) => {
      assert.ok(transaction);
      if (entries.some((entry) => entry.name === values.name)) {
        throw new (require("sequelize").UniqueConstraintError)({});
      }
      const entry = record(values);
      entry.destroy = async ({ transaction }) => {
        assert.ok(transaction);
        assert.equal(
          folders.some((folder) => folder.collection === entry.id),
          false,
        );
        entries.splice(entries.indexOf(entry), 1);
      };
      entries.push(entry);
      return entry;
    },
  );
  t.mock.method(DocumentFolder, "create", async (values, { transaction }) => {
    assert.ok(transaction);
    if (values.id.startsWith("folder-")) {
      assert.equal(
        transaction,
        DocumentCollection.create.mock.calls.at(-1).arguments[1].transaction,
      );
    }
    const folder = record(values);
    folder.destroy = async ({ transaction }) => {
      assert.ok(transaction);
      folders.splice(folders.indexOf(folder), 1);
    };
    folders.push(folder);
    return folder;
  });
  t.mock.method(DocumentFolder, "destroy", async ({ where, transaction }) => {
    assert.ok(transaction);
    for (let i = folders.length - 1; i >= 0; i--) {
      if (
        folders[i].collection === where.collection &&
        (folders[i].parentId === null) === (where.parentId === null)
      )
        folders.splice(i, 1);
    }
  });
  function matching({ where, include }) {
    return rows.filter((row) => {
      if (where?.id && row.id !== where.id) return false;
      if (where?.visibility && !where.visibility.includes(row.visibility))
        return false;
      if (where?.folderId && !where.folderId.includes(row.folderId))
        return false;
      const collection = include?.[0].where.collection;
      if (Array.isArray(collection))
        return collection.some((id) => inCollection(row, id));
      return !collection || inCollection(row, collection);
    });
  }
  t.mock.method(Document, "findAll", async (query) =>
    query.group
      ? rows.filter((row) => query.where.folderId.includes(row.folderId))
      : matching(query).sort(byOrder),
  );
  t.mock.method(Document, "max", async (field, { where, transaction }) => {
    assert.ok(transaction);
    return Math.max(
      -1,
      ...rows
        .filter((row) => row.folderId === where.folderId)
        .map((row) => row[field] ?? 0),
    );
  });
  t.mock.method(Document, "findOne", async (query) => {
    const row = matching(query)[0];
    if (row && query.include?.[0].attributes.includes("collection")) {
      return {
        ...row,
        folder: folders.find((folder) => folder.id === row.folderId),
      };
    }
    return row;
  });
  t.mock.method(
    Document,
    "increment",
    async (field, { where, transaction }) => {
      assert.ok(transaction);
      assert.equal(field, "version");
      for (const doc of matching({ where })) doc.version++;
    },
  );
  t.mock.method(Document, "create", async (values, { transaction }) => {
    assert.ok(transaction);
    const row = record(values);
    rows.push(row);
    return row;
  });
  t.mock.method(Document, "destroy", async ({ where }) => {
    const index = rows.findIndex((row) =>
      Object.entries(where).every(([key, value]) => row[key] === value),
    );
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
    if (userId)
      headers.Authorization = `Bearer ${jwt.sign({ id: userId, sessionId: "docs" }, secret)}`;
    return fetch(`http://127.0.0.1:${server.address().port}/api/docs${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
  }

  const locateFolder = (id, userId) =>
    request(`/admin/folders/${id}/location`, { userId });
  const actors = [undefined, 2, 1, 3];
  await t.test(
    "entry discovery, catalog, direct links and write choices follow both levels",
    async () => {
      for (const [floor, level] of levels.entries()) {
        help.visibility = level;
        for (const [rank, userId] of actors.entries()) {
          const directory = await request("/", { userId });
          assert.equal(directory.headers.get("cache-control"), "no-store");
          const { data } = await directory.json();
          const choices = rank >= 2 ? levels.slice(0, rank + 1) : [];
          assert.deepEqual(data.choices, choices);
          assert.deepEqual(data.levels, levels.slice(0, rank + 1));
          assert.equal(
            data.collections.some(({ id }) => id === "help"),
            rank >= floor,
          );
          assert.equal(
            data.collections.some(({ id }) => id === "kb"),
            rank >= 2,
          );
          const location = await locateFolder("help-root", userId);
          const status = [401, 403, floor > 2 ? 404 : 200, 200][rank];
          assert.equal(location.status, status);
          assert.deepEqual(
            (await location.json()).data,
            status === 200 ? { collection: "help" } : undefined,
          );
          const catalog = await request("/help", { userId });
          assert.equal(catalog.status, rank >= floor ? 200 : 404);
          if (catalog.ok) {
            const result = (await catalog.json()).data;
            assert.deepEqual(result.choices, choices.slice(floor));
            assert.deepEqual(
              result.documents.map(({ id }) => id),
              rows.slice(0, rank + 1).map(({ id }) => id),
            );
            assert.ok(result.documents.every((doc) => !("markdown" in doc)));
          }
          for (const [index] of levels.entries()) {
            const response = await request("/help/doc-" + index, { userId });
            const required = Math.max(floor, index);
            assert.equal(response.status, rank >= required ? 200 : 404);
            const body = await response.json();
            if (response.ok) {
              assert.equal(body.data.markdown, "正文" + index);
              assert.equal(body.data.visibility, levels[required]);
            } else assert.equal(body.data, undefined);
          }
        }
      }
      help.visibility = "public";
      assert.equal((await locateFolder("missing", 3)).status, 404);
      assert.equal((await locateFolder("invalid_id", 3)).status, 404);
      assert.equal((await request("/kb/doc-0", { userId: 3 })).status, 404);
      assert.equal((await request("/help/notes", { userId: 3 })).status, 404);
      assert.equal((await request("/kb/notes", { userId: 1 })).status, 404);
      assert.equal((await request("/kb/notes", { userId: 3 })).status, 200);
    },
  );

  const values = {
    title: "新文档",
    folderId: "help-root",
    markdown: "# 文档",
    entryVersion: 0,
  };
  const write = (path, userId, body, method = "PUT") =>
    request("/admin/" + path, { method, userId, body });
  await t.test(
    "entry moves preserve hidden slots and reject stale or forged lists",
    async (t) => {
      const hidden = record({
        id: "s-11111111111111",
        visibility: "super_admin",
        sortOrder: 1,
      });
      kb.sortOrder = 2;
      entries.push(hidden);
      t.after(() => {
        entries.pop();
        help.sortOrder = 0;
        kb.sortOrder = 1;
      });
      const move = (userId, previous, order) =>
        write("entries/order", userId, { previous, order });
      const before = ["help", "kb"];
      const after = ["kb", "help"];
      assert.equal((await move(2, before, after)).status, 403);
      assert.equal((await move(1, before, [hidden.id, "help"])).status, 404);
      assert.equal((await move(1, before, ["help", "help"])).status, 400);
      assert.equal((await move(1, before, ["kb"])).status, 400);
      assert.deepEqual(
        (await (await move(1, before, after)).json()).data,
        after,
      );
      assert.equal((await move(1, before, after)).status, 409);
      const read = async (userId) =>
        (await (await request("/", { userId })).json()).data.collections;
      assert.deepEqual(
        (await read(3)).map((entry) => entry.id),
        ["kb", hidden.id, "help"],
      );
      assert.deepEqual(
        (await read(1)).map((entry) => entry.id),
        after,
      );
      assert.deepEqual(
        (await read()).map((entry) => entry.id),
        ["help"],
      );
      assert.deepEqual(
        [hidden.sortOrder, hidden.version, help.version, kb.version],
        [1, 0, 0, 0],
      );
    },
  );

  await t.test(
    "move an entire tree only with full access, matching versions and confirmed expansion",
    async (t) => {
      const root = record({
        id: "root",
        title: "项目集",
        collection: "kb",
        parentId: null,
        sortOrder: 5,
      });
      const leaf = record({
        id: "child",
        title: "记录",
        collection: "kb",
        parentId: root.id,
        sortOrder: 2,
      });
      const inherited = record({
        id: "guide",
        folderId: leaf.id,
        visibility: "public",
        markdown: "内容",
      });
      const secret = record({
        id: "private",
        folderId: leaf.id,
        visibility: "super_admin",
      });
      folders.push(root, leaf);
      rows.push(inherited, secret);
      t.after(() => {
        folders.splice(-2);
        rows.splice(-2);
      });
      const command = {
        kind: "folder",
        id: root.id,
        version: 0,
        entryVersion: 0,
        children: [{ id: leaf.id, version: 0 }],
        documents: [inherited, secret].map(({ id, version }) => ({
          id,
          version,
        })),
        destination: { collection: "help", entryVersion: 0, folder: null },
      };
      const move = (userId, changes) =>
        write("transfer/kb", userId, { ...command, ...changes });
      assert.equal((await move(2)).status, 403);
      assert.equal(
        (await move(1, { documents: command.documents.slice(0, 1) })).status,
        403,
      );
      assert.equal((await move(3, { children: [] })).status, 409);
      assert.equal(
        (
          await move(3, {
            destination: { ...command.destination, entryVersion: 1 },
          })
        ).status,
        409,
      );
      assert.equal(
        (
          await move(3, {
            destination: {
              ...command.destination,
              folder: { id: "help-root", version: 0 },
            },
          })
        ).status,
        400,
      );
      root.title = "帮助文档";
      assert.equal((await move(3)).status, 409);
      root.title = "项目集";
      const check = await (await move(3)).json();
      assert.deepEqual(check.data, {
        status: "confirm",
        changes: [{ visibility: "public", count: 1 }],
      });
      assert.equal(root.collection, "kb");
      assert.equal(
        (await (await locateFolder(leaf.id, 1)).json()).data.collection,
        "kb",
      );
      assert.equal((await request("/location/guide")).status, 404);
      inherited.version++;
      assert.equal((await move(3, { confirmExpansion: true })).status, 409);
      command.documents[0].version++;
      assert.equal(
        (await (await move(3, { confirmExpansion: true })).json()).data.status,
        "moved",
      );
      assert.deepEqual(
        [root.collection, leaf.collection, leaf.parentId, leaf.sortOrder],
        ["help", "help", root.id, 2],
      );
      assert.deepEqual(
        [inherited.version, secret.version, secret.visibility],
        [2, 1, "super_admin"],
      );
      assert.equal((await request("/kb/guide", { userId: 3 })).status, 404);
      assert.equal(
        (await (await locateFolder(leaf.id, 1)).json()).data.collection,
        "help",
      );
      assert.equal(
        (await (await request("/location/guide")).json()).data.collection,
        "help",
      );
      assert.equal(
        (await (await request("/help/guide")).json()).data.markdown,
        "内容",
      );
      assert.equal(
        (await request("/location/private", { userId: 1 })).status,
        404,
      );
      assert.equal((await request("/help/private", { userId: 1 })).status, 404);
    },
  );

  await t.test(
    "single document transfers enforce target ownership and storage rules",
    async (t) => {
      const doc = record({
        id: "move-one",
        folderId: "help-root",
        visibility: "public",
      });
      rows.push(doc);
      t.after(() => rows.pop());
      const move = (folder, changes) =>
        write("transfer/help", 1, {
          kind: "document",
          id: doc.id,
          version: 0,
          entryVersion: 0,
          destination: {
            collection: "kb",
            entryVersion: 0,
            folder: { id: folder, version: 0 },
          },
          ...changes,
        });
      assert.equal((await move("kb-group", { entryVersion: 1 })).status, 409);
      assert.equal((await move("kb-group", { destination: null })).status, 400);
      assert.equal((await move("kb-root")).status, 400);
      assert.equal((await move("help-root")).status, 404);
      kb.visibility = "super_admin";
      assert.equal((await move("kb-group")).status, 404);
      kb.visibility = "admin";
      assert.equal((await move("kb-group")).status, 200);
      assert.deepEqual(
        [doc.folderId, doc.version, doc.visibility],
        ["kb-group", 1, "public"],
      );
      assert.equal((await request("/location/move-one")).status, 404);
      assert.equal(
        (await (await request("/kb/move-one", { userId: 1 })).json()).data
          .visibility,
        "admin",
      );
      assert.equal((await move("kb-group")).status, 404);
    },
  );

  await t.test(
    "folder changes enforce scope, two levels, versions and emptiness",
    async () => {
      const input = { title: "目录", parentId: null, entryVersion: 0 };
      const create = (changes, userId = 1) =>
        write("folders/help", userId, { ...input, ...changes }, "POST");
      assert.equal((await create({}, 2)).status, 403);
      for (const invalid of [{ title: "  " }, { parentId: "kb-root" }]) {
        assert.equal((await create(invalid)).status, 400);
      }
      assert.equal((await create({ entryVersion: 1 })).status, 409);
      const root = await create({});
      assert.equal(root.status, 201);
      const { id } = (await root.json()).data;
      assert.equal((await create({})).status, 409);
      const child = (await (await create({ parentId: id })).json()).data;
      assert.equal((await create({ parentId: child.id })).status, 400);
      const remove = (folder, version = 0) =>
        write("folders/" + folder, 1, { version, entryVersion: 0 }, "DELETE");
      assert.equal((await remove("kb/" + id)).status, 404);
      assert.equal((await remove("help/" + id)).status, 409);
      const move = (folder, parentId) =>
        write("folders/help/" + folder, 1, {
          ...input,
          title: "调整",
          sortOrder: 5,
          parentId,
          version: 0,
        });
      assert.equal((await move(id, "help-root")).status, 400);
      assert.equal((await move(child.id, child.id)).status, 400);
      const moved = (await (await move(child.id, "help-root")).json()).data;
      assert.equal(moved.title, "调整");
      assert.equal(moved.sortOrder, 0);
      assert.equal(moved.parentId, "help-root");
      assert.equal((await move(child.id, null)).status, 409);
      assert.equal((await remove("help/" + child.id)).status, 409);
      assert.equal(
        (await remove("help/" + child.id, moved.version)).status,
        200,
      );
      assert.equal((await remove("help/" + id)).status, 200);
      const hidden = (await (await request("/kb", { userId: 1 })).json()).data;
      assert.deepEqual(hidden.documents, []);
      assert.ok(hidden.folders.every((folder) => folder.canDelete === false));
      assert.equal((await remove("kb/kb-group")).status, 409);
      assert.equal(
        (await write("folders/kb/kb-group", 1, { ...input, version: 0 }))
          .status,
        400,
      );
      kb.visibility = "super_admin";
      assert.equal((await write("folders/kb", 1, input, "POST")).status, 404);
      kb.visibility = "admin";
    },
  );
  await t.test(
    "dragging reorders visible siblings and moves documents without changing content or access",
    async (t) => {
      const addedFolders = [
        record({
          id: "one",
          collection: "help",
          title: "一",
          parentId: null,
          sortOrder: 1,
        }),
        record({
          id: "two",
          collection: "help",
          title: "二",
          parentId: null,
          sortOrder: 2,
        }),
        record({
          id: "sub",
          collection: "help",
          title: "子",
          parentId: "two",
          sortOrder: 0,
        }),
      ];
      const addedDocs = ["a", "hidden", "b", "c"].map((id, i) =>
        record({
          id,
          folderId: i === 3 ? "two" : "one",
          title: id,
          markdown: "# " + id,
          visibility: i === 1 ? "super_admin" : "user",
          sortOrder: [0, 1, 2, 0][i],
        }),
      );
      folders.push(...addedFolders);
      rows.push(...addedDocs);
      t.after(() => {
        folders.splice(-addedFolders.length);
        rows.splice(-addedDocs.length);
      });
      const move = (changes, role = 1, collection = "help") =>
        write("order/" + collection, role, {
          kind: "document",
          id: "b",
          version: 0,
          targetId: "a",
          targetVersion: 0,
          position: "before",
          entryVersion: 0,
          ...changes,
        });
      assert.equal((await move({}, 2)).status, 403);
      assert.equal((await move({ position: "replace" })).status, 400);
      assert.equal(
        (await move({ kind: "folder", position: "inside" })).status,
        400,
      );
      assert.equal((await move({ entryVersion: 1 })).status, 409);
      assert.equal((await move({ targetVersion: 1 })).status, 409);
      assert.equal((await move({ id: "hidden" })).status, 404);
      assert.equal((await move({ targetId: "hidden" })).status, 404);
      assert.equal(
        (await move({ targetId: "kb-group", position: "inside" })).status,
        404,
      );
      assert.equal(
        (
          await move(
            { id: "notes", position: "inside", targetId: "kb-root" },
            3,
            "kb",
          )
        ).status,
        400,
      );
      assert.equal(
        (await move({ kind: "folder", id: "two", targetId: "sub" })).status,
        400,
      );
      const sorted = await move({ kind: "folder", id: "two", targetId: "one" });
      assert.equal(sorted.status, 200);
      const data = (await sorted.json()).data;
      assert.deepEqual(
        data.folders.filter((f) => !f.parentId).map((f) => f.id),
        ["help-root", "two", "one"],
      );
      assert.ok(
        data.documents.every((d) => d.id !== "hidden" && !("markdown" in d)),
      );
      const docsIn = (catalog, folder) =>
        catalog.documents.filter((d) => d.folderId === folder).map((d) => d.id);
      const reordered = (await (await move({})).json()).data;
      assert.deepEqual(docsIn(reordered, "one"), ["b", "a"]);
      assert.equal(addedDocs[1].version, 0);
      assert.equal(addedDocs[1].sortOrder, 1);
      assert.equal((await move({})).status, 409);
      const across = await move({
        version: 1,
        targetId: "c",
        position: "after",
      });
      assert.deepEqual(docsIn((await across.json()).data, "two"), ["c", "b"]);
      const into = await move({
        version: 2,
        targetId: "sub",
        position: "inside",
      });
      assert.deepEqual(docsIn((await into.json()).data, "sub"), ["b"]);
      assert.equal(addedDocs[2].visibility, "user");
      assert.equal(addedDocs[2].markdown, "# b");
    },
  );

  await t.test(
    "admin edits have an upper bound and cannot reclassify hidden documents",
    async () => {
      for (const [rank, userId] of actors.entries()) {
        for (const [index, visibility] of levels.entries()) {
          const response = await write(
            "help",
            userId,
            { ...values, visibility },
            "POST",
          );
          const expected = !userId ? 401 : rank < 2 || index > rank ? 403 : 201;
          assert.equal(response.status, expected);
          if (response.ok)
            assert.equal((await response.json()).data.visibility, visibility);
        }
      }
      const edit = { ...values, version: 0, visibility: "admin" };
      assert.equal((await write("help/doc-3", 1, edit)).status, 404);
      assert.equal(
        (await write("help/doc-0", 1, { ...edit, visibility: "super_admin" }))
          .status,
        403,
      );
      assert.equal(
        (await write("help/doc-0", 1, { ...edit, visibility: "guest" })).status,
        400,
      );
      assert.equal(
        (await write("help/doc-0", 1, { ...edit, superAdminOnly: true }))
          .status,
        400,
      );
      assert.equal(
        (await write("help/doc-0", 1, { ...edit, folderId: "kb-group" }))
          .status,
        400,
      );
      assert.equal((await write("help/doc-1", 1, edit)).status, 200);
      assert.equal((await write("help/doc-1", 1, edit)).status, 409);
      assert.equal(
        (
          await write("help/doc-1", 3, {
            ...edit,
            version: 1,
            visibility: "super_admin",
          })
        ).status,
        200,
      );
      assert.equal((await request("/help/doc-1", { userId: 1 })).status, 404);
      assert.equal(
        (
          await write("help/doc-1", 3, {
            ...edit,
            version: 2,
            visibility: "user",
          })
        ).status,
        200,
      );
      assert.equal((await request("/help/doc-1", { userId: 2 })).status, 200);
    },
  );

  await t.test(
    "entry revisions prevent stale saves and preserve stricter overrides",
    async () => {
      const change = (userId, visibility, version = 0) =>
        write("entries/help", userId, { name: help.name, visibility, version });
      assert.equal((await change(2, "user")).status, 403);
      assert.equal((await change(1, "guest")).status, 400);
      assert.equal((await change(1, "super_admin")).status, 403);
      assert.equal((await change(1, "admin")).status, 200);
      assert.equal((await change(1, "user")).status, 409);
      assert.equal((await write("help", 1, values, "POST")).status, 409);
      const current = { ...values, entryVersion: 1 };
      assert.equal(
        (await write("help", 3, { ...current, visibility: "user" }, "POST"))
          .status,
        400,
      );
      const created = await write("help", 1, current, "POST");
      assert.equal((await created.json()).data.visibility, "admin");
      const saved = await write("help/doc-0", 1, { ...current, version: 0 });
      assert.equal((await saved.json()).data.visibility, "admin");
      assert.equal(rows[0].visibility, "public");
      assert.equal((await change(3, "super_admin", 1)).status, 200);
      assert.equal((await change(1, "public", 2)).status, 404);
      assert.equal(
        (await write("help", 1, { ...values, entryVersion: 2 }, "POST")).status,
        404,
      );
      assert.equal((await change(3, "public", 2)).status, 200);
      assert.equal((await request("/help/doc-0")).status, 200);
      assert.equal((await request("/help/doc-3", { userId: 1 })).status, 404);
    },
  );

  await t.test(
    "dynamic entries keep stable IDs and enforce both floors",
    async () => {
      const create = (actor, name, visibility) =>
        write("entries", actor, { id: "help", name, visibility }, "POST");
      assert.equal((await create(2, "个人", "public")).status, 403);
      assert.equal((await create(1, "私密", "super_admin")).status, 403);
      for (const name of [" ", "a".repeat(41), "two\nlines", null]) {
        assert.equal((await create(1, name, "user")).status, 400);
      }
      assert.equal((await create(1, "帮助中心", "admin")).status, 409);
      const response = await create(1, " 新入口 ", "user");
      assert.equal(response.status, 201);
      const { data: entry } = await response.json();
      const { id } = entry;
      assert.match(id, /^s-[a-f0-9]{14}$/);
      assert.equal(entry.name, "新入口");
      assert.equal(entry.sortOrder, 2);
      assert.equal((await request("/" + id)).status, 404);
      const catalog = (await (await request("/" + id, { userId: 1 })).json())
        .data;
      assert.deepEqual(catalog.choices, ["user", "admin"]);
      assert.equal(catalog.folders.length, 1);
      const doc = {
        ...values,
        folderId: catalog.folders[0].id,
        visibility: "user",
      };
      assert.equal(
        (await write(id, 1, { ...doc, visibility: "public" }, "POST")).status,
        400,
      );
      const created = (await (await write(id, 1, doc, "POST")).json()).data;
      const link = "/" + id + "/" + created.id;
      assert.equal((await request(link, { userId: 2 })).status, 200);
      const edit = (actor, version, visibility) =>
        write("entries/" + id, actor, {
          id: "kb",
          name: "更名",
          version,
          visibility,
        });
      assert.equal((await edit(1, 0, "admin")).status, 200);
      assert.equal((await edit(1, 0, "public")).status, 409);
      assert.equal((await request(link, { userId: 2 })).status, 404);
      assert.equal((await write(id, 1, doc, "POST")).status, 409);
      assert.equal((await edit(3, 1, "super_admin")).status, 200);
      assert.equal((await edit(1, 2, "public")).status, 404);
      assert.equal((await request(link, { userId: 1 })).status, 404);
      assert.equal((await edit(3, 2, "public")).status, 200);
      assert.equal((await request(link)).status, 404);
      assert.equal((await request(link, { userId: 2 })).status, 200);
      const result = (await (await request("/" + id, { userId: 2 })).json())
        .data;
      assert.equal(result.entry.name, "更名");
      assert.equal(result.documents[0].visibility, "user");
      assert.equal(result.folders[0].id, doc.folderId);
    },
  );

  await t.test(
    "entry deletion checks the full directory, revision and current role",
    async () => {
      const remove = (id, actor, version = 0) =>
        write("entries/" + id, actor, { version }, "DELETE");
      const kbCatalog = (await (await request("/kb", { userId: 1 })).json())
        .data;
      assert.equal(kbCatalog.documents.length, 0);
      assert.equal(kbCatalog.canDeleteEntry, false);
      assert.equal((await remove("kb", 1)).status, 409);
      assert.equal((await remove("kb", 3)).status, 409);
      assert.equal((await request("/kb/notes", { userId: 3 })).status, 200);

      const create = async (name, visibility) =>
        (await (await write("entries", 3, { name, visibility }, "POST")).json())
          .data.id;
      const hidden = await create("超管空入口", "super_admin");
      assert.equal((await remove(hidden, 1)).status, 404);
      assert.equal((await remove(hidden, 3)).status, 200);
      const id = await create("可删除", "user");
      folders.push({
        id: "sub-" + id,
        parentId: "folder-" + id,
        collection: id,
        title: "空子目录",
      });
      const list = async (userId) =>
        (await (await request("/" + id, { userId })).json()).data;
      assert.equal((await list(2)).canDeleteEntry, false);
      assert.equal((await list(1)).canDeleteEntry, true);
      assert.equal((await remove(id, 2)).status, 403);
      assert.equal((await remove(id, 1, 5)).status, 409);
      assert.equal((await list(1)).folders.length, 2);
      assert.equal((await remove(id, 1)).status, 200);
      assert.equal((await request("/" + id, { userId: 3 })).status, 404);
      assert.equal((await remove(id, 1)).status, 404);
      assert.equal(
        folders.some((folder) => folder.collection === id),
        false,
      );
      assert.ok(folders.find((folder) => folder.id === "help-root"));
    },
  );

  await t.test(
    "only super administrators can delete the selected revision",
    async () => {
      const remove = (userId, version) =>
        write("kb/notes", userId, { version }, "DELETE");
      assert.equal((await remove(1, 0)).status, 403);
      assert.equal((await remove(3, 1)).status, 409);
      assert.equal((await remove(3, 0)).status, 200);
      assert.equal((await request("/kb/notes", { userId: 3 })).status, 404);
    },
  );
});
