// 级别按从宽到严排列。入口与文档使用同一套级别，角色始终取自登录中间件。
const VISIBILITY = ["public", "user", "admin", "super_admin"];
const ENTRY_NAME_LIMIT = 40;

// 内置入口沿用原链接，新入口的标识由服务端生成，与可修改的显示名称无关。
function isEntryId(value) {
  return (
    typeof value === "string" && /^(?:help|kb|s-[a-f0-9]{14})$/.test(value)
  );
}

function validId(id) {
  return (
    typeof id === "string" &&
    id.length <= 120 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
  );
}

function isEntryName(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= ENTRY_NAME_LIMIT &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function isVisibility(value) {
  return VISIBILITY.includes(value);
}

function readableLevels(user) {
  const index = VISIBILITY.indexOf(user?.role);
  return VISIBILITY.slice(0, Math.max(index, 0) + 1);
}

function writableLevels(user, floor = "public") {
  if (!["admin", "super_admin"].includes(user?.role) || !isVisibility(floor))
    return [];
  return readableLevels(user).slice(VISIBILITY.indexOf(floor));
}

function effectiveVisibility(entry, visibility) {
  if (!isVisibility(entry) || !isVisibility(visibility))
    throw new Error("无效的文档可见范围");
  return VISIBILITY[
    Math.max(VISIBILITY.indexOf(entry), VISIBILITY.indexOf(visibility))
  ];
}

module.exports = {
  VISIBILITY,
  ENTRY_NAME_LIMIT,
  isEntryId,
  validId,
  isEntryName,
  isVisibility,
  readableLevels,
  writableLevels,
  effectiveVisibility,
};
