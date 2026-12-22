const MarketAppVersion = require("../models/marketAppVersion");
const MarketAppVersionReview = require("../models/marketAppVersionReview");
const { isAdmin } = require("../middleware/superAdmin");
const { publicUrl } = require("../utils/r2");
const { normalizeSha256 } = require("../utils/bundleIntegrity");
const { serializePermissions } = require("../utils/permissions");

const VERSION_RE =
  /^v?\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REVIEW_CATEGORIES = new Set([
  "functionality",
  "security",
  "metadata",
  "compatibility",
  "other",
]);

function reviewFeedback(body, required = false) {
  if (!required && !body?.category && !String(body?.message || "").trim()) {
    return { category: null, message: "" };
  }
  const category = String(body?.category || "other").trim();
  const message = String(body?.message || "").trim();
  if (!REVIEW_CATEGORIES.has(category)) {
    const error = new Error("审核问题类型无效");
    error.status = 400;
    throw error;
  }
  if (required && message.length < 2) {
    const error = new Error("拒绝时必须填写至少 2 个字符的原因");
    error.status = 400;
    throw error;
  }
  if (message.length > 1000) {
    const error = new Error("审核意见不能超过 1000 个字符");
    error.status = 400;
    throw error;
  }
  return { category, message };
}

async function recordReview(
  version,
  actorId,
  action,
  feedback = {},
  transaction,
) {
  return MarketAppVersionReview.create(
    {
      appId: version.appId,
      versionId: version.id,
      actorId,
      action,
      category: feedback.category || null,
      message: feedback.message || null,
    },
    { transaction },
  );
}

function parseVersion(value) {
  const [main, prerelease = ""] = String(value || "0")
    .replace(/^v/i, "")
    .split("-", 2);
  return {
    parts: main.split(".").map((part) => parseInt(part, 10) || 0),
    prerelease,
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const length = Math.max(a.parts.length, b.parts.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a.parts[index] || 0) - (b.parts[index] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease, undefined, { numeric: true });
}

function canViewApp(app, user) {
  if (!app) return false;
  return (
    app.status === "approved" ||
    isAdmin(user) ||
    (user && user.id === app.uploadedBy)
  );
}

function versionMetadata(app) {
  const { name, icon, description, category, readme, screenshots } = app;
  return { name, icon, description, category, readme, screenshots };
}

// 应用资料和发布包独立维护。发布或回退版本只切换包相关字段。
function releaseFields(version) {
  return {
    version: version.version,
    fileKey: version.fileKey,
    fileUrl: version.fileUrl,
    size: version.size,
    releaseNotes: version.releaseNotes || "",
    allowNetwork: version.allowNetwork || "[]",
    permissions: version.permissions || "[]",
    sha256: version.sha256,
  };
}

async function createPendingVersion(
  app,
  payload,
  userId,
  fileSize,
  transaction,
) {
  const version = String(payload.version || "").trim();
  if (app.status === "approved" && compareVersions(version, app.version) <= 0) {
    throw Object.assign(
      new Error(`新版本必须高于当前线上版本 v${app.version}`),
      { status: 409 },
    );
  }
  const existing = await MarketAppVersion.findOne({
    where: { appId: app.id, version },
    transaction,
    lock: true,
  });
  if (existing && ["pending", "approved"].includes(existing.reviewStatus)) {
    throw Object.assign(new Error("该版本号已发布或正在审核"), { status: 409 });
  }
  const values = {
    appId: app.id,
    version,
    fileKey: payload.fileKey,
    fileUrl: publicUrl(payload.fileKey),
    size: fileSize,
    releaseNotes: payload.releaseNotes || "",
    allowNetwork: JSON.stringify(parseAllowNetwork(payload.allowNetwork)),
    permissions: serializePermissions(payload.permissions),
    sha256: normalizeSha256(payload.sha256, true),
    metadata: versionMetadata(app),
    publishedBy: userId,
    status: "active",
    reviewStatus: "pending",
    reviewCategory: null,
    reviewNote: null,
    reviewedBy: null,
    reviewedAt: null,
    submissionCount: (existing?.submissionCount || 0) + 1,
  };
  const pending = existing
    ? await existing.update(values, { transaction })
    : await MarketAppVersion.create(values, { transaction });
  await recordReview(
    pending,
    userId,
    existing ? "resubmitted" : "submitted",
    {},
    transaction,
  );
  // 首次发布未通过前，主表指向最近一次提交，避免显示旧包。
  if (app.status !== "approved") {
    await app.update(
      { ...releaseFields(pending), status: "pending" },
      { transaction },
    );
  }
  return pending;
}

async function approveVersion(
  app,
  version,
  reviewerId,
  feedback = {},
  transaction,
) {
  await app.update(
    {
      ...releaseFields(version),
      status: "approved",
    },
    { transaction },
  );
  await version.update(
    {
      reviewStatus: "approved",
      status: "active",
      reviewCategory: feedback.category || null,
      reviewNote: feedback.message || null,
      reviewedBy: reviewerId,
      reviewedAt: new Date(),
    },
    { transaction },
  );
  await recordReview(version, reviewerId, "approved", feedback, transaction);
}

async function syncUnpublishedApp(app, transaction) {
  if (app.status === "approved") return;
  const pending = await MarketAppVersion.findOne({
    where: { appId: app.id, reviewStatus: "pending" },
    order: [
      ["updatedAt", "DESC"],
      ["id", "DESC"],
    ],
    transaction,
  });
  await app.update(
    pending
      ? { ...releaseFields(pending), status: "pending" }
      : { status: "rejected" },
    { transaction },
  );
}

function parseAllowNetwork(raw) {
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === "string" && raw.trim()
      ? (() => {
          try {
            return JSON.parse(raw);
          } catch {
            return raw.split(/[,\s]+/).filter(Boolean);
          }
        })()
      : [];
  if (!Array.isArray(values)) return [];
  return values
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
}

module.exports = {
  VERSION_RE,
  approveVersion,
  canViewApp,
  compareVersions,
  createPendingVersion,
  parseAllowNetwork,
  recordReview,
  releaseFields,
  syncUnpublishedApp,
  reviewFeedback,
};
