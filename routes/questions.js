const express = require("express");
const router = express.Router();
const Question = require("../models/question");
const Category = require("../models/category");
const InterviewSource = require("../models/interviewSource");
const { groupInterviews, parseSource, validPractice } = require("../utils/interview");
const { Op, fn, col, literal, where: compare } = require("sequelize");
const sequelize = require("../config/database");
const { authMiddleware } = require("../middleware/auth");
const { adminOnly } = require("../middleware/superAdmin");
const {
  toBoundedInt,
  MAX_PAGE,
  MAX_BATCH_IDS,
  parseIdList,
  isPositiveIntParam,
} = require("../utils/queryParams");

const VALID_DIFFICULTIES = ["easy", "medium", "hard"];

// 可写字段白名单：req.body 直通 Sequelize 会连 id / createdAt 一起写进去，
// 例如 PUT 里带上 id 能把主键改掉（等于换掉一行），create 时带 id 能抢占自增号段。
const QUESTION_FIELDS = [
  "title",
  "codeSnippet",
  "followUpIds",
  "practice",
  "options",
  "answer",
  "analysis",
  "difficulty",
  "categoryId",
  "tags",
  "sourceUrls",
];
const CATEGORY_FIELDS = ["name", "description"];

const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 100;
const MAX_QUESTION_HEAT = 2_147_483_647;
const newestFirst = [["createdAt", "DESC"], ["id", "DESC"]];
const hottestFirst = [["heat", "DESC"], ...newestFirst];

/** 只取白名单里的字段（未传的保持 undefined，交给 Sequelize 用默认值/不更新）。 */
function pickFields(body, allowed) {
  const source = body && typeof body === "object" ? body : {};
  const picked = {};
  for (const key of allowed) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

function isBlankText(value) {
  return typeof value !== "string" || !value.trim();
}

function isValidCodeSnippet(value) {
  return (
    value == null ||
    (typeof value === "object" &&
      !isBlankText(value.source) &&
      typeof value.language === "string" &&
      /^[a-z][a-z0-9-]{0,31}$/.test(value.language))
  );
}

function validateSourceUrls(data) {
  if (data.sourceUrls == null) return;
  if (!Array.isArray(data.sourceUrls)) return "原始面试链接必须是一个列表";

  const sourceUrls = new Map();
  for (const [index, value] of data.sourceUrls.entries()) {
    const invalidSourceUrl = `第 ${index + 1} 条原始链接必须是有效的 HTTP 或 HTTPS 链接`;
    if (typeof value !== "string") return invalidSourceUrl;
    const source = value.trim();
    if (!source) continue;
    if (source.length > 2048 || !/^https?:\/\//i.test(source)) return invalidSourceUrl;
    try {
      const url = new URL(source);
      if (url.username || url.password) return invalidSourceUrl;
      if (!sourceUrls.has(url.href)) sourceUrls.set(url.href, source);
    } catch {
      return invalidSourceUrl;
    }
  }
  data.sourceUrls = sourceUrls.size ? [...sourceUrls.values()] : null;
}

async function validateTraining(data, id) {
  if (!validPractice(data.practice)) return "请检查手写练习的模式、初始代码和测试用例";
  const ids = data.followUpIds;
  if (ids == null) return;
  if (!Array.isArray(ids) || ids.length > 30 ||
      ids.some((item) => !Number.isSafeInteger(item) || item < 1 || item === id)) {
    return "最多关联 30 道追问，不能关联自身";
  }
  data.followUpIds = [...new Set(ids)];
  if (!ids.length) return;
  const count = await Question.count({ where: { id: { [Op.in]: data.followUpIds } } });
  if (count !== data.followUpIds.length) return "关联的追问题目不存在";
}

// 批量解析标题，避免为列表中每一道题分别查询。已删除的追问自动从返回结果中移除。
async function withFollowUps(rows) {
  const ids = [...new Set(rows.flatMap((row) => row.followUpIds ?? []))];
  if (!ids.length) return rows;
  const related = await Question.findAll({
    attributes: ["id", "title"], where: { id: { [Op.in]: ids } }, raw: true,
  });
  const titles = new Map(related.map((row) => [row.id, row]));
  return rows.map((row) => {
    const followUps = (row.followUpIds ?? []).map((id) => titles.get(id)).filter(Boolean);
    return { ...row.toJSON(), followUps, followUpIds: followUps.map(({ id }) => id) };
  });
}

function questionFilters({
  categoryId, difficulty, keyword, searchScope, practice, kind, training, sources, followUps, tags, answered,
}) {
  const where = {};
  if (categoryId) where.categoryId = categoryId;
  if (difficulty) where.difficulty = difficulty;
  if (practice === "1") {
    where[Op.and] = [{
      [Op.or]: [
        { practice: { [Op.ne]: null } },
        { title: { [Op.like]: "%手写%" } },
      ],
    }];
  }
  const conditions = where[Op.and] ?? [];
  const field = (name) => col("Question." + name);
  if (answered === "yes" || answered === "no") {
    // 空答案也可能只包含空格或换行，与前台 trim 后的展示一致。
    const operator = answered === "yes" ? Op.regexp : Op.notRegexp;
    conditions.push(compare(fn("COALESCE", field("answer"), ""), { [operator]: "[^[:space:]]" }));
  }
  // 空数组、SQL NULL 和 JSON null 均视为未配置。
  const hasItems = (name) =>
    fn("IF", compare(fn("JSON_TYPE", field(name)), "ARRAY"), fn("JSON_LENGTH", field(name)), 0);
  if (kind === "choice" || kind === "text") {
    conditions.push(compare(hasItems("options"), kind === "choice" ? { [Op.gt]: 0 } : 0));
  }
  if (sources === "yes" || sources === "no") {
    conditions.push(compare(hasItems("sourceUrls"), sources === "yes" ? { [Op.gt]: 0 } : 0));
  }
  if (followUps === "yes" || followUps === "no") {
    // 与 withFollowUps 一致，已删除的关联题不算追问。
    const exists = literal("EXISTS (SELECT 1 FROM questions AS linked WHERE JSON_CONTAINS(Question.followUpIds, CAST(linked.id AS JSON)))");
    conditions.push(compare(exists, followUps === "yes" ? 1 : 0));
  }
  if (["yes", "no", "untested"].includes(training)) {
    const type = fn("COALESCE", fn("JSON_TYPE", field("practice")), "");
    conditions.push(compare(type, training === "no" ? { [Op.ne]: "OBJECT" } : "OBJECT"));
    if (training === "untested") {
      conditions.push(compare(fn("COALESCE", fn("JSON_LENGTH", field("practice"), literal("'$.tests'")), 0), 0));
    }
  }
  if (tags) {
    let values;
    try { values = JSON.parse(tags); } catch { /* 无效筛选不能退化为全选 */ }
    if (!Array.isArray(values) || !values.length || values.some(isBlankText)) {
      throw Object.assign(new Error("标签筛选无效"), { status: 400 });
    }
    conditions.push(compare(fn("JSON_CONTAINS", field("tags"), JSON.stringify(values)), 1));
  }
  if (conditions.length) where[Op.and] = conditions;
  if (!keyword) return where;

  const matchesKeyword = { [Op.like]: `%${keyword}%` };
  if (searchScope === "title") {
    where.title = matchesKeyword;
  } else {
    where[Op.or] = [
      { title: matchesKeyword },
      { answer: matchesKeyword },
      { tags: matchesKeyword },
    ];
  }
  return where;
}

function questionOrder(sort) {
  if (sort === "heat") return hottestFirst;
  if (sort === "title") return [["title", "ASC"], ["id", "ASC"]];
  if (sort === "updated") return [["updatedAt", "DESC"], ...newestFirst];
  return newestFirst;
}

/** 分类必须真实存在，避免建出查不到分类的孤儿题目（categoryId 在模型里是 NOT NULL）。 */
async function categoryExists(categoryId) {
  const found = await Category.findByPk(categoryId);
  return Boolean(found);
}

// 获取所有分类
router.get("/categories", async (req, res) => {
  const categories = await Category.findAll({
    include: [{ model: Question, attributes: ["id"] }],
  });
  res.json(categories);
});

// 创建分类
router.post("/categories", authMiddleware, adminOnly, async (req, res) => {
  const data = pickFields(req.body, CATEGORY_FIELDS);
  if (isBlankText(data.name)) {
    return res.status(400).json({ error: "分类名称不能为空" });
  }
  const category = await Category.create({
    ...data,
    name: data.name.trim(),
  });
  res.status(201).json(category);
});

// 更新分类
router.put("/categories/:id", authMiddleware, adminOnly, async (req, res) => {
  const category = await Category.findByPk(req.params.id);
  if (!category) {
    return res.status(404).json({ error: "分类不存在" });
  }
  const data = pickFields(req.body, CATEGORY_FIELDS);
  if (data.name !== undefined) {
    if (isBlankText(data.name)) {
      return res.status(400).json({ error: "分类名称不能为空" });
    }
    data.name = data.name.trim();
  }
  await category.update(data);
  res.json(category);
});

// 删除分类
router.delete(
  "/categories/:id",
  authMiddleware,
  adminOnly,
  async (req, res) => {
    const category = await Category.findByPk(req.params.id);
    if (!category) {
      return res.status(404).json({ error: "分类不存在" });
    }
    const questionCount = await Question.count({
      where: { categoryId: req.params.id },
    });
    if (questionCount > 0) {
      return res.status(400).json({ error: "该分类下还有题目，无法删除" });
    }
    await category.destroy();
    res.json({ message: "删除成功" });
  },
);

// 题目列表支持筛选和搜索，分页参数先限制到有效范围。
router.get("/", async (req, res) => {
  const page = toBoundedInt(req.query.page, { fallback: 1, max: MAX_PAGE });
  const limit = toBoundedInt(req.query.limit, {
    fallback: DEFAULT_PAGE_SIZE,
    max: MAX_PAGE_SIZE,
  });
  const questions = await Question.findAndCountAll({
    where: questionFilters(req.query),
    include: [{ model: Category, attributes: ["id", "name"] }],
    limit,
    offset: (page - 1) * limit,
    order: questionOrder(req.query.sort),
  });

  res.json({
    questions: await withFollowUps(questions.rows),
    total: questions.count,
    page,
    // limit 保证 ≥1，所以这里不可能是 Infinity / null
    totalPages: Math.ceil(questions.count / limit),
  });
});

router.get("/tags", authMiddleware, adminOnly, async (_req, res) => {
  const rows = await Question.findAll({ attributes: ["tags"], raw: true });
  const tags = rows.flatMap((row) => row.tags ?? []).filter((tag) => !isBlankText(tag));
  res.json([...new Set(tags)].sort((a, b) => a.localeCompare(b, "zh-CN")));
});

// 练习和连续编辑共享相同的顺序，编辑器右栏只额外需要标题。
router.get("/sequence", async (req, res) => {
  const outline = req.query.outline === "1";
  const questions = await Question.findAll({
    where: questionFilters(req.query),
    order: questionOrder(req.query.sort),
    attributes: outline ? ["id", "title"] : ["id"],
  });
  res.json(outline ? { questions } : { ids: questions.map(({ id }) => id) });
});

// 直接从原始链接聚合，无需为旧题回填面经，也不会计入已解除关联的题目。
router.get("/interviews", async (_req, res) => {
  const rows = await Question.findAll({
    attributes: ["id", "title", "sourceUrls"],
    where: { sourceUrls: { [Op.ne]: null } },
    order: [["id", "ASC"]],
    raw: true,
  });
  const metadata = await InterviewSource.findAll({ raw: true });
  res.json(groupInterviews(rows, metadata));
});

router.put("/interviews", authMiddleware, adminOnly, async (req, res) => {
  const data = parseSource(req.body);
  if (!data) return res.status(400).json({ error: "面经链接、面试信息或题目顺序无效" });
  await InterviewSource.upsert(data);
  res.json({ success: true });
});

// 获取单个题目详情
router.get("/:id", async (req, res) => {
  const question = await Question.findByPk(req.params.id, {
    include: [{ model: Category, attributes: ["id", "name"] }],
  });
  if (!question) {
    return res.status(404).json({ error: "题目不存在" });
  }
  const [detail] = await withFollowUps([question]);
  if (req.query.includeNeighbors === "1") {
    const { id, createdAt } = question;
    const findNeighbor = (comparison, order) =>
      Question.findOne({
        attributes: ["id"],
        where: {
          [Op.or]: [
            { createdAt: { [comparison]: createdAt } },
            { createdAt, id: { [comparison]: id } },
          ],
        },
        order,
      });
    const [previous, next] = await Promise.all([
      findNeighbor(Op.gt, [["createdAt", "ASC"], ["id", "ASC"]]),
      findNeighbor(Op.lt, newestFirst),
    ]);
    return res.json({
      ...(detail === question ? question.toJSON() : detail),
      previousQuestionId: previous?.id ?? null,
      nextQuestionId: next?.id ?? null,
    });
  }
  res.json(detail);
});

// 随机抽题
router.get("/random/:count", async (req, res) => {
  // 随机数量限制为有效正整数。
  const count = toBoundedInt(req.params.count, { fallback: 1, max: 50 });
  const { categoryId, difficulty } = req.query;
  const where = {};

  if (categoryId) where.categoryId = categoryId;
  if (difficulty) where.difficulty = difficulty;

  const questions = await Question.findAll({
    where,
    include: [{ model: Category, attributes: ["id", "name"] }],
    order: sequelize.random(),
    limit: count,
  });

  res.json(questions);
});

router.post("/:id/heat", authMiddleware, async (req, res) => {
  const id = req.params.id;
  if (!isPositiveIntParam(id)) return res.status(404).json({ error: "题目不存在" });
  await Question.increment("heat", {
    silent: true,
    where: { id, heat: { [Op.lt]: MAX_QUESTION_HEAT } },
  });
  const question = await Question.findByPk(id, { attributes: ["heat"] });
  if (!question) return res.status(404).json({ error: "题目不存在" });
  res.json({ heat: question.heat });
});

// 创建题目
router.post("/", authMiddleware, adminOnly, async (req, res) => {
  const data = pickFields(req.body, QUESTION_FIELDS);

  if (isBlankText(data.title)) {
    return res.status(400).json({ error: "题目标题不能为空" });
  }
  if (!isValidCodeSnippet(data.codeSnippet)) {
    return res.status(400).json({ error: "题目代码或语言格式无效" });
  }
  if (isBlankText(data.answer)) {
    return res.status(400).json({ error: "题目答案不能为空" });
  }
  if (data.difficulty && !VALID_DIFFICULTIES.includes(data.difficulty)) {
    return res.status(400).json({ error: "无效的难度等级" });
  }
  if (data.categoryId === undefined || data.categoryId === null) {
    return res.status(400).json({ error: "请选择分类" });
  }
  const sourceError = validateSourceUrls(data);
  if (sourceError) return res.status(400).json({ error: sourceError });
  if (!(await categoryExists(data.categoryId))) {
    return res.status(400).json({ error: "分类不存在" });
  }

  const trainingError = await validateTraining(data);
  if (trainingError) return res.status(400).json({ error: trainingError });
  const question = await Question.create(data);
  res.status(201).json(question);
});

// 更新题目
router.put("/:id", authMiddleware, adminOnly, async (req, res) => {
  const question = await Question.findByPk(req.params.id);
  if (!question) {
    return res.status(404).json({ error: "题目不存在" });
  }
  const data = pickFields(req.body, QUESTION_FIELDS);
  if (data.title !== undefined && isBlankText(data.title)) {
    return res.status(400).json({ error: "题目标题不能为空" });
  }
  if (!isValidCodeSnippet(data.codeSnippet)) {
    return res.status(400).json({ error: "题目代码或语言格式无效" });
  }
  if (data.answer !== undefined && isBlankText(data.answer)) {
    return res.status(400).json({ error: "题目答案不能为空" });
  }
  if (data.difficulty && !VALID_DIFFICULTIES.includes(data.difficulty)) {
    return res.status(400).json({ error: "无效的难度等级" });
  }
  const sourceError = validateSourceUrls(data);
  if (sourceError) return res.status(400).json({ error: sourceError });
  if (data.categoryId !== undefined) {
    if (data.categoryId === null || !(await categoryExists(data.categoryId))) {
      return res.status(400).json({ error: "分类不存在" });
    }
  }
  const trainingError = await validateTraining(data, question.id);
  if (trainingError) return res.status(400).json({ error: trainingError });
  await question.update(data);
  res.json(question);
});

router.post("/batch-category", authMiddleware, adminOnly, async (req, res) => {
  const { ids, categoryId } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: "请选择要移动的题目" });
  }
  if (ids.length > MAX_BATCH_IDS || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    return res.status(400).json({ error: `请选择有效题目，每次最多移动 ${MAX_BATCH_IDS} 道` });
  }
  if (!Number.isSafeInteger(categoryId) || categoryId < 1) {
    return res.status(400).json({ error: "请选择有效的目标分类" });
  }
  if (!(await categoryExists(categoryId))) {
    return res.status(400).json({ error: "目标分类不存在" });
  }

  const questionIds = [...new Set(ids)];
  const [moved] = await Question.update(
    { categoryId },
    { where: { id: { [Op.in]: questionIds }, categoryId: { [Op.ne]: categoryId } } },
  );
  res.json({ data: { requested: questionIds.length, moved } });
});

// 每批锁定当前行并增量合并，避免覆盖题目已有标签或来源。
router.post("/batch-edit", authMiddleware, adminOnly, async (req, res) => {
  const { ids, action, value } = req.body ?? {};
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_BATCH_IDS ||
      ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    return res.status(400).json({ error: "请选择有效题目" });
  }
  let field;
  let merge;
  if (action === "difficulty" && VALID_DIFFICULTIES.includes(value)) {
    field = "difficulty";
    merge = () => value;
  } else if (action === "addTags" || action === "removeTags") {
    if (!Array.isArray(value) || !value.length || value.some(isBlankText)) {
      return res.status(400).json({ error: "请输入标签" });
    }
    field = "tags";
    const tags = new Set(value.map((item) => item.trim()));
    merge = (current) => action === "addTags"
      ? [...new Set([...current, ...tags])]
      : current.filter((tag) => !tags.has(tag));
  } else if (action === "addSource") {
    const data = { sourceUrls: [value] };
    if (validateSourceUrls(data) || !data.sourceUrls) {
      return res.status(400).json({ error: "请输入有效的面试链接" });
    }
    field = "sourceUrls";
    const [source] = data.sourceUrls;
    const url = new URL(source).href;
    merge = (current) => current.some((item) => URL.canParse(item) && new URL(item).href === url)
      ? current : [...current, source];
  } else {
    return res.status(400).json({ error: "批量操作无效" });
  }

  const unique = [...new Set(ids)];
  const updated = await sequelize.transaction(async (transaction) => {
    const rows = await Question.findAll({
      where: { id: { [Op.in]: unique } }, attributes: ["id", field],
      transaction, lock: true, order: [["id", "ASC"]],
    });
    let count = 0;
    for (const row of rows) {
      const current = row[field] ?? [];
      const next = merge(current);
      if (JSON.stringify(current) === JSON.stringify(next)) continue;
      await row.update({ [field]: next }, { transaction });
      count++;
    }
    return count;
  });
  res.json({ data: { requested: unique.length, updated } });
});

// 一次请求删除多道题，返回实际删除数量。
// 使用 POST 承载 id 数组，避免 DELETE 请求体的代理兼容问题。
router.post("/batch-delete", authMiddleware, adminOnly, async (req, res) => {
  const ids = parseIdList(req.body && req.body.ids);
  if (ids.length === 0) {
    return res.status(400).json({ error: "请选择要删除的题目" });
  }

  const deleted = await Question.destroy({ where: { id: { [Op.in]: ids } } });

  res.json({
    message: deleted === ids.length ? "删除成功" : `已删除 ${deleted} 道题目`,
    data: { requested: ids.length, deleted },
  });
});

// 删除题目
router.delete("/:id", authMiddleware, adminOnly, async (req, res) => {
  const question = await Question.findByPk(req.params.id);
  if (!question) {
    return res.status(404).json({ error: "题目不存在" });
  }
  await question.destroy();
  res.json({ message: "删除成功" });
});

module.exports = router;
