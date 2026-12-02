import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  SPREADSHEET_JSON_BODY_MAX_BYTES,
  readSpreadsheetJsonBody,
} from "../src/routes/admin/spreadsheet/writeBody.ts";

const current = await readFile(new URL("../../../src/lib/admin/spreadsheet/routeHandler.ts", import.meta.url), "utf8");
const target = await readFile(new URL("../src/routes/admin/spreadsheet/writeBody.ts", import.meta.url), "utf8");
const marker = "export const SPREADSHEET_JSON_BODY_MAX_BYTES";
function request(body, headers = {}) {
  return new Request("https://example.test/api/admin/spreadsheet/data", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

test("U01b body reader matches CURRENT outside the explicit incomplete-body cleanup delta", () => {
  assert.ok(current.includes(marker));
  assert.ok(target.includes(marker));
  let expected = current.slice(current.indexOf(marker)).trimEnd();
  // The only deliberate divergence is the four stream-cleanup substitutions.
  const edits = [
    [
      "  let text = \"\";",
      "  let text = \"\";\n  let reachedEof = false;"
    ],
    [
      "      if (done) break;",
      "      if (done) {\n        reachedEof = true;\n        break;\n      }"
    ],
    [
      "        await reader.cancel().catch(() => undefined);\n        throw new Error(\"payload_too_large\");",
      "        throw new Error(\"payload_too_large\");"
    ],
    [
      "  } catch (error) {\n    if (error instanceof Error",
      "  } catch (error) {\n    // An incomplete body must be disposed of, but a stalled cancellation\n    // must not delay the original rejection or reader lock release.\n    // Completed bodies (including malformed JSON) need no cancellation.\n    if (!reachedEof) {\n      try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }\n    }\n    if (error instanceof Error"
    ]
  ];
  for (const [before, after] of edits) {
    assert.equal(expected.split(before).length, 2, "unique CURRENT source anchor");
    expected = expected.replace(before, after);
  }
  assert.equal(target.slice(target.indexOf(marker)).trimEnd(), expected);
});

test("accepts valid UTF-8 JSON with CURRENT supported charset", async () => {
  const data = { table: "events", title: "日本語" };
  assert.deepEqual(await readSpreadsheetJsonBody(request(JSON.stringify(data), {
    "content-type": "application/json; charset=UTF-8",
  })), data);
});

test("rejects bad media type and charset before accessing body", async () => {
  for (const contentType of ["text/plain", "application/json; charset=shift_jis", "application/json; q=1", "application/json; charset=UTF-8; x=1"]) {
    let accessed = false;
    const fake = {
      headers: new Headers({ "content-type": contentType }),
      body: { getReader() { accessed = true; throw new Error("must not read"); } },
    };
    await assert.rejects(() => readSpreadsheetJsonBody(fake), /invalid_json/);
    assert.equal(accessed, false);
  }
});

test("rejects Content-Length overflow and malformed length before body read", async () => {
  for (const length of [String(SPREADSHEET_JSON_BODY_MAX_BYTES + 1), "NaN", "-1", "1.5"]) {
    let accessed = false;
    const fake = {
      headers: new Headers({ "content-type": "application/json", "content-length": length }),
      body: { getReader() { accessed = true; throw new Error("must not read"); } },
    };
    await assert.rejects(() => readSpreadsheetJsonBody(fake),
      new RegExp(length === String(SPREADSHEET_JSON_BODY_MAX_BYTES + 1) ? "payload_too_large" : "invalid_json"));
    assert.equal(accessed, false);
  }
});

test("rejects streamed bytes exceeding the budget even with forged Content-Length", async () => {
  const huge = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(SPREADSHEET_JSON_BODY_MAX_BYTES + 1));
      controller.close();
    },
  });
  const fake = {
    headers: new Headers({ "content-type": "application/json", "content-length": "1" }),
    body: huge,
  };
  await assert.rejects(() => readSpreadsheetJsonBody(fake), /payload_too_large/);
});

test("normalizes empty, malformed JSON and invalid UTF-8 to invalid_json", async () => {
  for (const body of ["", '{"table":', new Uint8Array([0x22, 0xc3, 0x28, 0x22])]) {
    await assert.rejects(() => readSpreadsheetJsonBody(request(body)), /invalid_json/);
  }
});

test("U01b: incomplete body rejection does not wait for stream cancellation", async () => {
  for (const [chunks, expected] of [
    [[new Uint8Array(SPREADSHEET_JSON_BODY_MAX_BYTES + 1)], "payload_too_large"],
    [[new Uint8Array([0x22, 0xff, 0x22]), new Uint8Array(SPREADSHEET_JSON_BODY_MAX_BYTES + 1)], "invalid_json"],
    [["invalid non-byte chunk"], "invalid_json"],
  ]) {
    let cancelled = 0, reads = 0, finishCancel, timer;
    const cancellation = new Promise(resolve => { finishCancel = resolve; });
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(chunks[reads++]); },
      cancel() { cancelled++; return cancellation; },
    }, { highWaterMark: 0 });
    const fake = {
      headers: new Headers({ "content-type": "application/json", "content-length": "1" }),
      body: stream,
    };
    const result = assert.rejects(readSpreadsheetJsonBody(fake), { message: expected });
    try {
      await Promise.race([result, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("body rejection blocked on cancellation")), 1000);
      })]);
      assert.equal(cancelled, 1);
      assert.equal(stream.locked, false);
      assert.equal(reads, 1, "do not read another chunk after a decisive error");
    } finally {
      clearTimeout(timer);
      finishCancel();
      await result;
    }
  }
});

test("U01b: cleanup failure preserves the original error and EOF needs no cancellation", async () => {
  for (const error of ["payload_too_large", "invalid_json"]) {
    let cancels = 0, releases = 0;
    const fake = {
      headers: new Headers({ "content-type": "application/json" }),
      body: { getReader: () => ({
        read: async () => ({ done: false, value: error === "payload_too_large"
          ? new Uint8Array(SPREADSHEET_JSON_BODY_MAX_BYTES + 1) : new Uint8Array([0xff]) }),
        cancel() { cancels++; throw new Error("cleanup failed"); },
        releaseLock() { releases++; },
      }) },
    };
    await assert.rejects(readSpreadsheetJsonBody(fake), { message: error });
    assert.equal(cancels, 1);
    assert.equal(releases, 1);
  }
  for (const value of ["{}", "{broken", " "]) {
    let cancels = 0;
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(value)); controller.close(); },
      cancel() { cancels++; },
    });
    const fake = { headers: new Headers({ "content-type": "application/json" }), body: stream };
    if (value === "{}") assert.deepEqual(await readSpreadsheetJsonBody(fake), {});
    else await assert.rejects(readSpreadsheetJsonBody(fake), { message: "invalid_json" });
    assert.equal(cancels, 0);
    assert.equal(stream.locked, false);
  }
});
