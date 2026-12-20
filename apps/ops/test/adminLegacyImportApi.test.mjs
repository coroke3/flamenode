import assert from "node:assert/strict";
import { test } from "node:test";
import {
  previewLegacyImport, applyLegacyImportStep, serializeLegacyFieldDecisions, legacyImportFileEnvelopeError,
} from "../.test-dist/apps/ops/src/api/adminLegacyImport.js";

const now = 1_800_000_000;
const file = new File(["id,title\n1,Example"], "legacy.csv", { type: "text/csv" });
const preview = {
  ok: true, mode: "preview", preview_token: "opaque-token",
  plan_hash: "opaque-plan-hash", expires_at: now + 3600,
  warnings: [], file_ranges: [{ fileName: "legacy.csv", sourceRows: 1,
    startRow: 1, endRow: 1, selectedRows: 1 }],
};
const credential = { token: preview.preview_token, planHash: preview.plan_hash,
  expiresAt: preview.expires_at };
const result = { ok: true, mode: "apply", continuation_required: true,
  plan_hash: credential.planHash, expires_at: now + 3600, result: { complete: false },
  progress: { stage: "events", index: 1, completed: 1, total: 2 } };
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
// CURRENT route: D1 step committed, then claimed.advance(progress) failed in R2.
const committedPending = {
  ok: false, committed: true, kind: "committed_progress_pending",
  retryable: true, requires_repreview: false, plan_hash: credential.planHash, attempt: 1,
  progress: { stage: "videos", index: 1, completed: 6, total: 7 },
  result: { complete: false, created: { videos: 1 } },
};

test("MIG-0737 U02: preview POST multipart matches CURRENT, excludes old token", async () => {
  const options = new FormData();
  options.set("overwrite_existing", "yes");
  options.set("mode", "apply");
  options.set("preview_token", "stale-token");
  options.set("plan_hash", "stale-hash");
  options.set("files", "forged");
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push([url, init]);
    return json(200, preview);
  };
  const out = await previewLegacyImport(fetchFn, options, [file], [
    { source_key: "legacy", action: "custom_question", question_label: "質問文Q" },
  ], undefined, now);
  assert.equal(out.status, "ok");
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url, "/api/admin/import/legacy");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers, undefined, "multipart boundary is set by browser");
  assert.equal(init.body.get("mode"), "preview");
  assert.equal(init.body.get("overwrite_existing"), "yes");
  assert.equal(init.body.get("preview_token"), null);
  assert.equal(init.body.get("plan_hash"), null);
  assert.equal(init.body.getAll("files").length, 1);
  assert.equal(init.body.get("files").name, "legacy.csv");
  assert.deepEqual(JSON.parse(init.body.get("video_custom_field_decisions")),
    [{ source_key: "legacy", action: "custom_question", question_label: "質問文Q" }]);
});

test("MIG-0737 U02: apply contains ONLY preview token + plan hash; no files/choices", async () => {
  let call = null;
  const fetchFn = async (path, init) => {
    call = [path, init];
    return json(200, result);
  };
  const out = await applyLegacyImportStep(fetchFn, credential, now);
  assert.equal(out.status, "ok");
  assert.deepEqual(out.data.progress, result.progress);
  assert.equal(call[0], "/api/admin/import/legacy");
  assert.equal(call[1].method, "POST");
  assert.equal(call[1].redirect, "error");
  assert.deepEqual([...call[1].body.entries()], [
    ["mode", "apply"], ["preview_token", "opaque-token"], ["plan_hash", "opaque-plan-hash"],
  ]);
});

test("MIG-0737 U02: no preview request on empty files/unsafe mapping question", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, preview); };
  assert.deepEqual(await previewLegacyImport(fn, new FormData(), [], [], undefined, now),
    { status: "unavailable" });
  assert.deepEqual(await previewLegacyImport(fn, new FormData(), [file],
    [{ source_key: "", action: "ignore" }], undefined, now), { status: "unavailable" });
  assert.deepEqual(await previewLegacyImport(fn, new FormData(), [file],
    [{ source_key: "legacy", action: "custom_question", question_label: "" }],
    undefined, now), { status: "unavailable" });
  assert.deepEqual(await previewLegacyImport(fn, new FormData(), [file],
    [{ source_key: "legacy", action: "custom_question", question_label: "X".repeat(121) }],
    undefined, now), { status: "unavailable" });
  assert.equal(calls, 0);
});

test("MIG-0737 U02: validate full multipart file envelope before constructing or dispatching preview", async () => {
  const MiB = 1024 * 1024;
  const exact = new File([new Uint8Array(2 * MiB)], "exact.csv");
  const second = new File([new Uint8Array(2 * MiB)], "second.csv");
  const excess = new File([new Uint8Array(2 * MiB + 1)], "excess.csv");
  const one = new File(["x"], "one.csv");
  const small = Array.from({length:20}, (_,i)=>new File(["id\n1"], "small"+i+".csv"));
  const fields = new FormData();
  fields.set("range_start_0","1"); fields.set("range_end_0","1");
  for (const [selected, message] of [
    [[], /ファイルを選択/],
    [[...small,one], /最大20件/],
    [[excess], /1ファイル2MB/],
    [[exact,second,one], /合計は4MB/],
    [[{name:"fake",size:NaN}], /ファイル情報/],
    [[{name:"fake",size:-1}], /ファイル情報/],
    [[{name:"fake",size:0.5}], /ファイル情報/],
  ]) {
    assert.match(legacyImportFileEnvelopeError(selected),message);
    let calls=0;
    assert.deepEqual(await previewLegacyImport(async()=>{calls++;throw Error("oversized upload");},
      fields,selected,[],undefined,now),{status:"unavailable"});
    assert.equal(calls,0);
  }
  for(const selected of [[exact],[exact,second],small]){
    assert.equal(legacyImportFileEnvelopeError(selected),null);
    let calls=0;
    const out=await previewLegacyImport(async(path,init)=>{
      calls++;assert.equal(path,"/api/admin/import/legacy");assert.equal(init.method,"POST");
      assert.deepEqual(init.body.getAll("files").map(f=>[f.name,f.size]),selected.map(f=>[f.name,f.size]));
      assert.equal(init.body.get("range_end_0"),"1");
      const {file_ranges,...withoutRanges}=preview;
      return json(200,withoutRanges);
    },fields,selected,[],undefined,now);
    assert.equal(out.status,"ok");assert.equal(calls,1);
  }
});

test("MIG-0737 U02: expired, missing and invalid credential cannot submit apply", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, result); };
  for (const c of [
    { ...credential, expiresAt: now },
    { ...credential, expiresAt: now - 1 },
    { ...credential, expiresAt: Number.NaN },
    { ...credential, token: "" },
    { ...credential, planHash: "" },
  ]) assert.deepEqual(await applyLegacyImportStep(fn, c, now), { status: "unavailable" });
  assert.equal(calls, 0);
});

test("MIG-0737 U02: malformed server preview or expired token is rejected", async () => {
  for (const wrong of [
    { ...preview, preview_token: "" },
    { ...preview, plan_hash: "" },
    { ...preview, expires_at: now },
    { ...preview, expires_at: "tomorrow" },
    { ...preview, ok: false },
    { ...preview, file_ranges: [{ fileName: "legacy.csv", sourceRows: -1,
      startRow: 1, endRow: 1, selectedRows: 1 }] },
  ]) assert.equal((await previewLegacyImport(async () => json(200, wrong),
    new FormData(), [file], [], undefined, now)).status, "unavailable");
});

test("MIG-0737 U02: only coherent preview receipts grant apply credentials", async () => {
  const invalid = [
    { mode: undefined }, { mode: "apply" },
    { continuation_required: true },
    { errors: ["private-error-canary"] }, { summary: { errors: 1 } },
    { summary: { errors: -1 } }, { summary: { errors: 0.5 } },
    { expires_at: Number.MAX_SAFE_INTEGER + 1 }, { expires_at: now + 0.5 },
    { expires_at: now }, { expires_at: now - 1 },
    { errors: [], summary: { errors: 1 }, continuation_required: false },
  ];
  const valid = [
    {},
    { errors: [], summary: { errors: 0, warnings: 1 }, warnings: ["notice"], continuation_required: false },
    { summary: { inputRows: 1 }, requires_field_mapping: true, video_custom_field_candidates: [{ source_key: "field", non_empty_rows: 1 }] },
    { expires_at: now + 1 },
  ];
  for (const [patch, accepted] of [...invalid.map(x => [x, false]), ...valid.map(x => [x, true])]) {
    const body = { ...preview, ...patch };
    let calls = 0;
    const out = await previewLegacyImport(async (_, init) => {
      calls++;
      assert.equal(init.body.get("mode"), "preview");
      return json(200, body);
    }, new FormData(), [file], [], undefined, now);
    assert.equal(calls, 1);
    if (accepted) {
      assert.equal(out.status, "ok", JSON.stringify(patch));
      assert.deepEqual(out.data, body);
    } else {
      assert.deepEqual(out, { status: "unavailable" }, JSON.stringify(patch));
    }
  }
});

test("MIG-0737 U02: non-2xx/auth failures never treated as successful preview or apply", async () => {
  const cases = [[401, "anonymous"], [403, "forbidden"], [404, "notFound"],
    [409, "unavailable"], [423, "unavailable"], [501, "unsupported"], [503, "unavailable"]];
  for (const [code, status] of cases) {
    const fn = async () => json(code, { ok: true, ...preview });
    assert.equal((await previewLegacyImport(fn, new FormData(), [file], [], undefined, now)).status, status);
    assert.equal((await applyLegacyImportStep(fn, credential, now)).status, status);
  }
});

test("MIG-0737 U02: abort blocks network and late success, without retry", async () => {
  const aborted = new AbortController(); aborted.abort();
  let calls = 0;
  const fn = async () => { calls++; return json(200, preview); };
  assert.deepEqual(await previewLegacyImport(fn, new FormData(), [file],
    [], aborted.signal, now), { status: "unavailable" });
  assert.deepEqual(await applyLegacyImportStep(fn, credential, now, aborted.signal),
    { status: "unavailable" });
  assert.equal(calls, 0);
  const controller = new AbortController();
  const late = async () => { calls++; controller.abort(); return json(200, result); };
  assert.equal((await applyLegacyImportStep(late, credential, now, controller.signal)).status, "unavailable");
  assert.equal(calls, 1);
});

test("MIG-0737 U02: apply fails closed on non-atomic response and never retries unknown commit", async () => {
  let calls = 0;
  const fn = async () => { calls++; throw new Error("connection lost after commit"); };
  assert.deepEqual(await applyLegacyImportStep(fn, credential, now), { status: "unavailable" });
  assert.equal(calls, 1);
  for (const body of [
    { ...result, ok: "true" }, { ...result, progress: { stage: "events", completed: "1", index: 1, total: 2 } },
    { ...result, continuation_required: "false" },
  ]) assert.deepEqual(await applyLegacyImportStep(async () => json(200, body), credential, now),
    { status: "unavailable" });
});

test("MIG-0737 U02: 409/503 preserves confirmed progress without reflecting private recovery data", async () => {
  for (const code of [409, 503]) {
    let requests = 0;
    const out = await applyLegacyImportStep(async () => {
      requests++;
      return json(code, { ...committedPending,
        message: "private-provider-canary", error: { sql: "private-provider-canary" },
        result: { ...committedPending.result, private: "private-provider-canary" },
      });
    }, credential, now);
    assert.deepEqual(out, { status: "committedProgressPending", progress: committedPending.progress });
    assert.equal(requests, 1, "progress recovery never retries the committed D1 step");
    assert.doesNotMatch(JSON.stringify(out), /private-provider-canary|opaque-plan-hash|opaque-token/);
  }
});

test("MIG-0737 U02: last committed D1 step still requires progress recovery", async () => {
  const progress = { stage: "complete", index: 0, completed: 7, total: 7 };
  const out = await applyLegacyImportStep(async () => json(503, {
    ...committedPending, progress, result: { complete: true },
  }), credential, now);
  assert.deepEqual(out, { status: "committedProgressPending", progress });
});

test("MIG-0737 U02: recovery markers never override HTTP/auth boundaries or turn preview into apply", async () => {
  for (const [code, status] of [[200, "unavailable"], [400, "unavailable"],
    [401, "anonymous"], [403, "forbidden"], [404, "notFound"], [423, "unavailable"],
    [500, "unavailable"], [501, "unsupported"]]) {
    assert.deepEqual(await applyLegacyImportStep(async () => json(code, committedPending), credential, now),
      { status });
  }
  for (const code of [409, 503]) {
    assert.deepEqual(await previewLegacyImport(async () => json(code, committedPending),
      new FormData(), [file], [], undefined, now), { status: "unavailable" });
  }
});

test("MIG-0737 U02: incomplete, mismatched or impossible recovery DTOs fail closed", async () => {
  const wrong = [
    { ok: true }, { committed: "true" }, { committed: false }, { committed: undefined },
    { kind: "unknown" }, { kind: undefined }, { retryable: "true" }, { retryable: false },
    { requires_repreview: true }, { requires_repreview: undefined },
    { plan_hash: "another-plan" }, { plan_hash: undefined },
    { attempt: 0 }, { attempt: 1.5 }, { attempt: Number.MAX_SAFE_INTEGER + 1 },
    { progress: undefined }, { result: undefined }, { result: { complete: "false" } },
    { result: { complete: true } },
    ...[
      { stage: "private-provider-canary" }, { index: -1 }, { index: "1" },
      { index: 7 }, { completed: 1.5 }, { completed: "6" }, { completed: 8 },
      { total: 0 }, { total: -1 }, { total: Number.MAX_SAFE_INTEGER + 1 },
      { stage: "complete", index: 0, completed: 6, total: 7 },
    ].map(progress => ({ progress: { ...committedPending.progress, ...progress } })),
    { progress: { stage: "complete", index: 1, completed: 7, total: 7 }, result: { complete: true } },
  ];
  for (const patch of wrong) {
    for (const code of [409, 503]) {
      assert.deepEqual(await applyLegacyImportStep(async () => json(code, {
        ...committedPending, ...patch,
      }), credential, now), { status: "unavailable" }, JSON.stringify({ code, patch }));
    }
  }
});

test("MIG-0737 U02: recovery body is byte-bounded before parsing, including chunked UTF-8", async () => {
  const encoder = new TextEncoder();
  const prefix = JSON.stringify(committedPending);
  const atLimit = prefix + " ".repeat(64 * 1024 - encoder.encode(prefix).byteLength);
  assert.deepEqual(await applyLegacyImportStep(async () => new Response(atLimit, { status: 409, headers: { "content-type": "application/json" } }),
    credential, now), { status: "committedProgressPending", progress: committedPending.progress });

  for (const [code, padding, headers] of [[409, " ".repeat(64 * 1024), {}],
    [503, "あ".repeat(24_000), { "content-length": "1" }]]) {
    let cancelled = false;
    const chunks = [encoder.encode(prefix), encoder.encode(padding)];
    const stream = new ReadableStream({
      pull(controller) {
        if (chunks.length) controller.enqueue(chunks.shift());
      },
      cancel() { cancelled = true; },
    });
    const out = await applyLegacyImportStep(async () => new Response(stream, { status: code, headers: { ...headers, "content-type": "application/json" } }),
      credential, now);
    assert.deepEqual(out, { status: "unavailable" });
    assert.equal(cancelled, true, "oversized body is cancelled without draining the response");
  }
});

test("MIG-0737 U02: malformed or cancelled recovery body cannot assert a commit", async () => {
  for (const body of ["{bad json", new Uint8Array([0xff]), null]) {
    assert.deepEqual(await applyLegacyImportStep(async () => new Response(body, { status: 503, headers: { "content-type": "application/json" } }),
      credential, now), { status: "unavailable" });
  }
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const pending = applyLegacyImportStep(async () => new Response(stream, { status: 409, headers: { "content-type": "application/json" } }),
    credential, now, controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual(await pending, { status: "unavailable" });
  assert.equal(cancelled, true);
});


test("MIG-0737 U02: 413/422 preview exposes only validated candidate metadata, never credentials", async () => {
  const candidates = [{ source_key: "追加列", non_empty_rows: 3 }];
  for (const code of [413, 422]) {
    const payload = {
      ok: false, mode: "preview", video_custom_field_candidates: [
        { ...candidates[0], private_provider_detail: "provider-canary" },
      ],
      preview_token: "private-token", plan_hash: "private-plan",
      message: "provider-canary", errors: ["provider-canary"],
    };
    const out = await previewLegacyImport(async () => json(code, payload),
      new FormData(), [file], [], undefined, now);
    assert.deepEqual(out, { status: "previewValidationFailed", httpStatus: code, candidates });
    assert.deepEqual(await applyLegacyImportStep(async () => json(code, payload), credential, now),
      { status: "unavailable" });
    assert.deepEqual(await previewLegacyImport(async () => json(code, {
      ...payload, video_custom_field_candidates: [],
    }), new FormData(), [file], [], undefined, now),
    { status: "previewValidationFailed", httpStatus: code, candidates: [] });
  }
});

test("MIG-0737 U02: malformed or forged validation response cannot be used as a preview", async () => {
  const candidate = { source_key: "field", non_empty_rows: 1 };
  const base = { ok: false, mode: "preview", video_custom_field_candidates: [candidate] };
  for (const payload of [
    { ...base, ok: true, preview_token: preview.preview_token, plan_hash: preview.plan_hash,
      expires_at: preview.expires_at },
    { ...base, mode: "apply" },
    { ...base, video_custom_field_candidates: undefined },
    { ...base, video_custom_field_candidates: [{ ...candidate, source_key: " field" }] },
    { ...base, video_custom_field_candidates: [{ ...candidate, source_key: "x".repeat(121) }] },
    { ...base, video_custom_field_candidates: [{ ...candidate, source_key: "field\u0000" }] },
    { ...base, video_custom_field_candidates: [{ ...candidate, non_empty_rows: 0 }] },
    { ...base, video_custom_field_candidates: [{ ...candidate, non_empty_rows: "1" }] },
    { ...base, video_custom_field_candidates: [{ ...candidate, non_empty_rows: Number.MAX_SAFE_INTEGER + 1 }] },
    { ...base, video_custom_field_candidates: [candidate, candidate] },
    { ...base, video_custom_field_candidates: Array.from({ length: 51 }, (_, i) =>
      ({ source_key: "field" + i, non_empty_rows: 1 })) },
  ]) {
    for (const code of [413, 422]) {
      const out = await previewLegacyImport(async () => json(code, payload),
        new FormData(), [file], [], undefined, now);
      assert.deepEqual(out, { status: "unavailable" });
    }
  }
  for (const code of [401, 403]) {
    assert.equal((await previewLegacyImport(async () => json(code, base),
      new FormData(), [file], [], undefined, now)).status,
      code === 401 ? "anonymous" : "forbidden");
  }
});

test("MIG-0737 U02: validation error bodies retain the 64 KiB stream bound and abort fence", async () => {
  const candidates = [{ source_key: "field", non_empty_rows: 1 }];
  const base = { ok: false, mode: "preview", video_custom_field_candidates: candidates };
  const encoder = new TextEncoder();
  const prefix = JSON.stringify(base);
  const atLimit = prefix + " ".repeat(64 * 1024 - encoder.encode(prefix).byteLength);
  assert.deepEqual(await previewLegacyImport(async () => new Response(atLimit, { status: 422, headers: { "content-type": "application/json" } }),
    new FormData(), [file], [], undefined, now),
    { status: "previewValidationFailed", httpStatus: 422, candidates });
  for (const code of [413, 422]) {
    let cancelled = false;
    const chunks = [encoder.encode(prefix), encoder.encode(" ".repeat(64 * 1024))];
    const stream = new ReadableStream({
      pull(controller) { if (chunks.length) controller.enqueue(chunks.shift()); },
      cancel() { cancelled = true; },
    });
    assert.deepEqual(await previewLegacyImport(async () => new Response(stream, {
      status: code, headers: { "content-length": "1", "content-type": "application/json" },
    }), new FormData(), [file], [], undefined, now), { status: "unavailable" });
    assert.equal(cancelled, true);
  }
  for (const body of ["{bad json", new Uint8Array([0xff])]) {
    assert.deepEqual(await previewLegacyImport(async () => new Response(body, { status: 422, headers: { "content-type": "application/json" } }),
      new FormData(), [file], [], undefined, now), { status: "unavailable" });
  }
  const controller = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  const pending = previewLegacyImport(async () => new Response(stream, { status: 422, headers: { "content-type": "application/json" } }),
    new FormData(), [file], [], controller.signal, now);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  assert.deepEqual(await pending, { status: "unavailable" });
  assert.equal(cancelled, true);
});

test("MIG-0737 U02: mapping decisions enforce CURRENT count, source keys, labels and UTF-8 envelope", async () => {
  const ignored = source_key => ({ source_key, action: "ignore" });
  const custom = (source_key, question_label) => ({ source_key, action: "custom_question", question_label });
  assert.equal(serializeLegacyFieldDecisions([]), "[]");
  const fifty = Array.from({ length: 50 }, (_, i) => ignored("field_" + i));
  assert.deepEqual(JSON.parse(serializeLegacyFieldDecisions(fifty)), fifty);
  const eighteen = Array.from({ length: 18 }, (_, i) => custom("field_" + i, "質問" + i));
  assert.deepEqual(JSON.parse(serializeLegacyFieldDecisions(eighteen)), eighteen);
  assert.deepEqual(JSON.parse(serializeLegacyFieldDecisions([custom("__proto__", "  質問😀  "), ignored("constructor")])),
    [custom("__proto__", "質問😀"), ignored("constructor")]);
  const dense = Array.from({ length: 50 }, (_, i) => ignored(i + "日".repeat(117)));
  const byteCount = values => Buffer.byteLength(JSON.stringify(values));
  // Build a valid 50-item envelope at the exact byte boundary using mixed ASCII and Japanese.
  const exact = fifty.map((_, i) => ignored(i + "_" + "a".repeat(110)));
  for (let i = 0; byteCount(exact) < 16384; i++) {
    const item = exact[i % exact.length];
    if (item.source_key.includes("a")) item.source_key = item.source_key.replace("a", "é");
    else if (item.source_key.includes("é") && byteCount(exact) < 16384) item.source_key = item.source_key.replace("é", "日");
    else throw Error("fixture exhausted");
  }
  assert.equal(byteCount(exact), 16384);
  assert.deepEqual(JSON.parse(serializeLegacyFieldDecisions(exact)), exact);
  const over = exact.map((d, i) => i === 0 ? { ...d, source_key: d.source_key + "x" } : d);
  assert.equal(byteCount(over), 16385);
  const invalid = [
    [...fifty, ignored("extra")], [...eighteen, custom("extra", "19")],
    [ignored("dup"), custom("dup", "different")],
    [custom("a", "same"), custom("b", " same ")],
    [ignored("")], [ignored(" x")], [ignored("x ")], [ignored("a\u0000b")],
    [ignored("a\u007fb")], [ignored("x".repeat(121))], [custom("a", "  ")],
    [custom("a", "日".repeat(121))], [custom("a", 5)], [{ source_key: "x", action: "guess" }],
    [{ ...ignored("a"), question_label: "not allowed" }], [{ ...custom("a", "q"), extra: true }],
    [null], Array(1), dense, over,
  ];
  let calls = 0;
  const fetchFn = async () => { calls++; return json(200, preview); };
  for (const values of invalid) {
    assert.equal(serializeLegacyFieldDecisions(values), null, JSON.stringify(values).slice(0, 100));
    assert.deepEqual(await previewLegacyImport(fetchFn, new FormData(), [file], values, undefined, now),
      { status: "unavailable" });
  }
  assert.equal(calls, 0, "invalid decisions must not reach RH-002");
  const good = await previewLegacyImport(async (_, init) => {
    calls++;
    assert.deepEqual(JSON.parse(init.body.get("video_custom_field_decisions")), [custom("a", "質問")]);
    return json(200, preview);
  }, new FormData(), [file], [custom("a", " 質問 ")], undefined, now);
  assert.equal(good.status, "ok");
  assert.equal(calls, 1);
});


test("MIG-0737 U02: terminal apply receipt is bound to the submitted plan and complete progress", async () => {
  const done = { ok: true, mode: "apply", plan_hash: credential.planHash,
    continuation_required: false, expires_at: now + 60,
    result: { complete: true, inserted: 3 },
    progress: { stage: "complete", index: 0, completed: 3, total: 3 } };
  const accepted = await applyLegacyImportStep(async (_, init) => {
    assert.equal(init.body.get("mode"), "apply");
    assert.equal(init.body.get("plan_hash"), credential.planHash);
    return json(200, done);
  }, credential, now);
  assert.deepEqual(accepted, { status: "ok", data: done });

  const invalid = [
    { plan_hash: undefined }, { plan_hash: "other-plan" }, { plan_hash: "" },
    { mode: undefined }, { mode: "preview" },
    { continuation_required: undefined }, { continuation_required: true },
    { kind: "committed_progress_pending" },
    { errors: ["private-error-canary"] }, { errors: [""] },
    { expires_at: undefined }, { expires_at: now }, { expires_at: now - 1 },
    { expires_at: Number.MAX_SAFE_INTEGER + 1 },
    { progress: undefined },
    { progress: { stage: "events", index: 0, completed: 0, total: 1 } },
    { progress: { stage: "complete", index: 1, completed: 3, total: 3 } },
    { progress: { stage: "complete", index: 0, completed: 2, total: 3 } },
    { result: undefined }, { result: null }, { result: [] },
    { result: { complete: false } }, { result: { complete: "true" } },
  ];
  for (const patch of invalid) {
    let requests = 0;
    const out = await applyLegacyImportStep(async (_, init) => {
      requests++;
      assert.equal(init.body.get("plan_hash"), credential.planHash);
      return json(200, { ...done, ...patch });
    }, credential, now);
    assert.deepEqual(out, { status: "unavailable" }, JSON.stringify(patch));
    assert.equal(requests, 1, "an invalid receipt must not trigger another POST");
  }

  const warning = { ...done, warnings: ["notice"], result: { ...done.result, imported: 3 } };
  assert.deepEqual(await applyLegacyImportStep(async () => json(200, warning), credential, now),
    { status: "ok", data: warning });
});


test("MIG-0737 U02: only a coherent matching apply receipt may renew continuation", async () => {
  const cases = [
    { plan_hash: undefined }, { plan_hash: "other-plan" },
    { mode: undefined }, { mode: "preview" },
    { kind: "committed_progress_pending" },
    { errors: ["private-error-canary"] }, { errors: [""] },
    { expires_at: undefined }, { expires_at: now }, { expires_at: now - 1 },
    { expires_at: Number.MAX_SAFE_INTEGER + 1 },
    { progress: undefined }, { progress: { stage: "unknown", index: 0, completed: 1, total: 2 } },
    { progress: { stage: "complete", index: 0, completed: 2, total: 2 } },
    { progress: { stage: "events", index: 2, completed: 1, total: 2 } },
    { progress: { stage: "events", index: 0, completed: 2, total: 2 } },
    { progress: { stage: "events", index: 0, completed: 0, total: 0 } },
    { result: undefined }, { result: null }, { result: [] },
    { result: { complete: true } }, { result: { complete: "false" } },
  ];
  for (const patch of cases) {
    let requests = 0;
    const out = await applyLegacyImportStep(async (_, init) => {
      requests++;
      assert.equal(init.body.get("plan_hash"), credential.planHash);
      return json(200, { ...result, ...patch });
    }, credential, now);
    assert.deepEqual(out, { status: "unavailable" }, JSON.stringify(patch));
    assert.equal(requests, 1, "invalid response must not trigger another POST");
  }
  for (const accepted of [result, { ...result, errors: [], warnings: ["notice"] }]) {
    const out = await applyLegacyImportStep(async () => json(200, accepted), credential, now);
    assert.equal(out.status, "ok");
    assert.deepEqual(out.data, accepted);
  }
});


test("MIG-0737 U02: error receipt UTF-8 splits and byte-limit cleanup remain fail closed", { timeout: 5000 }, async () => {
  const encoder = new TextEncoder();
  const marker = "😀";
  const markerBytes = encoder.encode(marker);
  const candidates = [{ source_key: "field_" + marker, non_empty_rows: 1 }];
  for (const code of [413, 422, 409, 503]) {
    const isPreview = code === 413 || code === 422;
    const body = isPreview
      ? { ok: false, mode: "preview", video_custom_field_candidates: candidates }
      : { ...committedPending, private_provider_detail: marker };
    const expected = isPreview
      ? { status: "previewValidationFailed", httpStatus: code, candidates }
      : { status: "committedProgressPending", progress: committedPending.progress };
    const bytes = encoder.encode(JSON.stringify(body));
    const at = bytes.findIndex((value, index) => value === markerBytes[0] &&
      markerBytes.every((part, offset) => bytes[index + offset] === part));
    assert.ok(at >= 0);
    const invoke = async (response) => {
      let calls = 0;
      const fetchFn = async (_, init) => {
        calls++;
        assert.equal(init.body.get("mode"), isPreview ? "preview" : "apply");
        return response;
      };
      const out = isPreview
        ? await previewLegacyImport(fetchFn, new FormData(), [file], [], undefined, now)
        : await applyLegacyImportStep(fetchFn, credential, now);
      assert.equal(calls, 1);
      assert.equal(response.body.locked, false);
      return out;
    };
    for (const split of [1, 2, 3]) {
      for (const delta of [-1, 0, 1]) {
        const padding = encoder.encode(" ".repeat(64 * 1024 + delta - bytes.length));
        const chunks = [bytes.slice(0, at + split), bytes.slice(at + split), padding];
        let cancelled = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (chunks.length) controller.enqueue(chunks.shift());
            else if (delta <= 0) controller.close();
          },
          cancel() {
            cancelled++;
            // A rejected or never-settling provider cancellation must not block denial.
            if (split === 2) return Promise.reject(new Error("cancel failed"));
            if (split === 3) return new Promise(() => {});
          },
        }, { highWaterMark: 0 });
        const response = new Response(stream, { status: code, headers: { "content-length": "1", "content-type": "application/json" } });
        assert.deepEqual(await invoke(response), delta <= 0 ? expected : { status: "unavailable" });
        assert.equal(cancelled, delta > 0 ? 1 : 0);
      }
    }
    // Fatal decoder must reject incomplete final code points, not parse a partial JSON prefix.
    for (const malformed of [[0xf0, 0x9f], [0xe3, 0x81], [0xed, 0xa0, 0x80]]) {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.enqueue(new Uint8Array(malformed));
          controller.close();
        },
      });
      assert.deepEqual(await invoke(new Response(stream, { status: code, headers: { "content-type": "application/json" } })), { status: "unavailable" });
    }
  }
});

test("MIG-0737 U02: ignored and late-aborted response bodies are discarded without changing outcomes", { timeout: 5000 }, async () => {
  const statuses = { 401: "anonymous", 403: "forbidden", 404: "notFound", 501: "unsupported" };
  for (const mode of ["preview", "apply"]) {
    const invoke = async (response, controller, lateAbort = false) => {
      let calls = 0;
      const fetchFn = async (_, init) => {
        calls++;
        assert.equal(init.body.get("mode"), mode);
        assert.equal(init.signal, controller.signal);
        if (lateAbort) controller.abort();
        return response;
      };
      const out = mode === "preview"
        ? await previewLegacyImport(fetchFn, new FormData(), [file], [], controller.signal, now)
        : await applyLegacyImportStep(fetchFn, credential, now, controller.signal);
      assert.equal(calls, 1);
      return out;
    };
    const ignored = [401, 403, 404, 501, 400, 423, 429, 500,
      ...(mode === "preview" ? [409, 503] : [413, 422])];
    for (const lateAbort of [false, true]) {
      for (const code of lateAbort ? [200, 403, mode === "preview" ? 422 : 409] : ignored) {
        for (const cleanup of ["resolve", "reject", "pending"]) {
          let pulls = 0, cancelled = 0;
          const stream = new ReadableStream({
            pull(c) { pulls++; c.close(); },
            cancel() {
              cancelled++;
              if (cleanup === "reject") return Promise.reject(new Error("cancel failed"));
              if (cleanup === "pending") return new Promise(() => {});
            },
          }, { highWaterMark: 0 });
          const response = new Response(stream, { status: code });
          const out = await invoke(response, new AbortController(), lateAbort);
          assert.deepEqual(out, { status: lateAbort ? "unavailable" : statuses[code] ?? "unavailable" });
          assert.equal(cancelled, 1);
          assert.equal(pulls, 0);
          assert.equal(response.body.locked, false);
        }
      }
    }
    for (const code of [204, 401]) {
      assert.deepEqual(await invoke(new Response(null, { status: code }), new AbortController()),
        { status: statuses[code] ?? "unavailable" });
    }
    const locked = new Response(new ReadableStream({}, { highWaterMark: 0 }), { status: 403 });
    const reader = locked.body.getReader();
    try {
      assert.deepEqual(await invoke(locked, new AbortController()), { status: "forbidden" });
      assert.equal(locked.body.locked, true);
    } finally { reader.releaseLock(); }
    const throwing = new Response(new ReadableStream({}, { highWaterMark: 0 }), { status: 403 });
    Object.defineProperty(throwing.body, "cancel", { value() { throw new Error("cleanup failed"); } });
    assert.deepEqual(await invoke(throwing, new AbortController()), { status: "forbidden" });
  }
});

test("MIG-0737 U02: redirected import receipts never disclose credentials or claim committed progress", async () => {
  for (const mode of ["preview", "apply"]) {
    const invoke = fetchFn => mode === "preview"
      ? previewLegacyImport(fetchFn, new FormData(), [file], [], undefined, now)
      : applyLegacyImportStep(fetchFn, credential, now);
    for (const receipt of [
      ...[200, 401, 403, 404, 409, 413, 422, 501, 503].map(status => ({ status, redirected: true })),
      ...[301, 302, 303, 304, 307, 308].map(status => ({ status })),
      { status: 0, type: "opaqueredirect" }, { status: 200, type: "opaqueredirect" },
      { status: 0, type: "error" },
      ...[0, 200, 401, 403, 404, 409, 413, 422, 501, 503].map(status => ({ status, type: "opaque" })),
    ]) {
      let calls = 0, reads = 0, cancels = 0;
      const out = await invoke(async (_, init) => {
        calls++;
        assert.equal(init.redirect, "error");
        assert.equal(init.body.get("mode"), mode);
        return { ...receipt, json: async () => { reads++; return mode === "preview" ? preview : result; },
          body: { getReader() { reads++; throw Error("redirect body decoded"); },
            cancel() { cancels++; return Promise.resolve(); } } };
      });
      assert.deepEqual(out, { status: "unavailable" });
      assert.equal(calls, 1);
      assert.equal(reads, 0);
      assert.equal(cancels, 1);
    }
    let calls = 0;
    assert.deepEqual(await invoke(async (_, init) => {
      calls++;
      assert.equal(init.redirect, "error");
      throw Error("redirect refused");
    }), { status: "unavailable" });
    assert.equal(calls, 1, "a refused redirect must not retry");
  }
});

test("MIG-0737 U02: only complete direct JSON may attest preview, validation or committed progress", async () => {
  const validation = { ok: false, mode: "preview", video_custom_field_candidates: [{ source_key: "field", non_empty_rows: 1 }] };
  for (const [mode, status, dto, expected] of [
    ["preview", 200, preview, { status: "ok", data: preview }],
    ["preview", 413, validation, { status: "previewValidationFailed", httpStatus: 413, candidates: validation.video_custom_field_candidates }],
    ["preview", 422, validation, { status: "previewValidationFailed", httpStatus: 422, candidates: validation.video_custom_field_candidates }],
    ["apply", 200, result, { status: "ok", data: result }],
    ["apply", 409, committedPending, { status: "committedProgressPending", progress: committedPending.progress }],
    ["apply", 503, committedPending, { status: "committedProgressPending", progress: committedPending.progress }],
  ]) {
    const invoke = fetchFn => mode === "preview"
      ? previewLegacyImport(fetchFn, new FormData(), [file], [], undefined, now)
      : applyLegacyImportStep(fetchFn, credential, now);
    for (const mime of ["application/json", "Application/JSON; charset=UTF-8", "application/json ; charset=utf-8"]) {
      assert.deepEqual(await invoke(async () => new Response(JSON.stringify(dto), { status, headers: { "content-type": mime } })), expected);
    }
    for (const metadata of [
      { headers: new Headers() },
      ...["text/plain", "text/html", "application/problem+json", "application/jsonp"].map(mime =>
        ({ headers: new Headers({ "content-type": mime }) })),
      ...["", "bytes 0-9/100", "bytes 0-9/10", "invalid"].map(range =>
        ({ headers: new Headers({ "content-type": "application/json", "content-range": range }) })),
      { ok: status !== 200 }, { type: "error" },
      { headers: { get() { throw Error("PRIVATE_HEADER"); } } },
    ]) {
      let calls = 0, reads = 0, cancels = 0;
      assert.deepEqual(await invoke(async (_url, init) => {
        calls++;
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.equal(init.body.get("mode"), mode);
        return { status, ok: status === 200, type: "basic", redirected: false,
          headers: new Headers({ "content-type": "application/json" }),
          body: { getReader() { reads++; throw Error("body must not be read"); },
            cancel() { cancels++; return Promise.resolve(); } }, ...metadata };
      }), { status: "unavailable" });
      assert.equal(calls, 1);
      assert.equal(reads, 0);
      assert.equal(cancels, 1);
    }
  }
  // Direct auth denial still controls the result without a JSON body.
  for (const mode of ["preview", "apply"]) {
    const invoke = fetchFn => mode === "preview"
      ? previewLegacyImport(fetchFn, new FormData(), [file], [], undefined, now)
      : applyLegacyImportStep(fetchFn, credential, now);
    for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [501, "unsupported"]]) {
      assert.deepEqual(await invoke(async () => new Response("not JSON", { status })), { status: expected });
    }
  }
});

test("MIG-0737 U02: response classification is fixed to submitted mode and first HTTP status", async () => {
  let reads = 0;
  const correct = await applyLegacyImportStep(async (_, init) => {
    init.body.set("mode", "preview");
    const response = json(409, committedPending);
    Object.defineProperty(response, "status", { get() { reads++; return reads === 1 ? 409 : 200; } });
    return response;
  }, credential, now);
  assert.deepEqual(correct, { status: "committedProgressPending", progress: committedPending.progress });
  assert.equal(reads, 1);
  const forged = await previewLegacyImport(async (_, init) => {
    init.body.set("mode", "apply");
    return json(409, committedPending);
  }, new FormData(), [file], [], undefined, now);
  assert.deepEqual(forged, { status: "unavailable" });
});

test("MIG-0737 U02: apply receipt identity stays bound to call-time token and plan", async () => {
  for (const status of [200, 409, 503]) {
    const body = status === 200 ? result : committedPending;
    for (const wrongPlan of [false, true]) {
      const mutable = { ...credential };
      let calls = 0;
      const out = await applyLegacyImportStep(async (_, init) => {
        calls++;
        assert.equal(init.body.get("preview_token"), credential.token);
        assert.equal(init.body.get("plan_hash"), credential.planHash);
        mutable.token = "different-token";
        mutable.planHash = "different-plan";
        return json(status, { ...body, plan_hash: wrongPlan ? mutable.planHash : credential.planHash });
      }, mutable, now);
      if (wrongPlan) assert.deepEqual(out, { status: "unavailable" });
      else if (status === 200) assert.equal(out.status, "ok");
      else assert.deepEqual(out, { status: "committedProgressPending", progress: committedPending.progress });
      assert.equal(calls, 1);
    }
  }
  let calls = 0;
  const broken = { ...credential, get planHash() { throw Error("PRIVATE_PLAN"); } };
  assert.deepEqual(await applyLegacyImportStep(async () => { calls++; return json(200, result); },
    broken, now), { status: "unavailable" });
  assert.equal(calls, 0);
});

test("MIG-0737 U02: abort during HTTP 200 receipt body releases the stream without waiting for EOF", { timeout: 5000 }, async () => {
  const encoder = new TextEncoder();
  for (const mode of ["preview", "apply"]) {
    for (const cleanup of ["resolve", "reject", "pending"]) {
      for (const partial of ["", '{"ok":true,']) {
        const controller = new AbortController();
        let ready, unblock, pulls = 0, cancelled = 0, calls = 0;
        const reading = new Promise(resolve => { ready = resolve; });
        const stream = new ReadableStream({
          pull(c) {
            pulls++;
            if (partial && pulls === 1) {
              c.enqueue(encoder.encode(partial));
              return;
            }
            ready();
            return new Promise(resolve => { unblock = resolve; });
          },
          cancel() {
            cancelled++;
            unblock?.();
            if (cleanup === "reject") return Promise.reject(new Error("cancel failed"));
            if (cleanup === "pending") return new Promise(() => {});
          },
        }, { highWaterMark: 0 });
        const response = new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
        const fetchFn = async (_, init) => {
          calls++;
          assert.equal(init.signal, controller.signal);
          assert.equal(init.body.get("mode"), mode);
          return response;
        };
        const pending = mode === "preview"
          ? previewLegacyImport(fetchFn, new FormData(), [file], [], controller.signal, now)
          : applyLegacyImportStep(fetchFn, credential, now, controller.signal);
        await reading;
        controller.abort();
        assert.deepEqual(await pending, { status: "unavailable" });
        assert.equal(calls, 1, "no retry on a potentially committed apply");
        assert.equal(cancelled, 1);
        assert.equal(response.body.locked, false);
      }
    }
    // Success has historically had no 64 KiB error-envelope limit.
    const body = { ...(mode === "preview" ? preview : result), warnings: ["日本語😀", "a".repeat(65536)] };
    const bytes = encoder.encode(JSON.stringify(body));
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 17) c.enqueue(bytes.slice(i, i + 17));
        c.close();
      },
    });
    const response = new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
    const signal = new AbortController().signal;
    const fetchFn = async () => response;
    const out = mode === "preview"
      ? await previewLegacyImport(fetchFn, new FormData(), [file], [], signal, now)
      : await applyLegacyImportStep(fetchFn, credential, now, signal);
    assert.deepEqual(out, { status: "ok", data: body });
    assert.equal(response.body.locked, false);
  }
});

test("MIG-0737 U02: every success receipt uses strict UTF-8 without imposing the error-body limit", { timeout: 5000 }, async () => {
  const encoder = new TextEncoder();
  const invalidSequences = [
    [0x80], [0xc0, 0xaf], [0xe3, 0x81], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80],
  ];
  const streamResponse = (bytes, chunkSize) => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize));
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
  for (const mode of ["preview", "apply"]) {
    for (const withSignal of [false, true]) {
      const signal = withSignal ? new AbortController().signal : undefined;
      const invoke = async response => {
        let calls = 0;
        const fetchFn = async (_, init) => {
          calls++;
          assert.equal(init.redirect, "error");
          assert.equal(init.signal, signal);
          assert.equal(init.body.get("mode"), mode);
          return response;
        };
        const out = mode === "preview"
          ? await previewLegacyImport(fetchFn, new FormData(), [file], [], signal, now)
          : await applyLegacyImportStep(fetchFn, credential, now, signal);
        assert.equal(calls, 1, "never replay a possibly committed request");
        assert.equal(response.body.locked, false);
        return out;
      };
      const body = mode === "preview"
        ? { ...preview, preview_token: "MALFORMED_UTF8_MARKER" }
        : { ...result, warnings: ["MALFORMED_UTF8_MARKER"] };
      const [prefix, suffix] = JSON.stringify(body).split("MALFORMED_UTF8_MARKER");
      for (const invalid of invalidSequences) {
        const bytes = Uint8Array.from([...encoder.encode(prefix), ...invalid, ...encoder.encode(suffix)]);
        for (const chunkSize of [1, 17, bytes.length]) {
          assert.deepEqual(await invoke(streamResponse(bytes, chunkSize)), { status: "unavailable" });
        }
      }
      // An actual encoded U+FFFD is a valid character, not malformed UTF-8.
      // Large success receipts still do not inherit the error-body byte cap.
      const valid = { ...(mode === "preview" ? preview : result),
        warnings: ["\uFFFD 日本語😀", "a".repeat(65536)] };
      const bytes = encoder.encode(JSON.stringify(valid));
      assert.deepEqual(await invoke(streamResponse(bytes, 17)), { status: "ok", data: valid });
    }
  }
});

test("MIG-0737 U02: preview retains only bounded CURRENT event and video examples", async () => {
  const events=Array.from({length:20},(_,i)=>({id:"event-"+i,title:"イベント "+i,visibility_status:"private"}));
  const videos=Array.from({length:50},(_,i)=>({id:"video-"+i,title:"作品 "+i,creator_display_name:"作者 "+i,visibility_status:"public"}));
  const samples={events,videos};
  const summary={inputFiles:1,inputRows:1,events:21,videos:51,customQuestions:1,customAnswers:2,errors:0};
  const body={...preview,summary,preview:samples};
  const cases=[
    [body,true],
    [{...body,preview:{events:[],videos:[]},summary:{events:0,videos:0}},true],
    [{...body,preview:{events:events.slice(0,1),videos:videos.slice(0,1)},summary:{events:1,videos:1}},true],
    [{...body,preview:undefined},true],
    [{...body,summary:undefined},true],
    [{...body,preview:{...samples,events:[...events,events[0]]}},false],
    [{...body,preview:{...samples,videos:[...videos,videos[0]]}},false],
    [{...body,preview:{...samples,events:events.slice(1)}},false],
    [{...body,preview:{...samples,videos:videos.slice(1)}},false],
    [{...body,summary:{...summary,events:19}},false],
    [{...body,summary:{...summary,videos:49}},false],
    [{...body,summary:{...summary,inputRows:-1}},false],
    [{...body,summary:{...summary,customAnswers:0.5}},false],
    [{...body,summary:{...summary,events:Number.MAX_SAFE_INTEGER+1}},false],
    [{...body,preview:{...samples,events:[{...events[0],visibility_status:"unknown"},...events.slice(1)]}},false],
    [{...body,preview:{...samples,videos:[{...videos[0],creator_display_name:null},...videos.slice(1)]}},false],
    [{...body,preview:{events}},false],
    [{...body,preview:[]},false],
  ];
  for(const [value,accepted] of cases){
    let calls=0;
    const out=await previewLegacyImport(async()=>{calls++;return json(200,value)},new FormData(),[file],[],undefined,now);
    assert.equal(calls,1);
    assert.equal(out.status,accepted?"ok":"unavailable",JSON.stringify({accepted,summary:value.summary}));
    if(accepted)assert.deepEqual(out.data,JSON.parse(JSON.stringify(value)));
    else assert.deepEqual(out,{status:"unavailable"});
  }
  const projected=await previewLegacyImport(async()=>json(200,{
    ...body,preview:{events:[{...events[0],private:"NO_EVENT_EXTRA"},...events.slice(1)],
      videos:[{...videos[0],private:"NO_VIDEO_EXTRA"},...videos.slice(1)],rawPlan:"NO_PLAN"},
  }),new FormData(),[file],[],undefined,now);
  assert.equal(projected.status,"ok");
  assert.deepEqual(projected.data.preview,samples);
});

test("MIG-0737 U02: preview credentials require coherent ordered multipart range receipts", async () => {
  const a=new File(["id\n1"],"a.csv"),b=new File(["id\n2"],"b.csv");
  const fields=new FormData();
  fields.append("range_start_0"," 2 ");
  fields.append("range_start_0","9"); // server reads the first value
  fields.set("range_end_0","4");
  fields.set("range_start_1","");
  const ra={fileName:"a.csv",sourceRows:10,startRow:2,endRow:4,selectedRows:3};
  const rb={fileName:"b.csv",sourceRows:2,startRow:1,endRow:2,selectedRows:2};
  const good={...preview,file_ranges:[ra,rb],summary:{inputFiles:2,sourceRows:12,inputRows:5}};
  const variants=[
    [good,true],
    [{...good,file_ranges:undefined},true],
    [{...good,summary:undefined},true],
    [{...good,file_ranges:[rb,ra]},false],
    [{...good,file_ranges:[ra]},false],
    [{...good,file_ranges:[ra,rb,rb]},false],
    [{...good,file_ranges:[{...ra,fileName:"other.csv"},rb]},false],
    [{...good,file_ranges:[{...ra,startRow:1,selectedRows:4},rb]},false],
    [{...good,file_ranges:[{...ra,endRow:5,selectedRows:4},rb]},false],
    [{...good,file_ranges:[{...ra,sourceRows:3},rb]},false],
    [{...good,file_ranges:[{...ra,selectedRows:2},rb]},false],
    [{...good,file_ranges:[ra,{...rb,endRow:1,selectedRows:1}]},false],
    [{...good,file_ranges:[ra,{...rb,sourceRows:0,endRow:1,selectedRows:1}]},false],
    [{...good,file_ranges:[{...ra,sourceRows:Number.MAX_SAFE_INTEGER},rb]},false],
    [{...good,summary:{...good.summary,inputFiles:1}},false],
    [{...good,summary:{...good.summary,sourceRows:11}},false],
    [{...good,summary:{...good.summary,inputRows:4}},false],
    [{...good,summary:{...good.summary,inputRows:0}},false],
    [{...good,file_ranges:undefined,summary:{inputFiles:2,sourceRows:2,inputRows:3}},false],
    [{...good,file_ranges:undefined,summary:{inputFiles:2,inputRows:251}},false],
    [{...good,file_ranges:[ra,{...rb,sourceRows:248,endRow:248,selectedRows:248}],summary:undefined},false],
  ];
  for(const [payload,accepted] of variants){
    let calls=0;
    const actual=await previewLegacyImport(async(_,init)=>{
      calls++;
      assert.deepEqual(init.body.getAll("files").map(f=>f.name),["a.csv","b.csv"]);
      assert.deepEqual(init.body.getAll("range_start_0"),[" 2 ","9"]);
      return json(200,payload);
    },fields,[a,b],[],undefined,now);
    assert.equal(actual.status,accepted?"ok":"unavailable");
    assert.equal(calls,1);
  }
  // Same-name files are legitimate by order; don't deduplicate server receipts.
  const duplicateFields=new FormData();
  duplicateFields.set("range_end_0","1");duplicateFields.set("range_start_1","2");
  const duplicate={...preview,file_ranges:[
    {fileName:"a.csv",sourceRows:2,startRow:1,endRow:1,selectedRows:1},
    {fileName:"a.csv",sourceRows:3,startRow:2,endRow:3,selectedRows:2},
  ],summary:{inputFiles:2,sourceRows:5,inputRows:3}};
  assert.equal((await previewLegacyImport(async()=>json(200,duplicate),duplicateFields,[a,a],[],undefined,now)).status,"ok");
  const mutableFields=new FormData();mutableFields.set("range_end_0","1");
  const mutableFiles=[a];
  const captured={...preview,file_ranges:[{...ra,startRow:1,endRow:1,selectedRows:1}]};
  const out=await previewLegacyImport(async(_,init)=>{
    mutableFields.set("range_end_0","2");mutableFiles[0]=b;
    assert.equal(init.body.get("range_end_0"),"1");
    assert.equal(init.body.get("files").name,"a.csv");
    return json(200,captured);
  },mutableFields,mutableFiles,[],undefined,now);
  assert.equal(out.status,"ok");
  for(const value of ["0","01","1e2","1.5","-1","9007199254740992"]){
    const invalid=new FormData();invalid.set("range_start_0",value);
    let calls=0;
    assert.deepEqual(await previewLegacyImport(async()=>{calls++;return json(200,preview)},invalid,[file],[],undefined,now),{status:"unavailable"});
    assert.equal(calls,0);
  }
  const reversed=new FormData();reversed.set("range_start_0","2");reversed.set("range_end_0","1");
  for(const [options,files] of [[reversed,[file]],[new FormData(),Array(21).fill(file)]]){
    let calls=0;
    assert.deepEqual(await previewLegacyImport(async()=>{calls++;return json(200,preview)},options,files,[],undefined,now),{status:"unavailable"});
    assert.equal(calls,0);
  }
});
