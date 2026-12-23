const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const { errorHandler } = require("../middleware/errorHandler");
const localFetch = globalThis.fetch;

/** 静默失败路径上的服务端日志，避免正常跑测试时刷屏。 */
function silenceConsoleError() {
  const original = console.error;
  console.error = () => {};
  return () => {
    console.error = original;
  };
}

/**
 * 把某个模块换成桩并强制重载，沿用 test/neteaseCache.test.js 的写法。
 *
 * env 用于在重载前设置环境变量（NETEASE_COOKIE 在模块加载时读取，必须先设再重载）。
 */
async function withStubs(modules, reload, run, env = {}) {
  const previous = new Map();
  for (const key of [...Object.keys(modules), ...reload]) {
    const path = require.resolve(key);
    previous.set(path, require.cache[path]);
    delete require.cache[path];
  }
  for (const [key, exports] of Object.entries(modules)) {
    const path = require.resolve(key);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  }
  const previousEnv = {};
  for (const [key, value] of Object.entries(env)) {
    previousEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const app = express();
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    await run(app, base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (const [path, cached] of previous) {
      if (cached) require.cache[path] = cached;
      else delete require.cache[path];
    }
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** 与 NeteaseCloudMusicApi 的 SDK 一致，只读取第一个参数。 */
async function withNeteaseRouter(responder, run, env = {}, fetchResponse = () => new Response(null, { status: 503 })) {
  const calls = [];
  const upstream = new Proxy(
    {},
    {
      get(_target, name) {
        if (typeof name !== "string") return undefined;
        return async (params = {}) => {
          calls.push({ name, params });
          const outcome = await responder(name, params, calls.length);
          if (outcome && Object.hasOwn(outcome, "reject")) throw outcome.reject;
          return { status: 200, body: outcome?.body, cookie: [] };
        };
      },
    },
  );

  const qijieFetch = test.mock.method(globalThis, "fetch", fetchResponse);
  try {
    await withStubs(
      { NeteaseCloudMusicApi: upstream },
      ["../routes/netease"],
      async (app, base) => {
        app.use("/api/netease", require("../routes/netease"));
        app.use(errorHandler);
        await run({
          base,
          calls,
          qijieFetch: qijieFetch.mock,
          count: (name) => calls.filter((call) => call.name === name).length,
          last: (name) => calls.filter((call) => call.name === name).at(-1),
        });
      },
      env,
    );
  } finally {
    qijieFetch.mock.restore();
  }
}

const get = (base, path) => localFetch(base + path);
const json = async (promise) => (await promise).json();
/**
 * 取 302 的 Location 头而不跟随重定向。
 * 必须用 redirect: "manual"：跟随后 fetch 会真的去连 CDN 域名（测试里是假地址，会网络失败）。
 */
const getRedirect = (base, path) => localFetch(base + path, { redirect: "manual" });

test("song/audio 返回可供 Web Audio 解码的字节，不把浏览器重定向到 CDN", async () => {
  const audio = Uint8Array.of(0x49, 0x44, 0x33);
  await withNeteaseRouter(
    () => ({ body: { data: [{ url: "http://m801.music.126.net/song.mp3" }] } }),
    async ({ base, qijieFetch }) => {
      const response = await getRedirect(base, "/api/netease/song/audio?id=123");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "audio/mpeg");
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), audio);
      const [url, options] = qijieFetch.calls[0].arguments;
      assert.equal(String(url), "https://m801.music.126.net/song.mp3");
      assert.equal(options.redirect, "error");
    },
    {},
    () => new Response(audio, { headers: { "Content-Type": "audio/mpeg" } }),
  );
});

test("song/audio 只向网易云 CDN 请求音频", async () => {
  const restoreConsole = silenceConsoleError();
  try {
    await withNeteaseRouter(
      () => ({ body: { data: [{ url: "https://example.org/song.mp3" }] } }),
      async ({ base, qijieFetch }) => {
        const response = await get(base, "/api/netease/song/audio?id=123");
        assert.equal(response.status, 502);
        assert.equal((await response.json()).code, "UPSTREAM_ERROR");
        assert.equal(qijieFetch.callCount(), 0);
      },
    );
  } finally {
    restoreConsole();
  }
});

/** 一条带完整 ar/al 结构的曲目，用来验证精简逻辑。 */
function makeTrack(id, overrides = {}) {
  return {
    id,
    name: `Song ${id}`,
    ar: [{ id: 100 + id, name: `Artist ${id}`, tns: [], alias: [] }],
    al: { id: 200 + id, name: `Album ${id}`, picUrl: `http://p3.music.126.net/${id}.jpg` },
    dt: 200000,
    fee: 1,
    sq: true,
    mv: 0,
    // 精简后不该出现在响应里的冗余字段
    h: { br: 320000, size: 999 },
    ...overrides,
  };
}

test("playlist/tracks 只返回播放器需要的字段，体积远小于上游原始响应", async () => {
  await withNeteaseRouter(
    (name) => ({
      body: {
        playlist: {
          tracks: [makeTrack(1), makeTrack(2), makeTrack(3)],
        },
      },
    }),
    async ({ base }) => {
      const response = await get(base, "/api/netease/playlist/tracks?id=5027070307");
      assert.equal(response.status, 200);
      const tracks = await response.json();
      assert.equal(tracks.length, 3);

      const first = tracks[0];
      assert.equal(first.id, 1);
      assert.equal(first.name, "Song 1");
      assert.equal(first.ar[0].name, "Artist 1");
      assert.equal(first.al.name, "Album 1");
      assert.equal(first.al.id, 201);
      assert.equal(first.dt, 200000);
      assert.equal(first.fee, 1);
      assert.equal(first.sq, true);

      // 上游的码率冗余字段不该透传给前端
      assert.equal(first.h, undefined);
      assert.ok(!("privilege" in first));
    },
  );
});

test("playlist/tracks 的封面地址升成 https（生产环境是 https 页面）", async () => {
  await withNeteaseRouter(
    () => ({ body: { playlist: { tracks: [makeTrack(1)] } } }),
    async ({ base }) => {
      const tracks = await json(get(base, "/api/netease/playlist/tracks?id=1"));
      assert.equal(tracks[0].al.picUrl, "https://p3.music.126.net/1.jpg");
    },
  );
});

test("playlist/tracks 缺 id 直接 400，不打上游", async () => {
  await withNeteaseRouter(
    () => ({ body: {} }),
    async ({ base, calls }) => {
      assert.equal((await get(base, "/api/netease/playlist/tracks")).status, 400);
      assert.equal(calls.length, 0, "参数校验失败不应消耗上游请求");
    },
  );
});

test("playlist/tracks 命中缓存：同一歌单第二次不再打上游", async () => {
  await withNeteaseRouter(
    (name) => ({ body: { playlist: { tracks: [makeTrack(1)] } } }),
    async ({ base, count }) => {
      await get(base, "/api/netease/playlist/tracks?id=777");
      await get(base, "/api/netease/playlist/tracks?id=777");
      assert.equal(count("playlist_detail"), 1);
    },
  );
});

test("lyric/text 返回纯文本 LRC，而不是上游的 JSON 结构", async () => {
  await withNeteaseRouter(
    () => ({ body: { lrc: { lyric: "[00:00.00]第一句\n[00:01.50]第二句" }, tlyric: { lyric: "" } } }),
    async ({ base }) => {
      const response = await get(base, "/api/netease/lyric/text?id=123");
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/plain/);
      assert.equal(await response.text(), "[00:00.00]第一句\n[00:01.50]第二句");
    },
  );
});

test("lyric/text 在上游没有歌词时返回空串，不返回 undefined", async () => {
  await withNeteaseRouter(
    () => ({ body: { lrc: {} } }),
    async ({ base }) => {
      const response = await get(base, "/api/netease/lyric/text?id=123");
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "");
    },
  );
});

test("lyric/text 缺 id 直接 400，不打上游", async () => {
  await withNeteaseRouter(
    () => ({ body: {} }),
    async ({ base, calls }) => {
      assert.equal((await get(base, "/api/netease/lyric/text")).status, 400);
      assert.equal(calls.length, 0);
    },
  );
});

test("song/stream 302 跳转到 https 的 CDN 直链", async () => {
  await withNeteaseRouter(
    () => ({ body: { data: [{ url: "http://m801.music.126.net/abc/xyz.mp3?token=1", fee: 1, freeTrialInfo: null }] } }),
    async ({ base, qijieFetch }) => {
      const response = await getRedirect(base, "/api/netease/song/stream?id=123");
      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get("location"),
        "https://m801.music.126.net/abc/xyz.mp3?token=1",
        "跳转头必须是 https，否则线上会被浏览器按混合内容拦掉",
      );
      assert.equal(qijieFetch.callCount(), 0);
    },
  );
});

test("song/source 提前解析同一播放地址，只返回直链，禁用签名缓存", async () => {
  await withNeteaseRouter(
    () => ({ body: { data: [{ url: "http://cdn.test/next.mp3?token=1", extra: "private" }] } }),
    async ({ base, last, count }) => {
      const response = await getRedirect(base, "/api/netease/song/source?id=123");
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { url: "https://cdn.test/next.mp3?token=1" });
      assert.equal(last("song_url").params.cookie.MUSIC_U, "test-music-u");
      assert.equal(last("song_url").params.br, 320000);
      assert.equal((await get(base, "/api/netease/song/source?id=abc")).status, 400);
      assert.equal(count("song_url"), 1);
    },
    { NETEASE_COOKIE: "MUSIC_U=test-music-u" },
  );
});

test("song/stream 不缓存：签名直链带时效，每次都要重新取", async () => {
  await withNeteaseRouter(
    (_name, params, nth) => ({ body: { data: [{ url: `http://cdn.test/${params.id}?token=${nth}` }] } }),
    async ({ base, count }) => {
      const first = await getRedirect(base, "/api/netease/song/stream?id=1");
      const second = await getRedirect(base, "/api/netease/song/stream?id=1");
      assert.equal(first.headers.get("location"), "https://cdn.test/1?token=1");
      assert.equal(second.headers.get("location"), "https://cdn.test/1?token=2");
      assert.equal(count("song_url"), 2);
    },
  );
});

test("song/stream 拿到试听或空地址时，用祈杰返回的音源播放", async () => {
  const responseModes = [
    { url: "http://m801.music.126.net/preview.mp3", freeTrialInfo: { start: 0, end: 30 } },
    { url: null },
  ];
  for (const track of responseModes) {
    await withNeteaseRouter(
      () => ({ body: { data: [track] } }),
      async ({ base, qijieFetch }) => {
        const response = await getRedirect(base, "/api/netease/song/stream?id=123&br=192000");
        assert.equal(response.status, 302);
        assert.equal(response.headers.get("location"), "https://m801.music.126.net/full.mp3");
        assert.equal(qijieFetch.callCount(), 1);
        const [url, options] = qijieFetch.calls[0].arguments;
        assert.equal(String(url), "https://api.qijieya.cn/meting/?server=netease&type=url&id=123&br=192");
        assert.equal(options.redirect, "manual");
        assert.equal(new Headers(options.headers).has("cookie"), false);
      },
      { NETEASE_COOKIE: "MUSIC_U=test-music-u" },
      () => Response.redirect("https://m801.music.126.net/full.mp3", 302),
    );
  }
});

test("song/stream 在祈杰不可用时保留网易云试听地址", async () => {
  await withNeteaseRouter(
    () => ({
      body: { data: [{ url: "http://m801.music.126.net/preview.mp3", freeTrialInfo: { start: 0, end: 30 } }] },
    }),
    async ({ base, qijieFetch }) => {
      const response = await getRedirect(base, "/api/netease/song/stream?id=123");
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), "https://m801.music.126.net/preview.mp3");
      assert.equal(qijieFetch.callCount(), 1);
    },
    {},
    () => new Response(null, { status: 521 }),
  );
});

test("song/stream 在上游没有播放地址时回 404，而不是跳到空地址", async () => {
  await withNeteaseRouter(
    () => ({ body: { data: [{ url: null }] } }),
    async ({ base }) => {
      const response = await getRedirect(base, "/api/netease/song/stream?id=1");
      assert.equal(response.status, 404);
      assert.equal((await response.json()).code, "SONG_URL_UNAVAILABLE");
    },
  );
});

test("song/stream 缺 id 直接 400，不打上游", async () => {
  await withNeteaseRouter(
    () => ({ body: {} }),
    async ({ base, calls }) => {
      assert.equal((await getRedirect(base, "/api/netease/song/stream")).status, 400);
      assert.equal(calls.length, 0);
    },
  );
});

test("上游失败时三个新路由都回 502 + 稳定文案，不把上游状态码当客户端错误", async () => {
  const restore = silenceConsoleError();
  try {
    await withNeteaseRouter(
      () => ({ reject: { status: 500, body: { code: 500, msg: "内部错误" } } }),
      async ({ base }) => {
        for (const path of [
          "/api/netease/playlist/tracks?id=1",
          "/api/netease/lyric/text?id=1",
        ]) {
          const response = await get(base, path);
          assert.equal(response.status, 502, `${path} 应回 502`);
          const body = await response.json();
          assert.equal(body.code, "UPSTREAM_ERROR");
          assert.equal(body.error, "音乐服务暂时不可用，请稍后重试");
          assert.ok(!JSON.stringify(body).includes("内部错误"), "上游原文不得外发");
        }

        const stream = await getRedirect(base, "/api/netease/song/stream?id=1");
        assert.equal(stream.status, 502);
        const streamBody = await stream.json();
        assert.equal(streamBody.code, "UPSTREAM_ERROR");
        assert.ok(!JSON.stringify(streamBody).includes("内部错误"), "上游原文不得外发");
      },
    );
  } finally {
    restore();
  }
});

test("已有的 netease 路由的 http 资源地址也升成 https", async () => {
  await withNeteaseRouter(
    () => ({ body: { url: "http://m801.music.126.net/song.mp3", cover: "http://p3.music.126.net/c.jpg" } }),
    async ({ base }) => {
      const body = await json(get(base, "/api/netease/song/url?id=1"));
      assert.equal(body.url, "https://m801.music.126.net/song.mp3");
      assert.equal(body.cover, "https://p3.music.126.net/c.jpg");
    },
  );
});

test("song/stream 通过 SDK 的歌曲参数发送账号 Cookie 并跳转到音频", async () => {
  await withNeteaseRouter(
    (_name, { cookie }) => ({
      body: { data: [{ url: cookie?.MUSIC_U === "test-music-u" ? "http://cdn.test/a.mp3" : null }] },
    }),
    async ({ base, last }) => {
      const response = await getRedirect(base, "/api/netease/song/stream?id=1");
      const { cookie } = last("song_url").params;
      assert.ok(cookie, "SDK 从歌曲参数读取 cookie");
      assert.equal(cookie.MUSIC_U, "test-music-u");
      assert.equal(cookie.__csrf, "test-csrf");
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), "https://cdn.test/a.mp3");
    },
    { NETEASE_COOKIE: "MUSIC_U=test-music-u; __csrf=test-csrf; other=1" },
  );
});

test("未配置 NETEASE_COOKIE 时，song/stream 以游客身份请求上游", async () => {
  await withNeteaseRouter(
    () => ({ body: { data: [{ url: "http://cdn.test/a.mp3" }] } }),
    async ({ base, last }) => {
      await getRedirect(base, "/api/netease/song/stream?id=1");
      const call = last("song_url");
      assert.equal(call.params.cookie, undefined);
    },
    { NETEASE_COOKIE: undefined },
  );
});

test("其他路由不带 cookie（Cookie 只在取播放地址时才需要）", async () => {
  await withNeteaseRouter(
    (name) => ({ body: { playlist: { tracks: [makeTrack(1)] } } }),
    async ({ base, last }) => {
      await get(base, "/api/netease/playlist/tracks?id=1");
      const call = last("playlist_detail");
      // 公开接口不带 cookie：不该把账号凭证送到与账号无关的请求上。
      assert.equal(call.params.cookie, undefined, "歌单等公开接口不该带账号 Cookie");
    },
    { NETEASE_COOKIE: "MUSIC_U=test-music-u" },
  );
});
