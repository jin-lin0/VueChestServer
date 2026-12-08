const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const sequelize = require("../config/database");
const DocumentFolder = require("../models/documentFolder");
const Document = require("../models/document");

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
  const checkout = args.find((arg) => !arg.startsWith("--"));
  const frontend = checkout ? resolve(checkout) : resolve(__dirname, "../../VueChest");
  const catalogScript = resolve(frontend, "scripts/knowledge/generate-doc-catalog.mjs");
  execFileSync(process.execPath, [catalogScript], { cwd: frontend, stdio: "inherit" });
  const exporter = resolve(frontend, "scripts/knowledge/export-docs.mjs");
  const { folders, documents } = JSON.parse(execFileSync(process.execPath, [exporter], {
    cwd: frontend,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  }));
  const folderIds = new Set(folders.map(({ id }) => id));
  const documentIds = new Set(documents.map(({ id }) => id));
  if (folderIds.size !== folders.length || documentIds.size !== documents.length) {
    throw new Error("文档或目录标识重复");
  }
  for (const { id, folderId, title, markdown } of documents) {
    if (!folderIds.has(folderId) || !title || title.length > 200 || !markdown.trim() ||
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
