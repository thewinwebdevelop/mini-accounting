import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { bangkokDate } = require("../forms/bangkok-date.logic.js");

for (const [time, instant, expected] of [
  ["00:00", "2026-09-21T17:00:00.000Z", "2026-09-22"],
  ["06:59", "2026-09-21T23:59:59.999Z", "2026-09-22"],
  ["07:00", "2026-09-22T00:00:00.000Z", "2026-09-22"],
  ["23:59", "2026-09-22T16:59:59.999Z", "2026-09-22"],
  ["the first day of a month", "2026-09-30T17:00:00.000Z", "2026-10-01"],
  ["a leap day", "2028-02-28T17:00:00.000Z", "2028-02-29"],
  ["the first day of a year", "2026-12-31T17:00:00.000Z", "2027-01-01"],
  ["the last minute of a year", "2026-12-31T16:59:59.999Z", "2026-12-31"],
]) test(`the Bangkok date at ${time} is ${expected}`, () => {
  assert.equal(bangkokDate(instant), expected);
  assert.equal(bangkokDate(Date.parse(instant)), expected);
});
