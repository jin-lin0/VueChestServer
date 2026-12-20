const { randomUUID } = require("node:crypto");
const { Document } = require("../models/document");
const DocumentFolder = require("../models/documentFolder");

function canStoreDocuments(collection, parentId) {
  return collection !== "kb" || parentId !== null;
}

async function nextDocumentOrder(folderId, transaction) {
  const last = await Document.max("sortOrder", {
    where: { folderId },
    transaction,
  });
  return Math.min(4294967295, (last ?? -1) + 1);
}

function folderPlacement(folders, { parentId, title }, current, hasChildren) {
  if (parentId !== null) {
    const parent = folders.find((folder) => folder.id === parentId);
    if (
      !parent ||
      parent.parentId !== null ||
      parent.id === current?.id ||
      hasChildren
    ) {
      return { error: "上级目录必须是目标入口内的其他一级目录，最多支持两级" };
    }
  }
  const siblings = folders.filter((folder) => folder.parentId === parentId);
  if (
    siblings.some(
      (folder) =>
        folder.id !== current?.id &&
        folder.title.toLowerCase() === title.toLowerCase(),
    )
  ) {
    return { status: 409, error: "同一级下已有该名称的目录" };
  }
  if (current?.parentId === parentId) return { sortOrder: current.sortOrder };
  return {
    sortOrder: Math.min(
      4294967295,
      Math.max(-1, ...siblings.map((folder) => folder.sortOrder)) + 1,
    ),
  };
}

// 管理员可能看不到目录中的受限文档。只查询占用状态，不返回隐藏文档的元数据。
async function occupiedFolders(folders, transaction) {
  if (!folders.length) return new Set();
  const rows = await Document.findAll({
    attributes: ["folderId"],
    where: { folderId: folders.map(({ id }) => id) },
    group: ["folderId"],
    raw: true,
    transaction,
  });
  return new Set(rows.map(({ folderId }) => folderId));
}

function folderOptions(folders, occupied) {
  const parents = new Set(folders.map(({ parentId }) => parentId));
  return folders.map(({ id, parentId, title, sortOrder, version }) => ({
    id,
    parentId,
    title,
    sortOrder,
    version,
    canDelete: !parents.has(id) && !occupied.has(id),
  }));
}

function parseFolder(body) {
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  const { parentId } = body ?? {};
  if (!title || title.length > 200 || /[\x00-\x1f\x7f]/.test(title)) {
    return { error: "请输入 1 至 200 个字符的单行目录名称" };
  }
  if (
    parentId !== null &&
    (typeof parentId !== "string" || !parentId || parentId.length > 120)
  ) {
    return { error: "请选择上级目录" };
  }
  return { values: { title, parentId } };
}

// 调用方已对入口加排他锁，与其他目录操作、文档写入及入口删除互斥。
async function changeFolder(
  { collection, id, version, deleting, values },
  transaction,
) {
  const folders = await DocumentFolder.findAll({
    where: { collection },
    transaction,
  });
  const current = id && folders.find((folder) => folder.id === id);
  if (id && !current) return { status: 404, error: "目录不存在或无权访问" };
  if (current && current.version !== version) {
    return { status: 409, error: "目录已更新，请刷新后重试" };
  }
  const hasChildren =
    !!current && folders.some((folder) => folder.parentId === id);
  if (deleting) {
    if (!current) return { status: 404, error: "目录不存在" };
    if (
      hasChildren ||
      (await occupiedFolders([current], transaction)).has(id)
    ) {
      return { status: 409, error: "目录中仍有文档或子目录，无法删除" };
    }
    await current.destroy({ transaction });
    return { data: { id } };
  }
  const placement = folderPlacement(folders, values, current, hasChildren);
  if (placement.error) return placement;
  if (
    current &&
    !canStoreDocuments(collection, values.parentId) &&
    (await occupiedFolders([current], transaction)).has(id)
  ) {
    return { error: "知识库的一级目录不能直接存放文档" };
  }
  const changes = { ...values, sortOrder: placement.sortOrder };
  const saved = current
    ? await current.update(changes, { transaction })
    : await DocumentFolder.create(
        { id: randomUUID(), collection, ...changes },
        { transaction },
      );
  return { status: current ? 200 : 201, data: saved };
}

module.exports = {
  canStoreDocuments,
  nextDocumentOrder,
  folderPlacement,
  occupiedFolders,
  folderOptions,
  parseFolder,
  changeFolder,
};
