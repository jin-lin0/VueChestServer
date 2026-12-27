const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

// 每次有效结算只记一行。使用客户端本局的 UUID 去重，不保存玩家信息和音频。
module.exports = sequelize.define(
  "RhythmPlay",
  {
    id: { type: DataTypes.STRING(36), primaryKey: true },
    songId: { type: DataTypes.STRING(16), allowNull: false },
    title: { type: DataTypes.STRING(255), allowNull: false },
    artist: { type: DataTypes.STRING(255), allowNull: false },
    score: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  },
  {
    tableName: "rhythm_plays",
    timestamps: true,
    updatedAt: false,
    indexes: [{ fields: ["songId", "score"] }],
  },
);
