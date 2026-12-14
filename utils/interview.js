const { createHash } = require("node:crypto");

// 跟踪参数和页内锚点不区分面经，保留可能标识帖子的业务参数。
function sourceKey(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|spm|fromShare|shareId)$/i.test(key)) url.searchParams.delete(key);
    }
    if (url.hostname === "www.nowcoder.com" && /^\/(feed\/main\/detail|discuss)\/[\w-]+\/?$/.test(url.pathname)) {
      url.search = "";
      url.pathname = url.pathname.replace(/\/$/, "");
    }
    url.searchParams.sort();
    return url.href;
  } catch {
    return null;
  }
}

function sourceHash(url) {
  return createHash("sha256").update(url).digest("hex");
}

function groupInterviews(questions, metadata) {
  const info = new Map(metadata.map((row) => [row.url, row]));
  const groups = new Map();
  for (const { id, title, sourceUrls } of questions) {
    if (!Array.isArray(sourceUrls)) continue;
    for (const url of new Set(sourceUrls.map(sourceKey))) {
      if (!url) continue;
      if (!groups.has(url)) {
        const row = info.get(url);
        groups.set(url, {
          url, company: row?.company ?? "", position: row?.position ?? "",
          round: row?.round ?? "", date: row?.date ?? null, questions: [],
        });
      }
      groups.get(url).questions.push({ id, title });
    }
  }
  for (const group of groups.values()) {
    const order = info.get(group.url)?.questionOrder;
    if (!order?.length) continue;
    const rank = new Map(order.map((id, i) => [id, i]));
    group.questions.sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
  }
  return [...groups.values()];
}

function parseSource(body) {
  const url = sourceKey(body?.url);
  if (!url) return null;
  const data = { url, urlHash: sourceHash(url) };
  for (const [key, limit] of [["company", 100], ["position", 100], ["round", 40]]) {
    const value = body[key] ?? "";
    if (typeof value !== "string" || value.length > limit) return null;
    data[key] = value.trim();
  }
  const date = body.date;
  if (date != null && date !== "") {
    if (typeof date !== "string" || !/^[1-9]\d{3}-\d\d-\d\d$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return null;
  }
  data.date = date || null;
  const order = body.questionOrder ?? [];
  if (!Array.isArray(order) || order.some((id) => !Number.isSafeInteger(id) || id < 1)) return null;
  data.questionOrder = [...new Set(order)];
  return data;
}

function validPractice(practice) {
  if (practice == null) return true;
  const { mode, starter, tests } = practice;
  if (!["implement", "debug"].includes(mode) ||
      typeof starter !== "string" || starter.length > 50000 ||
      !Array.isArray(tests) || tests.length > 20) return false;
  return tests.every((test) => {
    if (typeof test?.expression !== "string" || !test.expression.trim() ||
        test.expression.length > 4000 || typeof test.expected !== "string" ||
        test.expected.length > 4000) return false;
    try {
      JSON.parse(test.expected);
      return true;
    } catch {
      return false;
    }
  });
}

module.exports = { groupInterviews, parseSource, validPractice };
