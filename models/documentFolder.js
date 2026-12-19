const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const DocumentCollection = require("./documentCollection");

const DocumentFolder = sequelize.define(
  "DocumentFolder",
  {
    id: { type: DataTypes.STRING(120), primaryKey: true },
    collection: {
      type: DataTypes.STRING(16),
      allowNull: false,
      references: { model: DocumentCollection, key: "id" },
      onDelete: "RESTRICT",
    },
    parentId: {
      type: DataTypes.STRING(120),
      references: { model: "document_folders", key: "id" },
    },
    title: { type: DataTypes.STRING(200), allowNull: false },
    sortOrder: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  },
  { tableName: "document_folders", timestamps: false, version: true, charset: "utf8mb4", collate: "utf8mb4_unicode_ci" },
);

module.exports = DocumentFolder;
