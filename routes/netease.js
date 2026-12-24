const express = require("express");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const router = express.Router();
const { createIpRateLimit } = require("../middleware/rateLimit");
const { createTtlCache } = require("../utils/ttlCache");

/**
 * 仅服务端持有的网易云账号 Cookie。上游按该账号的权限决定能否播放全曲。
 */
const NETEASE_COOKIE = process.env.NETEASE_COOKIE || "";
const QIJIE_METING_URL = "https://api.qijieya.cn/meting/";
const QIJIE_TIMEOUT_MS = 3500;
const SONG_AUDIO_TIMEOUT_MS = 60000;

/** 把 Cookie 字符串转成包能吃的对象形式；__remember_me 等字段包会自动补。 */
function neteaseCookieOption() {
  if (!NETEASE_COOKIE) return null;
  const cookie = { os: "pc", __remember_me: "true" };
  for (const part of NETEASE_COOKIE.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key && value) cookie[key] = value;
  }
  return Object.keys(cookie).length > 2 ? cookie : null;
}

/** SDK 从歌曲参数的 cookie 字段读取登录态。 */
function upstreamCookieParams() {
  const cookie = neteaseCookieOption();
  return cookie ? { cookie } : {};
}

// 本路由不要求登录（游客也能用音乐播放），但每个请求都会打到网易云。
// 没有额度时它就是一台免费公共代理，故加一层按 IP 的请求额度；额度取值见 middleware/rateLimit.js。
router.use(createIpRateLimit({ scope: "音乐接口" }));

// 仅缓存与用户身份无关的只读结果，并限制条数及单条序列化字节数。
const NETEASE_CACHE_MAX_ENTRIES = 48;
const NETEASE_CACHE_MAX_VALUE_BYTES = 512 * 1024;
const catalogCache = createTtlCache({
  maxEntries: NETEASE_CACHE_MAX_ENTRIES,
  maxValueBytes: NETEASE_CACHE_MAX_VALUE_BYTES,
});

// 榜单 / 推荐 / 新歌这类会滚动更新的：10 分钟
const TTL_CATALOG = 10 * 60 * 1000;
// 分类表、歌词、专辑与歌手元信息这类基本不动的：30 分钟
const TTL_TAXONOMY = 30 * 60 * 1000;

/**
 * 缓存采用白名单：未列出的方法直连上游。
 * 搜索和联想保持即时查询；签名播放地址不缓存，避免过期链接。
 */
const CACHE_TTL_BY_API = {
  personalized: TTL_CATALOG,
  top_song: TTL_CATALOG,
  top_playlist: TTL_CATALOG,
  playlist_detail: TTL_CATALOG,
  toplist_detail: TTL_CATALOG,
  search_hot_detail: TTL_CATALOG,
  artist_list: TTL_CATALOG,
  artist_album: TTL_CATALOG,
  simi_song: TTL_CATALOG,
  playlist_catlist: TTL_TAXONOMY,
  artists: TTL_TAXONOMY,
  album: TTL_TAXONOMY,
  song_detail: TTL_TAXONOMY,
  lyric: TTL_TAXONOMY,
};

/** 上游可能拒绝普通对象；统一转为 502/504，保留稳定文案并隐藏原始响应。 */
function musicUpstreamError(error) {
  const status = error?.status === 504 ? 504 : 502;
  const wrapped = new Error("音乐服务暂时不可用，请稍后重试");
  wrapped.status = status;
  wrapped.code = status === 504 ? "UPSTREAM_TIMEOUT" : "UPSTREAM_ERROR";
  wrapped.cause = error;
  return wrapped;
}

/**
 * 网易云返回的资源地址（音频直链、封面图）都是 http:// 开头。
 * 生产环境前端跑在 https 下，浏览器会把 http 资源判为混合内容直接拦掉，
 * 表现为「本地能播、线上播不出来」。这里统一升成 https：
 * 实测 p4/m801.music.126.net 的 https 与 http 都可用，所以只换协议是安全的。
 */
function toHttps(url) {
  if (typeof url !== "string" || !url.startsWith("http://")) return url;
  return `https://${url.slice("http://".length)}`;
}

/** 递归把响应里所有 http:// 资源地址升成 https。 */
function normalizeHttpsDeep(value) {
  if (typeof value === "string") return toHttps(value);
  if (Array.isArray(value)) return value.map(normalizeHttpsDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeHttpsDeep(item);
    return out;
  }
  return value;
}

/** 调上游，返回它原本的 body。 */
async function callUpstream(name, params) {
  // SDK 首次加载会引入几百个模块，其他路由冷启动时无需付出这部分开销。
  const NeteaseCloudMusicApi = require("NeteaseCloudMusicApi");
  const result = await NeteaseCloudMusicApi[name](params);
  return result.body;
}

/** 缓存键依赖 params 的属性顺序，调用方应按固定顺序构造参数。 */
async function forward(res, next, name, params) {
  const ttl = CACHE_TTL_BY_API[name];
  let body;
  try {
    body =
      ttl === undefined
        ? await callUpstream(name, params)
        : await catalogCache.get(`${name}|${JSON.stringify(params)}`, ttl, () =>
            callUpstream(name, params),
          );
  } catch (error) {
    console.error(
      `[netease] ${name} 上游失败：status=${error?.status} code=${error?.body?.code} ${
        error?.body?.msg || ""
      }`,
    );
    next(musicUpstreamError(error));
    return;
  }
  res.json(normalizeHttpsDeep(body));
}

// 搜索歌曲
router.get("/search", async (req, res, next) => {
  const { keywords, limit = 30, offset = 0 } = req.query;
  if (!keywords) {
    return res.status(400).json({ error: "搜索关键词不能为空" });
  }
  await forward(res, next, "cloudsearch", {
    keywords,
    limit: parseInt(limit),
    offset: parseInt(offset),
  });
});

// 获取歌曲详情
router.get("/song/detail", async (req, res, next) => {
  const { ids } = req.query;
  if (!ids) {
    return res.status(400).json({ error: "歌曲ID不能为空" });
  }
  await forward(res, next, "song_detail", { ids });
});

// 获取歌曲播放链接（**不缓存**：签名带时效）
router.get("/song/url", async (req, res, next) => {
  const { id, br = 320000 } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌曲ID不能为空" });
  }
  await forward(res, next, "song_url", { id, br: parseInt(br) });
});

// 获取歌词
router.get("/lyric", async (req, res, next) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌曲ID不能为空" });
  }
  await forward(res, next, "lyric", { id });
});

// 获取热门歌单
router.get("/top/playlist", async (req, res, next) => {
  const { limit = 30, offset = 0, cat = "全部" } = req.query;
  await forward(res, next, "top_playlist", {
    limit: parseInt(limit),
    offset: parseInt(offset),
    cat,
  });
});

// 获取歌单详情
router.get("/playlist/detail", async (req, res, next) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌单ID不能为空" });
  }
  await forward(res, next, "playlist_detail", { id });
});

// 获取新歌速递
router.get("/top/song", async (req, res, next) => {
  const { type = 0 } = req.query;
  await forward(res, next, "top_song", { type: parseInt(type) });
});

// 获取推荐歌单
router.get("/personalized", async (req, res, next) => {
  const { limit = 30 } = req.query;
  await forward(res, next, "personalized", { limit: parseInt(limit) });
});

// 获取热门搜索
router.get("/search/hot", async (req, res, next) => {
  await forward(res, next, "search_hot_detail", {});
});

// 获取搜索建议（**不缓存**：随输入逐字变化）
router.get("/search/suggest", async (req, res, next) => {
  const { keywords } = req.query;
  if (!keywords) {
    return res.status(400).json({ error: "搜索关键词不能为空" });
  }
  await forward(res, next, "search_suggest", { keywords });
});

// 获取榜单列表
router.get("/toplist", async (req, res, next) => {
  await forward(res, next, "toplist_detail", {});
});

// 获取歌手详情（含热门歌曲 hotSongs）
router.get("/artist", async (req, res, next) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌手ID不能为空" });
  }
  await forward(res, next, "artists", { id });
});

// 分类歌手（按地区 area 筛选：华语 7 / 欧美 96 / 日本 8 / 韩国 16 / 其他 0）
// 注意：NeteaseCloudMusicApi.artist_list 用 area 体系，cat 码会被忽略
router.get("/artist/list", async (req, res, next) => {
  const { area = 7, limit = 30, offset = 0 } = req.query;
  await forward(res, next, "artist_list", {
    area: parseInt(area),
    limit: parseInt(limit),
    offset: parseInt(offset),
  });
});

// 获取歌手专辑列表
router.get("/artist/album", async (req, res, next) => {
  const { id, limit = 30, offset = 0 } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌手ID不能为空" });
  }
  await forward(res, next, "artist_album", {
    id,
    limit: parseInt(limit),
    offset: parseInt(offset),
  });
});

// 获取专辑详情（含歌曲 songs）
router.get("/album", async (req, res, next) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: "专辑ID不能为空" });
  }
  await forward(res, next, "album", { id });
});

// 获取相似歌曲
router.get("/simi/song", async (req, res, next) => {
  const { id, limit = 20, offset = 0 } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌曲ID不能为空" });
  }
  await forward(res, next, "simi_song", {
    id,
    limit: parseInt(limit),
    offset: parseInt(offset),
  });
});

// 获取歌单分类
router.get("/playlist/catlist", async (req, res, next) => {
  await forward(res, next, "playlist_catlist", {});
});

/**
 * 以下三个路由供前端播放器直接使用，取代原先依赖的第三方 meting 公共实例
 * （meting.mikus.ink 已回源失败，返回 521）。它们的契约由本仓库自己定义，
 * 不再复刻 meting 的扁平结构。
 */

// 歌单曲目：只返回播放器用得到的字段，避免 playlist_detail 的完整响应（实测 347KB）。
router.get("/playlist/tracks", async (req, res, next) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌单ID不能为空" });
  }
  let body;
  try {
    body = await catalogCache.get(`playlist_detail|${JSON.stringify({ id })}`, TTL_CATALOG, () =>
      callUpstream("playlist_detail", { id }),
    );
  } catch (error) {
    console.error(
      `[netease] playlist_detail 上游失败：status=${error?.status} code=${error?.body?.code} ${
        error?.body?.msg || ""
      }`,
    );
    next(musicUpstreamError(error));
    return;
  }
  const tracks = body?.playlist?.tracks || [];
  res.json(
    tracks.map((track) => ({
      id: track.id,
      name: track.name,
      ar: track.ar,
      al: track.al
        ? { id: track.al.id, name: track.al.name, picUrl: toHttps(track.al.picUrl) }
        : null,
      dt: track.dt,
      fee: track.fee,
      sq: !!track.sq,
      mv: track.mv,
    })),
  );
});

// 歌词：返回纯文本 LRC，前端直接喂给歌词解析器。
router.get("/lyric/text", async (req, res, next) => {
  const { id } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌曲ID不能为空" });
  }
  let body;
  try {
    body = await catalogCache.get(`lyric|${JSON.stringify({ id })}`, TTL_TAXONOMY, () =>
      callUpstream("lyric", { id }),
    );
  } catch (error) {
    console.error(
      `[netease] lyric 上游失败：status=${error?.status} code=${error?.body?.code} ${
        error?.body?.msg || ""
      }`,
    );
    next(musicUpstreamError(error));
    return;
  }
  res.type("text/plain; charset=utf-8").send(body?.lrc?.lyric || "");
});

/**
 * 祈杰的 Meting 接口用 302 返回音源，音质参数单位为 kbps。
 * 只读取重定向地址，音频由播放器直接请求。
 */
async function qijieSongUrl(id, bitrate) {
  if (!/^\d+$/.test(id)) return null;

  const endpoint = new URL(QIJIE_METING_URL);
  endpoint.search = new URLSearchParams({
    server: "netease",
    type: "url",
    id,
    br: Number.isFinite(bitrate) && bitrate > 0 ? Math.round(bitrate / 1000) : 320,
  }).toString();

  try {
    const response = await fetch(endpoint, {
      redirect: "manual",
      signal: AbortSignal.timeout(QIJIE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (response.status !== 302) return null;

    const location = new URL(response.headers.get("location"));
    if (location.username || location.password) return null;
    if (location.protocol !== "http:" && location.protocol !== "https:") return null;
    return toHttps(location.href);
  } catch {
    return null;
  }
}

/** 音频直链有时效。网易云只给试听或空地址时尝试祈杰。 */
async function resolveSongUrl(id, bitrate) {
  const body = await callUpstream("song_url", { id, br: bitrate, ...upstreamCookieParams() });
  const track = body?.data?.[0];
  const fallback = !track?.url || track.freeTrialInfo ? await qijieSongUrl(id, bitrate) : null;
  return toHttps(fallback || track?.url);
}

/** 播放器可提前解析下一首的 CDN 地址，音游由此服务读取字节供 Web Audio 解码。 */
async function serveSong(req, res, next, mode) {
  const { id, br = 320000 } = req.query;
  if (!id) {
    return res.status(400).json({ error: "歌曲ID不能为空" });
  }
  if (mode !== "stream" && (typeof id !== "string" || !/^\d+$/.test(id))) {
    return res.status(400).json({ error: "歌曲ID无效" });
  }
  let url;
  try {
    url = await resolveSongUrl(id, parseInt(br));
  } catch (error) {
    console.error(
      `[netease] song_url 上游失败：status=${error?.status} code=${error?.body?.code} ${
        error?.body?.msg || ""
      }`,
    );
    next(musicUpstreamError(error));
    return;
  }
  if (!url) {
    // 上游确实会回 url: null（如付费歌曲无播放权限），此时给 404 而不是重定向到空地址。
    return res.status(404).json({ error: "该歌曲暂无可用播放地址", code: "SONG_URL_UNAVAILABLE" });
  }
  if (mode === "audio") return streamSongAudio(url, res, next);
  if (mode === "source") return res.set("Cache-Control", "no-store").json({ url });
  res.redirect(302, url);
}

async function streamSongAudio(url, res, next) {
  if (res.destroyed) return;
  const connection = new AbortController();
  const cancel = () => connection.abort();
  const timeout = AbortSignal.timeout(SONG_AUDIO_TIMEOUT_MS);
  res.once("close", cancel);

  try {
    const target = new URL(url);
    // 只转发网易云音频 CDN，不跟随上游重定向。
    if (
      target.protocol !== "https:" ||
      target.port ||
      target.username ||
      target.password ||
      !target.hostname.endsWith(".music.126.net")
    ) {
      throw new Error("Invalid song audio host");
    }

    const upstream = await fetch(target, {
      redirect: "error",
      signal: AbortSignal.any([connection.signal, timeout]),
    });
    const contentType = upstream.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (
      upstream.status !== 200 ||
      !upstream.body ||
      (!contentType?.startsWith("audio/") && contentType !== "application/octet-stream")
    ) {
      await upstream.body?.cancel();
      throw new Error("Invalid song audio response");
    }

    res.set({ "Content-Type": contentType, "Cache-Control": "no-store, no-transform" });
    res.flushHeaders();
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    if (connection.signal.aborted || res.destroyed) return;
    if (res.headersSent) {
      res.destroy(error);
      return;
    }
    next(musicUpstreamError(timeout.aborted ? { status: 504, cause: error } : error));
  } finally {
    res.off("close", cancel);
  }
}

router.get("/song/stream", (req, res, next) => serveSong(req, res, next, "stream"));
router.get("/song/source", (req, res, next) => serveSong(req, res, next, "source"));
router.get("/song/audio", (req, res, next) => serveSong(req, res, next, "audio"));

module.exports = router;
