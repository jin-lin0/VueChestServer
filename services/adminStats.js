const { QueryTypes } = require("sequelize");
const sequelize = require("../config/database");

// 仪表盘和市场共用待审、举报口径。单连接环境下合并这些小查询，减少网络往返。
const marketQueues = `
  (SELECT COUNT(*) FROM market_app_versions WHERE reviewStatus = 'pending') AS pendingVersions,
  (SELECT COUNT(*) FROM app_reports WHERE status = 'open') AS openReports`;

async function marketCounts() {
  const row = await sequelize.query(
    `SELECT COUNT(*) AS totalApps, ${marketQueues} FROM market_apps`,
    { type: QueryTypes.SELECT, plain: true },
  );
  return {
    catalog: Number(row.totalApps),
    reviews: Number(row.pendingVersions),
    reports: Number(row.openReports),
  };
}

async function dashboardCounts(today) {
  const row = await sequelize.query(
    `SELECT a.totalApps, a.todayNewApps, q.totalQuestions, q.todayNewQuestions,
            (SELECT COUNT(*) FROM categories) AS totalCategories,
            ${marketQueues},
            (SELECT COALESCE(SUM(count), 0) FROM visit_logs) AS totalVisits
       FROM (SELECT COUNT(*) AS totalApps,
                    COUNT(CASE WHEN createdAt >= :today THEN 1 END) AS todayNewApps
               FROM market_apps) a
       CROSS JOIN (SELECT COUNT(*) AS totalQuestions,
                          COUNT(CASE WHEN createdAt >= :today THEN 1 END) AS todayNewQuestions
                     FROM questions) q`,
    { type: QueryTypes.SELECT, plain: true, replacements: { today } },
  );
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value)]));
}

// 趋势只取指定区间，地域统计仍覆盖所有日期。每个排行榜在库内单独截断。
async function visitBreakdown(from, to) {
  return sequelize.query(
    `SELECT 'day' AS kind, DATE_FORMAT(date, '%Y-%m-%d') AS label, SUM(count) AS total
       FROM visit_logs WHERE date BETWEEN :from AND :to GROUP BY date
     UNION ALL
     (SELECT 'countries', country, SUM(count) FROM visit_logs
       WHERE country <> '' GROUP BY country ORDER BY SUM(count) DESC, country ASC LIMIT 6)
     UNION ALL
     (SELECT 'cities', city, SUM(count) FROM visit_logs
       WHERE city <> '' GROUP BY city ORDER BY SUM(count) DESC, city ASC LIMIT 6)
     ORDER BY kind, total DESC, label ASC`,
    { type: QueryTypes.SELECT, replacements: { from, to } },
  );
}

module.exports = { marketCounts, dashboardCounts, visitBreakdown };
