const { setTimeout: delay } = require("node:timers/promises");
const { createClient, authError, responseError, unconfirmed, amount } = require("./checkinClient");
const { loginCookie } = require("./checkinUtils");

const name = "网易云音乐";
const origin = "https://music.163.com";
const timeZone = "Asia/Shanghai";

function validateCredentials(input) {
  const raw = typeof input?.cookie === "string" ? input.cookie.trim() : "";
  const cookie = raw && !/[;:\s]/.test(raw) && !/^[\w-]+=/.test(raw) ? "MUSIC_U=" + raw : raw;
  return { cookie: loginCookie(cookie, ["MUSIC_U", "__csrf"], ["MUSIC_U"]) };
}

function client({ credentials, signal, fetchImpl }) {
  const { cookie } = validateCredentials(credentials);
  const request = createClient({ name, origin, signal, fetchImpl });
  const csrf_token = /(?:^|; )__csrf=([^;]+)/.exec(cookie)?.[1] || "";

  async function api(path) {
    // 只复用 SDK 的请求编码，网络层沿用任务超时与脱敏策略。
    const { weapi } = require("NeteaseCloudMusicApi/util/crypto");
    const json = await request("/weapi/" + path, {
      body: new URLSearchParams(weapi({ csrf_token })),
      headers: { Cookie: cookie, Referer: origin + "/" },
    });
    if ([301, 302, -460].includes(json.code)) throw authError(name);
    return json;
  }

  return {
    async verify() {
      const account = await api("w/nuser/account/get");
      if (account.code !== 200) throw responseError(name);
      if (!account.account?.id) throw authError(name);
    },
    async calendar(day) {
      // 云贝日历的第一个字符代表北京时间本月 1 日。旧活动的进度不代表云贝签到。
      const { code, data } = await api("pointmall/sign/calendar");
      const { signStr, curTimeStamp } = data || {};
      const index = Number(day.slice(-2)) - 1;
      if (
        code !== 200 ||
        !Number.isSafeInteger(curTimeStamp) ||
        typeof signStr !== "string" ||
        !/^[01]{1,31}$/.test(signStr) ||
        index < 0 ||
        index >= signStr.length
      )
        throw responseError(name);
      if (new Date(curTimeStamp).toLocaleDateString("en-CA", { timeZone }) !== day)
        throw unconfirmed(name);
      return {
        signed: signStr[index] === "1",
        days: signStr.slice(0, index + 1).replace(/0/g, "").length,
      };
    },
    async claim() {
      const { code, data } = await api("pointmall/user/sign");
      if (code !== 200 && code !== -2) throw responseError(name);
      return { signed: code === 200 && data?.sign === true, reward: amount(data?.yunbeiNum) };
    },
  };
}

module.exports = {
  id: "netease-music",
  name,
  timeZone,
  site: { href: origin + "/", credentialTitle: "打开网易云音乐" },
  credentialFields: [
    { key: "cookie", label: "MUSIC_U 或网页 Cookie", type: "password", required: true },
  ],
  validateCredentials,
  async verifyCredentials(options) {
    await client(options).verify();
  },
  async run(options) {
    const api = client(options);
    const day = options.day || new Date().toLocaleDateString("en-CA", { timeZone });
    let calendar = await api.calendar(day);
    let receipt;
    if (!calendar.signed) {
      try {
        receipt = await api.claim();
      } catch (error) {
        if (error.code !== "DAILY_NETWORK") throw error;
      }
      calendar = await api.calendar(day);
      if (!calendar.signed) {
        // 回执不等于入账。若日历尚未同步，延迟后只读复查。
        await delay(1000, undefined, { signal: options.signal });
        calendar = await api.calendar(day);
      }
      if (!calendar.signed) throw unconfirmed(name);
    }
    const claimed = receipt?.signed;
    return {
      status: claimed ? "success" : "already_done",
      summary: [
        claimed ? "云贝签到成功" : "今日云贝已签到",
        claimed && receipt.reward && "获得 " + receipt.reward + " 云贝",
        "本月已签 " + calendar.days + " 天",
      ]
        .filter(Boolean)
        .join("，"),
    };
  },
};
