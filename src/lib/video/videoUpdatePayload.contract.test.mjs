import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./videoSavePlan.ts", import.meta.url), "utf8");
const domainVideoIndex = readFileSync(
  new URL("../../../packages/domain/src/video/index.ts", import.meta.url),
  "utf8",
);

test("MIG-0651 SA-089: CURRENT video save plan re-exports the server-core payload builder", () => {
  assert.match(
    source,
    /import\s*\{\s*buildVideoUpdatePayload,\s*type VideoUpdatePayload\s*\}\s*from\s*"@flamenode\/server-core\/video\/updatePayload"/s,
  );
  assert.match(source, /export\s*\{\s*buildVideoUpdatePayload\s*\}/);
  assert.match(source, /export\s*type\s*\{\s*VideoUpdatePayload\s*\}/);
  assert.doesNotMatch(source, /export function buildVideoUpdatePayload\s*\(/);
  assert.match(domainVideoIndex, /export \* from "\.\/socialLinks\.ts"/);
});
