import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { rulesSourceFromEnv } from "./rulesLoader.ts";

test("rulesSourceFromEnv reads valid regular JSON file within size limit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rules-loader-test-"));
  const file = path.join(dir, "rules.json");
  const payload = { version_label: "v9.9", body_markdown: "# Rules\nHello" };
  fs.writeFileSync(file, JSON.stringify(payload), "utf-8");
  try {
    const data = await rulesSourceFromEnv({ FLAMENODE_RULES_SNAPSHOT_FILE: file }).read();
    assert.deepEqual(data, payload);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rulesSourceFromEnv rejects files exceeding 2 MiB and directories", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rules-loader-cap-"));
  const bigFile = path.join(dir, "oversized.json");
  fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 16, 0x20));
  try {
    await assert.rejects(
      () => rulesSourceFromEnv({ FLAMENODE_RULES_SNAPSHOT_FILE: bigFile }).read(),
      /exceeds size limit/,
    );
    await assert.rejects(
      () => rulesSourceFromEnv({ FLAMENODE_RULES_SNAPSHOT_FILE: dir }).read(),
      /exceeds size limit|not a regular file/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
