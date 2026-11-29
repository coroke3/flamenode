import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const read = (path) => readFileSync(join(root, path), "utf8");

test("approved X helper は x_user_account_links と approved だけを参照する", () => {
  const source = read("packages/server-core/src/auth/approvedX.ts");
  assert.match(source, /xUserAccountLinks/);
  assert.match(source, /approval_status,\s*"approved"/);
  assert.doesNotMatch(source, /approval_status,\s*"imported"/);
});

test("approved X membership stays below D1 bind limits for large link sets", () => {
  const source = read("packages/server-core/src/auth/approvedXPredicate.ts");
  assert.match(source, /APPROVED_X_IDS_IN_ARRAY_MAX = 80/);
  assert.match(source, /approvedXIdsWhere/);
  assert.match(source, /approvedXIdsNotWhere/);
  assert.match(source, /FROM json_each\(\$\{JSON\.stringify\(unique\)\}/);
  assert.match(source, /return sql`\$\{column\} IS NOT NULL AND \$\{column\} NOT IN/);
  assert.doesNotMatch(source, /EXISTS/);
});

test("event ownership は approved helper を使う", () => {
  const source = read("packages/server-core/src/event/eventOwnership.ts");
  assert.match(source, /getApprovedLinkedXUserIds/);
  assert.match(source, /countOwnerRoleLinksForXUser\(db, xUserId\)/);
  assert.match(source, /operableOwnerXSql\(afterTo\.x_user_id\)/);
  assert.doesNotMatch(source, /hasOwnerRoleLinkForXUser\(args\.db, afterTo\.x_user_id\)/);
  assert.doesNotMatch(source, /from\(xUserAccountLinks\)/);
  const helper = read("packages/server-core/src/auth/approvedX.ts");
  const bounded = helper.slice(helper.indexOf("export async function hasOwnerRoleLinkForXUser("));
  assert.match(bounded, /select\(\{ eligible: sql<number>`1` \}\)/);
  assert.match(bounded, /where\(approvedOwnerLinkConditions\(xUserId\)\)/);
  assert.match(bounded, /\.limit\(1\)/);
});

test("ownership.getApprovedXIds は approved helper へ委譲する", () => {
  const source = read("packages/server-core/src/auth/ownership.ts");
  assert.match(source, /getApprovedLinkedXUserIds/);
});

test("xid-admin は decision metadata と static rebuild を同一 batch に含める", () => {
  const source = read("src/lib/actions/xid-admin.ts");
  assert.match(source, /buildXIdentityDecisionFields/);
  assert.match(source, /buildStaticRebuildQueueBatch/);
  assert.match(source, /users_index/);
  assert.match(source, /staticRebuildWakeSource/);
});

test("deleteLinkedXId は依存関係 guard と SQL blocker を使う", () => {
  const source = read("src/lib/actions/xid.ts");
  assert.match(source, /assessXLinkDeletion/);
  assert.match(source, /xLinkDeletionAllowedSql/);
});
