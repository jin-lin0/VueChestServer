const workbuddy = require("./workbuddy");
const workbuddyTravel = require("./workbuddyTravel");
const modelscope = require("./modelscope");
const apifuli = require("./apifuli");
const xingchi = require("./xingchi");
const twelveZX = require("./12zx");
const minimax = require("./minimax");
const newApiTasks = require("./newApi");
const lingxi = require("./lingxi");
const lobsterai = require("./lobsterai");
const teleagent = require("./teleagent");
const neteaseMusic = require("./neteaseMusic");
const rainyun = require("./rainyun");
const nodeloc = require("./nodeloc");
const juejin = require("./juejin");
const stockDigest = require("./stockDigest");

/**
 * 每天执行的任务清单。
 * - server：服务器直接执行（凭据 + 租约 + 幂等）
 * - worker：需要浏览器，由外部 worker 执行后上报结果
 * - global：全局任务，没有账号凭据，有自己的执行入口（如 Vercel cron）
 */
const tasks = [
  workbuddy,
  workbuddyTravel,
  modelscope,
  apifuli,
  xingchi,
  twelveZX,
  minimax,
  lingxi,
  lobsterai,
  teleagent,
  ...newApiTasks,
  neteaseMusic,
  rainyun,
  nodeloc,
  juejin,
];
const globalTasks = [stockDigest];

module.exports = { tasks, globalTasks };
