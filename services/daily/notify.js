const mail = require("../../utils/mail");
const recipients = require("../../utils/notificationRecipients");
const safe = require("../../utils/escapeHtml");

async function notifyTaskFailures({ ownerId, failures }) {
  if (!failures.length) return;
  const { email } = await recipients.ownerRecipient(ownerId);
  const missing = failures.filter((item) => item.missing).length;
  const failed = failures.length - missing;
  const counts = [failed && `${failed} 项失败`, missing && `${missing} 项未上报`].filter(Boolean);
  const heading = `每日任务 · ${counts.join("，")}`;
  const title =
    failures.length === 1 ? `${failures[0].name} ${missing ? "未上报" : "执行失败"}` : heading;
  const items = failures
    .map(
      ({ id, name, summary }) => `
    <div style="margin-top:16px;">
      <strong>${safe(name)}</strong>
      <span style="color:#6b7280;font-size:13px;">${safe(id)}</span>
      <p style="margin:6px 0 0;background:#fef2f2;color:#991b1b;padding:12px;border-radius:8px;white-space:pre-wrap;overflow-wrap:anywhere;">${safe(summary)}</p>
    </div>
  `,
    )
    .join("");
  const result = await mail.sendHtmlMail({
    to: email,
    subject: `【VueChest】${title}`,
    html: `
      <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#1f2937;">
        <h2 style="margin:0;">${heading}</h2>
        ${items}
        <p style="color:#6b7280;font-size:13px;margin:16px 0 0;">可在「每日任务」查看执行日志或补跑。</p>
      </div>
    `,
  });
  return result.success;
}

module.exports = { notifyTaskFailures };
