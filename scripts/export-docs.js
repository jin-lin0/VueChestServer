const sequelize = require("../config/database");
const DocumentFolder = require("../models/documentFolder");
const DocumentCollection = require("../models/documentCollection");
const { Document } = require("../models/document");
const { readableLevels } = require("../services/documentAccess");

// 通用快照不包含超管专属入口或文档。保留两层原始权限，导入时不推断访问范围。
async function main() {
  const visibility = readableLevels({ role: "admin" });
  const snapshot = await sequelize.transaction(async (transaction) => {
    const options = { order: [["id", "ASC"]], raw: true, transaction };
    const collections = await DocumentCollection.findAll({
      ...options, where: { visibility }, order: [["sortOrder", "ASC"], ["id", "ASC"]],
    });
    const folders = await DocumentFolder.findAll({
      ...options, where: { collection: collections.map(({ id }) => id) },
    });
    const documents = await Document.findAll({
      ...options,
      attributes: ["id", "folderId", "title", "markdown", "sortOrder", "version", "visibility"],
      where: { visibility, folderId: folders.map(({ id }) => id) },
    });
    return { collections, folders, documents };
  });
  process.stdout.write(JSON.stringify(snapshot) + "\n");
}

main().catch((error) => {
  console.error("导出文档失败：", error.message);
  process.exitCode = 1;
}).finally(() => sequelize.close());
