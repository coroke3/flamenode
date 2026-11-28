import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("./[...key]/route.ts", import.meta.url), "utf8");

test("public media never returns cached bytes before binding and D1 authorization", () => {
  assert.match(source, /isValidPublicMediaKey\(rawKey\)/);
  assert.doesNotMatch(source, /getCachedPublicMediaResponse/);
  assert.match(source, /getEnv\(\)/);
  assert.match(source, /servePublicMedia\(env, rawKey, request\)/);
});

test("RH-023: Next invalid-key 404 does not cache denial after publication", () => {
  assert.match(source, /if \(!isValidPublicMediaKey\(rawKey\)\)\s*\{[\s\S]*?status: 404,[\s\S]*?"Cache-Control": "no-store"/);
  assert.match(source, /"X-Content-Type-Options": "nosniff"/);
});

test("RH-025: Next slot icon outer failure has fixed safe diagnostics and outage response", async () => {
  const slotSource = await readFile(new URL("./slot-submission-icon/[slotId]/route.ts", import.meta.url), "utf8");
  assert.match(slotSource, /return await serveSlotSubmissionIconRow\(env, probe\.row, null, request\)/);
  assert.match(slotSource, /return await serveSlotSubmissionIconRow\(env, probe\.row, viewer, request\)/);
  assert.match(slotSource, /\} catch \{\s*\/\/[^\n]*\n\s*try \{ console\.error\("\[slot-submission-icon\] media read failed"\); \} catch \{\}\s*return new Response\("Media temporarily unavailable", \{\s*status: 503,\s*headers: UNAVAILABLE_HEADERS,\s*\}\);/);
  assert.doesNotMatch(slotSource, /console\.error\("\[slot-submission-icon\] media read failed",/);
  assert.match(slotSource, /const UNAVAILABLE_HEADERS = \{\s*"Cache-Control": "no-store",\s*"Retry-After": "30",/);
});

test("RH-023: Next public media delegate rejection stays within the fixed outage boundary", () => {
  assert.match(source, /try \{\s*return await servePublicMedia\(env, rawKey, request\);\s*\} catch \{\s*\/\/[^\n]*\n\s*try \{ console\.error\("\[public-media\] media read failed"\); \} catch \{\}\s*return new Response\("Storage temporarily unavailable", \{\s*status: 503,\s*headers: UNAVAILABLE_HEADERS,\s*\}\);/);
  assert.doesNotMatch(source, /console\.error\("\[public-media\] media read failed",/);
  assert.match(source, /const UNAVAILABLE_HEADERS = \{\s*"Cache-Control": "no-store",\s*"Retry-After": "30",/);
});


test("RH-023/RH-025: typed binding-outage diagnostics cannot replace the fixed 503 response", async () => {
  const slotSource = await readFile(new URL("./slot-submission-icon/[slotId]/route.ts", import.meta.url), "utf8");
  for (const [route, marker, body] of [
    [source, "public-media", "Storage temporarily unavailable"],
    [slotSource, "slot-submission-icon", "Media access check unavailable"],
  ]) {
    const start = route.indexOf("if (!(error instanceof CloudflareBindingsUnavailableError)) throw error;");
    const response = route.indexOf('return new Response("' + body + '"', start);
    assert.ok(start >= 0 && response > start, marker);
    const boundary = route.slice(start, response);
    assert.match(boundary, /try\s*\{\s*console\.error\("[^"]+ runtime bindings unavailable",\s*\{\s*missing: error\.missing,\s*\}\);\s*\}\s*catch\s*\{/);
    assert.ok(boundary.includes("[" + marker + "] runtime bindings unavailable"));
    assert.match(route.slice(response), /^return new Response\("[^"]+",\s*\{\s*status: 503,\s*headers: UNAVAILABLE_HEADERS,/);
    assert.match(route, /const UNAVAILABLE_HEADERS = \{\s*"Cache-Control": "no-store",\s*"Retry-After": "30",/);
  }
});
