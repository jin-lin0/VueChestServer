const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

const DocumentFolder = sequelize.define(
  "DocumentFolder",
  {
    id: { type: DataTypes.STRING(120), primaryKey: true },
    collection: { type: DataTypes.ENUM("help", "kb"), allowNull: false },
    parentId: {
      type: DataTypes.STRING(120),
      references: { model: "document_folders", key: "id" },
    },
    title: { type: DataTypes.STRING(200), allowNull: false },
    sortOrder: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  },
  { tableName: "document_folders", timestamps: false, charset: "utf8mb4", collate: "utf8mb4_unicode_ci" },
);

module.exports = DocumentFolder;
