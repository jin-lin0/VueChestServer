const sequelize = require("../config/database");
const DocumentFolder = require("../models/documentFolder");
const { Document } = require("../models/document");

async function main() {
  const snapshot = await sequelize.transaction(async (transaction) => ({
    folders: await DocumentFolder.findAll({ order: [["id", "ASC"]], raw: true, transaction }),
    documents: await Document.findAll({
      attributes: ["id", "folderId", "title", "markdown", "sortOrder", "version"],
      order: [["id", "ASC"]],
      raw: true,
      transaction,
    }),
  }));
  process.stdout.write(JSON.stringify(snapshot) + "\n");
}

main().catch((error) => {
  console.error("导出文档失败：", error.message);
  process.exitCode = 1;
}).finally(() => sequelize.close());
