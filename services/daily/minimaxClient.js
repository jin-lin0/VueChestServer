/*
 * MiniMax Code 国内版公开网关。请求格式来自 MiniMax-AI/minimax-code
 * packages/tui/src/runtime/public-gateway.ts 和 account/matrix-account-client.ts
 *
 * MIT License
 *
 * Copyright (c) 2026 MiniMax Code
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const { createHash } = require("node:crypto");
const { createClient, authError, responseError } = require("./checkinClient");

const name = "MiniMax Code";
const origin = "https://agent.minimaxi.com";
const signin = "/minimax-cloud/api/v1/signin";
const digest = (value) => createHash("md5").update(value).digest("hex");

// 公共客户端的协议标记与 GET / POST 的正文规则不同。登录授权只放在 Bearer 头中。
function gateway({ signal, fetchImpl }) {
  const request = createClient({ origin, name, signal, fetchImpl });
  async function call(path, accessToken, userId, claim = false) {
    const now = Date.now();
    const seconds = Math.floor(now / 1000);
    const params = new URLSearchParams({
      device_platform: userId ? "web" : "mcode",
      biz_id: "3",
      app_id: "3001",
      version_code: "22201",
      ...(userId && { is_desktop: "1", desktop_version: "0.8.5" }),
      unix: String(now),
      timezone_offset: String(-new Date().getTimezoneOffset() * 60),
      sys_language: "zh",
      lang: "zh",
      device_id: "0",
      os_name: process.platform,
      browser_name: "mcode",
      user_id: userId || "0",
      client: "mcode",
    });
    const resource = path + "?" + params;
    const reply = await request(resource, {
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json",
        "User-Agent": "MiniMaxCode",
        yy: digest(encodeURIComponent(resource) + "_{}" + digest(String(now)) + "ooui"),
        "x-timestamp": String(seconds),
        "x-signature": digest(seconds + "I*7Cf%WZ#S&%1RlZJ&C2" + (claim ? "{}" : "")),
      },
      body: claim ? {} : undefined,
    });
    const codes = [reply.statusInfo?.code, reply.base_resp?.status_code];
    if (codes.includes(1000048) || codes.includes(1022100011)) throw authError(name);
    if (codes.some((code) => code !== undefined && code !== 0) || reply.error)
      throw responseError(name);
    return reply.data ?? reply;
  }

  return {
    async identity(token) {
      const data = await call("/v1/api/user/info", token);
      const info = data.userInfo ?? data.user_info;
      const id = info?.realUserID ?? info?.real_user_id;
      if (typeof id !== "string" || !id.trim()) throw responseError(name);
      return id.trim();
    },
    status: (token, id) => call(signin + "/status", token, id),
    claim: (token, id) => call(signin + "/claim", token, id, true),
  };
}

module.exports = { gateway, name };
