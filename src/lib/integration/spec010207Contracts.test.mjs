import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkCloudflareTemplate } from "../../../scripts/check-cloudflare-template.mjs";

const root = path.resolve(import.meta.dirname, "../../..");

function read(relative) {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

test("仕様01/02のD1 baselineはowner subjectとleaseのcanonical契約を持つ", () => {
  const baseline = read("migrations/0000_flame_node_baseline.sql");
  assert.match(baseline, /CREATE TABLE "event_staff"/);
  assert.match(baseline, /permission_preset.*CHECK.*'owner'/s);
  assert.match(baseline, /event_staff_subject_required.*user_id.*x_user_id/s);
  assert.match(baseline, /CREATE TABLE "worker_leases"/);
  assert.match(baseline, /"lease_expires_at" integer NOT NULL/);
  assert.doesNotMatch(baseline, /lease_until|lease_expires_at_ms/);
});

test("監査復元の競合検出とowner最後の一人保護は同じD1 mutationへ伝播する", () => {
  const restore = read("packages/server-core/src/audit/restore.ts");
  const adapters = read("packages/server-core/src/audit/adapters.ts");
  const expectedCondition = read("packages/server-core/src/audit/expectedRowCondition.ts");
  assert.match(restore, /computeChangedKeys\(after, current\)/);
  assert.match(restore, /conflicts\.length\s*>\s*0\s*&&\s*!forceOverwrite|conflicts\.length && !forceOverwrite/);
  assert.match(restore, /expectedCurrent: current/);
  assert.match(adapters, /export function expectedRowCondition|RESTORE_ADAPTERS/);
  assert.match(expectedCondition, /Object\.entries\(expected\)/);
  assert.match(expectedCondition, /sql\.join\(predicates, sql` AND `\)/);
  // The last-owner invariant is a live mutation predicate, independent of
  // the historical before-image CAS (which force overwrite may bypass).
  const staffAdapterStart = adapters.indexOf("const eventStaffAdapter:");
  const staffAdapterEnd = adapters.indexOf("const videoMembersSetAdapter:", staffAdapterStart);
  assert.ok(staffAdapterStart >= 0 && staffAdapterEnd > staffAdapterStart);
  const staffAdapter = adapters.slice(staffAdapterStart, staffAdapterEnd);
  assert.match(staffAdapter, /\(\$\{currentIsOwner \? 0 : 1\}\s*=\s*1\s+AND\s+event_staff\.permission_preset\s*<>\s*'owner'\)/);
  assert.match(staffAdapter, /OR\s+\$\{nextPreset\}\s*=\s*'owner'/);
  assert.match(staffAdapter, /OR\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+event_staff\s+WHERE\s+event_id\s*=\s*\$\{eventId\}\s+AND\s+permission_preset\s*=\s*'owner'\s+LIMIT\s+1\s+OFFSET\s+1\s*\)/);
  for (const [method, preset] of [
    ["delete", "null"],
    ["update", "nextPreset"],
  ]) {
    const mutationStart = staffAdapter.indexOf("query: db." + method + "(eventStaff)");
    assert.ok(mutationStart >= 0);
    const mutationEnd = staffAdapter.indexOf("};", mutationStart);
    assert.ok(mutationEnd > mutationStart);
    const mutation = staffAdapter.slice(mutationStart, mutationEnd);
    assert.match(mutation, /expectedChanges:\s*1\s*,/);
    assert.match(mutation, /where\(and\(\s*eq\(eventStaff\.id, id\),\s*eq\(eventStaff\.event_id, eventId\),/);
    assert.match(mutation, new RegExp("ownerMutationGuard\\(" + preset + "\\),\\s*expectedRowCondition\\(options\\),"));
  }
  assert.match(read("packages/server-core/src/audit/mutate.ts"), /changes\(\)/);
  assert.match(restore, /getRestoreRegistration|persistFailedRestoreRun/);
});

test("旧形式インポートは専用管理境界から新正本へ変換する", () => {
  const surfaces = [
    "app/(admin)/admin/" + "import/page.tsx",
    "app/api/admin/" + "import/" + "legacy/route.ts",
    "src/lib/" + "import/" + "legacy",
  ];
  for (const relativePath of surfaces) {
    assert.equal(fs.existsSync(path.join(root, relativePath)), true);
  }

  const canonicalPlan = read("docs/database/canonical-migration-plan.md");
  const checker = read("scripts/check-db-legacy.mjs");
  assert.match(canonicalPlan, /入力アダプター/);
  assert.match(read(surfaces[1]), /canonical|plan/i);
  for (const flag of [
    "ENABLE_LEGACY_IMPORT_" + "TOOL",
    "LEGACY_IMPORT_PREVIEW_" + "SECRET",
  ]) {
    assert.match(checker, new RegExp(flag));
  }
});

test("Workerは3本のcanonical bindingだけを公開し、副作用endpointは共通認証を使う", () => {
  const auth = read("workers/shared/workerAdminAuth.ts");
  const workerDirectories = fs
    .readdirSync(path.join(root, "workers"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(path.join(root, "workers", entry.name, "wrangler.toml")),
    )
    .map((entry) => entry.name)
    .sort();

  assert.deepEqual(
    workerDirectories,
    ["content-jobs", "fast-jobs", "sync-jobs"],
  );
  assert.deepEqual(checkCloudflareTemplate({ root }), []);
  for (const worker of ["fast-jobs", "content-jobs", "sync-jobs"]) {
    const toml = read(`workers/${worker}/wrangler.toml`);
    assert.match(toml, /binding\s*=\s*"DB"/);
    assert.match(toml, /binding\s*=\s*"KV"/);
  }
  assert.match(read("workers/content-jobs/wrangler.toml"), /binding\s*=\s*"R2"/);
  assert.match(auth, /request\.method !== "POST"/);
  assert.match(auth, /WORKER_ADMIN_TOKEN/);
  assert.match(auth, /MAX_WORKER_ADMIN_BODY_BYTES = 0/);
  assert.match(auth, /constantTimeEqual/);
});
