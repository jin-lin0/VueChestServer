function dayKey(now, timeZone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}

function isWeekday(day) {
  const weekday = new Date(day).getUTCDay();
  return weekday >= 1 && weekday <= 5;
}

module.exports = { dayKey, isWeekday };
