const express = require("express");
const { createIpRateLimit } = require("../middleware/rateLimit");
const { parsePlay, recordPlay, topSongs } = require("../services/rhythmRanking");

const router = express.Router();
const readLimit = createIpRateLimit({ scope: "曲目榜" });
const writeLimit = createIpRateLimit({ scope: "演奏结算", limit: 20, windowMs: 60000 });

router.get("/ranking", readLimit, async (req, res) => {
  if (req.query.sort !== undefined && req.query.sort !== "plays") {
    return res.status(400).json({ success: false, error: "无效的榜单类型" });
  }
  const data = await topSongs();
  res.set("Cache-Control", "no-store").json({ success: true, data });
});

router.post("/plays", writeLimit, async (req, res) => {
  const play = parsePlay(req.body);
  if (!play) return res.status(400).json({ success: false, error: "无效的演奏记录" });
  await recordPlay(play);
  res.json({ success: true });
});

module.exports = router;
