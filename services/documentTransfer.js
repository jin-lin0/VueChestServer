const DocumentCollection = require("../models/documentCollection");
const DocumentFolder = require("../models/documentFolder");
const { Document } = require("../models/document");
const {
  effectiveVisibility,
  isEntryId,
  validId,
  readableLevels,
} = require("./documentAccess");
const {
  canStoreDocuments,
  folderPlacement,
  nextDocumentOrder,
} = require("./documentFolders");

const missing = { status: 404, error: "条目不存在或无权访问" };
const stale = {
  status: 409,
  error: "入口、目录或文档已更新，请刷新后重新选择",
};
const validVersion = (value) => Number.isSafeInteger(value) && value >= 0;
const validItem = (item) => validId(item?.id) && validVersion(item.version);
const validList = (list) => Array.isArray(list) && list.every(validItem);

function validTransfer(source, command) {
  const {
    kind,
    destination,
    children,
    documents,
    entryVersion,
    confirmExpansion,
  } = command ?? {};
  if (
    !isEntryId(source) ||
    !isEntryId(destination?.collection) ||
    source === destination.collection ||
    !validItem(command) ||
    !validVersion(entryVersion) ||
    !validVersion(destination.entryVersion) ||
    (confirmExpansion !== undefined && typeof confirmExpansion !== "boolean")
  )
    return false;
  if (kind === "document") return validItem(destination.folder);
  return (
    kind === "folder" &&
    (destination.folder === null || validItem(destination.folder)) &&
    validList(children) &&
    validList(documents)
  );
}

function matchesSnapshot(rows, expected) {
  if (rows.length !== expected.length) return false;
  const versions = new Map(expected.map(({ id, version }) => [id, version]));
  return rows.every((row) => versions.get(row.id) === row.version);
}

// 不改写单篇权限。只有离开较严格的入口后实际可见范围扩大，才需要再次确认。
function expansion(documents, source, target) {
  const counts = new Map();
  for (const { visibility } of documents) {
    const before = effectiveVisibility(source.visibility, visibility);
    const after = effectiveVisibility(target.visibility, visibility);
    if (before !== after && effectiveVisibility(before, after) === before) {
      counts.set(after, (counts.get(after) ?? 0) + 1);
    }
  }
  if (!counts.size) return null;
  return {
    data: {
      status: "confirm",
      changes: Array.from(counts, ([visibility, count]) => ({
        visibility,
        count,
      })),
    },
  };
}

async function transferItem(collection, command, user, transaction) {
  const { destination, id, version, kind, entryVersion, confirmExpansion } =
    command;
  const levels = readableLevels(user);
  // 固定加锁顺序，使相反方向的移动串行执行。锁内重新校验两端和全部随迁条目。
  const entries = new Map();
  for (const key of [collection, destination.collection].sort()) {
    const entry = await DocumentCollection.findOne({
      where: { id: key, visibility: levels },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!entry) return missing;
    entries.set(key, entry);
  }
  const source = entries.get(collection);
  const target = entries.get(destination.collection);
  if (
    source.version !== entryVersion ||
    target.version !== destination.entryVersion
  )
    return stale;
  const folders = await DocumentFolder.findAll({
    where: { collection },
    transaction,
  });
  const targets = await DocumentFolder.findAll({
    where: { collection: target.id },
    transaction,
  });
  const parent =
    destination.folder &&
    targets.find((row) => row.id === destination.folder.id);
  if (destination.folder && !parent) return missing;
  if (parent && parent.version !== destination.folder.version) return stale;

  const attributes = ["id", "version", "visibility", "folderId"];
  if (kind === "document") {
    if (!canStoreDocuments(target.id, parent.parentId))
      return { error: "请选择可存放文档的目录" };
    const document = await Document.findOne({
      attributes,
      where: {
        id,
        visibility: levels,
        folderId: folders.map((item) => item.id),
      },
      transaction,
    });
    if (!document) return missing;
    if (document.version !== version) return stale;
    const warning = expansion([document], source, target);
    if (warning && !confirmExpansion) return warning;
    const sortOrder = await nextDocumentOrder(parent.id, transaction);
    await document.update({ folderId: parent.id, sortOrder }, { transaction });
  } else {
    const root = folders.find((row) => row.id === id);
    if (!root) return missing;
    const children = folders.filter((row) => row.parentId === id);
    if (
      root.version !== version ||
      !matchesSnapshot(children, command.children)
    )
      return stale;
    const parentId = parent?.id ?? null;
    const placement = folderPlacement(
      targets,
      { parentId, title: root.title },
      null,
      children.length > 0,
    );
    if (placement.error) return placement;
    // 即使目录对管理员可见，也不能连带移动其无权管理的文档。
    const folderIds = [id, ...children.map((child) => child.id)];
    const documents = await Document.findAll({
      attributes,
      where: { folderId: folderIds },
      transaction,
    });
    if (documents.some((doc) => !levels.includes(doc.visibility))) {
      return { status: 403, error: "无权移动此目录中的全部文档，请联系超管" };
    }
    if (!matchesSnapshot(documents, command.documents)) return stale;
    if (
      !canStoreDocuments(target.id, parentId) &&
      documents.some((doc) => doc.folderId === id)
    ) {
      return { error: "知识库的一级目录不能直接存放文档" };
    }
    const warning = expansion(documents, source, target);
    if (warning && !confirmExpansion) return warning;
    await root.update(
      { collection: target.id, parentId, sortOrder: placement.sortOrder },
      { transaction },
    );
    for (const child of children)
      await child.update({ collection: target.id }, { transaction });
    // 文档通过目录归属入口，保留正文、原排序和标识，只使旧编辑版本失效。
    if (documents.length)
      await Document.increment("version", {
        where: { folderId: folderIds },
        transaction,
      });
  }
  return {
    data: {
      status: "moved",
      kind,
      id,
      collection: target.id,
      folderId: parent?.id ?? null,
    },
  };
}

module.exports = { validTransfer, transferItem };
