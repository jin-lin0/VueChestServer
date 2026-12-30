const SYNC_CATEGORY_KEYS = [
  "workspace",
  "toolbox",
  "interview",
  "api-manager",
  "music",
  "stock",
  "games",
];

const SYNC_CATEGORY_SET = new Set(SYNC_CATEGORY_KEYS);
const MAX_SYNC_PAYLOAD_BYTES = 1024 * 1024;
const MAX_CATEGORY_BYTES = 320 * 1024;

function validationError(message, status = 400, code = "VALIDATION_ERROR") {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    throw validationError("同步数据必须是可序列化的 JSON");
  }
}

function splitCloudEnvelope(raw) {
  if (raw && raw.version === 2 && !Array.isArray(raw)) {
    return {
      workspace:
        raw.workspace && typeof raw.workspace === "object"
          ? raw.workspace
          : null,
      selectiveSync:
        raw.selectiveSync && typeof raw.selectiveSync === "object"
          ? raw.selectiveSync
          : null,
    };
  }

  // v1 直接把工作区配置存放在 config 根节点。读取时透明升级，兼容已有数据。
  if (raw && typeof raw === "object" && Array.isArray(raw.workspaces)) {
    return { workspace: raw, selectiveSync: null };
  }

  return { workspace: null, selectiveSync: null };
}

function createCloudEnvelope(workspace, selectiveSync) {
  return {
    version: 2,
    workspace: workspace || null,
    selectiveSync: selectiveSync || null,
  };
}

function sanitizeSelectiveSyncConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw validationError("同步配置格式错误");
  }
  if (byteLength(raw) > MAX_SYNC_PAYLOAD_BYTES) {
    throw validationError("同步数据不能超过 1MB", 413, "PAYLOAD_TOO_LARGE");
  }

  const selection = Array.isArray(raw.selection)
    ? [
        ...new Set(
          raw.selection.map(String).filter((id) => SYNC_CATEGORY_SET.has(id)),
        ),
      ]
    : [];
  const sourceCategories =
    raw.categories &&
    typeof raw.categories === "object" &&
    !Array.isArray(raw.categories)
      ? raw.categories
      : {};
  const categories = {};

  for (const id of SYNC_CATEGORY_KEYS) {
    if (id === "workspace") continue;
    const entry = sourceCategories[id];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    if (byteLength(data) > MAX_CATEGORY_BYTES) {
      throw validationError(
        `“${id}”同步数据不能超过 320KB`,
        413,
        "PAYLOAD_TOO_LARGE",
      );
    }
    categories[id] = {
      updatedAt: Number.isFinite(Number(entry.updatedAt))
        ? Number(entry.updatedAt)
        : Date.now(),
      data,
    };
  }

  return {
    version: 1,
    selection,
    categories,
    updatedAt: Number.isFinite(Number(raw.updatedAt))
      ? Number(raw.updatedAt)
      : Date.now(),
  };
}

function conflict() {
  return validationError("云端数据已更新，请刷新后重试", 409, "SYNC_CONFLICT");
}

// 客户端只提交所选分类。其他分类以加锁后读到的最新值为准。
function mergeSelectiveSync(previous, patch, base, remove = false) {
  const categories = { ...previous?.categories };
  for (const id of patch.selection) {
    if (id === "workspace") continue;
    const current = categories[id]?.updatedAt ?? null;
    if (base?.[id] !== current) throw conflict();
    if (remove) {
      delete categories[id];
    } else {
      const entry = patch.categories[id];
      if (!entry) throw validationError("缺少所选分类数据");
      categories[id] = {
        ...entry,
        updatedAt: Math.max(Date.now(), (current ?? 0) + 1),
      };
    }
  }
  if (remove && !Object.keys(categories).length) return null;
  // 限额也要覆盖合并后保留的分类。
  return sanitizeSelectiveSyncConfig({
    selection: patch.selection,
    categories,
    updatedAt: Date.now(),
  });
}

function mergeWorkspace(previous, config, base) {
  const current = previous?.updatedAt ?? null;
  if (base !== current) throw conflict();
  if (!config) return null;
  // 同一毫秒内也要产生新版本，不能让客户端时钟决定后续写入顺序。
  return { ...config, updatedAt: Math.max(Date.now(), (current ?? 0) + 1) };
}

function mergeCloudSelection(previous, patch, base, remove, workspace) {
  const next = { ...previous };
  if (patch.selection.includes("workspace")) {
    if (!remove && !workspace) throw validationError("缺少工作区布局");
    next.workspace = mergeWorkspace(previous.workspace, remove ? null : workspace, base?.workspace);
  }
  next.selectiveSync = mergeSelectiveSync(previous.selectiveSync, patch, base, remove);
  return next;
}

function createCloudWriter(User, UserWorkspace) {
  return (userId, change) =>
    User.sequelize.transaction(async (transaction) => {
      // 首次同步还没有工作区行，统一按账号加锁，覆盖创建、修改和删除。
      const options = { transaction, lock: transaction.LOCK.UPDATE };
      const owner = await User.findByPk(userId, { ...options, attributes: ["id"] });
      if (!owner) throw validationError("账号不存在", 404);
      let row = await UserWorkspace.findOne({ ...options, where: { userId } });
      const next = change(splitCloudEnvelope(row?.config));
      if (!next.workspace && !next.selectiveSync) {
        if (row) await row.destroy({ transaction });
        return { ...next, updatedAt: null };
      }
      const config = createCloudEnvelope(next.workspace, next.selectiveSync);
      if (row) await row.update({ config }, { transaction });
      else row = await UserWorkspace.create({ userId, config }, { transaction });
      return { ...next, updatedAt: row.updatedAt.toISOString() };
    });
}

module.exports = {
  createCloudWriter,
  mergeWorkspace,
  mergeCloudSelection,
  mergeSelectiveSync,
  conflict,
  SYNC_CATEGORY_KEYS,
  splitCloudEnvelope,
  createCloudEnvelope,
  sanitizeSelectiveSyncConfig,
};
