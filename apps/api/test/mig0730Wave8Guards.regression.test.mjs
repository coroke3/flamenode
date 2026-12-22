import assert from "node:assert/strict";
import { test } from "node:test";
import { runUnderRootTsx } from "./support/personalHarness.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { formatMemberChapterTime, classifyFinalSnapshot } = await import("../src/routes/adminRead/videoMembers.ts");

  test("MIG-0730 Wave8 API: formatMemberChapterTime rejects negative/non-finite and floors fractional seconds", () => {
    assert.throws(() => formatMemberChapterTime(-5), /chapter_time_invalid/);
    assert.throws(() => formatMemberChapterTime(Number.NaN), /chapter_time_invalid/);
    assert.throws(() => formatMemberChapterTime(Number.POSITIVE_INFINITY), /chapter_time_invalid/);
    assert.throws(() => formatMemberChapterTime(null), /chapter_time_invalid/);
    assert.equal(formatMemberChapterTime(65.9), "1:05");
    assert.equal(formatMemberChapterTime(0), "0:00");
  });

  test("MIG-0730 Wave8 API: classifyFinalSnapshot rejects sparse arrays and null rows", () => {
    const sparse = [{ k: 0 }, , { k: 5, order_index: 2 }];
    assert.throws(() => classifyFinalSnapshot(sparse), /member_snapshot_receipt_invalid/);
    const withNull = [{ k: 0 }, null, { k: 5, order_index: 2 }];
    assert.throws(() => classifyFinalSnapshot(withNull), /member_snapshot_receipt_invalid/);
  });
}
