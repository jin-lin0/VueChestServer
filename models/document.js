const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const DocumentFolder = require("./documentFolder");

function defineDocument(name, tableName) {
  const model = sequelize.define(
    name,
    {
      id: { type: DataTypes.STRING(120), primaryKey: true },
      folderId: { type: DataTypes.STRING(120), allowNull: false },
      title: { type: DataTypes.STRING(200), allowNull: false },
      markdown: { type: DataTypes.TEXT("long"), allowNull: false },
      sortOrder: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 9999 },
    },
    { tableName, version: true, charset: "utf8mb4", collate: "utf8mb4_unicode_ci" },
  );
  model.belongsTo(DocumentFolder, { as: "folder", foreignKey: "folderId", onDelete: "RESTRICT" });
  return model;
}

// 独立存储，避免旧版服务或通用文档导出在未校验角色时读到受限内容。
module.exports = {
  Document: defineDocument("Document", "documents"),
  SuperAdminDocument: defineDocument("SuperAdminDocument", "super_admin_documents"),
};
