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

test("U01b body reader matches CURRENT outside explicit cleanup, bounded decimal comparison and V1 body limit", () => {
  assert.ok(current.includes(marker));
  assert.ok(target.includes(marker));
  let expected = current.slice(current.indexOf(marker)).trimEnd();
  // Explicit TARGET cleanup and equivalent bounded decimal comparison.
  const edits = [
    [
      "  if (BigInt(normalized) > BigInt(SPREADSHEET_JSON_BODY_MAX_BYTES)) {",
      "  // Compare the decimal spelling after stripping leading zeroes. The header\n  // can be far longer than the seven-digit bound; no arbitrary-precision\n  // integer allocation is needed to reject it.\n  const significant = normalized.replace(/^0+/, \"\");\n  const max = String(SPREADSHEET_JSON_BODY_MAX_BYTES);\n  if (significant.length > max.length ||\n      (significant.length === max.length && significant > max)) {"
    ],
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
,
    ["  let reachedEof = false;", "  let reachedEof = false;\n  let bodyRejected = false;"],
    ["  } catch (error) {\n    // An incomplete body", "  } catch (error) {\n    bodyRejected = true;\n    // An incomplete body"],
    ["function assertSpreadsheetContentLength(req: Request): void {",
      "function assertSpreadsheetContentLength(req: Request, maxBytes: number): void {"],
    ["const max = String(SPREADSHEET_JSON_BODY_MAX_BYTES);", "const max = String(maxBytes);"],
    ["export async function readSpreadsheetJsonBody<T>(req: Request): Promise<T> {",
      "export async function readSpreadsheetJsonBody<T>(\n  req: Request,\n  maxBytes = SPREADSHEET_JSON_BODY_MAX_BYTES,\n): Promise<T> {"],
    ["assertSpreadsheetContentLength(req);", "assertSpreadsheetContentLength(req, maxBytes);"],
    ["if (byteLength > SPREADSHEET_JSON_BODY_MAX_BYTES)", "if (byteLength > maxBytes)"],
    ["    reader.releaseLock();", "    // Cleanup must not replace an established body rejection. A completed\n    // successful read whose cleanup fails is still rejected as invalid JSON.\n    try { reader.releaseLock(); } catch { if (!bodyRejected) throw invalidJson(); }"]
  ];
  for (const [before, after] of edits) {
    assert.equal(expected.split(before).length, 2, "unique CURRENT source anchor");
    expected = expected.replace(before, after);
  }
  assert.equal(target.slice(target.indexOf(marker)).trimEnd(), expected);
});

test("V1 cap applies to both the declared and streamed UTF-8 bytes", async () => {
  const body = JSON.stringify({ value: "雪" });
  const bytes = new TextEncoder().encode(body).byteLength;
  assert.deepEqual(await readSpreadsheetJsonBody(request(body), bytes), { value: "雪" });
  await assert.rejects(() => readSpreadsheetJsonBody(request("{}", { "content-length": String(bytes + 1) }), bytes),
    /payload_too_large/);
  await assert.rejects(() => readSpreadsheetJsonBody(request(body, { "content-length": "2" }), bytes - 1),
    /payload_too_large/);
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

test("U01b: decimal Content-Length bound preserves leading zeroes and malformed precedence", async () => {
  const cap = SPREADSHEET_JSON_BODY_MAX_BYTES;
  const longZeros = "0".repeat(65536);
  for (const length of ["0", "000", String(cap - 1), String(cap), "000" + cap,
    longZeros, longZeros + cap, "  " + cap + "  "]) {
    assert.deepEqual(await readSpreadsheetJsonBody(request("{}", {
      "content-length": length,
    })), {}, "bounded decimal header");
  }
  for (const [length, expected] of [
    [String(cap + 1), "payload_too_large"],
    [longZeros + (cap + 1), "payload_too_large"],
    ["9".repeat(65536), "payload_too_large"],
    ["9".repeat(65536) + "x", "invalid_json"],
    ["+1", "invalid_json"], ["1e7", "invalid_json"],
    ["１２", "invalid_json"], ["", "invalid_json"], ["0 1", "invalid_json"],
  ]) {
    let accessed = false;
    const fake = {
      // The synthetic header port also exercises malformed non-ByteString
      // input, which the native Headers constructor rejects before parsing.
      headers: { get(name) { return name === "content-type" ? "application/json"
        : name === "content-length" ? length : null; } },
      body: { getReader() { accessed = true; throw new Error("must not read"); } },
    };
    await assert.rejects(() => readSpreadsheetJsonBody(fake), { message: expected });
    assert.equal(accessed, false, "invalid header never opens body");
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

test("U01b: split UTF-8 and BOM bytes preserve JSON and release the reader", async () => {
  const data = { title: "\u65e5\u672c\u8a9e\u{1f4a1}", note: "e\u0301\u0000" };
  const bytes = new TextEncoder().encode("\ufeff" + JSON.stringify(data));
  for (let split = 0; split <= bytes.length; split++) {
    let reads = 0, cancels = 0;
    const chunks = [bytes.subarray(0, split), new Uint8Array(0), bytes.subarray(split)];
    const stream = new ReadableStream({
      pull(controller) {
        if (reads === chunks.length) controller.close();
        else controller.enqueue(chunks[reads++]);
      },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    const fake = { headers: new Headers({ "content-type": "application/json; charset=utf-8" }), body: stream };
    assert.deepEqual(await readSpreadsheetJsonBody(fake), data, `split ${split}`);
    assert.equal(reads, chunks.length);
    assert.equal(cancels, 0);
    assert.equal(stream.locked, false);
  }
  // A partial code point detected only by the final decoder flush is EOF,
  // not an incomplete stream requiring cancellation.
  for (const tail of [[0xc2], [0xe3, 0x81], [0xf0, 0x9f, 0x92]]) {
    let reads = 0, cancels = 0;
    const chunks = [new Uint8Array([0x22]), new Uint8Array(tail)];
    const stream = new ReadableStream({
      pull(controller) {
        if (reads === chunks.length) controller.close();
        else controller.enqueue(chunks[reads++]);
      },
      cancel() { cancels++; },
    }, { highWaterMark: 0 });
    await assert.rejects(readSpreadsheetJsonBody({
      headers: new Headers({ "content-type": "application/json" }), body: stream,
    }), { message: "invalid_json" });
    assert.equal(reads, chunks.length);
    assert.equal(cancels, 0);
    assert.equal(stream.locked, false);
  }
});

test("U01b: streamed UTF-8 cap is inclusive even across a split code point", async () => {
  const cap = SPREADSHEET_JSON_BODY_MAX_BYTES;
  const suffix = "\u{1f4a1}";
  const overhead = new TextEncoder().encode(JSON.stringify({ title: suffix })).length;
  for (const size of [cap - 1, cap, cap + 1]) {
    const title = "a".repeat(size - overhead) + suffix;
    const bytes = new TextEncoder().encode(JSON.stringify({ title }));
    assert.equal(bytes.length, size);
    // The four-byte suffix ends two bytes before EOF (closing quote/brace).
    const split = size - 4;
    for (const length of [null, "1"]) {
      let reads = 0, cancels = 0;
      const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
      const stream = new ReadableStream({
        pull(controller) {
          if (reads === chunks.length) controller.close();
          else controller.enqueue(chunks[reads++]);
        },
        cancel() { cancels++; },
      }, { highWaterMark: 0 });
      const headers = new Headers({ "content-type": "application/json" });
      if (length !== null) headers.set("content-length", length);
      const fake = { headers, body: stream };
      if (size <= cap) {
        const result = await readSpreadsheetJsonBody(fake);
        assert.equal(result.title, title);
        assert.equal(cancels, 0);
      } else {
        await assert.rejects(readSpreadsheetJsonBody(fake), { message: "payload_too_large" });
        assert.equal(cancels, 1);
      }
      assert.equal(reads, chunks.length);
      assert.equal(stream.locked, false);
    }
  }
});

test("U01b: reader release failure cannot replace an established body rejection", async () => {
  const cap = SPREADSHEET_JSON_BODY_MAX_BYTES;
  const tooLarge = new Uint8Array(cap + 1);
  for (const [value, expected, incomplete] of [
    [tooLarge, "payload_too_large", true],
    [new Uint8Array([0xff]), "invalid_json", true],
    [new TextEncoder().encode("{broken"), "invalid_json", false],
    [new TextEncoder().encode(" {} "), "invalid_json", false],
  ]) {
    for (const cancelMode of ["throw","reject","resolve"]) {
      let releases = 0, cancels = 0;
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(value); if (!incomplete) controller.close(); },
        cancel() { cancels++; },
      }, { highWaterMark: 0 });
      const getReader = stream.getReader.bind(stream);
      const fake = {
        headers: new Headers({ "content-type": "application/json" }),
        body: { getReader() {
          const reader = getReader();
          return {
            read: () => reader.read(),
            cancel() {
              if (cancelMode === "throw") {
                // Release the underlying stream before the synthetic adapter exception.
                void reader.cancel().catch(() => undefined);
                throw new Error("synthetic cancel failure");
              }
              const result = reader.cancel();
              if (cancelMode === "reject") return result.then(() => { throw new Error("synthetic cancel rejection"); });
              return result;
            },
            releaseLock() {
              releases++;
              reader.releaseLock();
              throw new Error("synthetic release failure");
            },
          };
        } },
      };
      await assert.rejects(readSpreadsheetJsonBody(fake), { message: expected });
      assert.equal(releases, 1);
      assert.equal(cancels, incomplete ? 1 : 0);
      assert.equal(stream.locked, false);
    }
  }
});

test("U01b: interrupted stream after a partial JSON read preserves rejection and releases the lock", async () => {
  const encoder = new TextEncoder();
  const prefixes = [
    [new Uint8Array(0)],
    [encoder.encode('{"title":'), encoder.encode('"partial')],
    [encoder.encode('{"title":"'), new Uint8Array([0xe3, 0x81])],
  ];
  for (const chunks of prefixes) {
    for (const releaseFails of [false, true]) {
      let pulls = 0, reads = 0, cancels = 0, releases = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (pulls < chunks.length) controller.enqueue(chunks[pulls++]);
          else { pulls++; controller.error(new Error("fixture interrupted body")); }
        },
      }, { highWaterMark: 0 });
      const fake = {
        headers: new Headers({ "content-type": "application/json" }),
        body: { getReader() {
          const reader = stream.getReader();
          return {
            read() { reads++; return reader.read(); },
            cancel() { cancels++; return reader.cancel(); },
            releaseLock() {
              releases++;
              reader.releaseLock();
              if (releaseFails) throw new Error("fixture cleanup failure");
            },
          };
        } },
      };
      await assert.rejects(readSpreadsheetJsonBody(fake), { message: "invalid_json" });
      assert.equal(pulls, chunks.length + 1);
      assert.equal(reads, chunks.length + 1);
      assert.equal(cancels, 1);
      assert.equal(releases, 1);
      assert.equal(stream.locked, false);
    }
  }
});
