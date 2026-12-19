const { canStoreDocuments } = require("./documentFolders");

function validOrderCommand(body) {
  const { kind, position, entryVersion, version, targetVersion } = body ?? {};
  return ["document", "folder"].includes(kind)
    && (["before", "after"].includes(position) || (kind === "document" && position === "inside"))
    && [entryVersion, version, targetVersion].every((value) => Number.isSafeInteger(value) && value >= 0);
}

function orderedChanges(siblings, source, target, position) {
  const ordered = siblings.filter((row) => row !== source);
  const index = position === "inside" ? ordered.length
    : ordered.indexOf(target) + (position === "after" ? 1 : 0);
  ordered.splice(index, 0, source);
  return assignRanks(siblings, ordered);
}

// 只交换可见条目的排序值，其他条目不参与写入。旧数据有重复值时向后顺延。
function assignRanks(siblings, ordered) {
  if (ordered.every((row, i) => siblings[i] === row)) return [];

  let previous = -1;
  const ranks = ordered.map((_, i) => {
    previous = Math.max(previous + 1, siblings[i]?.sortOrder ?? 0);
    return previous;
  });
  const overflow = previous > 4294967295;
  return ordered.map((row, i) => ({ row, sortOrder: overflow ? i : ranks[i] }));
}

// 调用方持有入口排他锁，rows 已按当前账号权限和阅读页的顺序查询。
async function changeOrder(collection, { folders, documents }, command, transaction) {
  const { kind, id, version, targetId, targetVersion, position } = command;
  const isFolder = kind === "folder";
  const items = isFolder ? folders : documents;
  const source = items.find((row) => row.id === id);
  const targets = position === "inside" ? folders : items;
  const target = targets.find((row) => row.id === targetId);
  if (!source || !target) return { status: 404, error: "条目不存在或无权访问" };
  if (source.version !== version || target.version !== targetVersion) {
    return { status: 409, error: "条目已更新，请按最新目录重试" };
  }
  if (source === target) return { error: "不能拖到条目自身" };

  let siblings;
  let destination;
  if (isFolder) {
    if (source.parentId !== target.parentId) return { error: "只能在同一上级目录内排序" };
    siblings = folders.filter((row) => row.parentId === target.parentId);
  } else {
    const folderId = position === "inside" ? target.id : target.folderId;
    destination = folders.find((row) => row.id === folderId);
    if (!destination || !canStoreDocuments(collection, destination.parentId)) {
      return { error: "该目录无法直接存放文档" };
    }
    siblings = documents.filter((row) => row.folderId === folderId);
  }

  for (const { row, sortOrder } of orderedChanges(siblings, source, target, position)) {
    const moving = row === source && destination && row.folderId !== destination.id;
    if (!moving && row.sortOrder === sortOrder) continue;
    const changes = moving ? { sortOrder, folderId: destination.id } : { sortOrder };
    await row.update(changes, { transaction });
  }
  return {};
}

module.exports = { changeOrder, validOrderCommand, assignRanks };
