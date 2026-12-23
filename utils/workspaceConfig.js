const APP_KEY_RE = /^(builtin|market):\d+$/;
const MAX_WORKSPACE_NAME_LENGTH = 30;

function validationError(message, status = 400, code = "VALIDATION_ERROR") {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

const layoutChoices = {
  layout: ["cards", "list", "icons"],
  columns: [0, 3, 4, 5, 6],
  cardDensity: ["standard", "compact"],
  showAppDescriptions: [true, false],
  showRecent: [true, false],
};
const choices = {
  ...layoutChoices,
  icon: ["grid", "work", "code", "book", "star", "coffee", "game", "music"],
  color: ["indigo", "blue", "teal", "green", "amber", "rose", "purple", "slate"],
  useGlobalLayout: [true, false],
};

function selectFields(raw, options) {
  const result = {};
  for (const [key, values] of Object.entries(options)) {
    if (values.includes(raw?.[key])) result[key] = raw[key];
  }
  return result;
}

function sanitizeBackground(value) {
  const presets = ["default", "sky", "mint", "lilac", "peach", "sunset", "solid", "photo"];
  if (!presets.includes(value?.preset)) return null;
  // 只同步显示参数。本机照片、地址以及任意 CSS 均不进入工作区配置。
  const result = { preset: value.preset };
  if (typeof value.color === "string" && /^#[0-9a-f]{6}$/i.test(value.color))
    result.color = value.color;
  if (["center", "top", "bottom"].includes(value.position)) result.position = value.position;
  for (const [key, min, max] of [
    ["intensity", 0, 100],
    ["blur", 0, 24],
    ["opacity", 65, 100],
  ]) {
    if (Number.isFinite(value[key]))
      result[key] = Math.round(Math.max(min, Math.min(max, value[key])) * 10) / 10;
  }
  return result;
}

function sanitizeAppearance(raw, { shared = false } = {}) {
  if (!raw || typeof raw !== "object") return {};
  const appearance = selectFields(raw, choices);
  const background = sanitizeBackground(raw.background);
  if (background && !(shared && background.preset === "photo")) appearance.background = background;
  return Object.keys(appearance).length ? { appearance } : {};
}

function sanitizeWorkspaceConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw validationError("工作台配置格式错误");
  }

  const payloadSize = Buffer.byteLength(JSON.stringify(raw), "utf8");
  if (payloadSize > 100 * 1024) {
    throw validationError("工作台配置不能超过 100KB", 413, "PAYLOAD_TOO_LARGE");
  }

  if (
    !Array.isArray(raw.workspaces) ||
    raw.workspaces.length < 1 ||
    raw.workspaces.length > 8
  ) {
    throw validationError("工作区数量必须在 1 到 8 个之间");
  }

  const workspaces = raw.workspaces.map((workspace, index) => {
    if (!workspace || typeof workspace !== "object") {
      throw validationError(`第 ${index + 1} 个工作区格式错误`);
    }

    const id = String(workspace.id || "").slice(0, 64);
    const name = String(workspace.name || "")
      .trim()
      .slice(0, MAX_WORKSPACE_NAME_LENGTH);
    if (!id || !name) throw validationError("工作区 ID 和名称不能为空");

    const items = Array.isArray(workspace.items)
      ? workspace.items
          .filter((item) => item && APP_KEY_RE.test(String(item.appKey || "")))
          .slice(0, 100)
          .map((item) => ({ appKey: String(item.appKey) }))
      : [];

    return {
      id,
      name,
      items,
      ...sanitizeAppearance(workspace.appearance),
    };
  });

  const background = sanitizeBackground(raw.background);
  const preferences = selectFields(raw.preferences, layoutChoices);
  return {
    version: 1,
    ...(Object.keys(preferences).length ? { preferences } : {}),
    ...(background ? { background } : {}),
    workspaces,
    updatedAt: Number.isFinite(Number(raw.updatedAt))
      ? Number(raw.updatedAt)
      : Date.now(),
  };
}

module.exports = { APP_KEY_RE, sanitizeWorkspaceConfig, sanitizeAppearance };
