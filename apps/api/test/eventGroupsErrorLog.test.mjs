import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const eventGroupsSource = fs.readFileSync(
  path.resolve(here, "../src/routes/admin/eventGroups.ts"),
  "utf8",
);

test("MIG-0627 U13: eventGroups.ts console.error sites never log raw error objects or error.message", () => {
  const matches = [...eventGroupsSource.matchAll(/console\.error\(([^;]+)\)/g)];
  assert.ok(matches.length >= 4, "expected at least 4 console.error sites in eventGroups.ts");
  for (const match of matches) {
    const args = match[1];
    assert.doesNotMatch(
      args,
      /errorMessage|error\.message|errorCode|\berror\b/,
      `console.error must not emit raw error details: ${match[0]}`,
    );
  }
  assert.match(
    eventGroupsSource,
    /console\.error\("\[event-group\] membership add failed"\)/,
  );
});
