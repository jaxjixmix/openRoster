import test from "node:test";
import assert from "node:assert/strict";
import { filterOptions, visibleRange } from "../src/lib/options.ts";

const options = ["Alicia Gómez", "Theo Brooks", "Ali Hassan"].map((label) => ({ value: label, label, disabled: false }));
const labels = (query) => filterOptions(options, query).map((option) => option.label);

test("search ignores case, accents and word order", () => {
  assert.deepEqual(labels("gomez ali"), ["Alicia Gómez"]);
  assert.deepEqual(labels("ALI"), ["Alicia Gómez", "Ali Hassan"]);
  assert.deepEqual(labels("  "), options.map((option) => option.label));
  assert.deepEqual(labels("nobody"), []);
});

test("only rows near the viewport are drawn", () => {
  assert.deepEqual(visibleRange(0, 40, 280, 1000), [0, 11]);
  assert.deepEqual(visibleRange(20000, 40, 280, 1000), [496, 511]);
  assert.deepEqual(visibleRange(39720, 40, 280, 1000), [989, 1000]);
  assert.deepEqual(visibleRange(39720, 40, 280, 3), [0, 3]);
});
