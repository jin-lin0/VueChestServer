const { setTimeout: delay } = require("node:timers/promises");
const { Op } = require("sequelize");
const AppData = require("../models/appData");
const User = require("../models/user");
const State = require("../models/dailyTaskState");
const Run = require("../models/cronRun");
const mail = require("../utils/mail");
const escapeHtml = require("../utils/escapeHtml");
const { claimLease, releaseLease } = require("./daily/lease");
const {
  REMINDER_KEY,
  reminderAppIds,
  recipient,
  readReminders,
  calendarToday,
  isDue,
} = require("./specialDays");

function renderMail(item, today) {
  const { year, month, date, lunar } = today;
  const lunarLabel =
    item.calendarType === "lunar"
      ? ` · 农历${lunar.getMonthInChinese()}月${lunar.getDayInChinese()}`
      : "";
  const title = `今天是${item.name}`;
  return {
    subject: `【VueChest】${title}`,
    html: `<div style="max-width:480px;margin:auto;padding:28px;color:#26324a;font:16px/1.75 sans-serif">
      <p style="color:#64748b;font-size:14px">${year}年${month}月${date}日${lunarLabel}</p>
      <h2 style="margin:12px 0">${escapeHtml(title)}</h2>
      ${item.message ? `<p style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(item.message)}</p>` : ""}
      <p style="margin-top:32px;color:#64748b;font-size:13px">VueChest · 特殊日子</p>
    </div>`,
  };
}

async function deliver(row, dayId, today, send) {
  const { userId, appId } = row;
  const { day } = today;
  const taskId = `sd:${appId}:${dayId}`;
  const id = `${userId}:${taskId}`;
  await State.findOrCreate({
    where: { id },
    defaults: { ownerId: userId, taskId, credentials: "" },
  });
  const leaseToken = await claimLease(State, { id, day, now: Date.now(), leaseMs: 300000 });
  if (!leaseToken) return "skipped";
  let completed = false;
  try {
    // 等待期间用户可能撤销、改期、卸载应用或更换邮箱；发信前重新读取。
    const latest = await AppData.findByPk(row.id, { attributes: ["value"] });
    const item = readReminders(latest).items.find((entry) => entry.id === dayId);
    if (!item || !isDue(item, today)) return "skipped";
    const owner = await User.findByPk(userId, {
      attributes: ["email", "isActive", "installedApps"],
    });
    const to = recipient(owner, appId);
    if (!to) return "skipped";

    const result = await send({
      to,
      ...renderMail(item, today),
      idempotencyKey: `special-days/${id}/${day}`,
    });
    completed = result.success === true;
    return completed ? "sent" : "failed";
  } finally {
    await releaseLease(State, { id, leaseToken }, { day, completed });
  }
}

async function runSpecialDays() {
  const start = Date.now();
  const today = calendarToday(start);
  const counts = { day: today.day, sent: 0, skipped: 0, failed: 0 };
  let lastSend = 0;
  async function send(options) {
    const wait = lastSend + 550 - Date.now();
    if (wait > 0) await delay(wait);
    lastSend = Date.now();
    return mail.sendHtmlMail(options);
  }

  try {
    const appIds = await reminderAppIds();
    let cursor = 0;
    while (appIds.length) {
      const rows = await AppData.findAll({
        where: { id: { [Op.gt]: cursor }, appId: { [Op.in]: appIds }, dataKey: REMINDER_KEY },
        attributes: ["id", "userId", "appId", "dataKey", "value"],
        order: [["id", "ASC"]],
        limit: 50,
      });
      for (const row of rows) {
        if (row.dataKey !== REMINDER_KEY) continue;
        let items;
        try {
          items = readReminders(row).items;
        } catch {
          counts.failed++;
          continue;
        }
        for (const item of items) {
          if (!isDue(item, today)) continue;
          try {
            counts[await deliver(row, item.id, today, send)]++;
          } catch {
            counts.failed++;
          }
        }
      }
      if (rows.length < 50) break;
      cursor = rows.at(-1).id;
    }
    return counts;
  } catch (error) {
    counts.failed++;
    throw error;
  } finally {
    await Run.create({
      job: "special-days",
      success: counts.failed === 0,
      durationMs: Date.now() - start,
      detail: JSON.stringify(counts),
    });
  }
}

module.exports = { runSpecialDays };
