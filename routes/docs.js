const express = require("express");
const { randomUUID, randomBytes } = require("node:crypto");
const { Op, OptimisticLockError, UniqueConstraintError } = require("sequelize");
const sequelize = require("../config/database");
const { Document } = require("../models/document");
const DocumentFolder = require("../models/documentFolder");
const DocumentCollection = require("../models/documentCollection");
const { authMiddleware, optionalAuth } = require("../middleware/auth");
const {
  adminOnly,
  superAdminOnly,
  isAdmin,
} = require("../middleware/superAdmin");
const {
  ENTRY_NAME_LIMIT,
  isEntryId,
  validId,
  isEntryName,
  isVisibility,
  readableLevels,
  writableLevels,
  effectiveVisibility,
} = require("../services/documentAccess");

const {
  canStoreDocuments,
  nextDocumentOrder,
  occupiedFolders,
  folderOptions,
  parseFolder,
  changeFolder,
} = require("../services/documentFolders");
const {
  changeOrder,
  validOrderCommand,
  assignRanks,
} = require("../services/documentOrder");
const { validTransfer, transferItem } = require("../services/documentTransfer");

const router = express.Router();
const DOCUMENT_FIELDS = [
  "id",
  "folderId",
  "title",
  "sortOrder",
  "version",
  "visibility",
];
const FOLDER_FIELDS = ["id", "parentId", "title", "sortOrder", "version"];
const catalogOrder = [
  ["sortOrder", "ASC"],
  ["title", "ASC"],
  ["id", "ASC"],
];
const entryOrder = [
  ["sortOrder", "ASC"],
  ["id", "ASC"],
];

function missing(res) {
  return res.status(404).json({ error: "文档不存在或无权访问" });
}
function conflict(res) {
  return res
    .status(409)
    .json({ error: "文档或入口权限已更新，请保留修改并重新打开" });
}

function visibleEntries(user, transaction) {
  return DocumentCollection.findAll({
    where: { visibility: readableLevels(user) },
    order: entryOrder,
    transaction,
    lock: transaction?.LOCK.UPDATE,
  });
}

async function readEntries(req, res) {
  const collections = await visibleEntries(req.user);
  res.json({
    data: {
      collections,
      levels: readableLevels(req.user),
      choices: writableLevels(req.user),
    },
  });
}

async function reorderEntries(req, res) {
  const { previous, order } = req.body ?? {};
  if (
    !Array.isArray(previous) ||
    !Array.isArray(order) ||
    previous.length < 2 ||
    order.length !== previous.length ||
    !previous.every(isEntryId) ||
    !order.every(isEntryId) ||
    new Set(order).size !== order.length
  ) {
    return res.status(400).json({ error: "入口顺序无效" });
  }
  const saved = await sequelize.transaction(async (transaction) => {
    const entries = await visibleEntries(req.user, transaction);
    if (
      entries.length !== previous.length ||
      entries.some((entry, i) => entry.id !== previous[i])
    ) {
      return { conflict: true };
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    if (!order.every((id) => byId.has(id))) return null;
    const changes = assignRanks(
      entries,
      order.map((id) => byId.get(id)),
    );
    for (const { row, sortOrder } of changes) {
      if (row.sortOrder === sortOrder) continue;
      // 顺序由上面的列表快照校验，单独改排序不使正在编辑的文档权限版本失效。
      await DocumentCollection.update(
        { sortOrder },
        { where: { id: row.id }, transaction },
      );
    }
    const current = await visibleEntries(req.user, transaction);
    return { order: current.map((entry) => entry.id) };
  });
  if (!saved) return missing(res);
  if (saved.conflict)
    return res.status(409).json({ error: "入口列表已更新，请按最新顺序重试" });
  res.json({ data: saved.order });
}

// 目录、正文和写入先校验入口，再将可见级别直接下推到文档查询。
async function accessFor(req, transaction, lock = transaction?.LOCK.SHARE) {
  const id = req.params.collection;
  if (!isEntryId(id)) return null;
  const visibility = readableLevels(req.user);
  const entry = await DocumentCollection.findOne({
    where: { id, visibility },
    transaction,
    lock,
  });
  if (!entry) return null;
  return {
    entry,
    query: {
      where: { visibility },
      include: [
        {
          association: "folder",
          attributes: [],
          where: { collection: id },
          required: true,
        },
      ],
      transaction,
    },
  };
}

// Sequelize 的 findByPk 会覆盖 where，单篇的 ID 和权限条件必须一起传给 findOne。
function findDocument(query, id, attributes) {
  return Document.findOne({
    ...query,
    where: { ...query.where, id },
    attributes,
  });
}

function present(document, entry, detail = false) {
  const { id, folderId, title, sortOrder, version } = document;
  const visibility = effectiveVisibility(entry.visibility, document.visibility);
  const summary = { id, folderId, title, sortOrder, version, visibility };
  return detail ? { ...summary, markdown: document.markdown } : summary;
}

// 读者只需要能通向可读文档的目录。维护者还需要空目录来新建文档。
function readerFolders(folders, documents) {
  const parents = new Map(folders.map(({ id, parentId }) => [id, parentId]));
  const visible = new Set();
  for (const { folderId } of documents) {
    let id = folderId;
    while (id && !visible.has(id)) {
      visible.add(id);
      id = parents.get(id);
    }
  }
  return folders.filter(({ id }) => visible.has(id));
}

// 空入口必须按所有文档判断，不能使用已按当前读者权限过滤的目录。
async function hasDocuments(collection, transaction) {
  const row = await Document.findOne({
    attributes: ["id"],
    include: [
      {
        association: "folder",
        attributes: [],
        where: { collection },
        required: true,
      },
    ],
    transaction,
  });
  return Boolean(row);
}

async function catalogRows(access) {
  const [folders, documents] = await Promise.all([
    DocumentFolder.findAll({
      where: { collection: access.entry.id },
      attributes: FOLDER_FIELDS,
      order: catalogOrder,
      transaction: access.query.transaction,
    }),
    Document.findAll({
      ...access.query,
      attributes: DOCUMENT_FIELDS,
      order: catalogOrder,
    }),
  ]);
  return { folders, documents };
}

async function catalogData(access, user) {
  const { folders, documents: rows } = await catalogRows(access);
  const documents = rows.map((row) => present(row, access.entry));
  const occupied = isAdmin(user)
    ? await occupiedFolders(folders, access.query.transaction)
    : null;
  return {
    entry: access.entry,
    canDeleteEntry: occupied?.size === 0,
    folders: occupied
      ? folderOptions(folders, occupied)
      : readerFolders(folders, documents),
    documents,
    choices: writableLevels(user, access.entry.visibility),
  };
}

async function readCatalog(req, res) {
  const access = await accessFor(req);
  if (!access) return missing(res);
  res.json({ data: await catalogData(access, req.user) });
}

async function reorderCatalog(req, res) {
  const command = req.body;
  if (
    !validOrderCommand(command) ||
    !validId(command.id) ||
    !validId(command.targetId)
  ) {
    return res.status(400).json({ error: "拖拽位置或版本无效" });
  }
  const result = await sequelize.transaction(async (transaction) => {
    const access = await accessFor(req, transaction, transaction.LOCK.UPDATE);
    if (!access) return null;
    if (access.entry.version !== command.entryVersion)
      return { conflict: true };
    const rows = await catalogRows(access);
    const outcome = await changeOrder(
      access.entry.id,
      rows,
      command,
      transaction,
    );
    if (outcome.error) return outcome;
    return { data: await catalogData(access, req.user) };
  });
  if (!result) return missing(res);
  if (result.conflict) return conflict(res);
  if (result.error)
    return res.status(result.status ?? 400).json({ error: result.error });
  res.json(result);
}

async function readDocument(req, res) {
  if (!validId(req.params.id)) return missing(res);
  const access = await accessFor(req);
  if (!access) return missing(res);
  const document = await findDocument(access.query, req.params.id, [
    ...DOCUMENT_FIELDS,
    "markdown",
  ]);
  if (!document) return missing(res);
  res.json({ data: present(document, access.entry, true) });
}

// 阅读和编辑链接只携带文档 ID，定位时同时检查入口和文档权限。
async function locateDocument(req, res) {
  const { id } = req.params;
  if (!validId(id)) return missing(res);
  const entries = await visibleEntries(req.user);
  const row = await Document.findOne({
    attributes: ["id"],
    where: { id, visibility: readableLevels(req.user) },
    include: [
      {
        association: "folder",
        attributes: ["collection"],
        required: true,
        where: { collection: entries.map((entry) => entry.id) },
      },
    ],
  });
  if (!row) return missing(res);
  res.json({ data: { collection: row.folder.collection } });
}

async function locateFolder(req, res) {
  const { id } = req.params;
  const notFound = () =>
    res.status(404).json({ error: "目录不存在或无权访问" });
  if (!validId(id)) return notFound();
  const entries = await visibleEntries(req.user);
  const folder = await DocumentFolder.findOne({
    attributes: ["collection"],
    where: { id, collection: entries.map((entry) => entry.id) },
  });
  if (!folder) return notFound();
  res.json({ data: { collection: folder.collection } });
}

async function transfer(req, res) {
  const { collection } = req.params;
  if (!validTransfer(collection, req.body))
    return res.status(400).json({ error: "移动位置或版本无效" });
  const result = await sequelize.transaction((transaction) =>
    transferItem(collection, req.body, req.user, transaction),
  );
  if (result.error)
    return res.status(result.status ?? 400).json({ error: result.error });
  res.json(result);
}

async function createEntry(values) {
  return sequelize.transaction(async (transaction) => {
    const id = "s-" + randomBytes(7).toString("hex");
    const last = await DocumentCollection.findOne({
      attributes: ["sortOrder"],
      order: [["sortOrder", "DESC"]],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const sortOrder = Math.min(4294967295, (last?.sortOrder ?? -1) + 1);
    const entry = await DocumentCollection.create(
      { id, ...values, sortOrder },
      { transaction },
    );
    // 文档必须归属目录，新入口与首个可写目录一起创建。
    await DocumentFolder.create(
      {
        id: "folder-" + id,
        collection: id,
        parentId: null,
        title: "默认目录",
        sortOrder: 0,
      },
      { transaction },
    );
    return entry;
  });
}

async function saveEntry(req, res) {
  const { visibility, version } = req.body ?? {};
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!isEntryName(name)) {
    return res.status(400).json({
      error: `入口名称须为 1 至 ${ENTRY_NAME_LIMIT} 个字符，不能包含换行或控制字符`,
    });
  }
  if (!isVisibility(visibility))
    return res.status(400).json({ error: "入口可见范围无效" });
  if (!writableLevels(req.user).includes(visibility)) {
    return res.status(403).json({ error: "无权设置此入口级别" });
  }
  const { collection } = req.params;
  try {
    if (!collection) {
      const entry = await createEntry({ name, visibility });
      return res.status(201).json({ data: entry });
    }
    if (!isEntryId(collection)) return missing(res);
    const entry = await DocumentCollection.findOne({
      where: { id: collection, visibility: readableLevels(req.user) },
    });
    if (!entry) return missing(res);
    if (entry.version !== version) return conflict(res);
    await entry.update({ name, visibility });
    return res.json({ data: entry });
  } catch (error) {
    if (error instanceof UniqueConstraintError) {
      return res.status(409).json({ error: "入口名称不可用，请更换名称" });
    }
    throw error;
  }
}

async function deleteEntry(req, res) {
  const { collection } = req.params;
  if (!isEntryId(collection)) return missing(res);
  const result = await sequelize.transaction(async (transaction) => {
    // 与写文档时的入口共享锁互斥，避免查空后又有并发写入。
    const entry = await DocumentCollection.findOne({
      where: { id: collection, visibility: readableLevels(req.user) },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!entry) return "missing";
    if (entry.version !== req.body?.version) return "conflict";
    if (await hasDocuments(collection, transaction)) return "nonempty";
    // 当前目录最多两级，先清空子目录，保留外键对非空目录的保护。
    await DocumentFolder.destroy({
      where: { collection, parentId: { [Op.ne]: null } },
      transaction,
    });
    await DocumentFolder.destroy({
      where: { collection, parentId: null },
      transaction,
    });
    await entry.destroy({ transaction });
    return "deleted";
  });
  if (result === "missing") return missing(res);
  if (result === "conflict") return conflict(res);
  if (result === "nonempty")
    return res.status(409).json({ error: "入口内仍有文档，无法删除" });
  res.json({ message: "入口已删除" });
}

async function manageFolder(req, res) {
  const { collection, id } = req.params;
  if (id && !validId(id)) return missing(res);
  const deleting = req.method === "DELETE";
  const parsed = deleting ? {} : parseFolder(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const result = await sequelize.transaction(async (transaction) => {
    const access = await accessFor(req, transaction, transaction.LOCK.UPDATE);
    if (!access) return null;
    if (req.body?.entryVersion !== access.entry.version)
      return { conflict: true };
    return changeFolder(
      {
        collection,
        id,
        deleting,
        version: req.body.version,
        values: parsed.values,
      },
      transaction,
    );
  });
  if (!result) return missing(res);
  if (result.conflict) return conflict(res);
  if (result.error)
    return res.status(result.status ?? 400).json({ error: result.error });
  res.status(result.status ?? 200).json({ data: result.data });
}

function parseDocument(body, user) {
  const { folderId, markdown, visibility } = body;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (Object.hasOwn(body, "superAdminOnly"))
    return { error: "请刷新文档编辑器后重试" };
  if (visibility !== undefined && !isVisibility(visibility))
    return { error: "文档可见范围无效" };
  if (visibility !== undefined && !writableLevels(user).includes(visibility)) {
    return { error: "无权设置此文档级别", status: 403 };
  }
  if (!title || title.length > 200)
    return { error: "文档标题须为 1 至 200 个字符" };
  if (
    typeof markdown !== "string" ||
    !markdown.trim() ||
    Buffer.byteLength(markdown) > 1024 * 1024
  ) {
    return { error: "Markdown 正文不能为空，且须小于或等于 1 MB" };
  }
  if (typeof folderId !== "string" || !folderId || folderId.length > 120)
    return { error: "请选择目录" };
  return { values: { folderId, title, markdown }, visibility };
}

async function writeDocument(req, input, transaction) {
  const access = await accessFor(req, transaction, transaction.LOCK.UPDATE);
  if (!access) return null;
  const { entry, query } = access;
  if (req.body.entryVersion !== entry.version) return { conflict: true };
  const { visibility } = input;
  const values = { ...input.values };
  if (
    visibility !== undefined &&
    !writableLevels(req.user, entry.visibility).includes(visibility)
  ) {
    return { error: "文档可见范围不能比入口更宽" };
  }
  const folder = await DocumentFolder.findOne({
    where: { id: values.folderId, collection: entry.id },
    transaction,
  });
  if (!folder || !canStoreDocuments(entry.id, folder.parentId))
    return { error: "所选目录不存在或无法存放文档" };
  const id = req.params.id;
  const document = id ? await findDocument(query, id) : null;
  if (id && !document) return null;
  if (document && document.version !== req.body.version)
    return { conflict: true };
  if (document?.folderId !== values.folderId) {
    values.sortOrder = await nextDocumentOrder(values.folderId, transaction);
  }
  if (!id) {
    const created = await Document.create(
      {
        id: randomUUID(),
        ...values,
        visibility: visibility ?? entry.visibility,
      },
      { transaction },
    );
    return { data: present(created, entry, true) };
  }
  // 修改入口不会批量改写文档。只改正文时，保留下层原先设置的级别。
  const changes = visibility === undefined ? values : { ...values, visibility };
  await document.update(changes, { transaction });
  return { data: present(document, entry, true) };
}

async function saveDocument(req, res) {
  if (req.params.id && !validId(req.params.id)) return missing(res);
  const input = parseDocument(req.body ?? {}, req.user);
  if (input.error)
    return res.status(input.status ?? 400).json({ error: input.error });
  const result = await sequelize.transaction((transaction) =>
    writeDocument(req, input, transaction),
  );
  if (!result) return missing(res);
  if (result.conflict) return conflict(res);
  if (result.error) return res.status(400).json({ error: result.error });
  res.status(req.params.id ? 200 : 201).json(result);
}

async function deleteDocument(req, res) {
  if (!validId(req.params.id)) return missing(res);
  const deleted = await sequelize.transaction(async (transaction) => {
    const access = await accessFor(req, transaction);
    if (!access) return null;
    const document = await findDocument(access.query, req.params.id, [
      "id",
      "folderId",
      "version",
    ]);
    if (!document) return null;
    const version = req.body?.version;
    if (version !== document.version) return 0;
    return Document.destroy({
      where: { id: document.id, folderId: document.folderId, version },
      transaction,
    });
  });
  if (deleted === null) return missing(res);
  if (!deleted) return conflict(res);
  res.json({ message: "文档已删除" });
}

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});
router.get("/", optionalAuth, readEntries);
router.get("/location/:id", optionalAuth, locateDocument);
router.get(
  "/admin/folders/:id/location",
  authMiddleware,
  adminOnly,
  locateFolder,
);
router.get("/:collection", optionalAuth, readCatalog);
router.get("/:collection/:id", optionalAuth, readDocument);
router.post("/admin/entries", authMiddleware, adminOnly, saveEntry);
router.put("/admin/entries/order", authMiddleware, adminOnly, reorderEntries);
router.put("/admin/entries/:collection", authMiddleware, adminOnly, saveEntry);
router.delete(
  "/admin/entries/:collection",
  authMiddleware,
  adminOnly,
  deleteEntry,
);
router.post(
  "/admin/folders/:collection",
  authMiddleware,
  adminOnly,
  manageFolder,
);
router.put(
  "/admin/folders/:collection/:id",
  authMiddleware,
  adminOnly,
  manageFolder,
);
router.delete(
  "/admin/folders/:collection/:id",
  authMiddleware,
  adminOnly,
  manageFolder,
);
router.put(
  "/admin/order/:collection",
  authMiddleware,
  adminOnly,
  reorderCatalog,
);
router.put("/admin/transfer/:collection", authMiddleware, adminOnly, transfer);
router.post("/admin/:collection", authMiddleware, adminOnly, saveDocument);
router.put("/admin/:collection/:id", authMiddleware, adminOnly, saveDocument);
router.delete(
  "/admin/:collection/:id",
  authMiddleware,
  superAdminOnly,
  deleteDocument,
);
router.use((error, req, res, next) => {
  if (error instanceof OptimisticLockError) return conflict(res);
  next(error);
});

module.exports = router;
