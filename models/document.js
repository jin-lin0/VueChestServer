const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const DocumentFolder = require("./documentFolder");
const { VISIBILITY } = require("../services/documentAccess");

const Document = sequelize.define(
  "Document",
  {
    id: { type: DataTypes.STRING(120), primaryKey: true },
    folderId: { type: DataTypes.STRING(120), allowNull: false },
    title: { type: DataTypes.STRING(200), allowNull: false },
    markdown: { type: DataTypes.TEXT("long"), allowNull: false },
    sortOrder: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 9999 },
    visibility: { type: DataTypes.ENUM(...VISIBILITY), allowNull: false },
  },
  {
    tableName: "document_entries", version: true,
    charset: "utf8mb4", collate: DocumentFolder.options.collate,
  },
);

Document.belongsTo(DocumentFolder, { as: "folder", foreignKey: "folderId", onDelete: "RESTRICT" });

module.exports = { Document };
