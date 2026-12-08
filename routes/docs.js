const express = require("express");
const { randomUUID } = require("node:crypto");
const { OptimisticLockError } = require("sequelize");
const Document = require("../models/document");
const DocumentFolder = require("../models/documentFolder");
const { authMiddleware } = require("../middleware/auth");
const { adminOnly, superAdminOnly } = require("../middleware/superAdmin");

const router = express.Router();
const DOCUMENT_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DOCUMENT_FIELDS = ["id", "folderId", "title", "sortOrder"];
const FOLDER_FIELDS = ["id", "parentId", "title", "sortOrder"];
const catalogOrder = [["sortOrder", "ASC"], ["title", "ASC"], ["id", "ASC"]];

function inCollection(collection) {
  return { association: "folder", attributes: [], where: { collection }, required: true };
}

async function readCatalog(collection, res) {
  const [folders, documents] = await Promise.all([
    DocumentFolder.findAll({ where: { collection }, attributes: FOLDER_FIELDS, order: catalogOrder }),
    Document.findAll({ attributes: DOCUMENT_FIELDS, include: [inCollection(collection)], order: catalogOrder }),
  ]);
  res.json({ data: { folders, documents } });
}

async function readDocument(collection, req, res) {
  const document = await Document.findByPk(req.params.id, {
    attributes: [...DOCUMENT_FIELDS, "markdown", "version"],
    include: [inCollection(collection)],
  });
  if (!document) return res.status(404).json({ error: "文档不存在" });
  res.json({ data: document });
}

async function saveDocument(req, res) {
  const collection = req.params.collection;
  if (collection !== "help" && collection !== "kb") {
    return res.status(404).json({ error: "文档类型不存在" });
  }

  const { folderId, markdown, version } = req.body ?? {};
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  const id = req.params.id;
  if (id && (id.length > 120 || !DOCUMENT_ID.test(id))) {
    return res.status(404).json({ error: "文档不存在" });
  }
  if (!title || title.length > 200) {
    return res.status(400).json({ error: "文档标题须为 1 至 200 个字符" });
  }
  if (typeof markdown !== "string" || !markdown.trim() || Buffer.byteLength(markdown) > 1024 * 1024) {
    return res.status(400).json({ error: "Markdown 正文不能为空，且须小于或等于 1 MB" });
  }
  if (typeof folderId !== "string" || !folderId || folderId.length > 120) {
    return res.status(400).json({ error: "请选择目录" });
  }
  const folder = await DocumentFolder.findOne({ where: { id: folderId, collection } });
  if (!folder || (collection === "kb" && !folder.parentId)) {
    return res.status(400).json({ error: "所选目录不存在或无法存放文档" });
  }

  const values = { folderId: folder.id, title, markdown };
  try {
    if (!id) {
      const document = await Document.create({ id: randomUUID(), ...values });
      return res.status(201).json({ data: document });
    }
    const document = await Document.findByPk(id, { include: [inCollection(collection)] });
    if (!document) return res.status(404).json({ error: "文档不存在" });
    if (document.version !== version) return documentConflict(res);
    await document.update(values);
    res.json({ data: document });
  } catch (error) {
    if (error instanceof OptimisticLockError) return documentConflict(res);
    throw error;
  }
}

function documentConflict(res) {
  return res.status(409).json({ error: "文档已被更新。请保留当前修改，重新打开文档后再保存" });
}

async function deleteDocument(req, res) {
  const { collection, id } = req.params;
  if ((collection !== "help" && collection !== "kb") || id.length > 120 || !DOCUMENT_ID.test(id)) {
    return res.status(404).json({ error: "文档不存在" });
  }
  const document = await Document.findByPk(id, {
    attributes: ["id", "folderId", "version"],
    include: [inCollection(collection)],
  });
  if (!document) return res.status(404).json({ error: "文档不存在" });

  const version = req.body?.version;
  if (version === document.version) {
    const deleted = await Document.destroy({ where: { id: document.id, folderId: document.folderId, version } });
    if (deleted) return res.json({ message: "文档已删除" });
  }
  res.status(409).json({ error: "文档已被更新，请重新打开后再删除" });
}

router.get("/help", (req, res) => readCatalog("help", res));
router.get("/help/:id", (req, res) => readDocument("help", req, res));

const knowledge = express.Router();
knowledge.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
}, authMiddleware, adminOnly);
knowledge.get("/", (req, res) => readCatalog("kb", res));
knowledge.get("/:id", (req, res) => readDocument("kb", req, res));
router.use("/kb", knowledge);

router.post("/admin/:collection", authMiddleware, adminOnly, saveDocument);
router.put("/admin/:collection/:id", authMiddleware, adminOnly, saveDocument);
router.delete("/admin/:collection/:id", authMiddleware, superAdminOnly, deleteDocument);

module.exports = router;
