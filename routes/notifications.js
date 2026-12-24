const express = require("express");
const {
  listNotifications,
  markRead,
  markAllRead,
  removeNotification,
} = require("../services/notificationService");
const { authMiddleware, withAccountFields } = require("../middleware/auth");
const { literal } = require("sequelize");

const router = express.Router();
// 角标和列表都需要全局未读数，利用 (userId, readAt) 索引和会话一起查出。
const withUnreadCount = withAccountFields([
  [
    literal("(SELECT COUNT(*) FROM notifications n WHERE n.userId = `User`.id AND n.readAt IS NULL)"),
    "unreadCount",
  ],
]);

router.get("/unread-count", withUnreadCount, (_req, res) => {
  const count = Number(res.locals.account.get("unreadCount"));
  res.json({ success: true, data: { count } });
});

router.get("/", withUnreadCount, async (req, res) => {
  const result = await listNotifications(req.user.id, {
    page: req.query.page,
    limit: req.query.limit,
    category: req.query.category,
    offset: req.query.offset,
    unreadOnly: req.query.unread === "true" || req.query.unreadOnly === "true",
  });
  res.json({
    success: true,
    data: result.items,
    pagination: result.pagination,
    unreadCount: Number(res.locals.account.get("unreadCount")),
  });
});

router.use(authMiddleware);

router.post("/read", async (req, res) => {
  const updated = await markRead(req.user.id, req.body?.ids);
  res.json({ success: true, data: { updated } });
});

router.post("/read-all", async (req, res) => {
  const updated = await markAllRead(req.user.id);
  res.json({ success: true, data: { updated } });
});

router.delete("/:id", async (req, res) => {
  const removed = await removeNotification(req.user.id, req.params.id);
  if (!removed) {
    return res.status(404).json({ success: false, error: "通知不存在" });
  }
  res.json({ success: true, data: { id: Number(req.params.id) } });
});

module.exports = router;
