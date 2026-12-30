const {
  splitCloudEnvelope,
  mergeCloudSelection,
  mergeWorkspace,
  conflict,
  sanitizeSelectiveSyncConfig,
} = require("../utils/cloudSync");
const { sanitizeWorkspaceConfig } = require("../utils/workspaceConfig");

function readCloudConfig(key) {
  return (_req, res) => {
    const { workspace } = res.locals.account;
    const config = workspace ? splitCloudEnvelope(workspace.config)[key] : null;
    res.json({
      success: true,
      data: config ? { config, updatedAt: workspace.updatedAt.toISOString() } : null,
    });
  };
}

function registerCloudRoutes(router, { authMiddleware, withWorkspace, writeCloud }) {
  router.get("/workspace", withWorkspace, readCloudConfig("workspace"));

  router.put("/workspace", authMiddleware, async (req, res) => {
    const config = sanitizeWorkspaceConfig(req.body?.config);
    const { workspace, updatedAt } = await writeCloud(req.user.id, (previous) => ({
      ...previous,
      workspace: mergeWorkspace(previous.workspace, config, req.body.base),
    }));
    res.json({ success: true, data: { config: workspace, updatedAt } });
  });

  router.delete("/workspace", authMiddleware, async (req, res) => {
    await writeCloud(req.user.id, (previous) => ({
      ...previous,
      workspace: mergeWorkspace(previous.workspace, null, req.body?.base),
    }));
    res.json({ success: true });
  });

  // ─── 选择性云同步 ───────────────────────────

  router.get("/sync", withWorkspace, readCloudConfig("selectiveSync"));

  router.put("/sync", authMiddleware, async (req, res) => {
    const patch = sanitizeSelectiveSyncConfig(req.body?.config);
    const remove = req.body.remove === true;
    const workspace = !remove && patch.selection.includes("workspace")
      ? sanitizeWorkspaceConfig(req.body.workspace)
      : null;
    const next = await writeCloud(req.user.id, (previous) =>
      mergeCloudSelection(previous, patch, req.body.base, remove, workspace),
    );
    res.json({
      success: true,
      data: next.selectiveSync
        ? { config: next.selectiveSync, updatedAt: next.updatedAt }
        : null,
      workspaceUpdatedAt: next.workspace?.updatedAt ?? null,
    });
  });

  router.delete("/sync", authMiddleware, async (req, res) => {
    await writeCloud(req.user.id, (previous) => {
      for (const [id, category] of Object.entries(previous.selectiveSync?.categories ?? {})) {
        if (req.body?.base?.[id] !== category.updatedAt) throw conflict();
      }
      return { ...previous, selectiveSync: null };
    });
    res.json({ success: true });
  });
}

module.exports = { registerCloudRoutes };
