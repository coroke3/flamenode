import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const read = (relative) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

test("既存X名義へのnew_link承認は再申請を要求せず既存連携として処理する", () => {
  const admin = read("../actions/xid-admin.ts");
  const action = read("../actions/xid.ts");

  assert.doesNotMatch(
    admin,
    /既存連携として再申請してください/,
  );
  assert.match(
    admin,
    /再申請を要求せず既存連携として承認する/,
  );
  assert.match(
    admin,
    /同一X IDの重複pending申請を取り消す/,
  );
  assert.match(action, /resolveCanonicalXUserResolutions/);
  assert.match(
    action,
    /canonicalXUserId \|\| existingXUser \? "existing_link" : "new_link"/,
  );
  assert.match(action, /findEquivalentPendingRequestId/);
  assert.match(action, /X_ID_LINK_REQUEST_TYPES/);
});

test("X ID申請の承認・却下はmutation失敗をerror boundaryへ投げず返す", () => {
  const admin = read("../actions/xid-admin.ts");
  const table = read("../../components/admin/XLinkRequestTable.tsx");

  assert.match(admin, /function mutationError\(error: unknown\): XIdAdminResult/);
  assert.match(
    admin,
    /export async function approveXIdLinkRequest[\s\S]*try \{[\s\S]*\} catch \(error\) \{[\s\S]*return mutationError\(error\);/,
  );
  assert.match(
    admin,
    /export async function rejectXIdLinkRequest[\s\S]*try \{[\s\S]*\} catch \(error\) \{[\s\S]*return mutationError\(error\);/,
  );
  assert.match(
    table,
    /try \{[\s\S]*const r = await fn\(fd\);[\s\S]*\} catch \{[\s\S]*通信または処理中に問題が発生しました/,
  );
});

test("X IDの一般・運営ActionはCloudflare binding障害を結果化しnavigation例外だけ再送出する", () => {
  const action = read("../actions/xid.ts");
  const admin = read("../actions/xid-admin.ts");

  assert.match(action, /import \{ unstable_rethrow \} from "next\/navigation"/);
  assert.match(
    action,
    /async function getXIdWriteContext[\s\S]*try \{[\s\S]*await writeGuard[\s\S]*catch \(error\) \{[\s\S]*unstable_rethrow\(error\)[\s\S]*認証またはDBに接続できません/,
  );
  assert.match(admin, /import \{ unstable_rethrow \} from "next\/navigation"/);
  assert.match(
    admin,
    /async function getXIdLinkOperator[\s\S]*try \{[\s\S]*await writeGuard[\s\S]*await resolveXIdLinkRequestAuthorization[\s\S]*catch \(error\) \{[\s\S]*unstable_rethrow\(error\)[\s\S]*認証またはDBに接続できません/,
  );
  assert.match(
    admin,
    /export async function approveXIdLinkRequest[\s\S]*if \(!operator\.ok\) return \{ ok: false, message: operator\.message \}/,
  );
  assert.match(
    admin,
    /export async function rejectXIdLinkRequest[\s\S]*if \(!operator\.ok\) return \{ ok: false, message: operator\.message \}/,
  );
});

test("X ID申請は同条件pendingを再利用し、競合後に正本を照合する", () => {
  const action = read("../actions/xid.ts");
  const admin = read("../actions/xid-admin.ts");
  const settings = read("../../components/settings/XIdSettingsClient.tsx");

  assert.doesNotMatch(action, /const siblingPendings/);
  assert.match(action, /findEquivalentPendingRequestId/);
  assert.match(action, /reconcileRequestPersistence/);
  // The shared predicate now checks the entire before-image, not only ID/status.
  // Keep the host's per-decision expected-one and audit alignment assertions.
  const approval = admin.slice(
    admin.indexOf("async function approveXIdLinkRequestOnce("),
    admin.indexOf("export async function approveXIdLinkRequest("),
  );
  assert.match(
    approval,
    /\.set\(cancellation\.update\)\s*\.where\(pendingXIdRequestSnapshotCondition\(sibling\)\),\s*\);\s*expected\.push\(1\);\s*audits\.push\(cancellation\.audit\);/,
  );
  assert.match(
    approval,
    /const approvalPlan = planXIdLinkRequestApprovalDecision\(db, \{[\s\S]*?actorXUserId: operatorActorXUserId,[\s\S]*?\}\);\s*statements\.push\(approvalPlan\.statement\);\s*expected\.push\(approvalPlan\.expectedChanges\);\s*audits\.push\(approvalPlan\.audit\);/,
  );
  assert.match(
    approval,
    /const decisionFields = buildXIdentityDecisionFields\(\{\s*decidedByAuthUserId: operatorAuthUserId,\s*decisionReason: "X ID申請を承認",\s*decidedAt: now,\s*\}\);/,
  );
  assert.match(
    approval,
    /const approvalUpdate = \{\s*status: "approved" as const,\s*slot_bind_status: "pending" as const,\s*slot_bind_updated_at: now,\s*updated_at: now,\s*\.\.\.decisionFields,\s*\};\s*const approvalPlan = planXIdLinkRequestApprovalDecision\(db, \{\s*request,\s*actorUserId: operatorAuthUserId,\s*actorXUserId: operatorActorXUserId,\s*update: approvalUpdate,\s*\}\);/,
  );
  const reviewCore = read("../../../packages/server-core/src/xid/linkRequestReview.ts");
  const approvalPlanner = reviewCore.match(/export function planXIdLinkRequestApprovalDecision\([^]*?\n\}/)?.[0] ?? "";
  assert.match(approvalPlanner, /request\.status !== "pending"/);
  assert.match(approvalPlanner, /request\.request_type === "merge"/);
  assert.match(approvalPlanner, /pendingXIdRequestSnapshotCondition\(request\)/);
  assert.match(approvalPlanner, /buildXIdRequestApprovalAudit/);
  assert.match(approvalPlanner, /update\.decided_by_auth_user_id !== actorUserId/);
  assert.match(approvalPlanner, /update\.slot_bind_status !== "pending"/);
  assert.match(approvalPlanner, /update\.decided_at !== update\.updated_at/);
  assert.match(approvalPlanner, /update\.slot_bind_updated_at !== update\.updated_at/);
  const predicate = reviewCore.match(/export function pendingXIdRequestSnapshotCondition\([^]*?\n\}/)?.[0] ?? "";
  assert.match(predicate, /return and\(/);
  assert.match(predicate, /eq\(xIdentityRequests\.id, request\.id\)/);
  assert.match(predicate, /eq\(xIdentityRequests\.status, "pending"\)/);
  assert.match(predicate, /expectedRowCondition\(\{ expectedCurrent: request \}\)/);
  assert.match(action, /function revalidateXIdRequestPaths\(\)/);
  assert.match(action, /revalidateXIdRequestPaths\(\)/);
  assert.doesNotMatch(
    action,
    /export async function requestXIdLink[\s\S]*revalidateXIdentityPaths\(requestedXUserId\)/,
  );
  assert.match(
    action,
    /export async function requestXIdLink[\s\S]*申請を保存できませんでした。申請履歴を確認してから再試行してください。/,
  );
  assert.doesNotMatch(
    action,
    /export async function requestXIdLink[\s\S]*if \(!isConditionalInsertAssertionError\(error\)\) throw error/,
  );
  assert.match(
    settings,
    /export function XIdLinkForm[\s\S]*try \{[\s\S]*await requestXIdLink\(fd\)[\s\S]*\} catch/,
  );
  assert.match(
    settings,
    /export function XIdMergeForm[\s\S]*try \{[\s\S]*await requestXIdLink\(fd\)[\s\S]*\} catch/,
  );
});

test("CURRENT keeps the granting identity separate from the audit selection for both decisions", () => {
  const admin = read("../actions/xid-admin.ts");
  assert.match(admin, /actorXUserId: grantingX .*await resolveXIdLinkRequestAuthorization/);
  assert.match(admin, /actorXUserId: normalizeXId\(guard.activeXId/);
  assert.equal(admin.match(/planXIdReviewAuthorityAssertion\(db, operatorAuthUserId, operator.grantingX\)/g)?.length, 2);
  assert.equal(admin.match(/preMutationAssertions.push\(planXIdResolutionAssertion/g)?.length, 2);
  assert.match(admin, /await mutateWithAudit\(db, \{\s*preMutationAssertions,\s*mutationStatements: statements/);
});
