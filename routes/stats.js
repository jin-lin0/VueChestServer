const express = require("express");
const { dashboardCounts, visitBreakdown } = require("../services/adminStats");
const { buildDateRange } = require("../services/developerAnalytics");
const { authMiddleware } = require("../middleware/auth");
const { adminOnly } = require("../middleware/superAdmin");

const router = express.Router();
const VISIT_TREND_DAYS = 30;

router.get("/dashboard", authMiddleware, adminOnly, async (req, res) => {
  const { from, to, dates } = buildDateRange(VISIT_TREND_DAYS);
  const counts = await dashboardCounts(new Date(to));
  const rows = await visitBreakdown(from, to);
  const visitsByDate = new Map();
  const geo = { countries: [], cities: [] };
  for (const { kind, label, total } of rows) {
    if (kind === "day") visitsByDate.set(label, Number(total));
    else geo[kind].push({ name: label, total: Number(total) });
  }
  res.json({
    success: true,
    data: {
      ...counts,
      todayVisits: visitsByDate.get(to) ?? 0,
      visitTrend: dates.map((date) => ({ date, count: visitsByDate.get(date) ?? 0 })),
      geo,
    },
  });
});

module.exports = router;
