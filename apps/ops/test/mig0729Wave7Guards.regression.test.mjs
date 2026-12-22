import assert from "node:assert/strict";
import test from "node:test";
import { selectOpenVoidCaseId } from "../.test-dist/apps/ops/src/api/adminVideoDetail.js";
import { safeAdminNextHref } from "../.test-dist/apps/ops/src/api/adminVideoStatus.js";
import {
  adminVideoPageNumbers,
  adminVideoRelativeLabel,
} from "../.test-dist/apps/ops/src/api/adminVideos.js";

test("MIG-0729 Wave 7: selectOpenVoidCaseId guards non-array and null elements", () => {
  assert.equal(selectOpenVoidCaseId(null), null);
  assert.equal(selectOpenVoidCaseId(undefined), null);
  assert.equal(
    selectOpenVoidCaseId([
      null,
      { id: "c1", status: "open", case_type: "void" },
    ]),
    "c1",
  );
});

test("MIG-0729 Wave 7: safeAdminNextHref rejects decoded control chars in eventId and allows valid next detail href", () => {
  assert.equal(
    safeAdminNextHref("/admin/videos/v2?event=ev%0A1", {
      videoId: "v1",
      eventId: "ev\n1",
    }),
    false,
  );
  assert.equal(
    safeAdminNextHref("/admin/videos/v2?event=ev1", {
      videoId: "v1",
      eventId: "ev1",
    }),
    true,
  );
});

test("MIG-0729 Wave 7: adminVideoPageNumbers and adminVideoRelativeLabel guard non-finite/invalid numbers", () => {
  assert.deepEqual(adminVideoPageNumbers(1, 0), []);
  assert.deepEqual(adminVideoPageNumbers(1, Number.POSITIVE_INFINITY), []);
  assert.deepEqual(adminVideoPageNumbers(Number.NaN, 5), [1, 2, 3, "…", 5]);
  assert.deepEqual(adminVideoPageNumbers(1.5, 5), [1, 2, 3, "…", 5]);
  assert.equal(adminVideoRelativeLabel(1_700_000_000, Number.NaN), "");
  assert.equal(adminVideoRelativeLabel(1_700_000_000, Number.POSITIVE_INFINITY), "");
});
