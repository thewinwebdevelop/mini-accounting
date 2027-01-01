// Accounting dates follow the business day in Thailand (UTC+7, no daylight
// saving). Cutting the date off a UTC timestamp gives the previous day between
// 00:00 and 06:59 Bangkok time.
function bangkokDate(instant = Date.now()) {
  return new Date(new Date(instant).getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

module.exports = { bangkokDate };
