const { execFile } = require("node:child_process");
const { authorize } = require("../../services/daily/lobsteraiLogin");

function openBrowser(url, log) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  execFile(command, args, { timeout: 10000 }, (error) => {
    if (error) log(`请在本机浏览器中打开以下有道授权页\n${url}`);
  });
}

async function run(args, { log, open = openBrowser, fetchImpl, signal }) {
  if (args.length) throw new Error("有道登录无需额外参数");
  const credentials = await authorize({
    signal,
    fetchImpl,
    onReady: (url) => {
      log("请在浏览器中完成有道登录，3 分钟内有效。");
      return open(url, log);
    },
  });
  return { credentials };
}

module.exports = {
  id: "lobsterai",
  label: "有道 LobsterAI",
  usage: "lobsterai",
  summary: "打开有道授权页，登录后自动保存",
  description: "请在浏览器所在的电脑运行。授权结束后本地回调会自动关闭。",
  run,
};
