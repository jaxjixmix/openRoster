import test from "node:test";
import assert from "node:assert/strict";
import { currentPunches, workedMs } from "../src/lib/punches.ts";

const p = (type, punched_at) => ({ type, punched_at });
const HOUR = 3600000;

test("a clock-in from before midnight stays open the next day", () => {
  const midnight = Date.parse("2026-12-02T08:00:00Z");
  const rows = [p("in", "2026-12-01 17:00:00.000Z"), p("out", "2026-12-01 20:00:00.000Z"), p("in", "2026-12-02 02:00:00.000Z")];
  assert.deepEqual(currentPunches(rows, midnight), [rows[2]]);
  assert.equal(workedMs(currentPunches(rows, midnight), midnight + HOUR), 7 * HOUR);
});

test("closed work from yesterday is left out", () => {
  const rows = [p("in", "2026-12-01 17:00:00.000Z"), p("out", "2026-12-01 20:00:00.000Z")];
  assert.deepEqual(currentPunches(rows, Date.parse("2026-12-02T08:00:00Z")), []);
});

test("breaks do not count as worked time", () => {
  const rows = [
    p("in", "2026-12-01 09:00:00.000Z"),
    p("break_start", "2026-12-01 12:00:00.000Z"),
    p("break_end", "2026-12-01 13:00:00.000Z"),
  ];
  assert.equal(workedMs(rows, Date.parse("2026-12-01T15:00:00Z")), 5 * HOUR);
  assert.equal(workedMs(rows.slice(0, 2), Date.parse("2026-12-01T15:00:00Z")), 3 * HOUR);
});
