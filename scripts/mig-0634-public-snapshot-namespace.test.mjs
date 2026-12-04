import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(REPO_ROOT, "apps/api/test/publicSnapshotVisibilityRace.sec712.test.mjs");

test("MIG-0634 RH-031 mounted public snapshot namespace regressions run in root test:unit", () => {
  const env = { ...process.env, FLAMENODE_TSX_TEST_ENTRY: ENTRY };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ENTRY], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, [result.stdout, result.stderr].filter(Boolean).join("\n"));
});
