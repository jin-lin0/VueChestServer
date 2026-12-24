const { randomBytes } = require("node:crypto");
const http = require("node:http");
const { once } = require("node:events");
const { TaskError } = require("../../utils/taskCredentials");
const { createClient, validateSession } = require("./checkinClient");

const host = "127.0.0.1";
const callbackPath = "/auth/callback";
const portal = "https://lobsterai.youdao.com/portal#/login";
const timeoutError = () =>
  new TaskError("有道授权已超时，请重新登录", "LOBSTERAI_LOGIN_TIMEOUT", 408);

function loginUrl(port, state) {
  const redirect = new URL(`http://${host}:${port}${callbackPath}`);
  redirect.searchParams.set(
    "return_to",
    portal + "?source=electron&electronLogin=success",
  );
  return (
    portal +
    "?" +
    new URLSearchParams({
      source: "electron",
      redirect_uri: redirect.href,
      state,
    })
  );
}

async function exchange(authCode, signal, fetchImpl) {
  const request = createClient({
    origin: "https://lobsterai-server.youdao.com",
    name: "有道 LobsterAI",
    signal,
    fetchImpl,
  });
  const { code, data } = await request("/api/auth/exchange", {
    body: { authCode },
  });
  if (code !== 0 || !data?.accessToken || !data.refreshToken)
    throw new TaskError(
      "有道授权未完成，请重新登录",
      "LOBSTERAI_LOGIN_EXCHANGE",
    );
  return validateSession(data);
}

// 只有发起登录的本机能收到有道回调。每轮独占随机端口和 state，回调结束即关端口。
async function authorize({ onReady, signal, fetchImpl, timeoutMs = 180000 }) {
  signal?.throwIfAborted();
  const state = randomBytes(32).toString("base64url");
  const server = http.createServer();
  server.listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  let timer, aborted;
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      let consumed = false;
      aborted = () => reject(signal.reason);
      signal?.throwIfAborted();
      signal?.addEventListener("abort", aborted, { once: true });
      timer = setTimeout(() => reject(timeoutError()), timeoutMs);
      server.on("error", reject);
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; frame-ancestors 'none'",
        );
        res.setHeader("Connection", "close");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        const base = `http://${host}:${port}`;
        if (
          req.method !== "GET" ||
          req.headers.host !== `${host}:${port}` ||
          !req.url.startsWith(callbackPath + "?") ||
          consumed
        ) {
          res.writeHead(404).end();
          return;
        }
        const params = new URL(req.url, base).searchParams;
        if (
          params.get("state") !== state ||
          params.getAll("state").length !== 1
        ) {
          res
            .writeHead(400)
            .end("授权状态不匹配，请从 VueChest 重新发起登录。");
          return;
        }
        const value = params.get("code");
        if (
          !value ||
          params.getAll("code").length !== 1 ||
          !/^[\x21-\x7e]{1,2048}$/.test(value)
        ) {
          res.writeHead(400).end("未收到授权码，请重新登录。");
          return;
        }
        consumed = true;
        res.end("已收到有道授权，请关闭此页并返回 VueChest 查看结果。", () =>
          resolve(value),
        );
      });
      Promise.resolve(onReady(loginUrl(port, state))).catch(reject);
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", aborted);
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
  signal?.throwIfAborted();
  return exchange(code, signal, fetchImpl);
}

module.exports = { authorize };
