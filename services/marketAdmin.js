const { Op } = require("sequelize");
const MarketApp = require("../models/marketApp");
const MarketAppVersion = require("../models/marketAppVersion");
const MarketAppVersionReview = require("../models/marketAppVersionReview");
const { parsePermissions } = require("../utils/permissions");
const { parseAllowNetwork } = require("./marketVersionService");

function parseScreenshots(raw) {
  try {
    const images = JSON.parse(raw || "[]");
    return Array.isArray(images)
      ? images.filter(
          (url) => typeof url === "string" && /^https?:\/\//i.test(url),
        )
      : [];
  } catch {
    return [];
  }
}

function permissions(row) {
  return {
    permissions: parsePermissions(row.permissions),
    allowNetwork: parseAllowNetwork(row.allowNetwork),
  };
}

// 列表只传摘要，打开审核详情时再查说明、截图与完整审核记录。
async function adminVersions({ appId, versionId, history = false }) {
  const where = appId
    ? { appId }
    : {
        reviewStatus: history ? { [Op.ne]: "pending" } : "pending",
      };
  if (versionId) where.id = versionId;
  const queue = !appId && !history;
  const versions = await MarketAppVersion.findAll({
    where,
    attributes: [
      "id",
      "appId",
      "version",
      "releaseNotes",
      "size",
      "status",
      "reviewStatus",
      "reviewCategory",
      "reviewNote",
      "reviewedAt",
      "submissionCount",
      "createdAt",
      "updatedAt",
      "permissions",
      "allowNetwork",
      "sha256",
    ],
    order: queue
      ? [["createdAt", "ASC"]]
      : [
          ["updatedAt", "DESC"],
          ["id", "DESC"],
        ],
  });
  if (!versions.length) return [];
  const apps = await MarketApp.findAll({
    where: {
      id: { [Op.in]: [...new Set(versions.map((version) => version.appId))] },
    },
    attributes: [
      "id",
      "name",
      "icon",
      "author",
      "version",
      "status",
      "isListed",
      "permissions",
      "allowNetwork",
      ...(versionId
        ? ["description", "category", "readme", "screenshots"]
        : []),
    ],
  });
  const byId = new Map(
    apps.map((app) => {
      const data = { ...app.toJSON(), ...permissions(app) };
      if (versionId) data.screenshots = parseScreenshots(app.screenshots);
      return [app.id, data];
    }),
  );
  const reviews = versionId
    ? await MarketAppVersionReview.findAll({
        where: { appId, versionId },
        order: [
          ["createdAt", "DESC"],
          ["id", "DESC"],
        ],
      })
    : undefined;
  return versions
    .filter((version) => byId.has(version.appId))
    .map((version) => ({
      ...version.toJSON(),
      ...permissions(version),
      app: byId.get(version.appId),
      reviews,
    }));
}

module.exports = { adminVersions, parseScreenshots };
