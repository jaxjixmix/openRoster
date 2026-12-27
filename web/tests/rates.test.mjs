import test from "node:test";
import assert from "node:assert/strict";
import { hourlyRateOn } from "../src/lib/rates.ts";

const row = (day, pay_rate, pay_type = "hourly") => ({ effective_from: `${day} 00:00:00.000Z`, pay_rate, pay_type });

test("each day uses the rate in force then", () => {
  const rates = [row("1970-01-01", 20), row("2026-02-18", 30), row("2026-03-01", 36500, "salary")];
  const now = { pay_type: "salary", pay_rate: 36500 };
  assert.equal(hourlyRateOn(rates, now, "2026-02-17 00:00:00.000Z"), 20);
  assert.equal(hourlyRateOn(rates, now, "2026-02-18"), 30);
  assert.equal(hourlyRateOn(rates, now, "2026-03-02"), 0);
  assert.equal(hourlyRateOn(undefined, { pay_type: "hourly", pay_rate: 25 }, "2026-01-01"), 25);
  assert.equal(hourlyRateOn(undefined, undefined, "2026-01-01"), 0);
});
