const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { UniqueConstraintError } = require("sequelize");
const RhythmPlay = require("../models/rhythmPlay");
const { parsePlay, recordPlay, topSongs } = require("../services/rhythmRanking");

const valid = {
  id: randomUUID(), songId: "42", total: 10,
  perfect: 4, great: 2, good: 2, miss: 1, skipped: 1,
};

test("只使用判定数据计算总分，不信任客户端曲名、玩家信息或分数", () => {
  const play = parsePlay({ ...valid, score: 1000000, title: "not public", username: "guest" });
  assert.deepEqual(play, { id: valid.id, songId: "42", score: 620000 });
});

test("无击打、非法歌曲、伪造计数和非整曲结算不入榜", () => {
  for (const patch of [
    { songId: "local:private.mp3" }, { songId: "0" }, { songId: "0042" }, { songId: 42 },
    { songId: "9007199254740992" }, { id: "bad id" },
    { good: 0.5 }, { skipped: -1, miss: 3 }, { perfect: "4" }, { total: 11 },
    { total: 100001, perfect: 99995 },
    { perfect: 0, great: 0, good: 0, miss: 10, skipped: 0 },
  ]) assert.equal(parsePlay({ ...valid, ...patch }), null);
});

test("重试同一局时不更新原始成绩，数据库异常仍上报", async (t) => {
  const play = parsePlay(valid);
  t.mock.method(RhythmPlay, "findOne", async () => ({ title: "测试", artist: "歌手" }));
  const write = t.mock.method(RhythmPlay, "create", async () => {
    throw new UniqueConstraintError({ errors: [] });
  });
  await recordPlay(play);
  assert.deepEqual(write.mock.calls[0].arguments[0], { ...play, title: "测试", artist: "歌手" });
  write.mock.mockImplementation(async () => { throw new Error("database unavailable"); });
  await assert.rejects(() => recordPlay(play), /database unavailable/);
});

test("全站热玩按次数降序，平局只看歌曲 ID，不返回最高分", async (t) => {
  const query = t.mock.method(RhythmPlay, "findAll", async () => [
    { songId: "42", title: "测试", artist: "歌手", plays: "5" },
  ]);
  assert.deepEqual(await topSongs(), [
    { id: "42", title: "测试", artist: "歌手", plays: 5 },
  ]);
  const options = query.mock.calls[0].arguments[0];
  assert.deepEqual(options.group, ["songId"]);
  assert.equal(options.limit, 100);
  assert.deepEqual(options.attributes.map((item) => Array.isArray(item) ? item[1] : item),
    ["songId", "title", "artist", "plays"]);
  assert.equal(options.order.length, 2);
  assert.equal(options.order[0][0].fn, "COUNT");
  assert.equal(options.order[0][1], "DESC");
  assert.deepEqual(options.order[1], ["songId", "ASC"]);
});
