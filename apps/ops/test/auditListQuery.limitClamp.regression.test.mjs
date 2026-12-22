import test from "node:test";
import assert from "node:assert/strict";
import {
  auditListApiPath,
  auditViewHref,
  parseAuditListQuery,
} from "../.test-dist/apps/ops/src/lib/auditListQuery.js";

test("auditListApiPath and auditViewHref clamp out-of-range or non-integer limits", () => {
  const base = parseAuditListQuery("");
  const origin = "https" + "://local.invalid";
  for (const [input, expected] of [[NaN, "50"], [Infinity, "50"], [-5, "50"], [0, "50"], [12.7, "50"], [999, "100"], [25, "25"]]) {
    const apiUrl = new URL(auditListApiPath({ ...base, limit: input }), origin);
    assert.equal(apiUrl.searchParams.get("limit"), expected);
    const viewUrl = new URL(auditViewHref({ ...base, limit: input }, "cards"), origin);
    assert.equal(viewUrl.searchParams.get("limit"), expected);
  }
});
