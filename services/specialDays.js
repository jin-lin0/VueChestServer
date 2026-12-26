const { isDeepStrictEqual } = require("node:util");
const { Solar } = require("lunar-javascript");
const MarketApp = require("../models/marketApp");
const User = require("../models/user");
const { isAdmin } = require("../middleware/superAdmin");
const { parsePermissions } = require("../utils/permissions");
const { dayKey } = require("./daily/schedule");

const REMINDER_KEY = "special_day_reminders";

// 同名应用可以属于不同开发者。只受理管理员发布且已获云存储权限的版本。
async function reminderAppIds(transaction) {
  const apps = await MarketApp.findAll({
    where: { name: "特殊日子", status: "approved" },
    attributes: ["id", "uploadedBy", "permissions"],
    transaction,
  });
  const ids = [];
  for (const app of apps) {
    if (!parsePermissions(app.permissions).includes("cloud")) continue;
    const author = await User.findByPk(app.uploadedBy, { attributes: ["role"], transaction });
    if (isAdmin(author)) ids.push(app.id);
  }
  return ids;
}

function recipient(owner, appId) {
  if (
    !owner?.isActive ||
    !Array.isArray(owner.installedApps) ||
    !owner.installedApps.includes(appId)
  )
    return null;
  const email = owner.email?.trim();
  return /^[^\s,;<>@]+@[^\s,;<>@]+\.[^\s,;<>@]+$/.test(email) ? email : null;
}

function invalid(message = "邮件提醒数据无效", status = 400) {
  throw Object.assign(new Error(message), { status, code: "INVALID_DAY_REMINDER" });
}

function inRange(n, min, max) {
  return Number.isInteger(n) && n >= min && n <= max;
}

function normalizeDay(item) {
  if (
    !Number.isSafeInteger(item?.id) ||
    item.id <= 0 ||
    typeof item.name !== "string" ||
    !item.name.trim() ||
    item.name.length > 20 ||
    /[\r\n\0]/.test(item.name) ||
    typeof item.message !== "string" ||
    item.message.length > 500 ||
    typeof item.createdAt !== "string" ||
    item.createdAt.length > 32 ||
    !["yearly", "once"].includes(item.repeatType) ||
    !["solar", "lunar"].includes(item.calendarType) ||
    !inRange(item.solarMonth, 1, 12) ||
    !inRange(item.solarDay, 1, 31) ||
    !inRange(item.lunarMonth, 1, 12) ||
    !inRange(item.lunarDay, 1, 30)
  )
    invalid();

  const {
    id,
    name,
    createdAt,
    repeatType,
    calendarType,
    solarYear,
    solarMonth,
    solarDay,
    lunarMonth,
    lunarDay,
    message,
  } = item;
  const once = repeatType === "once";
  if (once ? !inRange(solarYear, 1901, 2100) : solarYear !== null) invalid();
  if (solarDay > new Date(Date.UTC(solarYear ?? 2000, solarMonth, 0)).getUTCDate()) invalid();
  if (once && calendarType === "lunar") {
    const lunar = Solar.fromYmd(solarYear, solarMonth, solarDay).getLunar();
    if (lunar.getMonth() !== lunarMonth || lunar.getDay() !== lunarDay) invalid();
  }
  // 不接受收件人、发件人或 HTML 模板等客户端字段。
  return {
    id,
    name: name.trim(),
    createdAt,
    repeatType,
    calendarType,
    solarYear,
    solarMonth,
    solarDay,
    lunarMonth,
    lunarDay,
    message: message.trim(),
  };
}

function normalizeReminders(value) {
  if (!Number.isSafeInteger(value?.revision) || value.revision < 0 || !Array.isArray(value.items))
    invalid();
  if (value.items.length > 100) invalid("最多可开启 100 个邮件提醒");
  const items = value.items.map(normalizeDay);
  if (new Set(items.map((item) => item.id)).size !== items.length) invalid();
  return { revision: value.revision, items };
}

function readReminders(row) {
  return row ? normalizeReminders(JSON.parse(row.value)) : { revision: 0, items: [] };
}

async function prepareReminderWrite({ value, existing, owner, appId, transaction }) {
  const next = normalizeReminders(value);
  const previous = readReminders(existing);
  if (next.revision !== previous.revision + 1) invalid("提醒已在其他设备更新，请重新打开应用", 409);
  // 始终允许撤销，即使账号已不具备接收邮件的条件。
  const previousById = new Map(previous.items.map((day) => [day.id, day]));
  const changes = next.items.filter((day) => !isDeepStrictEqual(day, previousById.get(day.id)));
  if (changes.length) {
    if (!Array.isArray(owner.installedApps) || !owner.installedApps.includes(appId))
      invalid("请先登录并安装特殊日子", 403);
    if (!recipient(owner, appId)) invalid("当前账号没有可用的注册邮箱");
    if (!(await reminderAppIds(transaction)).includes(appId))
      invalid("当前应用无法开启邮件提醒", 403);
    if (
      !process.env.CRON_SECRET ||
      !process.env.RESEND_KEY ||
      !(process.env.RESEND_FROM || process.env.RESEND_DOMAIN)
    )
      invalid("邮件提醒服务尚未配置", 503);
    // 一次性日期错过北京时间 18:00 的最后一轮后，不再有下一次投递机会。
    for (const day of changes) {
      if (
        day.repeatType === "once" &&
        Date.UTC(day.solarYear, day.solarMonth - 1, day.solarDay, 10) <= Date.now()
      )
        invalid("提醒时间已过，请修改日期或关闭邮件提醒");
    }
  }
  return JSON.stringify(next);
}

function calendarToday(now) {
  const day = dayKey(now, "Asia/Shanghai");
  const [year, month, date] = day.split("-").map(Number);
  const lunar = Solar.fromYmd(year, month, date).getLunar();
  return { day, year, month, date, lunar };
}

function isDue(item, today) {
  // 一次性日期已经换算为公历，腊月等日期可能在下一公历年。
  if (item.repeatType === "once" && item.solarYear !== today.year) return false;
  if (item.repeatType === "yearly" && item.calendarType === "lunar") {
    // 闰月的月份为负数，普通月份不在闰月再次提醒。
    return item.lunarMonth === today.lunar.getMonth() && item.lunarDay === today.lunar.getDay();
  }
  return item.solarMonth === today.month && item.solarDay === today.date;
}

module.exports = {
  REMINDER_KEY,
  reminderAppIds,
  recipient,
  prepareReminderWrite,
  readReminders,
  calendarToday,
  isDue,
};
