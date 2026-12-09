const express = require("express");
const { Op, fn, col } = require("sequelize");
const VisitLog = require("../models/visitLog");
const MarketApp = require("../models/marketApp");
const MarketAppVersion = require("../models/marketAppVersion");
const AppReport = require("../models/appReport");
const Question = require("../models/question");
const Category = require("../models/category");
const { buildDateRange, toDateKey } = require("../services/developerAnalytics");
const { authMiddleware } = require("../middleware/auth");
const { adminOnly } = require("../middleware/superAdmin");

const router = express.Router();
const VISIT_TREND_DAYS = 30;
const REGION_LIMIT = 6;

async function topRegions(dimension) {
  const visits = fn("SUM", col("count"));
  const rows = await VisitLog.findAll({
    attributes: [dimension, [visits, "total"]],
    where: { [dimension]: { [Op.ne]: "" } },
    group: [dimension],
    order: [[visits, "DESC"], [dimension, "ASC"]],
    limit: REGION_LIMIT,
    raw: true,
  });
  return rows.map((row) => ({ name: row[dimension], total: Number(row.total) }));
}

router.get("/dashboard", authMiddleware, adminOnly, async (req, res) => {
  const { from, to, dates } = buildDateRange(VISIT_TREND_DAYS);
  const createdToday = { where: { createdAt: { [Op.gte]: new Date(to) } } };
  const [
    totalApps,
    todayNewApps,
    totalQuestions,
    todayNewQuestions,
    totalCategories,
    pendingVersions,
    openReports,
    totalVisits,
    dailyVisits,
    countries,
    cities,
  ] = await Promise.all([
    MarketApp.count(),
    MarketApp.count(createdToday),
    Question.count(),
    Question.count(createdToday),
    Category.count(),
    MarketAppVersion.count({ where: { reviewStatus: "pending" } }),
    AppReport.count({ where: { status: "open" } }),
    VisitLog.sum("count"),
    VisitLog.findAll({
      attributes: ["date", [fn("SUM", col("count")), "total"]],
      where: { date: { [Op.between]: [from, to] } },
      group: ["date"],
      raw: true,
    }),
    topRegions("country"),
    topRegions("city"),
  ]);
  const visitsByDate = new Map(dailyVisits.map(({ date, total }) => [toDateKey(date), Number(total)]));

  res.json({
    success: true,
    data: {
      totalApps,
      todayNewApps,
      totalQuestions,
      todayNewQuestions,
      totalCategories,
      pendingVersions,
      openReports,
      todayVisits: visitsByDate.get(to) ?? 0,
      totalVisits: Number(totalVisits ?? 0),
      visitTrend: dates.map((date) => ({ date, count: visitsByDate.get(date) ?? 0 })),
      geo: { countries, cities },
    },
  });
});

module.exports = router;
