const { DataTypes } = require("sequelize");
const sequelize = require("../config/database");

// 题目仍通过 sourceUrls 关联原帖，多个题目共享同一份面试信息。
module.exports = sequelize.define(
  "InterviewSource",
  {
    urlHash: { type: DataTypes.STRING(64), primaryKey: true },
    url: { type: DataTypes.TEXT, allowNull: false },
    company: { type: DataTypes.STRING(100), allowNull: false },
    position: { type: DataTypes.STRING(100), allowNull: false },
    round: { type: DataTypes.STRING(40), allowNull: false },
    date: { type: DataTypes.DATEONLY, allowNull: true },
    questionOrder: { type: DataTypes.JSON, allowNull: true },
  },
  { tableName: "interview_sources", timestamps: false },
);
