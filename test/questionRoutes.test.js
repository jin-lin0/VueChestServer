const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { Op } = require("sequelize");
const { adminOnly } = require("../middleware/superAdmin");

async function withQuestionRouter(run, options = {}) {
  const paths = {
    auth: require.resolve("../middleware/auth"),
    superAdmin: require.resolve("../middleware/superAdmin"),
    source: require.resolve("../models/interviewSource"),
    question: require.resolve("../models/question"),
    category: require.resolve("../models/category"),
    database: require.resolve("../config/database"),
    route: require.resolve("../routes/questions"),
  };
  const previous = new Map(
    Object.values(paths).map((path) => [path, require.cache[path]]),
  );
  const put = (path, exports) => {
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  };

  const calls = {
    create: [],
    update: [],
    bulkUpdate: [],
    increment: [],
    findPk: [],
    list: [],
    sequence: [],
    random: [],
    destroy: [],
  };
  const categories = options.categories ?? [{ id: 1, name: "前端" }];

  put(paths.auth, {
    authMiddleware: (req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ error: "未授权" });
      }
      req.user = { id: 1, role: options.role ?? "admin" };
      next();
    },
  });
  put(paths.superAdmin, {
    adminOnly,
  });
  put(paths.database, { random: () => "RAND()", transaction: (work) => work({}) });
  const sources = new Map();
  put(paths.source, {
    findAll: async () => [...sources.values()],
    upsert: async (row) => sources.set(row.urlHash, row),
  });

  const makeRow = (values) => ({
    ...values,
    update: async function (patch) {
      calls.update.push({ id: this.id, patch: { ...patch } });
      Object.assign(this, patch);
      return this;
    },
    toJSON() {
      return { ...this };
    },
  });

  put(paths.category, {
    findAll: async () => categories,
    findByPk: async (id) => {
      calls.findPk.push({ model: "Category", id });
      const found = categories.find((item) => String(item.id) === String(id));
      return found ? makeRow(found) : null;
    },
    create: async (values) => {
      calls.create.push({ model: "Category", values: { ...values } });
      if (
        categories.some((item) => item.name === values.name) ||
        options.duplicateCategoryName
      ) {
        const error = new Error("Validation error");
        error.name = "SequelizeUniqueConstraintError";
        throw error;
      }
      return makeRow({ id: 99, ...values });
    },
  });

  const questions = options.questions ?? [{ id: 7, title: "旧标题", categoryId: 1 }];
  put(paths.question, {
    findByPk: async (id) => {
      calls.findPk.push({ model: "Question", id });
      const found = questions.find((item) => String(item.id) === String(id));
      return found ? makeRow(found) : null;
    },
    create: async (values) => {
      calls.create.push({ model: "Question", values: { ...values } });
      return makeRow({ id: 100, ...values });
    },
    update: async (patch, query) => {
      calls.bulkUpdate.push({ patch, query });
      const { id: wanted, categoryId: currentCategory } = query.where;
      const matching = questions.filter(
        (item) => wanted[Op.in].includes(item.id) && item.categoryId !== currentCategory[Op.ne],
      );
      for (const item of matching) Object.assign(item, patch);
      return [matching.length];
    },
    count: async ({ where }) => questions.filter((q) => where.id[Op.in].includes(q.id)).length,
    findAndCountAll: async (query) => {
      calls.list.push(query);
      return { rows: [], count: options.total ?? 1 };
    },
    findAll: async (query) => {
      if (query.transaction) {
        assert.equal(query.lock, true);
        return questions.filter((item) => query.where.id[Op.in].includes(item.id)).map(makeRow);
      }
      if (query.attributes?.includes("sourceUrls") || query.attributes?.includes("tags")) return questions;
      if (query.attributes?.includes("title") && !query.where.id) {
        calls.sequence.push(query);
        return questions.map(({ id, title }) => ({ id, title }));
      }
      if (query.attributes?.includes("title")) return questions.filter((q) => query.where.id[Op.in].includes(q.id));
      if (query.attributes?.includes("id")) {
        calls.sequence.push(query);
        return questions.map(({ id }) => ({ id }));
      }
      calls.random.push({ limit: query.limit });
      return [];
    },
    increment: async (field, query) => {
      calls.increment.push({ field, query });
      const found = questions.find((item) => String(item.id) === String(query.where.id));
      if (found && found[field] < query.where.heat[Op.lt]) found[field] += 1;
    },
    // Question.destroy 在 Sequelize 里返回「真实删掉的行数」，
    // 批量删除接口正是靠它如实汇报部分成功，所以桩要能模拟少于请求数的情况。
    destroy: async (query) => {
      calls.destroy.push(query);
      const wanted = query.where.id[Op.in];
      const existing = questions.filter((item) => wanted.includes(item.id)).length;
      return options.destroyed ?? existing;
    },
  });

  delete require.cache[paths.route];
  const router = require(paths.route);
  const app = express();
  app.use(express.json());
  app.use("/api/questions", router);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`, calls);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [path, cached] of previous) {
      if (cached) require.cache[path] = cached;
      else delete require.cache[path];
    }
  }
}

function send(baseUrl, path, method, body) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer test",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("创建题目时只写入白名单字段，热度使用模型默认值", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const codeSnippet = { language: "javascript", source: "  console.log('hello');\n" };
    const res = await send(baseUrl, "/api/questions", "POST", {
      id: 1,
      createdAt: "1999-01-01T00:00:00.000Z",
      title: "两数之和",
      codeSnippet,
      answer: "哈希表",
      difficulty: "easy",
      categoryId: 1,
      options: ["A", "B"],
      tags: ["数组"],
      updatedAt: "2020-01-01",
      heat: 123,
    });
    assert.equal(res.status, 201);

    const values = calls.create.find((call) => call.model === "Question").values;
    assert.equal(values.id, undefined, "id 不应被写入");
    assert.equal(values.createdAt, undefined, "createdAt 不应被写入");
    assert.equal(values.updatedAt, undefined, "updatedAt 不应被写入");
    assert.equal(values.heat, undefined, "热度不接受后台配置");
    // 白名单内的字段要原样保留（含选项与标签）
    assert.deepEqual(values, {
      title: "两数之和",
      codeSnippet,
      answer: "哈希表",
      difficulty: "easy",
      categoryId: 1,
      options: ["A", "B"],
      tags: ["数组"],
    });
  });
});

test("更新题目时保留原有 id 和热度", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const res = await send(baseUrl, "/api/questions/7", "PUT", {
      id: 42,
      title: "新标题",
      createdAt: "1999-01-01T00:00:00.000Z",
      heat: 123,
    });
    assert.equal(res.status, 200);

    assert.equal(calls.update.length, 1);
    assert.deepEqual(calls.update[0].patch, { title: "新标题" });
    assert.equal((await res.json()).heat, 7);
  }, { questions: [{ id: 7, heat: 7 }] });
});

test("后台可按录入顺序保存多个来源，忽略空项和重复链接，也可清空", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const first = "https://www.nowcoder.com/discuss/123?type=2#reply";
    const second = "https://www.nowcoder.com/discuss/456";
    const third = "https://example.org/interview";
    const create = await send(baseUrl, "/api/questions", "POST", {
      title: "面试题",
      answer: "参考答案",
      categoryId: 1,
      sourceUrls: [`  ${first}  `, second, " ", first, third],
    });
    assert.equal(create.status, 201);
    assert.deepEqual(calls.create[0].values.sourceUrls, [first, second, third]);

    const replace = await send(baseUrl, "/api/questions/7", "PUT", {
      sourceUrls: [third, second],
    });
    assert.equal(replace.status, 200);
    assert.deepEqual((await replace.json()).sourceUrls, [third, second]);

    const update = await send(baseUrl, "/api/questions/7", "PUT", {
      sourceUrls: [],
    });
    assert.equal(update.status, 200);
    assert.deepEqual(calls.update[1].patch, { sourceUrls: null });
  });
});

test("创建和编辑题目时拒绝无效的原始链接", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const invalid = [
      { sourceUrls: "https://example.org/interview" },
      { sourceUrls: [42] },
      { sourceUrls: ["https://example.org/interview", "javascript:void(0)"] },
      { sourceUrls: ["//www.nowcoder.com/discuss/123"] },
      { sourceUrls: ["https://user@example.org"] },
      { sourceUrls: ["https://example.org/" + "x".repeat(2048)] },
    ];
    for (const patch of invalid) {
      const create = await send(baseUrl, "/api/questions", "POST", {
        title: "题",
        answer: "答",
        categoryId: 1,
        ...patch,
      });
      assert.equal(create.status, 400);
      const update = await send(baseUrl, "/api/questions/7", "PUT", patch);
      assert.equal(update.status, 400);
    }
    assert.equal(calls.create.length, 0);
    assert.equal(calls.update.length, 0);
  });
});

test("加热度要求登录，并发请求各自原子加一", async () => {
  const questions = [{ id: 7, heat: 5 }];
  await withQuestionRouter(async (baseUrl, calls) => {
    const path = "/api/questions/7/heat";
    const anonymous = await fetch(`${baseUrl}${path}`, { method: "POST" });
    assert.equal(anonymous.status, 401);

    const responses = await Promise.all([
      send(baseUrl, path, "POST"),
      send(baseUrl, path, "POST", { heat: 900 }),
    ]);
    for (const response of responses) assert.equal(response.status, 200);
    const counts = await Promise.all(responses.map(async (response) => (await response.json()).heat));
    assert.equal(Math.max(...counts), 7);
    assert.equal(calls.increment.length, 2);
    assert.equal(calls.increment[0].field, "heat");
    assert.equal(calls.increment[0].query.silent, true);
    assert.equal(calls.increment[0].query.where.heat[Op.lt], 2_147_483_647);

    const missing = await send(baseUrl, "/api/questions/8/heat", "POST");
    assert.equal(missing.status, 404);
    const invalid = await send(baseUrl, "/api/questions/7abc/heat", "POST");
    assert.equal(invalid.status, 404);
    assert.equal(calls.increment.length, 3);
  }, { questions });
});

test("题目代码可替换、清空，源码的缩进和空行会原样保存", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const path = "/api/questions/7";
    const codeSnippet = { language: "python", source: "if True:\n\tprint('ok')\n\n" };
    const update = await send(baseUrl, path, "PUT", { codeSnippet });
    assert.equal(update.status, 200);
    assert.deepEqual((await update.json()).codeSnippet, codeSnippet);
    assert.deepEqual(calls.update[0].patch, { codeSnippet });

    const clear = await send(baseUrl, path, "PUT", { codeSnippet: null });
    assert.equal(clear.status, 200);
    assert.equal((await clear.json()).codeSnippet, null);
    assert.deepEqual(calls.update[1].patch, { codeSnippet: null });
  });
});

test("创建及更新题目时拒绝无效的代码配置", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const invalid = ["text", { language: "js", source: "  \n" }, { source: "x" }];
    for (const codeSnippet of invalid) {
      const create = await send(baseUrl, "/api/questions", "POST", {
        title: "输出是什么",
        answer: "答案",
        categoryId: 1,
        codeSnippet,
      });
      assert.equal(create.status, 400);
      const update = await send(baseUrl, "/api/questions/7", "PUT", { codeSnippet });
      assert.equal(update.status, 400);
    }
    assert.equal(calls.create.length, 0);
    assert.equal(calls.update.length, 0);
  });
});

test("文本字段传非字符串时返回 400 而不是 500", async () => {
  await withQuestionRouter(async (baseUrl) => {
    const badTitle = await send(baseUrl, "/api/questions", "POST", {
      title: { a: 1 },
      answer: "答案",
      categoryId: 1,
    });
    assert.equal(badTitle.status, 400);
    assert.deepEqual(await badTitle.json(), { error: "题目标题不能为空" });

    const badName = await send(baseUrl, "/api/questions/categories", "POST", {
      name: 123,
    });
    assert.equal(badName.status, 400);
    assert.deepEqual(await badName.json(), { error: "分类名称不能为空" });

    const badUpdateTitle = await send(baseUrl, "/api/questions/7", "PUT", {
      title: ["x"],
    });
    assert.equal(badUpdateTitle.status, 400);
  });
});

test("更新题目时答案不能被清空", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const res = await send(baseUrl, "/api/questions/7", "PUT", {
      answer: "   ",
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "题目答案不能为空" });
    assert.equal(calls.update.length, 0, "校验失败不应落库");
  });
});

test("分类必须真实存在：不存在的 categoryId 返回 400", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const res = await send(baseUrl, "/api/questions", "POST", {
      title: "题",
      answer: "答",
      categoryId: 404,
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "分类不存在" });
    assert.equal(calls.create.length, 0, "分类不存在时不应建题");
  });
});

test("分类存在时正常创建，且分类名会去掉首尾空白", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const ok = await send(baseUrl, "/api/questions", "POST", {
      title: "题",
      answer: "答",
      categoryId: 1,
    });
    assert.equal(ok.status, 201);

    const category = await send(baseUrl, "/api/questions/categories", "POST", {
      name: "  后端  ",
      description: "服务端",
      id: 77,
    });
    assert.equal(category.status, 201);
    const values = calls.create.find((call) => call.model === "Category").values;
    assert.equal(values.name, "后端");
    assert.equal(values.id, undefined, "分类的 id 也不应被写入");
  });
});

test("未登录时写入接口仍然拒绝", async () => {
  await withQuestionRouter(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/questions/categories`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    assert.equal(res.status, 401);
  });
});

test("分页参数收口：负数 / 非数字 / 超大值都不会拼出非法 SQL", async () => {
  const cases = [
    // [query, 期望的 limit, 期望的 offset]
    ["", 10, 0],
    ["?limit=5&page=3", 5, 10],
    ["?limit=-1", 10, 0],
    ["?page=-1", 10, 0],
    ["?page=abc&limit=abc", 10, 0],
    ["?limit=0", 10, 0],
    ["?limit=99999", 100, 0],
    ["?page=1000&limit=10", 10, 9990],
    ["?page=99999999999999999999", 10, 999990],
  ];
  for (const [query, limit, offset] of cases) {
    await withQuestionRouter(async (baseUrl, calls) => {
      const res = await fetch(`${baseUrl}/api/questions${query}`);
      assert.equal(res.status, 200, `${query} 应返回 200`);
      const body = await res.json();
      assert.equal(calls.list.at(-1).limit, limit, `${query} 的 limit`);
      assert.equal(calls.list.at(-1).offset, offset, `${query} 的 offset`);
      assert.equal(typeof body.totalPages, "number", `${query} 的 totalPages 应为数字`);
    });
  }
});

test("热度排序在数据库分页前生效，同热度保留原有顺序", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const defaultOrder = [["createdAt", "DESC"], ["id", "DESC"]];
    const original = await fetch(`${baseUrl}/api/questions`);
    assert.equal(original.status, 200);
    assert.deepEqual(calls.list.at(-1).order, defaultOrder);

    const hottest = await fetch(`${baseUrl}/api/questions?sort=heat&difficulty=hard&page=2&limit=5`);
    assert.equal(hottest.status, 200);
    const query = calls.list.at(-1);
    assert.deepEqual(query.order, [["heat", "DESC"], ...defaultOrder]);
    assert.deepEqual(query.where, { difficulty: "hard" });
    assert.equal(query.offset, 5);
    assert.equal(query.limit, 5);
  });
});

test("练习顺序接口仅查询 ID，筛选与排序和题目列表一致", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const matches = { [Op.like]: "%vue%" };
    const scopes = [
      ["", { [Op.or]: [{ title: matches }, { answer: matches }, { tags: matches }] }],
      ["&searchScope=title", { title: matches }],
    ];
    for (const [scope, expectedMatch] of scopes) {
      const query = `?sort=heat&categoryId=1&difficulty=easy&keyword=vue${scope}`;
      assert.equal((await fetch(`${baseUrl}/api/questions${query}`)).status, 200);
      const list = calls.list.at(-1);
      assert.deepEqual(list.where, { categoryId: "1", difficulty: "easy", ...expectedMatch });

      const sequence = await fetch(`${baseUrl}/api/questions/sequence${query}`);
      assert.equal(sequence.status, 200);
      assert.deepEqual(await sequence.json(), { ids: [7] });
      assert.deepEqual(calls.sequence.at(-1), {
        attributes: ["id"],
        where: list.where,
        order: list.order,
      });
    }
  });
});

test("总分页数按收口后的 limit 计算，不会出现 Infinity/null", async () => {
  await withQuestionRouter(
    async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/questions?limit=0`);
      const body = await res.json();
      assert.equal(body.totalPages, 1, "total=1、limit 收口成 10 → 1 页");
    },
    { total: 1 },
  );
});

test("随机抽题数量同样收口：负数与非数字都按 1 处理", async () => {
  for (const [raw, expected] of [
    ["3", 3],
    ["0", 1],
    ["-3", 1],
    ["abc", 1],
    ["999", 50],
  ]) {
    await withQuestionRouter(async (baseUrl, calls) => {
      const res = await fetch(`${baseUrl}/api/questions/random/${raw}`);
      assert.equal(res.status, 200);
      assert.equal(calls.random.at(-1).limit, expected, `/random/${raw}`);
    });
  }
});

test("批量删除只发一次 destroy，不按 id 逐个删", async (t) => {
  await withQuestionRouter(
    async (baseUrl, calls) => {
      const res = await send(baseUrl, "/api/questions/batch-delete", "POST", {
        ids: [7, 8, 9],
      });
      assert.equal(res.status, 200);
      const body = await res.json();

      assert.equal(calls.destroy.length, 1, "应该只查一次（N+1 门禁）");
      assert.deepEqual(calls.destroy[0].where.id, { [Op.in]: [7, 8, 9] });
      assert.deepEqual(body.data, { requested: 3, deleted: 3 });
      assert.equal(body.message, "删除成功");
    },
    { questions: [{ id: 7 }, { id: 8 }, { id: 9 }] },
  );
});

test("批量删除的 ids 会去重并过滤非法值", async () => {
  await withQuestionRouter(
    async (baseUrl, calls) => {
      const res = await send(baseUrl, "/api/questions/batch-delete", "POST", {
        ids: [7, 7, "abc", -1, 0, 8],
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(calls.destroy[0].where.id, { [Op.in]: [7, 8] });
      assert.equal(body.data.requested, 2);
    },
    { questions: [{ id: 7 }, { id: 8 }] },
  );
});

test("空 ids 返回 400 且不打数据库", async () => {
  for (const ids of [[], ["abc"], [-1], undefined, "1;2;3"]) {
    await withQuestionRouter(async (baseUrl, calls) => {
      const res = await send(baseUrl, "/api/questions/batch-delete", "POST", { ids });
      assert.equal(res.status, 400, `ids=${JSON.stringify(ids)}`);
      assert.equal(calls.destroy.length, 0, `ids=${JSON.stringify(ids)} 不该查库`);
    });
  }
});

test("部分 id 不存在时如实汇报真实删除行数，而不是谎报全成功", async () => {
  await withQuestionRouter(
    async (baseUrl) => {
      const res = await send(baseUrl, "/api/questions/batch-delete", "POST", {
        ids: [7, 8, 9],
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      // 只删掉 1 行 —— 必须让客户端看出「请求 3、实删 1」
      assert.deepEqual(body.data, { requested: 3, deleted: 1 });
      assert.equal(body.message, "已删除 1 道题目");
    },
    { questions: [{ id: 7 }, { id: 8 }, { id: 9 }], destroyed: 1 },
  );
});

test("批量删除仍然要求管理员身份", async () => {
  await withQuestionRouter(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/questions/batch-delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [7] }),
    });
    assert.equal(res.status, 401);
  });
});

test("批量改分类只更新选中题目的分类，重复提交不会重复计数", async () => {
  const questions = [
    { id: 7, categoryId: 1, title: "题目", heat: 4 },
    { id: 8, categoryId: 2 },
    { id: 10, categoryId: 1 },
  ];
  await withQuestionRouter(async (baseUrl, calls) => {
    const path = "/api/questions/batch-category";
    const payload = { ids: [7, 7, 8, 9], categoryId: 2, title: "不应写入" };
    const res = await send(baseUrl, path, "POST", payload);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).data, { requested: 3, moved: 1 });
    assert.deepEqual(calls.bulkUpdate, [{
      patch: { categoryId: 2 },
      query: { where: { id: { [Op.in]: [7, 8, 9] }, categoryId: { [Op.ne]: 2 } } },
    }]);
    assert.deepEqual(questions[0], { id: 7, categoryId: 2, title: "题目", heat: 4 });
    assert.equal(questions[2].categoryId, 1);

    const retry = await send(baseUrl, path, "POST", payload);
    assert.equal(retry.status, 200);
    assert.deepEqual((await retry.json()).data, { requested: 3, moved: 0 });
  }, { questions, categories: [{ id: 1 }, { id: 2 }] });
});

test("批量改分类拒绝空选择、无效或超量 ID 以及不存在的目标分类", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const path = "/api/questions/batch-category";
    for (const payload of [
      { ids: [], categoryId: 1 },
      { ids: [7, "8"], categoryId: 1 },
      { ids: Array.from({ length: 101 }, (_, index) => index + 1), categoryId: 1 },
      { ids: [7], categoryId: 1.5 },
      { ids: [7], categoryId: 404 },
    ]) {
      const res = await send(baseUrl, path, "POST", payload);
      assert.equal(res.status, 400);
    }
    assert.equal(calls.bulkUpdate.length, 0);
  });
});

test("批量改分类仅允许管理员调用", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const path = "/api/questions/batch-category";
    const payload = { ids: [7], categoryId: 1 };
    const anonymous = await fetch(`${baseUrl}${path}`, { method: "POST" });
    assert.equal(anonymous.status, 401);
    const member = await send(baseUrl, path, "POST", payload);
    assert.equal(member.status, 403);
    assert.equal(calls.bulkUpdate.length, 0);
  }, { role: "user" });
});

test("追问去重并保留顺序，禁止自引用、未知题目与无效用例", async () => {
  const questions = [{ id: 7, title: "原题", followUpIds: [9, 8, 6] }, { id: 8, title: "A" }, { id: 9, title: "B" }];
  await withQuestionRouter(async (baseUrl, calls) => {
    const path = "/api/questions/7";
    const detail = await (await fetch(baseUrl + path)).json();
    assert.deepEqual(detail.followUps, [questions[2], questions[1]]);
    const practice = { mode: "implement", starter: "function sum() {}", tests: [{ expression: "sum(1, 2)", expected: "3" }] };
    for (const data of [{ followUpIds: [7] }, { followUpIds: [999] }, { followUpIds: ["8"] },
      { practice: { ...practice, tests: [{ expression: "a()", expected: "NaN" }] } },
      { practice: { ...practice, mode: "predict", tests: [] } }]) {
      assert.equal((await send(baseUrl, path, "PUT", data)).status, 400);
    }
    assert.equal((await send(baseUrl, path, "PUT", { followUpIds: [9, 8, 9], practice })).status, 200);
    assert.deepEqual(calls.update[0].patch, { followUpIds: [9, 8], practice });
  }, { questions });
});

test("原帖去重、共用面经信息、按指定题序练习，校验日期与权限", async () => {
  const url = "https://www.nowcoder.com/discuss/123";
  const questions = [
    { id: 7, title: "A", sourceUrls: [url, url + "?type=2#reply", "javascript:void(0)"] },
    { id: 8, title: "B", sourceUrls: [url + "?utm_source=test"] },
  ];
  const path = "/api/questions/interviews";
  const info = { url, company: "示例", date: "2026-02-28", questionOrder: [8, 7] };
  await withQuestionRouter(async (baseUrl) => {
    assert.equal((await send(baseUrl, path, "PUT", { ...info, date: "2026-02-29" })).status, 400);
    assert.equal((await send(baseUrl, path, "PUT", info)).status, 200);
    const groups = await (await fetch(baseUrl + path)).json();
    assert.deepEqual(groups, [{ url, company: "示例", position: "", round: "", date: info.date,
      questions: [{ id: 8, title: "B" }, { id: 7, title: "A" }] }]);
  }, { questions });
  await withQuestionRouter(async (baseUrl) => {
    assert.equal((await send(baseUrl, path, "PUT", info)).status, 403);
  }, { role: "user" });
});

test("手写题范围和搜索条件可叠加，列表与练习顺序一致", async () => {
  await withQuestionRouter(async (baseUrl, calls) => {
    const query = "?practice=1&keyword=JS";
    await fetch(baseUrl + "/api/questions" + query);
    await fetch(baseUrl + "/api/questions/sequence" + query);
    const where = calls.list[0].where;
    assert.ok(where[Op.or]);
    assert.deepEqual(where[Op.and][0][Op.or], [
      { practice: { [Op.ne]: null } },
      { title: { [Op.like]: "%手写%" } },
    ]);
    assert.deepEqual(where, calls.sequence[0].where);
  });
});

test("答案状态在分页前与关键词、手写范围叠加，列表和练习题序一致", async () => {
  await withQuestionRouter(async (base, calls) => {
    for (const [value, op] of [["yes", Op.regexp], ["no", Op.notRegexp]]) {
      const query = "?keyword=JS&practice=1&answered=" + value;
      await fetch(base + "/api/questions" + query);
      await fetch(base + "/api/questions/sequence" + query);
      const { where } = calls.list.at(-1);
      assert.deepEqual(where, calls.sequence.at(-1).where);
      assert.ok(where[Op.or]);
      const [, answer] = where[Op.and];
      assert.equal(answer.attribute.args[0].col, "Question.answer");
      assert.equal(answer.logic[op], "[^[:space:]]");
    }
  });
});

test("管理列表与编辑题序共用多条件筛选、排序，侧栏只取 ID 和标题", async () => {
  await withQuestionRouter(async (base, calls) => {
    for (const [sort, first] of [["updated", ["updatedAt", "DESC"]], ["title", ["title", "ASC"]]]) {
      const query = new URLSearchParams({
        sort, kind: "text", sources: "yes", training: "untested", followUps: "no",
        tags: JSON.stringify(["JS", "手写"]), keyword: "async",
      });
      const list = await fetch(base + "/api/questions?" + query);
      assert.equal(list.status, 200);
      const response = await fetch(base + "/api/questions/sequence?outline=1&" + query);
      assert.deepEqual(await response.json(), { questions: [{ id: 7, title: "旧标题" }] });
      const { where, order } = calls.list.at(-1);
      assert.equal(where[Op.and].length, 6);
      assert.ok(where[Op.or]);
      assert.deepEqual(order[0], first);
      assert.deepEqual(calls.sequence.at(-1), { attributes: ["id", "title"], where, order });
    }
    const invalid = await fetch(base + "/api/questions/sequence?tags=bad");
    assert.equal(invalid.status, 400);
  });
});

test("批量编辑按实际变化计数，保留无关标签和来源，跳过重复链接", async () => {
  const questions = [
    { id: 1, tags: ["手写", "JS"], sourceUrls: ["https://example.org/"], difficulty: "easy" },
    { id: 2, tags: ["Vue"], sourceUrls: ["https://example.org/other"], difficulty: "hard" },
    { id: 3, tags: null },
  ];
  await withQuestionRouter(async (base, calls) => {
    const tags = await send(base, "/api/questions/tags", "GET");
    assert.deepEqual(new Set(await tags.json()), new Set(["手写", "JS", "Vue"]));
    const apply = async (action, value, updated) => {
      calls.update.length = 0;
      const res = await send(base, "/api/questions/batch-edit", "POST", {
        ids: [1, 1, 2, 999], action, value,
      });
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).data, { requested: 3, updated });
      return calls.update;
    };
    assert.deepEqual(await apply("addTags", [" JS ", "JS"], 1),
      [{ id: 2, patch: { tags: ["Vue", "JS"] } }]);
    assert.deepEqual(await apply("removeTags", ["手写"], 1),
      [{ id: 1, patch: { tags: ["JS"] } }]);
    assert.deepEqual(await apply("addSource", " https://example.org ", 1),
      [{ id: 2, patch: { sourceUrls: ["https://example.org/other", "https://example.org"] } }]);
    assert.deepEqual(await apply("difficulty", "hard", 1),
      [{ id: 1, patch: { difficulty: "hard" } }]);
  }, { questions });
});

test("批量编辑在写入前校验权限、题号、来源、标签与难度", async () => {
  const path = "/api/questions/batch-edit";
  await withQuestionRouter(async (base, calls) => {
    for (const patch of [
      { action: "difficulty", value: "unknown" }, { action: "addTags", value: [" "] },
      { action: "addSource", value: "javascript:alert(1)" }, { action: "answer", value: "a" },
      { ids: [-1] }, { ids: Array(101).fill(1) },
    ]) {
      const result = await send(base, path, "POST", {
        ids: [7], action: "difficulty", value: "hard", ...patch,
      });
      assert.equal(result.status, 400);
    }
    assert.equal(calls.update.length, 0);
  });
  await withQuestionRouter(async (base, calls) => {
    const result = await send(base, path, "POST", { ids: [7], action: "difficulty", value: "hard" });
    assert.equal(result.status, 403);
    assert.equal((await send(base, "/api/questions/tags", "GET")).status, 403);
    assert.equal(calls.update.length, 0);
  }, { role: "user" });
});
