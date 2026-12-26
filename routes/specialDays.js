const router = require("express").Router();
const cronAuth = require("../middleware/cronAuth");
const { runSpecialDays } = require("../services/specialDaysJob");

async function run(_req, res) {
  const data = await runSpecialDays();
  const success = data.failed === 0;
  res.status(success ? 200 : 502).json({ success, data });
}

router.route("/run").get(cronAuth, run).post(cronAuth, run);
router.get("/retry", cronAuth, run);

module.exports = router;
