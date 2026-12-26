const { Op } = require("sequelize");
const { superAdminRecipients } = require("../../utils/notificationRecipients");
const { claimLease, releaseLease } = require("./lease");
const { notifyTaskFailures } = require("./notify");
const { tasks } = require("./registry");
const { dayKey, isWeekday } = require("./schedule");

const ALERT_ID = "morning-alert";
const SERVER_IDS = new Set(tasks.filter((t) => t.executor !== "worker").map((t) => t.id));
const names = {
  server: "服务端每日任务",
  juejin: "掘金",
  "stock-digest": "策略选股日报",
};

// 三个定时入口可能运行在不同实例。每个来源为每位归属人留一条完成记录，
// 即使没有报错也要记录。独立前缀让这些记录不进入任务列表和执行日志。
function createMorningAlerts({
  State,
  Run,
  now = Date.now,
  recipients = superAdminRecipients,
  notify = notifyTaskFailures,
}) {
  async function deliver(ownerId, day, failures) {
    const id = `${ownerId}:${ALERT_ID}`;
    await State.findOrCreate({
      where: { id },
      defaults: { ownerId, taskId: ALERT_ID, credentials: "" },
    });
    // 与日常任务复用数据库租约，多个来源同时完成时也只投递一次。
    const leaseToken = await claimLease(State, { id, day, now: now(), leaseMs: 300000 });
    if (!leaseToken) return;
    let completed = false;
    try {
      completed = (await notify({ ownerId, failures })) !== false;
    } finally {
      await releaseLease(State, { id, leaseToken }, { day, completed });
    }
  }

  async function check(ownerId, day, source, failures) {
    const job = (part) => `morning:${day}:${part}`;
    if (source) {
      await Run.create({
        job: job(source),
        ownerId,
        success: !failures.length,
        durationMs: 0,
        detail: JSON.stringify(failures),
      });
    }
    const states = await State.findAll({
      where: { ownerId },
      attributes: ["taskId", "enabled", "lastCompletedDate"],
    });
    if (states.some((s) => s.taskId === ALERT_ID && s.lastCompletedDate === day)) return;
    const enabled = new Map(states.map((s) => [s.taskId, s.enabled !== false]));
    const parts = [];
    if (states.some((s) => SERVER_IDS.has(s.taskId) && s.enabled !== false)) parts.push("server");
    if (enabled.get("juejin")) parts.push("juejin");
    if (isWeekday(day) && enabled.get("stock-digest") !== false) parts.push("stock-digest");
    if (!parts.length) return;
    const rows = await Run.findAll({
      where: { ownerId, job: { [Op.in]: parts.map(job) } },
      attributes: ["job", "detail"],
      order: [["id", "ASC"]],
    });
    // 重复触发时，后来的“已完成或正在执行”不能抹掉先前的失败。
    const reports = new Map();
    for (const row of rows) {
      if (!reports.has(row.job)) reports.set(row.job, new Map());
      for (const failure of JSON.parse(row.detail)) {
        reports.get(row.job).set(failure.id, failure);
      }
    }
    const combined = [];
    for (const part of parts) {
      const items = reports.get(job(part));
      if (items) combined.push(...items.values());
      else if (source)
        return; // 未到兜底时间，继续等其他来源。
      else
        combined.push({
          id: part,
          name: names[part],
          missing: true,
          summary: "未收到本轮执行结果",
        });
    }
    if (combined.length) await deliver(ownerId, day, combined);
  }

  // 早间告警属于旁路逻辑，记录或投递异常不改变原任务的执行结果。
  async function processReports(source, getFailures, onlyOwner) {
    const day = dayKey(now(), "Asia/Shanghai");
    let owners;
    try {
      owners = onlyOwner ? [{ ownerId: onlyOwner }] : await recipients();
    } catch (error) {
      console.error("[daily] 早间告警收件人读取失败:", error.message);
      return;
    }
    for (const { ownerId } of owners) {
      try {
        await check(ownerId, day, source, getFailures?.(ownerId));
      } catch (error) {
        console.error("[daily] 早间告警汇总失败:", error.message);
      }
    }
  }

  return {
    server: (byOwner) => processReports("server", (id) => byOwner.get(id) || []),
    juejin: (ownerId, failures) => processReports("juejin", () => failures, ownerId),
    stock: (outcome) =>
      processReports("stock-digest", (ownerId) => {
        if (outcome.success) return [];
        const mails = outcome.result?.mails;
        if (mails && !mails.some((m) => m.ownerId === ownerId && !m.success)) return [];
        return [
          {
            id: "stock-digest",
            name: names["stock-digest"],
            summary: mails ? "日报邮件发送失败" : "策略日报生成失败，请查看执行日志",
          },
        ];
      }),
    // 只在兜底检查时将缺失的结果列为异常，不会重新运行任何站点。
    flush: () => processReports(),
  };
}

module.exports = { createMorningAlerts };
