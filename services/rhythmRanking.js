const { fn, col, UniqueConstraintError } = require("sequelize");
const RhythmPlay = require("../models/rhythmPlay");

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parsePlay(body) {
  if (!body || typeof body.id !== "string" || !UUID_V4.test(body.id)) return null;
  const { songId, total, perfect, great, good, miss, skipped } = body;
  if (typeof songId !== "string" || !/^[1-9]\d{0,15}$/.test(songId) || !Number.isSafeInteger(Number(songId))) {
    return null;
  }
  const counts = [perfect, great, good, miss, skipped];
  if (!Number.isInteger(total) || total < 1 || total > 100000 ||
      !counts.every((n) => Number.isInteger(n) && n >= 0) ||
      counts.reduce((sum, n) => sum + n, 0) !== total) return null;

  // 与前端 JudgeEngine 一致。跳过的音符不加分，无击打的空跑不计入热度。
  const score = Math.round(((perfect + great * 0.7 + good * 0.4) / total) * 1000000);
  if (score === 0) return null;
  return { id: body.id.toLowerCase(), songId, score };
}

async function songInfo(songId) {
  const existing = await RhythmPlay.findOne({
    where: { songId }, attributes: ["title", "artist"], raw: true,
  });
  if (existing) return existing;

  // 只信任曲库中的公开曲名与歌手，不把客户端文本直接推到全站。
  let songs;
  try {
    const { song_detail } = require("NeteaseCloudMusicApi");
    const response = await song_detail({ ids: songId });
    songs = response.body?.songs;
  } catch {
    throw Object.assign(new Error("曲目信息暂不可用"), { status: 502 });
  }
  const song = songs?.find((item) => String(item.id) === songId);
  if (!song || typeof song.name !== "string" || !song.name.trim()) {
    throw Object.assign(new Error("未找到该曲目"), { status: 404 });
  }
  const artist = (song.ar ?? []).map((item) => item.name).filter(Boolean).join(" / ");
  return { title: song.name.trim().slice(0, 255), artist: artist.slice(0, 255) };
}

async function recordPlay(play) {
  const info = await songInfo(play.songId);
  try {
    await RhythmPlay.create({ ...play, ...info });
  } catch (error) {
    // 重试同一局时主键冲突，不能重复增加演奏次数。
    if (!(error instanceof UniqueConstraintError)) throw error;
  }
}

async function topSongs(sort) {
  const plays = fn("COUNT", col("id"));
  const best = fn("MAX", col("score"));
  const order = sort === "score" ? [best, plays] : [plays, best];
  const rows = await RhythmPlay.findAll({
    attributes: [
      "songId",
      [fn("MAX", col("title")), "title"],
      [fn("MAX", col("artist")), "artist"],
      [plays, "plays"],
      [best, "bestScore"],
    ],
    group: ["songId"],
    order: [[order[0], "DESC"], [order[1], "DESC"], ["songId", "ASC"]],
    limit: 100,
    raw: true,
  });
  return rows.map(({ songId, title, artist, plays, bestScore }) => ({
    id: songId, title, artist, plays: Number(plays), bestScore: Number(bestScore),
  }));
}

module.exports = { parsePlay, recordPlay, topSongs };
