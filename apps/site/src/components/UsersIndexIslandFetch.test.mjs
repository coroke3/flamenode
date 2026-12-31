import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("MIG-0504 U02: UsersIndexIsland enforces redirect:error, redirected guard, array check, and AbortController", () => {
  const src = readFileSync(new URL("./UsersIndexIsland.ts", import.meta.url), "utf8");
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /redirect:\s*"error"/);
  assert.match(src, /response\.redirected\s*\|\|\s*response\.type\s*===\s*"opaqueredirect"/);
  assert.match(src, /!Array\.isArray\(entries\)/);
  assert.match(src, /controller\.abort\(\)/);
});
