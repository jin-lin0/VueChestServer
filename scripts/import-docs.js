const { readFileSync } = require("node:fs");
const sequelize = require("../config/database");
const DocumentFolder = require("../models/documentFolder");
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
  const { folders, documents } = JSON.parse(readFileSync(snapshot === "-" ? 0 : snapshot, "utf8"));
  if (!Array.isArray(folders) || !Array.isArray(documents)) throw new Error("无效的文档快照");
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const documentIds = new Set(documents.map(({ id }) => id));
  if (foldersById.size !== folders.length || documentIds.size !== documents.length) {
    throw new Error("文档或目录标识重复");
  }
  for (const folder of folders) {
    const parent = foldersById.get(folder.parentId);
    if ((folder.collection !== "help" && folder.collection !== "kb") ||
        (folder.parentId !== null && (!parent || parent.parentId !== null || parent.collection !== folder.collection))) {
      throw new Error(`目录关系无效：${folder.id}`);
    }
  }
  for (const { id, folderId, title, markdown } of documents) {
    const folder = foldersById.get(folderId);
    if (!folder || (folder.collection === "kb" && !folder.parentId) ||
        typeof title !== "string" || !title.trim() || title.length > 200 ||
        typeof markdown !== "string" || !markdown.trim() ||
        Buffer.byteLength(markdown) > 1024 * 1024 || id.length > 120 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw new Error(`文档数据无效：${id}`);
    }
  }
  const helpFolders = new Set(folders.filter(({ collection }) => collection === "help").map(({ id }) => id));
  const helpCount = documents.filter(({ folderId }) => helpFolders.has(folderId)).length;
  console.log(`待导入 ${folders.length} 个目录、${helpCount} 篇帮助文档和 ${documents.length - helpCount} 篇知识库文档。`);
  if (!apply) return;

  await DocumentFolder.sync();
  await Document.sync();
  const count = await sequelize.transaction(async (transaction) => {
    await insertMissing(DocumentFolder, folders.filter(({ parentId }) => !parentId), transaction);
    await insertMissing(DocumentFolder, folders.filter(({ parentId }) => parentId), transaction);
    return insertMissing(Document, documents, transaction);
  });
  console.log(`已导入 ${count} 篇文档，跳过 ${documents.length - count} 篇已有文档。`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => sequelize.close());
