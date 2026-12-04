import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { QUEUE_FREE_TIER_LIMITS } from "./report-free-tier-queue-usage.mjs";
import {
  OFFICIAL_QUEUE_OPERATIONS_PER_DAY,
  readPositiveIntegerConstant,
} from "./free-tier-budget-literals.mjs";

const CHECK_FREE_TIER_BUDGET_SOURCE = fs.readFileSync(
  new URL("./check-free-tier-budget.mjs", import.meta.url),
  "utf8",
);

test("Queue operations cap is independently pinned and reporter drift fails the guard", () => {
  assert.equal(OFFICIAL_QUEUE_OPERATIONS_PER_DAY, 10_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.operationsPerDay, OFFICIAL_QUEUE_OPERATIONS_PER_DAY);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /queueOperationsPerDay:\\s*OFFICIAL_QUEUE_OPERATIONS_PER_DAY/);
  assert.match(
    CHECK_FREE_TIER_BUDGET_SOURCE,
    /assert\\.equal\\(\\s*QUEUE_FREE_TIER_LIMITS\\.operationsPerDay,\\s*OFFICIAL_FREE_LIMITS\\.queueOperationsPerDay/,
  );
});

test("reads one exact positive integer const declaration", () => {
  assert.equal(readPositiveIntegerConstant("export const MAX_TARGETS = 256;\n", "MAX_TARGETS", { max: 256 }), 256);
  assert.equal(readPositiveIntegerConstant("const UPSERT_ROWS = 100; // bounded D1 batch\n", "UPSERT_ROWS"), 100);
});

test("rejects numeric prefixes that would truncate decimal or non-decimal literals", () => {
  for (const literal of ["256.5", "2e2", "-1", "+256", "1_000", "0x100", "256n"]) {
    assert.throws(
      () => readPositiveIntegerConstant("export const MAX_TARGETS = " + literal + ";", "MAX_TARGETS", { max: 256 }),
      /plain decimal integer literal/,
      literal,
    );
  }
});

test("rejects missing, duplicate, zero and unsafe declarations", () => {
  assert.throws(() => readPositiveIntegerConstant("export const OTHER = 10;", "MAX_TARGETS"), /found 0/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 1;\nconst MAX_TARGETS = 2;", "MAX_TARGETS"), /found 2/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 0;", "MAX_TARGETS"), /outside the allowed range/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 9007199254740992;", "MAX_TARGETS"), /outside the allowed range/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 257;", "MAX_TARGETS", { max: 256 }), /outside the allowed range/);
});

test("rejects malformed source, names and bounds", () => {
  assert.throws(() => readPositiveIntegerConstant(null, "MAX_TARGETS"), /source must be a string/);
  assert.throws(() => readPositiveIntegerConstant("const max_targets = 1;", "max_targets"), /uppercase identifier/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 1;", "MAX_TARGETS", { max: 0 }), /maximum must be a positive safe integer/);
});
