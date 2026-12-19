const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");
const { VISIBILITY, ENTRY_NAME_LIMIT } = require("../services/documentAccess");

module.exports = sequelize.define(
  "DocumentCollection",
  {
    id: { type: DataTypes.STRING(16), primaryKey: true },
    name: { type: DataTypes.STRING(ENTRY_NAME_LIMIT), allowNull: false, unique: true },
    sortOrder: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
    visibility: { type: DataTypes.ENUM(...VISIBILITY), allowNull: false },
  },
  { tableName: "document_collections", timestamps: false, version: true, charset: "utf8mb4", collate: "utf8mb4_unicode_ci" },
);
