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
  const predicateStart = core.indexOf("function xIdSlotBindCandidateCondition(");
  const helperStart = core.indexOf("export function buildXIdSlotBindCandidateQuery(");
  const helperEnd = core.indexOf("export function groupXIdSlotBindChunks", helperStart);
  assert.ok(predicateStart >= 0 && helperStart > predicateStart && helperEnd > helperStart,
    "shared candidate query and its delegated predicate must exist");
  const predicate = core.slice(predicateStart, helperStart);
  const helper = core.slice(helperStart, helperEnd);

  // C2l/C2m share the predicate with the CURRENT bounded SELECT. Require the
  // query to actually apply that predicate; merely finding normalization
  // somewhere in the file would not prove that approval still uses it.
  assert.match(helper, /\.from\(slots\)\s*\.where\(xIdSlotBindCandidateCondition\(args\)\)/);
  assert.match(helper, /\.limit\(XID_SLOT_BIND_PAGE_SIZE\)/);
  assert.match(
    predicate,
    /lower\(trim\(ltrim\(\$\{slots\.reserved_x_id_snapshot\}, '@'\)\)\) = \$\{args\.submittedXUserId\}/,
  );
  assert.match(
    predicate,
    /const snapshotCondition = args\.allowNullSnapshot\s*\?\s*or\(\s*isNull\(slots\.reserved_x_id_snapshot\),\s*normalizedSnapshotCondition,\s*\)!\s*:\s*normalizedSnapshotCondition;/,
  );
  assert.match(
    predicate,
    /return and\(\s*eq\(slots\.reserved_by_user_id, args\.requestedAuthUserId\),\s*eq\(slots\.status, "reserved"\),\s*isNull\(slots\.x_user_id\),\s*snapshotCondition,\s*\)!;/,
  );
  for (const candidate of [section, predicate, helper]) {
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
