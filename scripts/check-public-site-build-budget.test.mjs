import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  categorizeFile,
  analyzeDistFiles,
  runPreflightCheck,
  MAX_ALLOWED_FILES,
  WARN_THRESHOLD_FILES,
  MAX_ASSET_BYTES,
} from "./check-public-site-build-budget.mjs";

function createMockDist(fileCount) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-dist-budget-"));
  fs.mkdirSync(path.join(tmpDir, "nested"));
  for (let i = 0; i < fileCount; i++) {
    const ext = i % 3 === 0 ? ".html" : i % 3 === 1 ? ".js" : ".css";
    // Half of the files sit in a subdirectory, as Astro page directories do.
    fs.writeFileSync(path.join(tmpDir, i % 2 ? "nested" : "", `asset-${i}${ext}`), "x");
  }
  return tmpDir;
}

test("categorizeFile categorizes known asset types and redirects", () => {
  assert.equal(categorizeFile("index.html"), "html");
  assert.equal(categorizeFile("app.js"), "js");
  assert.equal(categorizeFile("module.mjs"), "js");
  assert.equal(categorizeFile("style.css"), "css");
  assert.equal(categorizeFile("font.woff2"), "font");
  assert.equal(categorizeFile("banner.webp"), "image");
  assert.equal(categorizeFile("icon.ico"), "image");
  assert.equal(categorizeFile("path/to/_redirects"), "redirect");
  assert.equal(categorizeFile("data.unknown"), "other");
});

test("T01: real 19,999 / 20,000 / 20,001 file trees against the default Free limit", () => {
  const dir = createMockDist(MAX_ALLOWED_FILES + 1);
  try {
    const exceeded = analyzeDistFiles(dir);
    assert.equal(exceeded.totalFiles, 20_001);
    assert.equal(exceeded.status, "EXCEEDED");
    assert.equal(exceeded.margin, -1);
    assert.equal(exceeded.breakdown.html + exceeded.breakdown.js + exceeded.breakdown.css, 20_001);
    assert.throws(() => runPreflightCheck(dir), /\(20001\) exceed Cloudflare limit of 20000 files\/version by 1/);

    fs.rmSync(path.join(dir, "asset-20000.css"));
    const exact = analyzeDistFiles(dir);
    assert.equal(exact.totalFiles, 20_000);
    assert.equal(exact.margin, 0);
    // At the limit the upload still succeeds, but it is past the warning threshold.
    assert.equal(exact.status, "WARNING");
    assert.equal(runPreflightCheck(dir).status, "WARNING");

    fs.rmSync(path.join(dir, "nested", "asset-19999.js"));
    const below = analyzeDistFiles(dir);
    assert.equal(below.totalFiles, 19_999);
    assert.equal(below.status, "WARNING");
    assert.equal(below.margin, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T02: symlinked output files, directories and root fail closed", (t) => {
  const dir = createMockDist(2);
  const rootLink = dir + "-root-link";
  try {
    try {
      fs.symlinkSync(path.join(dir, "asset-0.html"), path.join(dir, "linked-file.html"), "file");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
        t.skip("symlinks are not permitted on this platform");
        return;
      }
      throw error;
    }
    assert.throws(() => analyzeDistFiles(dir), /Symbolic link in build output: linked-file\.html/);
    fs.rmSync(path.join(dir, "linked-file.html"));

    fs.symlinkSync(path.join(dir, "nested"), path.join(dir, "linked-dir"), "dir");
    assert.throws(() => analyzeDistFiles(dir), /Symbolic link in build output: linked-dir/);
    fs.rmSync(path.join(dir, "linked-dir"));

    fs.symlinkSync(path.join(dir, "missing.html"), path.join(dir, "dangling.html"), "file");
    assert.throws(() => analyzeDistFiles(dir), /Symbolic link in build output: dangling\.html/);
    fs.rmSync(path.join(dir, "dangling.html"));

    fs.symlinkSync(dir, rootLink, "dir");
    assert.throws(() => analyzeDistFiles(rootLink), /Build output directory is a symbolic link/);
    // Regular builds still count the exact number of deployable files.
    assert.equal(analyzeDistFiles(dir).totalFiles, 2);
  } finally {
    fs.rmSync(rootLink, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("warning starts at 18,000 files", () => {
  const dir = createMockDist(10);
  try {
    assert.equal(analyzeDistFiles(dir, { maxAllowed: 20, warnThreshold: 11 }).status, "OK");
    assert.equal(analyzeDistFiles(dir, { maxAllowed: 20, warnThreshold: 10 }).status, "WARNING");
    assert.equal(WARN_THRESHOLD_FILES, 18_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Real apps/site/dist output is within safe capacity budget", (t) => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const distDir = path.join(root, "apps/site/dist");
  if (!fs.existsSync(distDir)) {
    t.skip("apps/site/dist not built; CI runs `node scripts/check-public-site-build-budget.mjs` after the site build");
    return;
  }
  {
    const result = analyzeDistFiles(distDir);
    assert.equal(result.status, "OK");
    assert.ok(result.totalFiles < MAX_ALLOWED_FILES);
    assert.ok(result.margin > 19_000, `Expected ample margin in PoC dist, got: ${result.margin}`);
    console.log(`[Real Dist] Total: ${result.totalFiles}, Margin: ${result.margin}`);
  }
});


test("T03: individual asset 25 MiB boundary is checked before publication", () => {
  const dir = createMockDist(1);
  try {
    const asset = path.join(dir, "nested", "large.bin");
    fs.writeFileSync(asset, "");
    for (const size of [MAX_ASSET_BYTES - 1, MAX_ASSET_BYTES]) {
      fs.truncateSync(asset, size);
      const result = runPreflightCheck(dir);
      assert.equal(result.totalFiles, 2);
      assert.equal(result.largestAssetBytes, size);
      assert.equal(result.maxAssetBytes, 26_214_400);
    }
    fs.truncateSync(asset, MAX_ASSET_BYTES + 1);
    assert.throws(() => analyzeDistFiles(dir), /Static asset exceeds 26214400 bytes: nested\/large\.bin \(26214401 bytes\)/);
    assert.throws(() => runPreflightCheck(dir), /Static asset exceeds/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T04: empty or non-directory output is not quota evidence", () => {
  const dir = createMockDist(0);
  try {
    assert.throws(() => runPreflightCheck(dir), /Empty build output/);
    const file = path.join(dir, "file");
    fs.writeFileSync(file, "x");
    assert.throws(() => analyzeDistFiles(file), /not a directory/);
    assert.equal(analyzeDistFiles(dir).totalFiles, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T05: count budget overrides cannot relax the Free hard cap or disable warnings", () => {
  const dir = createMockDist(1);
  try {
    for (const maxAllowed of [0, -1, NaN, Infinity, 1.5, "20", MAX_ALLOWED_FILES + 1]) {
      assert.throws(() => analyzeDistFiles(dir, { maxAllowed }), /Invalid static asset count budget/);
    }
    for (const warnThreshold of [0, -1, NaN, Infinity, 1.5, "10", 21]) {
      assert.throws(() => analyzeDistFiles(dir, { maxAllowed: 20, warnThreshold }), /Invalid static asset count budget/);
    }
    assert.equal(analyzeDistFiles(dir, { maxAllowed: 1 }).status, "WARNING");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("T06: non-regular output entries are not silently skipped", (t) => {
  if (process.platform === "win32") return t.skip("POSIX FIFO fixture required");
  const dir = createMockDist(1);
  try {
    const fifo = path.join(dir, "nested", "pipe");
    const result = spawnSync("mkfifo", [fifo], { shell: false });
    if (result.error?.code === "ENOENT") return t.skip("mkfifo unavailable");
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.throws(() => analyzeDistFiles(dir), /Non-regular file in build output: nested\/pipe/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
