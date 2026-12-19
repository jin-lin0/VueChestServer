const { readFileSync } = require("node:fs");
const sequelize = require("../config/database");
const DocumentFolder = require("../models/documentFolder");
const { isEntryId, isEntryName, isVisibility } = require("../services/documentAccess");
const { canStoreDocuments } = require("../services/documentFolders");
const DocumentCollection = require("../models/documentCollection");
const { Document } = require("../models/document");

async function insertMissing(model, rows, transaction) {
  const existing = await model.findAll({
    attributes: ["id"],
    where: { id: rows.map(({ id }) => id) },
    transaction,
  });
  const existingIds = new Set(existing.map(({ id }) => id));
  const missing = rows.filter(({ id }) => !existingIds.has(id));
  // 正文分批写入，避免把整个知识库放进同一条 SQL。
  for (let offset = 0; offset < missing.length; offset += 10) {
    await model.bulkCreate(missing.slice(offset, offset + 10), { transaction, validate: true });
  }
  return missing.length;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const snapshot = args.find((arg) => !arg.startsWith("--"));
  if (!snapshot) throw new Error("请提供 pnpm docs:export 生成的 JSON 快照路径");
  const { collections, folders, documents } = JSON.parse(readFileSync(snapshot === "-" ? 0 : snapshot, "utf8"));
  if (!Array.isArray(collections) || !Array.isArray(folders) || !Array.isArray(documents)) throw new Error("无效的文档快照");
  const entries = new Map(collections.map((entry) => [entry.id, entry]));
  if (entries.size !== collections.length || collections.some(({ id, name, visibility, sortOrder }) =>
    !isEntryId(id) || !isEntryName(name) || !isVisibility(visibility) ||
    !Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 4294967295)) throw new Error("入口数据无效");
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const documentIds = new Set(documents.map(({ id }) => id));
  if (foldersById.size !== folders.length || documentIds.size !== documents.length) {
    throw new Error("文档或目录标识重复");
  }
  for (const folder of folders) {
    const parent = foldersById.get(folder.parentId);
    if (!entries.has(folder.collection) ||
        (folder.parentId !== null && (!parent || parent.parentId !== null || parent.collection !== folder.collection))) {
      throw new Error(`目录关系无效：${folder.id}`);
    }
  }
  for (const { id, folderId, title, markdown, visibility } of documents) {
    const folder = foldersById.get(folderId);
    if (!folder || !isVisibility(visibility) || !canStoreDocuments(folder.collection, folder.parentId) ||
        typeof title !== "string" || !title.trim() || title.length > 200 ||
        typeof markdown !== "string" || !markdown.trim() ||
        Buffer.byteLength(markdown) > 1024 * 1024 || id.length > 120 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw new Error(`文档数据无效：${id}`);
    }
  }
  console.log(`待导入 ${collections.length} 个入口、${folders.length} 个目录和 ${documents.length} 篇文档。`);
  if (!apply) return;

  await DocumentCollection.sync();
  await DocumentFolder.sync();
  await Document.sync();
  const count = await sequelize.transaction(async (transaction) => {
    await insertMissing(DocumentCollection, collections, transaction);
    const current = await DocumentCollection.findAll({ transaction });
    if (current.some(({ id, name, visibility }) => {
      const source = entries.get(id);
      return source && (source.visibility !== visibility || source.name !== name);
    })) {
      throw new Error("快照与目标入口名称或权限不一致，请先核对入口");
    }
    await insertMissing(DocumentFolder, folders.filter(({ parentId }) => !parentId), transaction);
    await insertMissing(DocumentFolder, folders.filter(({ parentId }) => parentId), transaction);
    const targets = await DocumentFolder.findAll({ transaction });
    if (targets.some(({ id, collection }) => foldersById.has(id) && foldersById.get(id).collection !== collection)) {
      throw new Error("快照目录与目标入口不一致");
    }
    return insertMissing(Document, documents, transaction);
  });
  console.log(`已导入 ${count} 篇文档，跳过 ${documents.length - count} 篇已有文档。`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => sequelize.close());
