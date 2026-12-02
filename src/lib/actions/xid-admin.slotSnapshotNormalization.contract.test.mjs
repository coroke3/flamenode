import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = async (relative) =>
  readFile(new URL(relative, import.meta.url), "utf8");

test("approval action normalizes legacy slot snapshots before binding", async () => {
  const source = await read("../actions/xid-admin.ts");
  const core = await read("../../../packages/server-core/src/xid/linkRequestReview.ts");
  const start = source.indexOf("async function bindReservedSlotsOnXApproval");
  const end = source.indexOf("async function retryApprovedSlotBind", start);
  assert.ok(start >= 0 && end > start, "CURRENT approval binder must exist");
  const section = source.slice(start, end);

  // The bounded candidate query moved to server-core; CURRENT still delegates
  // with the original requester, submitted ID and explicit NULL authority.
  assert.match(
    source,
    /import\s*\{[^}]*\bbuildXIdSlotBindCandidateQuery\b[^}]*\}\s*from\s*"@flamenode\/server-core\/xid\/linkRequestReview"/,
  );
  assert.match(
    section,
    /await buildXIdSlotBindCandidateQuery\(args\.db,\s*\{\s*requestedAuthUserId: args\.requestedAuthUserId,\s*submittedXUserId: args\.submittedXUserId,\s*allowNullSnapshot,\s*\}\)/,
  );
  const helperStart = core.indexOf("export function buildXIdSlotBindCandidateQuery(");
  const helperEnd = core.indexOf("export function groupXIdSlotBindChunks", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart, "shared candidate query must exist");
  const helper = core.slice(helperStart, helperEnd);
  assert.match(
    helper,
    /lower\(trim\(ltrim\(\$\{slots\.reserved_x_id_snapshot\}, '@'\)\)\) = \$\{args\.submittedXUserId\}/,
  );
  for (const candidate of [section, helper]) {
    assert.doesNotMatch(
      candidate,
      /eq\(slots\.reserved_x_id_snapshot, args\.submittedXUserId\)/,
    );
  }
});

test("recovery worker uses the same normalized snapshot predicate", async () => {
  const source = await read("../../../workers/content-jobs/xIdSlotBindRecovery.ts");
  assert.match(
    source,
    /lower\(trim\(ltrim\(reserved_x_id_snapshot, '@'\)\)\) = \?5/,
  );
  assert.match(
    source,
    /lower\(trim\(ltrim\(reserved_x_id_snapshot, '@'\)\)\) = \?2/,
  );
});
