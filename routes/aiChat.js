const { randomUUID } = require("node:crypto");
const express = require("express");
const { Op } = require("sequelize");
const router = express.Router();
const AIChatConversation = require("../models/aiChatConversation");
const AIChatMessage = require("../models/aiChatMessage");
const { authMiddleware } = require("../middleware/auth");
const { getConfiguredProviders } = require("../config/aiProviders");
const {
  classifyUpstreamError,
  createAIUpstreamRequest,
  consumeAIStream,
  recordModelResolution,
  rankModelsByHealth,
  modelHealthSnapshot,
} = require("../services/aiService");

const DEFAULT_MAX_TOKENS = 4096;
const DEFAULT_TEMPERATURE = 0.7;

const acceptsImage = (provider, model) =>
  provider === "openrouter" && model === "openrouter/free";

router.get("/providers", async (req, res) => {
  const providers = await getConfiguredProviders();
  // 最近失败或被上游换过的模型沉到末尾并标记，避免用户反复选中同一个坏模型。
  const now = Date.now();
  const demoted = new Set(
    modelHealthSnapshot(now).map((entry) => String(entry.modelId)),
  );
  res.json({
    success: true,
    data: providers.map((provider) => ({
      ...provider,
      models: rankModelsByHealth(provider.models, now).map((item) => ({
        ...item,
        image: acceptsImage(provider.id, item.id),
        demoted: demoted.has(String(item.id)),
      })),
    })),
  });
});

/**
 * 把一轮对话落库：upsert 会话（首次用首条用户消息生成标题），
 * 仅持久化「最新一条用户消息 + 助手回复」，避免与已存历史重复。
 */
async function persistTurn(
  userId,
  conversationId,
  provider,
  model,
  messages,
  assistantContent,
) {
  const userMessages = messages.filter((m) => m.role === "user");
  const lastUser = userMessages[userMessages.length - 1];
  if (!lastUser) return;

  return AIChatConversation.sequelize.transaction(async (transaction) => {
    const [conv] = await AIChatConversation.findOrCreate({
      where: { id: conversationId },
      defaults: { title: "新对话", provider, model, userId },
      transaction,
    });
    if (conv.userId != null && conv.userId !== userId) {
      const error = new Error("无权修改该会话");
      error.code = "FORBIDDEN";
      throw error;
    }

    if (conv.title === "新对话") {
      const raw = lastUser.content || "";
      conv.title = raw.slice(0, 20) + (raw.length > 20 ? "..." : "");
    }
    conv.provider = provider;
    conv.model = model;
    // 每轮都刷新会话更新时间，服务端列表才能按最近对话正确排序。
    await conv.save({ transaction });

    const userRow = await AIChatMessage.create(
      { conversationId, role: "user", content: lastUser.content, model },
      { transaction },
    );
    const assistantRow = assistantContent
      ? await AIChatMessage.create(
          {
            conversationId,
            role: "assistant",
            content: assistantContent,
            model,
          },
          { transaction },
        )
      : null;

    return {
      userMessageId: userRow?.id || null,
      assistantMessageId: assistantRow?.id || null,
      title: conv.title,
    };
  });
}

router.post("/chat", authMiddleware, async (req, res) => {
  const userId = req.user.id;
  const rawId = req.body?.conversationId;
  const conversationId = rawId != null ? String(rawId) : "";
  const { provider, model, messages } = req.body || {};
  const image = req.body?.image;
  const requestedMaxTokens = Number(req.body?.maxTokens);
  const requestedTemperature = Number(req.body?.temperature);

  if (!conversationId) {
    return res.status(400).json({
      success: false,
      error: "缺少 conversationId",
      code: "VALIDATION",
    });
  }
  if (!provider || !model) {
    return res.status(400).json({
      success: false,
      error: "缺少 provider 或 model",
      code: "VALIDATION",
    });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return res
      .status(400)
      .json({ success: false, error: "messages 不能为空", code: "VALIDATION" });
  }

  // 会话归属校验：若会话已存在，必须是当前用户自己的
  const existing = await AIChatConversation.findByPk(conversationId);
  if (existing && existing.userId != null && existing.userId !== userId) {
    return res.status(403).json({
      success: false,
      error: "无权访问该会话",
      code: "FORBIDDEN",
    });
  }

  const upstreamMessages = messages.map((m) => ({
    role: m?.role,
    content: m?.content,
  }));
  const last = upstreamMessages.at(-1);
  if (
    upstreamMessages.some((m) => typeof m.content !== "string") ||
    last?.role !== "user" ||
    Buffer.byteLength(last.content) > 64000
  ) {
    return res.status(400).json({
      success: false,
      error: "问题或附件内容无效，请缩短后重试",
      code: "VALIDATION",
    });
  }
  if (image !== undefined) {
    if (
      !acceptsImage(provider, model) ||
      typeof image !== "string" ||
      image.length > 1400000 ||
      !/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)
    ) {
      return res.status(400).json({
        success: false,
        error: "模型或图片格式不支持",
        code: "VALIDATION",
      });
    }
    last.content = [
      { type: "text", text: last.content },
      { type: "image_url", image_url: { url: image } },
    ];
  }
  let upstream;
  const upstreamController = new AbortController();
  let clientGone = false;
  req.once("aborted", () => upstreamController.abort());
  res.once("close", () => {
    if (!res.writableEnded) {
      clientGone = true;
      upstreamController.abort();
    }
  });
  try {
    const result = await createAIUpstreamRequest({
      providerId: provider,
      model,
      messages: upstreamMessages,
      maxTokens: Number.isFinite(requestedMaxTokens)
        ? Math.min(8192, Math.max(64, requestedMaxTokens))
        : DEFAULT_MAX_TOKENS,
      temperature: Number.isFinite(requestedTemperature)
        ? Math.min(2, Math.max(0, requestedTemperature))
        : DEFAULT_TEMPERATURE,
      signal: upstreamController.signal,
    });
    upstream = result.response;
  } catch (e) {
    if (clientGone || res.destroyed) return;
    return res.status(e.status || 502).json({
      success: false,
      error: e.message || "AI 请求失败",
      code: e.code || "UPSTREAM_ERROR",
    });
  }

  // 设置 SSE 头，开始流式回传
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  let fullAssistant = "";
  let resolvedModel = model;
  let announcedModel = "";

  const writePayload = (payload) => {
    if (clientGone || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (typeof res.flush === "function") res.flush();
    } catch {
      clientGone = true;
    }
  };

  const writeChunk = (delta) =>
    writePayload({ choices: [{ delta: { content: delta } }] });

  let streamFailure = null;
  let upstreamDone = false;
  try {
    await consumeAIStream(upstream, {
      requestedModel: model,
      signal: upstreamController.signal,
      onModelResolved: (actualModel) => {
        resolvedModel = actualModel;
        // 上游解析出的模型与请求的不一致，说明请求的模型当前不可用，记一次降级。
        recordModelResolution(model, actualModel);
        if (actualModel !== announcedModel) {
          announcedModel = actualModel;
          writePayload({ model: actualModel });
        }
      },
      onDelta: (delta) => {
        fullAssistant += delta;
        writeChunk(delta);
      },
    });
  } catch (error) {
    streamFailure = error;
  }

  let persisted = null;
  try {
    if (fullAssistant) {
      persisted = await persistTurn(
        userId,
        conversationId,
        provider,
        resolvedModel,
        messages,
        fullAssistant,
      );
      if (!clientGone) writePayload({ persisted });
    } else if (!clientGone && !streamFailure) {
      writePayload({ error: "模型没有返回内容", code: "EMPTY_RESPONSE" });
    }
  } catch (e) {
    console.error("AI 对话落库失败:", e.message);
    if (!clientGone) {
      writePayload({
        error: "回答已生成，但保存会话失败",
        code: "PERSISTENCE_FAILED",
      });
    }
  }

  if (streamFailure && !clientGone) {
    writePayload({
      error: streamFailure.message || "AI 响应流中断",
      code: streamFailure.code || "STREAM_INTERRUPTED",
    });
  }

  if (!clientGone) {
    try {
      res.write("data: [DONE]\n\n");
      if (typeof res.flush === "function") res.flush();
      res.end();
    } catch {}
  }
});

// 会话列表以服务端为准，登录后可跨浏览器和设备恢复。
router.get("/conversations", authMiddleware, async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(
    100,
    Math.max(10, Number.parseInt(req.query.limit, 10) || 50),
  );
  const query = String(req.query.q || "")
    .trim()
    .slice(0, 60);
  const where = { userId: req.user.id };
  if (query) {
    const matches = await AIChatMessage.findAll({
      attributes: ["conversationId"],
      include: [
        {
          association: "conversation",
          attributes: [],
          required: true,
          where: { userId: req.user.id },
        },
      ],
      where: {
        content: { [Op.like]: "%" + query + "%" },
        role: { [Op.ne]: "system" },
      },
      group: ["conversationId"],
      raw: true,
    });
    where[Op.or] = [
      { title: { [Op.like]: "%" + query + "%" } },
      { id: { [Op.in]: matches.map((row) => row.conversationId) } },
    ];
  }

  const { rows, count } = await AIChatConversation.findAndCountAll({
    where,
    attributes: ["id", "title", "provider", "model", "createdAt", "updatedAt"],
    order: [["updatedAt", "DESC"]],
    limit,
    offset: (page - 1) * limit,
  });

  res.json({
    success: true,
    data: rows.map((row) => ({
      id: row.id,
      title: row.title || "新对话",
      provider: row.provider || null,
      model: row.model || null,
      createdAt: row.createdAt ? new Date(row.createdAt).getTime() : Date.now(),
      updatedAt: row.updatedAt ? new Date(row.updatedAt).getTime() : Date.now(),
    })),
    pagination: {
      page,
      limit,
      total: count,
      hasMore: page * limit < count,
    },
  });
});

// 只复制当前账户的原始消息，分支和原会话独立保存。
router.post("/conversations/:id/fork", authMiddleware, async (req, res) => {
  const source = await AIChatConversation.findOne({
    where: { id: req.params.id, userId: req.user.id },
  });
  if (!source)
    return res.status(404).json({ success: false, error: "会话不存在" });
  const through = req.body?.through;
  if (!Number.isSafeInteger(through) || through < 1)
    return res.status(400).json({ success: false, error: "分支位置无效" });
  const prefix = await AIChatMessage.findAll({
    where: {
      conversationId: source.id,
      id: { [Op.lte]: through },
      role: { [Op.ne]: "system" },
    },
    order: [["id", "ASC"]],
  });
  if (prefix.at(-1)?.id !== through)
    return res.status(404).json({ success: false, error: "消息不存在" });
  const id = randomUUID();
  const title = ("分支 · " + source.title).slice(0, 120);
  await AIChatConversation.sequelize.transaction(async (transaction) => {
    await AIChatConversation.create(
      {
        id,
        userId: req.user.id,
        title,
        model: source.model,
        provider: source.provider,
      },
      { transaction },
    );
    await AIChatMessage.bulkCreate(
      prefix.map(({ role, content, model }) => ({
        conversationId: id,
        role,
        content,
        model,
      })),
      { transaction },
    );
  });
  res.json({ success: true, data: { id, title } });
});

router.put("/conversations/:id", authMiddleware, async (req, res) => {
  const title = String(req.body?.title || "")
    .trim()
    .slice(0, 60);
  if (!title) {
    return res.status(400).json({
      success: false,
      error: "会话标题不能为空",
      code: "VALIDATION",
    });
  }
  const conversation = await AIChatConversation.findOne({
    where: { id: req.params.id, userId: req.user.id },
  });
  if (!conversation) {
    return res.status(404).json({
      success: false,
      error: "会话不存在",
      code: "NOT_FOUND",
    });
  }
  await conversation.update({ title });
  res.json({ success: true, data: { id: conversation.id, title } });
});

router.get("/conversations/:id/messages", authMiddleware, async (req, res) => {
  const conv = await AIChatConversation.findByPk(req.params.id);
  if (!conv || conv.userId !== req.user.id) {
    return res.status(404).json({
      success: false,
      error: "会话不存在",
      code: "NOT_FOUND",
    });
  }

  const rows = await AIChatMessage.findAll({
    where: { conversationId: req.params.id, role: { [Op.ne]: "system" } },
    order: [["id", "ASC"]],
  });
  const messages = rows.map((r) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    timestamp: r.createdAt ? new Date(r.createdAt).getTime() : Date.now(),
  }));
  res.json({
    success: true,
    data: {
      messages,
      provider: conv?.provider || null,
      model: conv?.model || null,
      title: conv?.title || "新对话",
    },
  });
});

router.delete("/conversations/:id", authMiddleware, async (req, res) => {
  const conversation = await AIChatConversation.findOne({
    where: { id: req.params.id, userId: req.user.id },
    attributes: ["id"],
  });
  if (!conversation) {
    return res.status(404).json({
      success: false,
      error: "会话不存在",
      code: "NOT_FOUND",
    });
  }

  await AIChatConversation.sequelize.transaction(async (transaction) => {
    await AIChatMessage.destroy({
      where: { conversationId: conversation.id },
      transaction,
    });
    await AIChatConversation.destroy({
      where: { id: conversation.id, userId: req.user.id },
      transaction,
    });
  });

  res.json({ success: true, data: { id: conversation.id } });
});

module.exports = router;
