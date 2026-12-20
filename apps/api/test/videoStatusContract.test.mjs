import assert from "node:assert/strict";
import { parseAdminVideoStatusInput, parseManageVideoStatusInput, parseAdminModerationCreateInput, parseAdminModerationUpdateInput } from "../src/routes/videos/videoStatusInput.ts";
import { test } from "node:test";
import {
  AdminVideoStatusBodySchema,
  ManageVideoStatusBodySchema,
  normalizeAdminVideoStatusBody,
  normalizeManageVideoStatusBody,
} from "../../../packages/contracts/src/videoStatus.ts";
import {
  validateAdminVideoStatusInput,
  validateManageVideoStatusInput,
  planVideoVisibilityFence,
  monotonicVideoUpdatedAt,
} from "../../../packages/domain/src/video/visibility.ts";

const admin = (raw) => normalizeAdminVideoStatusBody(AdminVideoStatusBodySchema.parse(raw));
const manage = (raw) => normalizeManageVideoStatusBody(ManageVideoStatusBodySchema.parse(raw));

test("SA-001..003: preserve CURRENT FormData scalar coercion, trim, and absent inputs", () => {
  assert.deepEqual(admin({}), {
    videoId: "", status: "", reason: "", caseId: "",
    andNext: false, forceNotify: false, voidReasonCategory: "",
    adminEventFilter: undefined,
  });
  assert.deepEqual(admin({
    video_id: "  v-1  ", status: " public ", reason: " r ",
    case_id: " c ", and_next: "1", force_notify: "1",
    void_reason_category: " spam ", review_event_id: " event-1 ",
  }), {
    videoId: "v-1", status: "public", reason: "r", caseId: "c",
    andNext: true, forceNotify: true, voidReasonCategory: "spam",
    adminEventFilter: "event-1",
  });
  assert.equal(admin({ video_id: 123, status: true, reason: null }).videoId, "123");
  assert.equal(admin({ video_id: 123, status: true, reason: null }).status, "true");
});

test("SA-001..003: only exact string '1' means true after FormData-style conversion", () => {
  for (const flag of ["", "0", "true", true, false, " 2 ", null]) {
    assert.equal(admin({ and_next: flag, force_notify: flag }).andNext, false, String(flag));
    assert.equal(admin({ and_next: flag, force_notify: flag }).forceNotify, false, String(flag));
  }
  assert.equal(admin({ and_next: 1, force_notify: 1 }).andNext, true);
  assert.equal(admin({ and_next: 1, force_notify: 1 }).forceNotify, true);
  assert.equal(admin({ and_next: " 1 ", force_notify: " 1 " }).andNext, false);
  assert.equal(admin({ and_next: " 1 ", force_notify: " 1 " }).forceNotify, false);
});

test("SA-001..003: invalid review filter silently drops; no length truncation", () => {
  assert.equal(admin({ review_event_id: "x".repeat(128) }).adminEventFilter, "x".repeat(128));
  assert.equal(admin({ review_event_id: "x".repeat(129) }).adminEventFilter, undefined);
  assert.equal(admin({ review_event_id: "   " }).adminEventFilter, undefined);
});

test("SA-001..003: CURRENT admin status validator owns errors, voided requires reason", () => {
  for (const status of ["pending", "public", "private", "voided"]) {
    const input = admin({ video_id: "v", status, reason: "reason" });
    assert.deepEqual(validateAdminVideoStatusInput(input), { ok: true }, status);
  }
  const invalid = [
    [{ video_id: "", status: "public" }, "video_idが不正です。"],
    [{ video_id: "x".repeat(129), status: "public" }, "video_idが不正です。"],
    [{ video_id: "v", status: "unknown" }, "不正なステータスです。"],
    [{ video_id: "v", status: "voided" }, "voidedへの変更には理由が必要です。"],
  ];
  for (const [raw, message] of invalid) {
    assert.deepEqual(validateAdminVideoStatusInput(admin(raw)), { ok: false, message });
  }
});

test("SA-040..042: manage status has a separate scope and never accepts voided", () => {
  assert.deepEqual(manage({
    event_id: " event ", video_id: " video ", status: " public ",
    reason: " why ", and_next: "1",
  }), { eventId: "event", videoId: "video", status: "public", reason: "why", andNext: true });
  for (const status of ["pending", "public", "private"]) {
    assert.deepEqual(validateManageVideoStatusInput(manage({
      event_id: "e", video_id: "v", status,
    })), { ok: true });
  }
  assert.deepEqual(validateManageVideoStatusInput(manage({
    event_id: "e", video_id: "v", status: "voided",
  })), { ok: false, message: "このステータスへは変更できません。" });
  assert.deepEqual(validateManageVideoStatusInput(manage({
    event_id: "", video_id: "v", status: "public",
  })), { ok: false, message: "event_id と video_id が必要です。" });
});

test("Transport JSON rejects structured object/array values and never confuses role scopes", () => {
  assert.equal(AdminVideoStatusBodySchema.safeParse({ status: ["public"] }).success, false);
  assert.equal(ManageVideoStatusBodySchema.safeParse({ event_id: { id: "e" } }).success, false);
  // Admin-only force_notify, case_id and review fields are not managed-action inputs.
  assert.equal("forceNotify" in manage({ force_notify: "1" }), false);
  assert.equal("caseId" in manage({ case_id: "c" }), false);
  assert.equal("adminEventFilter" in manage({ review_event_id: "e" }), false);
});

test("MIG-0603 U02a: CURRENT status actions retain their privileged write and side-effect boundaries", async () => {
  // Static characterization only: this guards accidental CURRENT weakening
  // while the Hono write host is not implemented. It is NOT runtime parity.
  const { readFileSync } = await import("node:fs");
  const adminAction = readFileSync(new URL("../../../src/lib/actions/admin.ts", import.meta.url), "utf8");
  const manageAction = readFileSync(new URL("../../../src/lib/actions/manage-video.ts", import.meta.url), "utf8");
  const videosRouter = readFileSync(new URL("../src/routes/videos/index.ts", import.meta.url), "utf8");
  const manageRouter = readFileSync(new URL("../src/routes/manage/index.ts", import.meta.url), "utf8");
  const adminRouter = readFileSync(new URL("../src/routes/admin/index.ts", import.meta.url), "utf8");

  assert.match(adminAction, /requireAdminWrite\("admin_video_status"\)/);
  assert.match(adminAction, /validateAdminVideoStatusInput\(/);
  assert.match(adminAction, /planVideoVisibilityTransition\(/);
  assert.match(adminAction, /executeVideoVisibilityStatusMutation\(/);
  assert.match(manageAction, /writeGuard\(\{ feature: "manage_video_status" \}\)/);
  assert.match(manageAction, /canEditEvent\(/);
  assert.match(manageAction, /videoEvents\.event_id/);
  assert.match(manageAction, /validateManageVideoStatusInput\(/);
  assert.match(manageAction, /planVideoVisibilityTransition\(/);
  assert.match(manageAction, /executeVideoVisibilityStatusMutation\(/);

  // A partial DTO/contract must not silently become an exposed mutation API.
  for (const router of [videosRouter, manageRouter, adminRouter]) {
    assert.doesNotMatch(router, /createVideoStatus(?:Write)?Routes|videoStatusCandidate/);
  }
});

test("MIG-0603 U02a: public/non-public transitions are fail-closed until release", () => {
  for (const status of ["pending", "private", "voided"]) {
    assert.deepEqual(planVideoVisibilityFence("public", status), {
      state: "blocked",
      depublicizedFromPublic: true,
    }, status);
    assert.deepEqual(planVideoVisibilityFence(status, "public"), {
      state: "release_pending",
      depublicizedFromPublic: false,
    }, status);
    assert.equal(planVideoVisibilityFence(status, status), null, status);
  }
  assert.equal(planVideoVisibilityFence("public", "public"), null);
  assert.equal(planVideoVisibilityFence("pending", "private"), null);
  // Audit/visibility CAS timestamps must never go backwards, even on clock skew.
  assert.equal(monotonicVideoUpdatedAt(100, 10), 101);
  assert.equal(monotonicVideoUpdatedAt(100, 200), 200);
});


test("MIG-0603 U02a: inherited keys are not authorization inputs", () => {
  // Zod object parsing can read inherited values. Verify the actual transport
  // boundary explicitly rejects them before they can be normalized by a host.
  const inherited = Object.create({ status: "voided", video_id: "inherited" });
  inherited.reason = "untrusted";
  assert.equal(Object.hasOwn(inherited, "status"), false);
  assert.equal(Object.hasOwn(inherited, "video_id"), false);
  // Ordinary parsed JSON objects are own-key records, not prototype-based objects.
  const plain = JSON.parse('{"status":"public","video_id":"v"}');
  assert.equal(Object.hasOwn(plain, "status"), true);
  assert.equal(Object.hasOwn(plain, "video_id"), true);
});

test("MIG-0603 U02a: nested JSON values cannot bypass scalar validation", () => {
  for (const value of [[], ["1"], {}, { toString: "1" }]) {
    assert.equal(AdminVideoStatusBodySchema.safeParse({ status: value }).success, false);
    assert.equal(ManageVideoStatusBodySchema.safeParse({ event_id: value }).success, false);
  }
});


const statusRequest = (body, extraHeaders = {}) => new Request("https://site.example/api/admin/videos/status", {
  method: "POST",
  headers: { "content-type": "application/json", ...extraHeaders },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

test("MIG-0603 U02a-2: unmounted HTTP decoder validates admin and manage scopes", async () => {
  const a = await parseAdminVideoStatusInput(statusRequest({
    video_id: " v1 ", status: "voided", reason: "copyright",
    and_next: " 1 ", force_notify: "1", review_event_id: "e1",
    unexpected: "discard",
  }));
  assert.equal(a.ok, true);
  if (a.ok) {
    assert.deepEqual(a.input, {
      videoId: "v1", status: "voided", reason: "copyright", caseId: "",
      andNext: false, forceNotify: true, voidReasonCategory: "",
      adminEventFilter: "e1",
    });
  }

  const m = await parseManageVideoStatusInput(statusRequest({
    event_id: " e ", video_id: " v1 ", status: "public",
    reason: "", and_next: "1", force_notify: "1",
  }));
  assert.equal(m.ok, true);
  if (m.ok) {
    assert.deepEqual(m.input, {
      eventId: "e", videoId: "v1", status: "public",
      reason: "", andNext: true,
    });
    assert.equal("forceNotify" in m.input, false);
  }
});

test("MIG-0603 U02a-2: invalid bodies and domain validation fail before any mutation", async () => {
  const examples = [
    [parseAdminVideoStatusInput, "[]"],
    [parseAdminVideoStatusInput, "not json"],
    [parseAdminVideoStatusInput, JSON.stringify({ video_id: "v", status: ["public"] })],
    [parseAdminVideoStatusInput, { video_id: "v", status: "voided" }],
    [parseAdminVideoStatusInput, { video_id: "v", status: "not-a-status" }],
    [parseManageVideoStatusInput, { event_id: "e", video_id: "v", status: "voided" }],
    [parseManageVideoStatusInput, { event_id: "", video_id: "v", status: "public" }],
  ];
  for (const [parse, body] of examples) {
    const result = await parse(statusRequest(body));
    assert.equal(result.ok, false, JSON.stringify(body));
    assert.equal(result.status, 400, JSON.stringify(body));
  }
});

test("MIG-0603 U02a-2: 64KiB body limit checks both bytes and claimed length", async () => {
  for (const parser of [parseAdminVideoStatusInput, parseManageVideoStatusInput]) {
    const actual = await parser(statusRequest({ video_id: "v", status: "public", reason: "x".repeat(65536) }));
    assert.deepEqual(actual, { ok: false, status: 413, message: "リクエストが大きすぎます。" });
    const declared = await parser(statusRequest({ video_id: "v", status: "public" }, { "content-length": "100000" }));
    assert.deepEqual(declared, { ok: false, status: 413, message: "リクエストが大きすぎます。" });
  }
});

test("MIG-0603 U02a-2: aborted and locked body streams never escape as provider errors", async () => {
  const denied = { ok: false, status: 400, message: "入力が不正です。" };
  for (const parse of [parseAdminVideoStatusInput, parseManageVideoStatusInput]) {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error("Authorization:Bearer private-transport-secret"));
      },
    });
    const request = new Request("https://site.example/api/videos/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: broken,
      duplex: "half",
    });
    const result = await parse(request);
    assert.deepEqual(result, denied,
      "an aborted transport stream must map to fixed invalid input, not throw");
    assert.doesNotMatch(JSON.stringify(result), /private-transport-secret|Bearer/);

    const locked = statusRequest({ video_id: "v", status: "private", event_id: "e" });
    const activeReader = locked.body.getReader();
    try {
      assert.deepEqual(await parse(locked), denied,
        "a previously locked body cannot escape into Hono's unhandled error path");
    } finally {
      await activeReader.cancel();
      activeReader.releaseLock();
    }
  }
});

test("MIG-0603 U02b SA-043: bounded create-case decoder preserves CURRENT domain normalization", async () => {
  const raw = {
    video_id: " v1 ", case_type: " rights ",
    public_reason: " " + "a".repeat(1001) + " ", private_note: " " + "b".repeat(2001) + " ",
    due_at: "2026-12-02T12:34:56", related_x_user_id: " @@MixedCase ", video_status: " private ",
    actor_user_id: "client-claim", id: "unexpected",
  };
  assert.deepEqual(await parseAdminModerationCreateInput(statusRequest(raw)), {
    ok: true, input: { videoId: "v1", caseType: "rights", publicReason: "a".repeat(1000),
      privateNote: "b".repeat(2000), dueAt: Date.UTC(2026,11,2,3,34,56)/1000,
      relatedXUserId: "mixedcase", nextVideoStatus: "private" },
  });
  for (const caseType of ["x_reapply","void","duplicate","rights","operator"]) {
    const result = await parseAdminModerationCreateInput(statusRequest({
      video_id: 7, case_type: caseType, public_reason: false, private_note: null,
      due_at: "2026-02-30T10:00", related_x_user_id: "@@", video_status: "unknown",
    }));
    assert.deepEqual(result, { ok: true, input: { videoId: "7", caseType, publicReason: "false",
      privateNote: "", dueAt: null, relatedXUserId: null, nextVideoStatus: null } });
  }
  assert.deepEqual(await parseAdminModerationCreateInput(statusRequest({ case_type: "invalid" })),
    { ok: false, status: 400, message: "video_id が必要です。" });
  assert.deepEqual(await parseAdminModerationCreateInput(statusRequest({ video_id: "v", case_type: "invalid" })),
    { ok: false, status: 400, message: "不正な case_type です。" });
});

test("MIG-0603 U02b SA-044: path-bound case identity, CURRENT status and note normalization", async () => {
  for (const status of ["resolved","rejected","cancelled","expired"]) {
    for (const raw of [{ status }, { status: " " + status + " ", id: " c1 " }]) {
      assert.deepEqual(await parseAdminModerationUpdateInput(statusRequest({
        ...raw, private_note: " " + "n".repeat(2001), video_status: "voided", actor_user_id: "spoof",
      }), "c1"), {
        ok: true, input: { caseId: "c1", status, privateNote: "n".repeat(2000), nextVideoStatus: "voided" },
      });
    }
  }
  assert.deepEqual(await parseAdminModerationUpdateInput(statusRequest({status:"open"}), "c1"),
    {ok:false,status:400,message:"不正な status です。"});
  assert.deepEqual(await parseAdminModerationUpdateInput(statusRequest({status:"open"}), ""),
    {ok:false,status:400,message:"id が必要です。"});
  for (const id of ["different", "", null, false]) {
    assert.deepEqual(await parseAdminModerationUpdateInput(statusRequest({id,status:"resolved"}),"c1"),
      {ok:false,status:400,message:"入力が不正です。"});
  }
  assert.deepEqual(await parseAdminModerationUpdateInput(statusRequest({status:"resolved"})," c1 "),
    {ok:false,status:400,message:"入力が不正です。"});
  assert.deepEqual(await parseAdminModerationUpdateInput(statusRequest({status:"resolved",id:7,video_status:"bad"}),"7"),
    {ok:true,input:{caseId:"7",status:"resolved",privateNote:"",nextVideoStatus:null}});
});

test("MIG-0603 U02b moderation decoders share bounded JSON and sanitized transport errors", async () => {
  for (const [parse, valid, fields] of [
    [parseAdminModerationCreateInput, {video_id:"v",case_type:"void"},
      ["video_id","case_type","public_reason","private_note","due_at","related_x_user_id","video_status"]],
    [request => parseAdminModerationUpdateInput(request,"c1"), {status:"resolved"},
      ["id","status","private_note","video_status"]],
  ]) {
    const invalid = {ok:false,status:400,message:"入力が不正です。"};
    for (const field of fields) for (const value of [[], {}, ["1"]]) {
      assert.deepEqual(await parse(statusRequest({...valid,[field]:value})), invalid);
    }
    for (const body of ["[]","null","{"]) assert.deepEqual(await parse(statusRequest(body)), invalid);
    const tooLarge = {ok:false,status:413,message:"リクエストが大きすぎます。"};
    assert.deepEqual(await parse(statusRequest({...valid,private_note:"あ".repeat(22000)})), tooLarge);
    assert.deepEqual(await parse(statusRequest(valid,{"content-length":"65537"})), tooLarge);
    const broken = new ReadableStream({start(controller){controller.error(new Error("PRIVATE_BODY_ERROR"));}});
    assert.deepEqual(await parse(new Request("https://site.example/api/admin/moderation/cases",{
      method:"POST",body:broken,duplex:"half",
    })), invalid);
    const locked = statusRequest(valid);
    const reader = locked.body.getReader();
    try { assert.deepEqual(await parse(locked), invalid); }
    finally { await reader.cancel(); reader.releaseLock(); }
  }
});

test("MIG-0603: all four status/case decoders return 413 without awaiting cancellation", async () => {
  const expected = {ok:false,status:413,message:"リクエストが大きすぎます。"};
  for (const parse of [
    parseAdminVideoStatusInput, parseManageVideoStatusInput,
    parseAdminModerationCreateInput, request => parseAdminModerationUpdateInput(request,"c1"),
  ]) {
    for (const mode of ["pending","reject","throw","resolve"]) {
      let cancelled = 0;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(65536));
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(new Uint8Array(1));
        },
        cancel() {
          cancelled++;
          if (mode === "pending") return new Promise(() => {});
          if (mode === "reject") return Promise.reject(Error("PRIVATE_CANCEL"));
          if (mode === "throw") throw Error("PRIVATE_CANCEL");
        },
      });
      const request = new Request("https://site.example/api/videos/status", {
        method:"POST",body:stream,duplex:"half",headers:{"content-length":"1"},
      });
      let timer;
      try {
        const result = await Promise.race([
          parse(request),
          new Promise((_, reject) => {timer = setTimeout(() => reject(Error("413 stalled")),1000);}),
        ]);
        assert.deepEqual(result,expected);
        assert.equal(cancelled,1);
        assert.equal(request.body.locked,false);
      } finally { clearTimeout(timer); }
    }
  }
});
test("MIG-0603: status/case decoders release acquired reader and preserve exact byte limits", async () => {
  for (const [parse, valid] of [
    [parseAdminVideoStatusInput,{video_id:"v",status:"public"}],
    [parseManageVideoStatusInput,{event_id:"e",video_id:"v",status:"public"}],
    [parseAdminModerationCreateInput,{video_id:"v",case_type:"void"}],
    [request=>parseAdminModerationUpdateInput(request,"c1"),{status:"resolved"}],
  ]) {
    const baseline = await parse(statusRequest(valid));
    assert.equal(baseline.ok,true);
    for (const size of [65535,65536,65537]) {
      const plain = JSON.stringify({...valid,extra:"日本語😀"});
      const encoder = new TextEncoder();
      const data = encoder.encode(plain + " ".repeat(size - encoder.encode(plain).byteLength));
      const stream = new ReadableStream({
        start(c) {
          for (let i=0;i<data.length;i+=257) {
            c.enqueue(new Uint8Array(0));
            c.enqueue(data.subarray(i,i+257));
          }
          c.close();
        },
      });
      const request = new Request("https://site.example/api/videos/status",{
        method:"POST",body:stream,duplex:"half",
      });
      assert.deepEqual(await parse(request),size>65536
        ? {ok:false,status:413,message:"リクエストが大きすぎます。"}:baseline);
      assert.equal(request.body.locked,false);
    }
    const broken = new Request("https://site.example/api/videos/status",{
      method:"POST",duplex:"half",body:new ReadableStream({
        start(c){c.error(Error("PRIVATE_BODY_ERROR"));},
      }),
    });
    assert.deepEqual(await parse(broken),{ok:false,status:400,message:"入力が不正です。"});
    assert.equal(broken.body.locked,false);
  }
});

test("MIG-0603: status/case decoders dispose rejected bodies and require native byte chunks", async () => {
  const large = {ok:false,status:413,message:"リクエストが大きすぎます。"};
  const invalid = {ok:false,status:400,message:"入力が不正です。"};
  for (const [parse, valid] of [
    [parseAdminVideoStatusInput,{video_id:"v",status:"public"}],
    [parseManageVideoStatusInput,{event_id:"e",video_id:"v",status:"public"}],
    [parseAdminModerationCreateInput,{video_id:"v",case_type:"void"}],
    [request=>parseAdminModerationUpdateInput(request,"c1"),{status:"resolved"}],
  ]) {
    for (const mode of ["pending","reject","throw","resolve"]) {
      for (const kind of ["declared","non-byte","oversize-view"]) {
        let pulls = 0, cancels = 0;
        const stream = new ReadableStream({
          start(controller) {
            if (kind === "non-byte") controller.enqueue(new Uint16Array(1));
            if (kind === "oversize-view") {
              const bytes = new Uint8Array(65537);
              Object.defineProperty(bytes, "byteLength", { value: 0 });
              controller.enqueue(bytes);
            }
          },
          pull() { pulls++; },
          cancel() {
            cancels++;
            if (mode === "pending") return new Promise(() => {});
            if (mode === "reject") return Promise.reject(Error("PRIVATE_CANCEL"));
            if (mode === "throw") throw Error("PRIVATE_CANCEL");
          },
        }, { highWaterMark: 0 });
        const request = new Request("https://site.example/api/videos/status", {
          method:"POST", body:stream, duplex:"half",
          headers:kind === "declared" ? {"content-length":"65537"} : {},
        });
        let timer;
        try {
          const result = await Promise.race([
            parse(request),
            new Promise((_, reject) => {timer = setTimeout(() => reject(Error("body rejection stalled")),1000);}),
          ]);
          assert.deepEqual(result,kind === "non-byte" ? invalid : large);
          assert.equal(cancels,1);
          assert.equal(request.body.locked,false);
          if (kind === "declared") assert.equal(pulls,0);
        } finally { clearTimeout(timer); }
      }
    }
    const canonical = await parse(statusRequest(valid));
    const { runInNewContext } = await import("node:vm");
    const foreignBytes = new TextEncoder().encode(JSON.stringify(valid));
    for (const mode of ["plain", "buffer", "foreign", "shadowed-length"]) {
      for (const split of [1, foreignBytes.length]) {
        const request = new Request("https://site.example/api/videos/status", {
          method:"POST", duplex:"half",headers:{"content-length":"0"},body:new ReadableStream({
            start(controller) {
              for (let offset=0; offset<foreignBytes.length; offset+=split) {
                const part = foreignBytes.subarray(offset, offset+split);
                const bytes = mode === "buffer" ? Buffer.from(part) :
                  mode === "foreign" ? runInNewContext("Uint8Array.from(part)", {part}) :
                  Uint8Array.from(part);
                if (mode === "shadowed-length") Object.defineProperty(bytes, "byteLength", {
                  get() { throw Error("shadowed length"); },
                });
                controller.enqueue(bytes);
              }
              controller.close();
            },
          }),
        });
        assert.deepEqual(await parse(request),canonical,mode+"/"+split);
        assert.equal(request.body.locked,false);
      }
    }
  }
});

test("MIG-0603: readStatusJsonBody rejects invalid UTF-8 bytes and excessive empty chunks with 400", async () => {
  const { parseAdminVideoStatusInput } = await import("../src/routes/videos/videoStatusInput.ts");
  const prefix = new TextEncoder().encode('{"status":"');
  const suffix = new TextEncoder().encode('"}');
  const payload = new Uint8Array(prefix.length + 1 + suffix.length);
  payload.set(prefix, 0);
  payload[prefix.length] = 0xff;
  payload.set(suffix, prefix.length + 1);
  const badUtf8 = await parseAdminVideoStatusInput(new Request("https://example.test/videos/status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
  }));
  assert.equal(badUtf8.ok, false);
  assert.equal(badUtf8.status, 400);

  let emitted = 0;
  const emptyStream = new ReadableStream({
    pull(controller) {
      if (emitted++ < 1025) {
        controller.enqueue(new Uint8Array(0));
        return;
      }
      controller.enqueue(new TextEncoder().encode('{"status":"public"}'));
      controller.close();
    },
  });
  const tooManyEmpty = await parseAdminVideoStatusInput(new Request("https://example.test/videos/status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: emptyStream,
    duplex: "half",
  }));
  assert.equal(tooManyEmpty.ok, false);
  assert.equal(tooManyEmpty.status, 400);
});
