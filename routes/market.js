const express = require("express");
const { Op, fn, col, literal } = require("sequelize");
const MarketApp = require("../models/marketApp");
const MarketAppVersion = require("../models/marketAppVersion");
const MarketAppVersionReview = require("../models/marketAppVersionReview");
const AppReport = require("../models/appReport");
const AppComment = require("../models/appComment");
const { authMiddleware, optionalAuth } = require("../middleware/auth");
const { adminOnly, isAdmin } = require("../middleware/superAdmin");
const { publicUrl, headObject, deleteObject } = require("../utils/r2");
const { assertObjectIntegrity } = require("../utils/bundleIntegrity");
const { parsePermissions } = require("../utils/permissions");
const {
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
} = require("../services/marketVersionService");
const { adminVersions, parseScreenshots } = require("../services/marketAdmin");
const { safeNotify } = require("../services/notificationService");
const { notifyReviewResult } = require("../services/marketNotifications");

const { toBoundedInt, MAX_PAGE, parseIdList } = require("../utils/queryParams");

const router = express.Router();
// 获取分类列表（只统计已通过的应用，单次 GROUP BY 查询，避免 N+1）
router.get("/categories", async (req, res) => {
  const rows = await MarketApp.findAll({
    attributes: ["category", [fn("COUNT", col("id")), "count"]],
    where: { status: "approved", isListed: true },
    group: ["category"],
    raw: true,
  });
  const data = rows
    .filter((r) => r.category)
    .map((r) => ({ name: r.category, count: Number(r.count) }));
  res.json({ success: true, data });
});

// 热门榜：按下载量排序的已上架应用，附带评分聚合（仅统计有打分的可见评论）
router.get("/ranking", async (req, res) => {
  const limitNum = Math.min(30, Math.max(1, parseInt(req.query.limit) || 10));
  const apps = await MarketApp.findAll({
    where: { status: "approved", isListed: true },
    attributes: [
      "id",
      "name",
      "icon",
      "description",
      "category",
      "version",
      "downloads",
      "isOfficial",
    ],
    order: [
      ["downloads", "DESC"],
      ["updatedAt", "DESC"],
    ],
    limit: limitNum,
  });

  const ids = apps.map((app) => app.id);
  const ratingRows = ids.length
    ? await AppComment.findAll({
        attributes: [
          "appId",
          [fn("AVG", col("rating")), "average"],
          [fn("COUNT", col("rating")), "count"],
        ],
        where: {
          appId: { [Op.in]: ids },
          status: "visible",
          rating: { [Op.ne]: null },
        },
        group: ["appId"],
        raw: true,
      })
    : [];
  const ratingMap = new Map(
    ratingRows.map((row) => [
      Number(row.appId),
      {
        average:
          row.average == null ? null : Number(Number(row.average).toFixed(1)),
        count: Number(row.count) || 0,
      },
    ]),
  );

  res.json({
    success: true,
    data: {
      items: apps.map((app) => {
        const data = app.toJSON();
        data.rating = ratingMap.get(app.id) || { average: null, count: 0 };
        return data;
      }),
    },
  });
});

/** 列表 / 批量共用的行序列化：权限与联网白名单是字符串，统一转成数组。 */
function serializeAppRow(row) {
  const data = row.toJSON();
  data.allowNetwork = parseAllowNetwork(data.allowNetwork);
  data.permissions = parsePermissions(data.permissions);
  return data;
}

const APP_LIST_ATTRIBUTES = [
  "id",
  "name",
  "icon",
  "description",
  "version",
  "author",
  "category",
  "size",
  "isOfficial",
  "isListed",
  "downloads",
  "status",
  "allowNetwork",
  "permissions",
  "sha256",
  "createdAt",
  "updatedAt",
];

// 独立子查询避免评论关联造成列表重复或分页总数失真；按评分排序需要在分页前聚合。
const ratedComments =
  "FROM app_comments AS review WHERE review.appId = MarketApp.id AND review.status = 'visible' AND review.rating IS NOT NULL";
const catalogAttributes = [
  ...APP_LIST_ATTRIBUTES,
  [literal(`(SELECT AVG(review.rating) ${ratedComments})`), "ratingAverage"],
  [literal(`(SELECT COUNT(*) ${ratedComments})`), "ratingCount"],
];

function catalogRow(row) {
  const { ratingAverage, ratingCount, ...data } = serializeAppRow(row);
  data.rating = {
    average: ratingAverage == null ? null : Number(Number(ratingAverage).toFixed(1)),
    count: Number(ratingCount) || 0,
  };
  return data;
}

// 获取应用列表（公开市场只返回已通过的应用）
router.get("/apps", optionalAuth, async (req, res) => {
  const {
    category,
    keyword,
    page,
    limit,
    ids,
    status,
    official,
    listed,
    sort,
    exclude,
  } = req.query;
  // 分页参数限制为有效范围，避免非法 OFFSET 或 LIMIT。
  const pageNum = toBoundedInt(page, { fallback: 1, max: MAX_PAGE });
  const limitNum = toBoundedInt(limit, { fallback: 20, max: 50 });
  const offset = (pageNum - 1) * limitNum;

  // 按 ids 批量读取已安装应用的更新元信息。
  const batchIds = ids === undefined ? null : parseIdList(ids);

  const where = {};
  // 非管理员只看到已通过的应用
  if (!isAdmin(req.user)) {
    where.status = "approved";
    // 目录隐藏不影响已安装用户获取元信息，与详情接口保持一致。
    if (batchIds === null) {
      where.isListed = true;
      if (official === "true") where.isOfficial = true;
      const hidden = parseIdList(exclude, 1001);
      if (hidden.length > 1000) return res.status(400).json({ error: "排除的应用过多" });
      if (hidden.length) where.id = { [Op.notIn]: hidden };
    }
  } else if (
    batchIds === null &&
    ["pending", "approved", "rejected"].includes(status)
  ) {
    where.status = status;
  }
  const adminList = isAdmin(req.user) && batchIds === null;
  if (adminList) {
    if (["true", "false"].includes(official))
      where.isOfficial = official === "true";
    if (["true", "false"].includes(listed)) {
      where.isListed = listed === "true";
      where.status = "approved";
    }
  }
  if (category) {
    where.category = category;
  }
  if (keyword) {
    where[Op.or] = [
      { name: { [Op.like]: `%${keyword}%` } },
      { description: { [Op.like]: `%${keyword}%` } },
    ];
  }

  if (batchIds) {
    // 空列表直接回，别让 `IN ()` 这种无意义查询打出去
    if (batchIds.length === 0) {
      return res.json({
        success: true,
        data: { items: [], total: 0, page: 1, limit: 0, totalPages: 0 },
      });
    }
    where.id = { [Op.in]: batchIds };
    const rows = await MarketApp.findAll({
      where,
      // 更新页直接消费批量结果，需要更新说明；普通市场列表仍保持轻量字段。
      attributes: [...APP_LIST_ATTRIBUTES, "releaseNotes"],
      order: [["createdAt", "DESC"]],
    });
    const items = rows.map(serializeAppRow);
    // 批量返回不翻页；用 items.length 而不是 batchIds.length，
    // 因为请求的 id 里可能有审核未通过或已删除的应用。
    return res.json({
      success: true,
      data: {
        items,
        total: items.length,
        page: 1,
        limit: items.length,
        totalPages: 1,
      },
    });
  }

  const order = [];
  if (!adminList && sort === "rating") {
    order.push([literal("ratingAverage"), "DESC"], [literal("ratingCount"), "DESC"]);
  } else {
    order.push([["downloads", "updatedAt"].includes(sort) ? sort : "createdAt", "DESC"]);
  }
  order.push(["id", "DESC"]);
  const { rows, count } = await MarketApp.findAndCountAll({
    where,
    attributes: adminList ? APP_LIST_ATTRIBUTES : catalogAttributes,
    order,
    offset,
    limit: limitNum,
  });

  res.json({
    success: true,
    data: {
      items: rows.map(adminList ? serializeAppRow : catalogRow),
      total: count,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(count / limitNum),
    },
  });
});

// 获取应用详情
router.get("/apps/:id", optionalAuth, async (req, res) => {
  const app = await MarketApp.findByPk(req.params.id, {
    attributes: [
      "id",
      "name",
      "icon",
      "description",
      "version",
      "author",
      "category",
      "size",
      "screenshots",
      "readme",
      "releaseNotes",
      "isOfficial",
      "isListed",
      "downloads",
      "status",
      "fileKey",
      "fileUrl",
      "uploadedBy",
      "allowNetwork",
      "permissions",
      "sha256",
      "createdAt",
      "updatedAt",
    ],
  });

  if (!app) {
    return res.status(404).json({ error: "应用不存在" });
  }

  // 非管理员且非上传者只能查看已通过的应用
  const isOwner = req.user && req.user.id === app.uploadedBy;
  if (app.status !== "approved" && !isAdmin(req.user) && !isOwner) {
    return res.status(404).json({ error: "应用不存在" });
  }

  const data = app.toJSON();
  data.allowNetwork = parseAllowNetwork(data.allowNetwork);
  data.permissions = parsePermissions(data.permissions);
  data.screenshots = parseScreenshots(data.screenshots);

  res.json({ success: true, data });
});

// 获取版本历史。普通用户只看到可用版本，管理员和上传者可看到已下架版本。
router.get("/apps/:id/versions", optionalAuth, async (req, res) => {
  const app = await MarketApp.findByPk(req.params.id);
  if (!canViewApp(app, req.user)) {
    return res.status(404).json({ error: "应用不存在" });
  }
  const privileged =
    isAdmin(req.user) || (req.user && req.user.id === app.uploadedBy);
  const versions = await MarketAppVersion.findAll({
    where: {
      appId: app.id,
      reviewStatus: "approved",
      ...(privileged ? {} : { status: "active" }),
    },
    attributes: [
      "id",
      "version",
      "size",
      "releaseNotes",
      "allowNetwork",
      "permissions",
      "sha256",
      "status",
      "reviewStatus",
      "reviewCategory",
      "reviewNote",
      "reviewedAt",
      "submissionCount",
      "createdAt",
      "updatedAt",
    ],
    order: [["createdAt", "DESC"]],
  });
  res.json({
    success: true,
    data: versions.map((version) => {
      const data = version.toJSON();
      data.allowNetwork = parseAllowNetwork(data.allowNetwork);
      data.permissions = parsePermissions(data.permissions);
      return data;
    }),
  });
});

// 下载量不应改变应用的更新时间，否则会干扰「最近更新」排序。
function countDownload(id) {
  MarketApp.increment("downloads", {
    by: 1,
    where: { id },
    silent: true,
  }).catch(() => {});
}

// 下载指定历史版本。
router.get("/apps/:id/versions/:versionId/download", async (req, res) => {
  const app = await MarketApp.findByPk(req.params.id, {
    attributes: ["id", "name", "status"],
  });
  const version = await MarketAppVersion.findOne({
    where: {
      id: req.params.versionId,
      appId: req.params.id,
      status: "active",
      reviewStatus: "approved",
    },
  });
  if (!app || app.status !== "approved" || !version) {
    return res.status(404).json({ error: "应用版本不存在或已下架" });
  }
  countDownload(app.id);
  res.json({
    success: true,
    data: {
      name: app.name,
      version: version.version,
      fileUrl: version.fileUrl || publicUrl(version.fileKey),
      allowNetwork: parseAllowNetwork(version.allowNetwork),
      permissions: parsePermissions(version.permissions),
      sha256: version.sha256 || null,
    },
  });
});

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function lockedApp(id, transaction) {
  const app = await MarketApp.findByPk(id, { transaction, lock: true });
  if (!app) fail(404, "应用不存在");
  return app;
}

router.put(
  "/apps/:id/versions/:versionId/status",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    const { status } = req.body;
    if (!["active", "yanked"].includes(status)) fail(400, "版本状态无效");
    const data = await MarketApp.sequelize.transaction(async (transaction) => {
      const app = await lockedApp(req.params.id, transaction);
      const version = await MarketAppVersion.findOne({
        where: {
          id: req.params.versionId,
          appId: app.id,
          reviewStatus: "approved",
        },
        transaction,
        lock: true,
      });
      if (!version) fail(404, "已审核版本不存在");
      if (status === "yanked" && version.version === app.version) {
        const candidates = await MarketAppVersion.findAll({
          where: {
            appId: app.id,
            status: "active",
            reviewStatus: "approved",
            id: { [Op.ne]: version.id },
          },
          transaction,
        });
        const fallback = candidates.sort((a, b) =>
          compareVersions(b.version, a.version),
        )[0];
        if (!fallback) fail(400, "当前版本是唯一可用版本，无法下架");
        await app.update(releaseFields(fallback), { transaction });
      }
      await version.update({ status }, { transaction });
      return { id: version.id, status, currentVersion: app.version };
    });
    res.json({ success: true, data });
  },
);

// 下载应用 JS 包（只允许下载已通过的应用）
router.get("/apps/:id/download", async (req, res) => {
  const app = await MarketApp.findByPk(req.params.id, {
    attributes: [
      "fileKey",
      "fileUrl",
      "name",
      "version",
      "status",
      "allowNetwork",
      "permissions",
      "sha256",
    ],
  });

  if (!app) {
    return res.status(404).json({ error: "应用不存在" });
  }

  if (app.status !== "approved") {
    return res.status(403).json({ error: "应用尚未通过审核" });
  }

  countDownload(req.params.id);

  const fileUrl = app.fileKey ? app.fileUrl || publicUrl(app.fileKey) : null;
  res.json({
    success: true,
    data: {
      name: app.name,
      version: app.version,
      fileUrl,
      allowNetwork: parseAllowNetwork(app.allowNetwork),
      permissions: parsePermissions(app.permissions),
      sha256: app.sha256 || null,
    },
  });
});

function validateProfile(body) {
  const fields = {};
  for (const [key, max] of [
    ["name", 100],
    ["icon", 50],
    ["category", 50],
  ]) {
    if (body[key] === undefined) continue;
    const value = typeof body[key] === "string" ? body[key].trim() : "";
    if (key !== "category" && !value) fail(400, "名称和图标不能为空");
    if (value.length > max) fail(400, "名称、图标或分类过长");
    fields[key] = value;
  }
  for (const key of ["description", "readme"]) {
    if (typeof body[key] === "string") fields[key] = body[key];
  }
  if (body.screenshots !== undefined) {
    if (
      !Array.isArray(body.screenshots) ||
      body.screenshots.length > 3 ||
      body.screenshots.some(
        (url) => typeof url !== "string" || !/^https?:\/\//i.test(url),
      )
    ) {
      fail(400, "最多上传 3 张有效截图");
    }
    fields.screenshots = JSON.stringify(body.screenshots);
  }
  return fields;
}

router.post("/apps", authMiddleware, async (req, res) => {
  const { appId, fileKey, sha256 } = req.body;
  const updating = appId !== undefined;
  if (updating && (!Number.isSafeInteger(appId) || appId <= 0))
    fail(400, "应用 ID 无效");
  if (
    typeof fileKey !== "string" ||
    !fileKey.startsWith(`apps/${req.user.id}/`)
  ) {
    fail(400, "应用文件路径无效");
  }
  const version = String(req.body.version || (updating ? "" : "1.0.0")).trim();
  if (!VERSION_RE.test(version) || version.length > 20)
    fail(400, "版本号格式无效");
  const file = await headObject(fileKey).catch(() => null);
  if (!file?.ContentLength || file.ContentLength > 10 * 1024 * 1024) {
    fail(400, "应用文件不存在或大小不符合要求");
  }
  const verified = assertObjectIntegrity(file, sha256, true);
  const admin = isAdmin(req.user);
  const result = await MarketApp.sequelize.transaction(async (transaction) => {
    let app;
    if (updating) {
      app = await lockedApp(appId, transaction);
      if (!admin && app.uploadedBy !== req.user.id) fail(403, "无权发布此应用");
    } else {
      const profile = validateProfile(req.body);
      if (!profile.name || !profile.icon) fail(400, "名称和图标不能为空");
      const existing = await MarketApp.findOne({
        where: { name: profile.name, uploadedBy: req.user.id },
        transaction,
        lock: true,
      });
      if (existing) fail(409, "同名应用已存在，请从应用列表发布新版本");
      app = await MarketApp.create(
        {
          ...profile,
          version,
          uploadedBy: req.user.id,
          author: req.user.username,
          status: "pending",
          isListed: true,
        },
        { transaction },
      );
    }
    const submission = await createPendingVersion(
      app,
      {
        ...req.body,
        version,
        sha256: verified,
        allowNetwork:
          req.body.allowNetwork ?? parseAllowNetwork(app.allowNetwork),
      },
      req.user.id,
      file.ContentLength,
      transaction,
    );
    if (admin)
      await approveVersion(app, submission, req.user.id, {}, transaction);
    return {
      id: app.id,
      name: app.name,
      version,
      versionId: submission.id,
      status: submission.reviewStatus,
      isListed: app.isListed,
    };
  });
  res.status(updating ? (admin ? 200 : 202) : 201).json({
    success: true,
    message: admin ? "发布成功" : "已提交审核",
    data: result,
  });
});

router.get("/admin/counts", authMiddleware, adminOnly, async (_req, res) => {
  const [catalog, reviews, reports] = await Promise.all([
    MarketApp.count(),
    MarketAppVersion.count({ where: { reviewStatus: "pending" } }),
    AppReport.count({ where: { status: "open" } }),
  ]);
  res.json({ success: true, data: { catalog, reviews, reports } });
});

router.get(
  "/admin/categories",
  authMiddleware,
  adminOnly,
  async (_req, res) => {
    const rows = await MarketApp.findAll({
      attributes: ["category"],
      group: ["category"],
      raw: true,
    });
    res.json({
      success: true,
      data: rows.map((row) => row.category).filter(Boolean),
    });
  },
);

router.get("/admin/versions", authMiddleware, adminOnly, async (req, res) => {
  const appId = req.query.appId && Number(req.query.appId);
  if (
    req.query.appId !== undefined &&
    (!Number.isSafeInteger(appId) || appId < 1)
  )
    fail(400, "应用 ID 无效");
  const data = await adminVersions({
    appId,
    history: req.query.view === "history",
  });
  res.json({ success: true, data });
});

router.get(
  "/admin/apps/:id/versions/:versionId",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    const [data] = await adminVersions({
      appId: req.params.id,
      versionId: req.params.versionId,
    });
    if (!data?.app) fail(404, "版本不存在");
    res.json({ success: true, data });
  },
);

// 管理端取包独立于市场下载，既不递增下载量，也不进入市场下载趋势。
router.get(
  "/admin/apps/:id/download",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    const app = await MarketApp.findByPk(req.params.id);
    if (!app) fail(404, "应用不存在");
    const target =
      req.query.versionId === undefined
        ? app
        : await MarketAppVersion.findOne({
            where: { appId: app.id, id: req.query.versionId },
          });
    if (!target?.fileKey) fail(404, "此版本没有可下载的应用包");
    res.json({
      success: true,
      data: {
        name: app.name,
        version: target.version,
        fileUrl: target.fileUrl || publicUrl(target.fileKey),
        sha256: target.sha256,
      },
    });
  },
);

router.put(
  "/admin/apps/:id/listing",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    if (typeof req.body?.isListed !== "boolean") fail(400, "上下架状态无效");
    const app = await MarketApp.findByPk(req.params.id);
    if (!app) fail(404, "应用不存在");
    if (app.status !== "approved") fail(400, "只有已通过审核的应用可以上下架");
    await app.update({ isListed: req.body.isListed });
    res.json({ success: true, data: { id: app.id, isListed: app.isListed } });
  },
);

for (const action of ["approve", "reject"]) {
  router.post(
    `/apps/:id/versions/:versionId/${action}`,
    authMiddleware,
    adminOnly,
    async (req, res) => {
      const approved = action === "approve";
      const feedback = reviewFeedback(req.body, !approved);
      const { app, version } = await MarketApp.sequelize.transaction(
        async (transaction) => {
          const app = await lockedApp(req.params.id, transaction);
          const version = await MarketAppVersion.findOne({
            where: {
              id: req.params.versionId,
              appId: app.id,
              reviewStatus: "pending",
            },
            transaction,
            lock: true,
          });
          if (!version) fail(409, "该版本已处理，请刷新列表");
          if (
            req.body?.submissionCount !== undefined &&
            req.body.submissionCount !== version.submissionCount
          ) {
            fail(409, "该版本已重新提交，请重新查看");
          }
          if (approved) {
            if (
              app.status === "approved" &&
              compareVersions(version.version, app.version) <= 0
            ) {
              fail(409, `线上版本已是 v${app.version}，不能批准较低或相同版本`);
            }
            await approveVersion(
              app,
              version,
              req.user.id,
              feedback,
              transaction,
            );
          } else {
            await version.update(
              {
                reviewStatus: "rejected",
                reviewCategory: feedback.category,
                reviewNote: feedback.message,
                reviewedBy: req.user.id,
                reviewedAt: new Date(),
              },
              { transaction },
            );
            await recordReview(
              version,
              req.user.id,
              "rejected",
              feedback,
              transaction,
            );
            await syncUnpublishedApp(app, transaction);
          }
          return { app, version };
        },
      );
      await safeNotify(
        notifyReviewResult({
          app,
          version,
          approved,
          category: feedback.category,
          note: feedback.message,
          actorId: req.user.id,
        }),
      );
      res.json({
        success: true,
        message: approved ? "版本已通过" : "版本已拒绝",
      });
    },
  );
}

router.put("/apps/:id", authMiddleware, adminOnly, async (req, res) => {
  const app = await MarketApp.findByPk(req.params.id);
  if (!app) fail(404, "应用不存在");
  const fields = validateProfile(req.body);
  if (typeof req.body.isOfficial === "boolean")
    fields.isOfficial = req.body.isOfficial;
  if (Object.keys(req.body).some((key) => !Object.hasOwn(fields, key))) {
    fail(400, "此处只能修改应用资料");
  }
  if (
    fields.name &&
    fields.name !== app.name &&
    (await MarketApp.findOne({
      where: {
        name: fields.name,
        uploadedBy: app.uploadedBy,
        id: { [Op.ne]: app.id },
      },
    }))
  )
    fail(409, "同一作者已存在同名应用");
  await app.update(fields);
  res.json({ success: true, message: "应用已更新" });
});

// 删除应用
router.delete("/apps/:id", authMiddleware, adminOnly, async (req, res) => {
  const app = await MarketApp.findByPk(req.params.id);

  if (!app) {
    return res.status(404).json({ error: "应用不存在" });
  }

  const versions = await MarketAppVersion.findAll({ where: { appId: app.id } });
  const keys = new Set(
    versions.map((version) => version.fileKey).filter(Boolean),
  );
  if (app.fileKey) keys.add(app.fileKey);
  await Promise.all([...keys].map((key) => deleteObject(key).catch(() => {})));
  await MarketAppVersionReview.destroy({ where: { appId: app.id } });
  await AppReport.destroy({ where: { appId: app.id } });
  await MarketAppVersion.destroy({ where: { appId: app.id } });
  await app.destroy();

  res.json({
    success: true,
    message: "删除成功",
  });
});

module.exports = router;
