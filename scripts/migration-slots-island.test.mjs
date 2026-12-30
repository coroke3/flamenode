// MIG-0514 U02: HTTP request contract, not an integration substitute for MIG-0657 / browser parity.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  reserveSlot, releaseSlot, extendSlot, mergeSlotGroup, describeSlotMutationResult, runSlotMutation,
  deriveSlotReserveSelection,
} from "../apps/site/src/lib/slotReservation.ts";

function server(status, body) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, headers: new Headers({ "content-type": "application/json" }), json: async () => body };
  };
  return { fetcher, calls };
}

function assertPost(call, expectedUrl, body) {
  assert.equal(call.url, expectedUrl);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "error");
  assert.equal(call.init.credentials, "same-origin");
  assert.equal(call.init.cache, "no-store");
  assert.equal(call.init.headers.Accept, "application/json");
  if (body === undefined) {
    assert.equal(call.init.body, undefined);
    assert.equal(call.init.headers["Content-Type"], undefined);
  } else {
    assert.equal(call.init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(call.init.body), body);
  }
}

test("U02 reserve sends the CURRENT form keys without slot_id in the JSON body", async () => {
  const srv = server(200, { ok: true, slotId: "s1", slotCount: 2, groupSize: 2, pendingPublicReflection: true });
  const result = await reserveSlot("autumn", "s1", { display_name: "制作者", consecutive_count: 2 }, srv.fetcher);
  assert.equal(result.status, 200);
  assert.equal(result.result.pendingPublicReflection, true);
  assertPost(srv.calls[0], "/api/events/autumn/slots/s1/reserve", {
    display_name: "制作者", consecutive_count: 2,
  });
  assert.equal(srv.calls.length, 1);
});

test("U02 operator override is present only when explicitly supplied", async () => {
  const srv = server(200, { ok: true });
  await reserveSlot("my/event", "slot?#", {
    display_name: "運営", consecutive_count: 1, operator_override: false,
  }, srv.fetcher);
  assertPost(srv.calls[0], "/api/events/my%2Fevent/slots/slot%3F%23/reserve", {
    display_name: "運営", consecutive_count: 1, operator_override: false,
  });
  await reserveSlot("my/event", "slot?#", {
    display_name: "運営", consecutive_count: 1, operator_override: true,
  }, srv.fetcher);
  assert.equal(JSON.parse(srv.calls[1].init.body).operator_override, true);
});

test("U02 release POST has no JSON body", async () => {
  const srv = server(200, { ok: true });
  assert.deepEqual(await releaseSlot("e", "s", srv.fetcher), { status: 200, result: { ok: true } });
  assertPost(srv.calls[0], "/api/events/e/slots/s/release", undefined);
});

test("U02 extend direction uses the slot id in the URL, not a group id", async () => {
  const srv = server(200, { ok: true });
  await extendSlot("e", "s", { direction: "forward" }, srv.fetcher);
  await extendSlot("e", "s", { direction: "backward" }, srv.fetcher);
  assertPost(srv.calls[0], "/api/events/e/slots/s/extend", { direction: "forward" });
  assertPost(srv.calls[1], "/api/events/e/slots/s/extend", { direction: "backward" });
});

test("U02 merge sends gap_slot_id and display_name only when override is omitted", async () => {
  const srv = server(200, { ok: true });
  await mergeSlotGroup("e", { gap_slot_id: "gap-slot", display_name: "制作者" }, srv.fetcher);
  assertPost(srv.calls[0], "/api/events/e/slot-groups/merge", {
    gap_slot_id: "gap-slot", display_name: "制作者",
  });
});

test("U03c SA-067/068 forward only an explicitly supplied operator override", async () => {
  const denied = { ok: false, reason: "forbidden", message: "運営権限が必要です。" };
  for (const override of [undefined, false, true]) {
    const flag = override === undefined ? {} : { operator_override: override };
    const srv = server(403, denied);
    assert.deepEqual(await extendSlot("my/event", "slot?#", {
      direction: "backward", ...flag,
    }, srv.fetcher), { status: 403, result: denied }, "client cannot turn a denial into success");
    assertPost(srv.calls[0], "/api/events/my%2Fevent/slots/slot%3F%23/extend", {
      direction: "backward", ...flag,
    });
    assert.deepEqual(await mergeSlotGroup("my/event", {
      gap_slot_id: "gap-slot", display_name: "運営", ...flag,
    }, srv.fetcher), { status: 403, result: denied });
    assertPost(srv.calls[1], "/api/events/my%2Fevent/slot-groups/merge", {
      gap_slot_id: "gap-slot", display_name: "運営", ...flag,
    });
    assert.equal(srv.calls.length, 2, "one request per operation; no automatic retry");
  }
});

test("U02 409 race loser and 403 guard denial preserve error payload for CURRENT UI", async () => {
  const raced = server(409, { ok: false, message: "先に確保されました" });
  assert.deepEqual(await reserveSlot("e", "s", {
    display_name: "a", consecutive_count: 1,
  }, raced.fetcher), { status: 409, result: { ok: false, message: "先に確保されました" } });
  const guarded = server(403, { ok: false, reason: "tos_required", message: "同意が必要です" });
  assert.deepEqual(await releaseSlot("e", "s", guarded.fetcher), {
    status: 403, result: { ok: false, reason: "tos_required", message: "同意が必要です" },
  });
});

test("U03 SA-065/067/068 typed mutation inputs enforce canonical bounds before POST", async () => {
  const srv=server(200,{ok:true});
  const reserve={display_name:"名義",consecutive_count:1};
  const merge={gap_slot_id:"gap",display_name:"名義"};
  for(const display_name of [""," ","あ".repeat(81),"😀".repeat(41),null,123,undefined]){
    await assert.rejects(reserveSlot("e","s",{...reserve,display_name},srv.fetcher),TypeError);
    await assert.rejects(mergeSlotGroup("e",{...merge,display_name},srv.fetcher),TypeError);
  }
  for(const consecutive_count of [0,-1,21,1.5,NaN,Infinity,"1",true,null,undefined]){
    await assert.rejects(reserveSlot("e","s",{...reserve,consecutive_count},srv.fetcher),TypeError);
  }
  for(const operator_override of ["true","1","false",1,0,null,{}]){
    await assert.rejects(reserveSlot("e","s",{...reserve,operator_override},srv.fetcher),TypeError);
    await assert.rejects(extendSlot("e","s",{direction:"forward",operator_override},srv.fetcher),TypeError);
    await assert.rejects(mergeSlotGroup("e",{...merge,operator_override},srv.fetcher),TypeError);
  }
  for(const direction of ["","sideways","Forward",null,1,undefined]){
    await assert.rejects(extendSlot("e","s",{direction},srv.fetcher),TypeError);
  }
  assert.equal(srv.calls.length,0,"invalid typed inputs must never dispatch");
  for(const display_name of [" A ","あ".repeat(80),"😀".repeat(40)]){
    for(const consecutive_count of [1,20]){
      for(const operator_override of [undefined,false,true]){
        const flags=operator_override===undefined?{}:{operator_override};
        const body={display_name,consecutive_count,...flags};
        await reserveSlot("e","s",body,srv.fetcher);
        assertPost(srv.calls.at(-1),"/api/events/e/slots/s/reserve",body);
        const merged={gap_slot_id:"gap",display_name,...flags};
        await mergeSlotGroup("e",merged,srv.fetcher);
        assertPost(srv.calls.at(-1),"/api/events/e/slot-groups/merge",merged);
      }
    }
  }
  for(const direction of ["forward","backward"]){
    for(const operator_override of [undefined,false,true]){
      const body={direction,...(operator_override===undefined?{}:{operator_override})};
      await extendSlot("e","s",body,srv.fetcher);
      assertPost(srv.calls.at(-1),"/api/events/e/slots/s/extend",body);
    }
  }
  assert.equal(srv.calls.length,42);
});

test("U02 malformed JSON, missing boolean ok and inconsistent HTTP status fail closed", async () => {
  const input = { display_name: "a", consecutive_count: 1 };
  for (const invalid of [null, [], {}, { ok: "true" }, { ok: 1 }]) {
    await assert.rejects(reserveSlot("e", "s", input, server(200, invalid).fetcher), TypeError);
  }
  await assert.rejects(releaseSlot("e", "s", server(503, { ok: true }).fetcher), TypeError);
  const throwingFetcher = async () => { throw new SyntaxError("not JSON"); };
  await assert.rejects(extendSlot("e", "s", { direction: "forward" }, throwingFetcher), SyntaxError);
});

// Match the canonical producer's successful extension and merge counts.
const minimumSuccessSize = id => id === "SA-067" ? 2 : id === "SA-068" ? 3 : 1;
const slotMutationCalls = [
  ["SA-065", fetcher => reserveSlot("e", "s", { display_name: "制作者", consecutive_count: 2 }, fetcher)],
  ["SA-066", fetcher => releaseSlot("e", "s", fetcher)],
  ["SA-067", fetcher => extendSlot("e", "s", { direction: "forward" }, fetcher)],
  ["SA-068", fetcher => mergeSlotGroup("e", { gap_slot_id: "s", display_name: "制作者" }, fetcher)],
];

test("U03d SA-065..068 preserve complete success and guard/race DTOs through real Response JSON", async () => {
  const success = { ok: true, slotId: "s", slotCount: 2, groupSize: 2, pendingPublicReflection: true };
  const cases = [
    [200, success],
    [200, { ...success, pendingPublicReflection: false }],
    [401, { ok: false, reason: "unauthenticated", message: "ログインが必要です。" }],
    [403, { ok: false, reason: "tos_required", message: "利用規約への同意が必要です。" }],
    [409, { ok: false, message: "先に確保されました" }],
  ];
  for (const [id, mutate] of slotMutationCalls) {
    for (const [status, payload] of cases) {
      let requests = 0;
      const size = status === 200 ? Math.max(payload.slotCount, minimumSuccessSize(id)) : null;
      const receipt = status === 200 ? { ...payload, slotId: id === "SA-067" ? "neighbor" : payload.slotId,
        slotCount: size, groupSize: size } : payload;
      const result = await mutate(async () => {
        requests++;
        return Response.json(receipt, { status });
      });
      assert.deepEqual(result, { status, result: receipt }, `${id} HTTP ${status}: preserve exact DTO and actual transport status`);
      assert.equal(requests, 1, `${id}: never retry a mutation`);
    }
  }
});

test("U03d SA-065..068 reject undecodable or contradictory HTTP results without retry", async () => {
  const cases = [
    [() => new Response("<html>unavailable</html>", { status: 503 }), SyntaxError],
    [() => new Response(null, { status: 204 }), TypeError],
    [() => Response.json({ ok: "true" }), TypeError],
    [() => Response.json({ ok: true, slotId: "s", slotCount: 1, groupSize: 1 }, { status: 503 }), TypeError],
    [() => { throw new TypeError("network failure"); }, TypeError],
  ];
  for (const [id, mutate] of slotMutationCalls) {
    for (const [respond, error] of cases) {
      let requests = 0;
      await assert.rejects(mutate(async () => {
        requests++;
        return respond();
      }), error, id);
      assert.equal(requests, 1, `${id}: ambiguous commit outcome must not auto-retry`);
    }
  }
});

test("U03 SA-065..068 non-final or contradictory HTTP receipts cannot settle a reservation", async () => {
  const payloads = [
    { ok: true, slotId: "s", slotCount: 1, groupSize: 1 },
    { ok: false, reason: "tos_required", message: "未確定" },
  ];
  const statuses = [0, 100, 199, ...Array.from({ length: 99 }, (_, i) => 201 + i),
    600, NaN, 200.5, "200"];
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const status of statuses) {
      for (const payload of payloads) {
        let calls = 0, bodyReads = 0;
        const outcome = await runSlotMutation(settlementPresentations[index],
          () => mutate(async () => {
            calls++;
            return { status, ok: status >= 200 && status < 300, redirected: false,
              json: async () => { bodyReads++; return payload; } };
          }), () => { throw new Error("unconfirmed receipt must not navigate"); });
        assert.equal(outcome.kind, "communication-error", id + " HTTP " + status);
        assert.equal(outcome.refresh, true);
        assert.equal(calls, 1);
        assert.equal(bodyReads, 0);
      }
    }
    for (const metadata of [
      { status: 200, ok: false },
      { status: 409, ok: true },
      { status: 200, ok: true, type: "opaqueredirect" },
      { status: 200, ok: true, type: "opaque" },
      { status: 200, ok: true, type: "error" },
    ]) {
      let bodyReads = 0;
      await assert.rejects(mutate(async () => ({
        ...metadata, redirected: false, json: async () => { bodyReads++; return payloads[0]; },
      })), TypeError);
      assert.equal(bodyReads, 0);
    }
    // Guard and conflict semantics remain unchanged for valid final receipts.
    for (const [status, payload] of [[200, payloads[0]], [401, { ok: false, reason: "unauthenticated" }],
      [403, payloads[1]], [409, { ok: false, message: "競合" }],
      [503, { ok: false, reason: "db_unavailable" }]]) {
      const size = status === 200 ? Math.max(payload.slotCount, minimumSuccessSize(id)) : null;
      const receipt = status === 200 ? { ...payload, slotId: id === "SA-067" ? "neighbor" : payload.slotId,
        slotCount: size, groupSize: size } : payload;
      assert.deepEqual(await mutate(async () => Response.json(receipt, { status })), { status, result: receipt });
    }
  }
});

test("MIG-0514: only complete JSON HTTP 200 receipts can acknowledge reservation mutations", async () => {
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const size = minimumSuccessSize(id);
    const body = { ok: true, slotId: id === "SA-067" ? "neighbor" : "s", slotCount: size, groupSize: size };
    for (const headers of [
      {},
      { "content-type": "text/html" },
      { "content-type": "text/plain" },
      { "content-type": "application/jsonp" },
      { "content-type": "application/problem+json" },
      { "content-type": "application/json", "content-range": "bytes 0-9/100" },
      { "content-type": "application/json", "content-range": "bytes 0-9/10" },
      { "content-type": "application/json", "content-range": "" },
    ]) {
      let requests = 0, reads = 0;
      const outcome = await runSlotMutation(settlementPresentations[index],
        () => mutate(async (_url, init) => {
          requests++;
          assert.equal(init.redirect, "error");
          return { status: 200, ok: true, redirected: false, headers: new Headers(headers),
            json: async () => { reads++; return body; } };
        }), () => assert.fail("unconfirmed receipt must not navigate"));
      assert.equal(outcome.kind, "communication-error", id);
      assert.equal(outcome.refresh, true);
      assert.equal(requests, 1);
      assert.equal(reads, 0, "untrusted success headers must be rejected before JSON");
    }
    for (const mime of ["application/json", "Application/JSON; charset=UTF-8", "application/json ; charset=utf-8"]) {
      let requests = 0;
      const result = await mutate(async () => {
        requests++;
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": mime } });
      });
      assert.deepEqual(result, { status: 200, result: body });
      assert.equal(requests, 1);
    }
    // Existing typed HTTP denials, including the conflict reconciliation
    // path, are not success acknowledgements and keep their previous mapping.
    for (const status of [401, 403, 409, 503]) {
      const denial = { ok: false, message: "denied" };
      assert.deepEqual(await mutate(async () => Response.json(denial, { status })),
        { status, result: denial });
    }
  }
});

test("MIG-0514: integrated typed preflight and receipt admission retain one-shot POST semantics", async () => {
  const ops = [
    ["reserve", (invalid, fetcher) => reserveSlot("e", "s", {
      display_name: "名義", consecutive_count: invalid ? 21 : 1,
    }, fetcher), "s"],
    ["release", (invalid, fetcher) => releaseSlot("e", invalid ? "." : "s", fetcher), "s"],
    ["extend", (invalid, fetcher) => extendSlot("e", "s", {
      direction: invalid ? "sideways" : "forward",
    }, fetcher), "neighbor"],
    ["merge", (invalid, fetcher) => mergeSlotGroup("e", {
      gap_slot_id: "s", display_name: invalid ? " " : "名義",
    }, fetcher), "s"],
  ];
  for (const [name, call, slotId] of ops) {
    const size = name === "extend" ? 2 : name === "merge" ? 3 : 1;
    for (const invalid of [false, true]) {
      for (const [status, mime, range, payload, accepted] of [
        [200, "application/json", null, { ok: true, slotId, groupSize: size, slotCount: size }, true],
        [200, "application/json; charset=UTF-8", null, { ok: true, slotId }, true],
        [200, "text/html", null, { ok: true, slotId }, false],
        [200, "application/json", "bytes 0-9/10", { ok: true, slotId }, false],
        [200, "application/json", null, { ok: false, reason: "tos_required" }, false],
        [409, "application/json", null, { ok: false, message: "競合" }, true],
        [403, "application/json", null, { ok: false, reason: "tos_required" }, true],
      ]) {
        let requests = 0, reads = 0;
        const fetcher = async (_path, init) => {
          requests++;
          assert.equal(init.method, "POST");
          assert.equal(init.redirect, "error");
          assert.equal(init.cache, "no-store");
          return { status, ok: status === 200, type: "basic", redirected: false,
            headers: new Headers({ "content-type": mime, ...(range === null ? {} : { "content-range": range }) }),
            json: async () => { reads++; return payload; } };
        };
        if (invalid || !accepted) await assert.rejects(call(invalid, fetcher), TypeError, name);
        else assert.deepEqual(await call(false, fetcher), { status, result: payload }, name);
        assert.equal(requests, invalid ? 0 : 1, name);
        assert.equal(reads, invalid || (status === 200 && (mime === "text/html" || range !== null)) ? 0 : 1, name);
      }
    }
  }
});

test("U03y SA-065..068 malformed present feedback fields are ambiguous, not success or typed denial", async () => {
  const malformed = [];
  for (const value of [null, "", 7, {}, []]) {
    malformed.push([200, { ok: true, slotId: value }]);
  }
  for (const key of ["slotCount", "groupSize"]) {
    for (const value of [null, "2", true, 0, -1, 1.5, 9007199254740992, {}, []]) {
      malformed.push([200, { ok: true, [key]: value }]);
    }
  }
  for (const value of [null, "false", 1, {}, []]) {
    malformed.push([200, { ok: true, pendingPublicReflection: value }]);
  }
  for (const key of ["message", "reason"]) {
    for (const value of [null, 1, true, {}, []]) {
      malformed.push([403, { ok: false, [key]: value }]);
      malformed.push([409, { ok: false, [key]: value }]);
    }
  }
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const [status, body] of malformed) {
      let requests = 0;
      const fetcher = async () => {
        requests++;
        return Response.json(body, { status });
      };
      await assert.rejects(mutate(fetcher), TypeError, id);
      assert.equal(requests, 1);
      const result = await runSlotMutation(settlementPresentations[index],
        () => mutate(fetcher), () => settlementPath);
      assert.equal(result.kind, "communication-error", id);
      assert.equal(result.refresh, true, "read-only reconciliation is required");
      assert.equal(requests, 2, "one call per explicit attempt, never a retry");
    }
    // JSON number overflow is possible on a wire even though JSON.stringify
    // converts nonfinite JS values to null.
    for (const key of ["slotCount", "groupSize"]) {
      let requests = 0;
      const result = await runSlotMutation(settlementPresentations[index],
        () => mutate(async () => {
          requests++;
          return new Response(`{"ok":true,"${key}":1e400}`, { status: 200, headers: { "content-type": "application/json" } });
        }), () => settlementPath);
      assert.equal(result.kind, "communication-error");
      assert.equal(result.refresh, true);
      assert.equal(requests, 1);
    }
  }
});

test("U03y provisional optional fields and unknown additive fields retain CURRENT compatibility", async () => {
  const cases = [
    [200, { ok: true }],
    [200, { ok: true, slotId: "s", slotCount: 2, groupSize: 2, pendingPublicReflection: false }],
    [200, { ok: true, pendingPublicReflection: true, future_field: { version: 2 } }],
    [403, { ok: false }],
    [403, { ok: false, message: "", reason: "" }],
    [409, { ok: false, message: "先に確保されました", future_field: ["new"] }],
  ];
  for (const [id, mutate] of slotMutationCalls) {
    for (const [status, body] of cases) {
      let requests = 0;
      const receipt = status === 200 && body.slotId !== undefined
        ? { ...body, slotId: id === "SA-067" ? "neighbor" : body.slotId,
          slotCount: Math.max(body.slotCount, minimumSuccessSize(id)),
          groupSize: Math.max(body.groupSize, minimumSuccessSize(id)) } : body;
      const actual = await mutate(async () => {
        requests++;
        return Response.json(receipt, { status });
      });
      assert.deepEqual(actual, { status, result: receipt }, id);
      assert.equal(requests, 1);
    }
  }
});

test("MIG-0514 U03al: real mutation ports reject mismatched slot and group receipts without replay", async () => {
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const confirmed = id === "SA-067" ? "new-neighbor" : "s";
    const wrong = id === "SA-067" ? "s" : "foreign-slot";
    const valid = [
      {ok:true}, {ok:true,slotId:confirmed},
      {ok:true,slotCount:Math.max(2,minimumSuccessSize(id))}, {ok:true,groupSize:3},
      {ok:true,slotId:confirmed,slotCount:3,groupSize:3,pendingPublicReflection:true},
      // A reserve idempotent success or release can report an existing group.
      {ok:true,slotId:confirmed,slotCount:1200,groupSize:1200},
    ];
    const invalid = [
      {ok:true,slotId:wrong},
      {ok:true,slotId:""},
      {ok:true,slotCount:1,groupSize:2},
      {ok:true,slotId:confirmed,slotCount:2,groupSize:1},
      {ok:true,slotId:wrong,slotCount:2,groupSize:2},
    ];
    for(const body of valid){
      let calls=0;
      const outcome=await runSlotMutation(settlementPresentations[index],()=>mutate(async()=>{
        calls++;return Response.json(body);
      }),()=>{throw Error("success does not redirect");});
      assert.equal(outcome.kind,"success",id);
      assert.equal(outcome.slotId,body.slotId);
      assert.equal(outcome.refresh,true);assert.equal(calls,1);
    }
    for(const body of invalid){
      let calls=0;
      const outcome=await runSlotMutation(settlementPresentations[index],()=>mutate(async()=>{
        calls++;return Response.json(body);
      }),()=>{throw Error("unknown result does not redirect");});
      assert.equal(outcome.kind,"communication-error",id);
      assert.equal(outcome.refresh,true);assert.equal(calls,1);
      await assert.rejects(mutate(async()=>Response.json(body)),TypeError);
    }
    for(const [status,body] of [[401,{ok:false,reason:"unauthenticated"}],
      [403,{ok:false,reason:"tos_required"}],[409,{ok:false,message:"競合"}]]){
      let calls=0;
      const result=await mutate(async()=>{calls++;return Response.json(body,{status});});
      assert.deepEqual(result,{status,result:body});assert.equal(calls,1);
    }
  }
  // Exact encoded IDs and captured gap identity, not the returned or mutated input.
  const gap={gap_slot_id:"gap /日本",display_name:"Creator"};
  const result=await mergeSlotGroup("event/1",gap,async(path,init)=>{
    assert.equal(path,"/api/events/event%2F1/slot-groups/merge");
    assert.equal(JSON.parse(init.body).gap_slot_id,"gap /日本");
    gap.gap_slot_id="foreign";
    return Response.json({ok:true,slotId:"gap /日本",slotCount:3,groupSize:3});
  });
  assert.equal(result.result.slotId,"gap /日本");
});

test("MIG-0514: operation-specific minimum group sizes reject impossible acknowledgements without replay", async () => {
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const minimum = minimumSuccessSize(id);
    const slotId = id === "SA-067" ? "new-neighbor" : "s";
    for (const count of [1, 2, 3, 20, 1200]) {
      for (const fields of [{ slotCount: count }, { groupSize: count }, { slotCount: count, groupSize: count }]) {
        const payload = { ok: true, slotId, ...fields, pendingPublicReflection: true };
        let calls = 0, reads = 0;
        const outcome = await runSlotMutation(settlementPresentations[index], () => mutate(async (_path, init) => {
          calls++;
          assert.equal(init.method, "POST");
          assert.equal(init.redirect, "error");
          return { status: 200, ok: true, redirected: false, headers: new Headers({ "content-type": "application/json" }),
            json: async () => { reads++; return payload; } };
        }), () => assert.fail("successful or ambiguous mutation must not navigate"));
        assert.equal(outcome.kind, count < minimum ? "communication-error" : "success", id);
        assert.equal(outcome.refresh, true);
        assert.equal(calls, 1);
        assert.equal(reads, 1);
        if (count >= minimum) assert.equal(outcome.slotId, slotId);
      }
    }
    for (const payload of [{ ok: true }, { ok: true, slotId }]) {
      assert.deepEqual(await mutate(async () => Response.json(payload)), { status: 200, result: payload },
        "retain provisional omitted-field behavior until U04");
    }
    const denial = { ok: false, message: "競合", reason: "conflict" };
    assert.deepEqual(await mutate(async () => Response.json(denial, { status: 409 })), { status: 409, result: denial });
  }
});

// A real loopback server is necessary: a fake fetch sees only one invocation
// even when Fetch internally follows a redirect and sends another request.
for (const [id, mutate] of slotMutationCalls) {
  test(`U03e ${id} rejects unexpected HTTP redirects without a second request`, { timeout: 10000 }, async () => {
    let status = 307;
    const requests = [];
    const server = createServer(async (req, res) => {
      for await (const _chunk of req) { /* consume the POST body */ }
      requests.push({ method: req.method, url: req.url });
      if (req.url === "/unexpected") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, slotId: "s", slotCount: 2, groupSize: 2 }));
      } else {
        res.writeHead(status, { Location: "/unexpected" });
        res.end();
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const redirect of [307, 308, 303, 301, 302]) {
        status = redirect;
        requests.length = 0;
        const result = await mutate((path, init) => fetch(new URL(path, origin), init))
          .then(value => ({ value }), error => ({ error }));
        assert.equal(requests.length, 1, `${id} HTTP ${status}: no second request`);
        assert.equal(requests[0].method, "POST");
        assert.notEqual(requests[0].url, "/unexpected");
        assert.ok(result.error instanceof TypeError, `${id} HTTP ${status}: reject redirect`);
      }
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
}

const mutationFeedbackCases = [
  [{ operation: "reserve", requestedCount: 5, canPost: true }, { slotCount: 2, groupSize: 3 }, "2枠連続で確保しました。"],
  [{ operation: "reserve", requestedCount: 5, canPost: false }, { groupSize: 3 }, "3枠連続で確保しました。"],
  [{ operation: "reserve", requestedCount: 5, canPost: false }, {}, "5枠連続で確保しました。"],
  [{ operation: "reserve", requestedCount: 5, canPost: true }, { slotCount: 1, groupSize: 3 }, "枠を確保しました。続けて作品情報を登録できます。"],
  [{ operation: "reserve", requestedCount: 1, canPost: false }, {}, "枠を確保しました。作品投稿には X ID の承認が必要です。"],
  [{ operation: "release" }, { slotCount: 3, groupSize: 3 }, "枠を解放しました。"],
  [{ operation: "extend", canPost: false }, { slotCount: 1, groupSize: 3 }, "連続3枠になりました。"],
  [{ operation: "extend", canPost: true }, { slotCount: 3, groupSize: 1 }, "枠を拡張しました。続けて作品情報を登録できます。"],
  [{ operation: "extend", canPost: false }, {}, "枠を拡張しました。作品投稿には X ID の承認が必要です。"],
  [{ operation: "merge", canPost: false }, { slotCount: 1, groupSize: 4 }, "4枠を1つの連続枠にまとめました。"],
  [{ operation: "merge", canPost: true }, { groupSize: 1 }, "枠を結合しました。続けて作品情報を登録できます。"],
  [{ operation: "merge", canPost: false }, {}, "枠を結合しました。作品投稿には X ID の承認が必要です。"],
];

test("U03f success feedback keeps CURRENT messages, count precedence and reflection state", () => {
  for (const [presentation, fields, message] of mutationFeedbackCases) {
    for (const flag of [undefined, false, true]) {
      const result = Object.freeze({ ok: true, ...fields, ...(flag === undefined ? {} : { pendingPublicReflection: flag }) });
      assert.deepEqual(describeSlotMutationResult(Object.freeze(presentation), result), {
        kind: "success", message, pendingPublicReflection: flag,
      });
    }
  }
});

test("U03f failure feedback keeps operation fallback, exact denial message and guard reason", () => {
  const cases = [
    [{ operation: "reserve", requestedCount: 2, canPost: true }, "枠の確保に失敗しました。"],
    [{ operation: "release" }, "枠の解放に失敗しました。"],
    [{ operation: "extend", canPost: false }, "枠の拡張に失敗しました。"],
    [{ operation: "merge", canPost: false }, "枠の結合に失敗しました。"],
  ];
  for (const [presentation, fallback] of cases) {
    for (const [fields, expectedMessage, expectedReason] of [
      [{}, fallback, undefined],
      [{ message: "先に確保されました" }, "先に確保されました", undefined],
      [{ message: "", reason: "tos_required" }, "", "tos_required"],
      [{ reason: "unauthenticated" }, fallback, "unauthenticated"],
      [{ message: "利用停止中", reason: "banned", pendingPublicReflection: true }, "利用停止中", "banned"],
    ]) {
      assert.deepEqual(describeSlotMutationResult(presentation, Object.freeze({ ok: false, ...fields })), {
        kind: "failure", message: expectedMessage, reason: expectedReason,
      });
    }
  }
});


const settlementPresentations = [
  { operation: "reserve", requestedCount: 2, canPost: true },
  { operation: "release" },
  { operation: "extend", canPost: true },
  { operation: "merge", canPost: false },
];
const settlementPath = "/event/e/slots?part=2";

test("U03g SA-065..068 successful settlement requests one read refresh and preserves receipt", async () => {
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const flag of [undefined, false, true]) {
      const size = Math.max(2, minimumSuccessSize(id));
      const payload = { ok: true, slotId: id === "SA-067" ? "confirmed-neighbor" : "s", slotCount: size, groupSize: size,
        ...(flag === undefined ? {} : { pendingPublicReflection: flag }) };
      let requests = 0;
      const result = await runSlotMutation(settlementPresentations[index],
        () => mutate(async () => { requests++; return Response.json(payload); }),
        () => { throw new Error("success must not consult navigation"); });
      assert.deepEqual(result, {
        ...describeSlotMutationResult(settlementPresentations[index], payload),
        slotId: payload.slotId, refresh: true,
      }, id);
      assert.equal(requests, 1);
    }
  }
});

test("U03g SA-065..068 guard redirect precedes failure display and sanitizes next", async () => {
  const reasons = [
    ["unauthenticated", "entry", 401],
    ["tos_required", "onboarding", 403],
    ["tos_reaccept_required", "onboarding", 403],
    ["active_x_required", "onboarding", 403],
    ["active_x_rejected", "onboarding", 403],
    ["active_x_not_approved", "onboarding", 403],
  ];
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const [reason, destination, status] of reasons) {
      for (const [currentPath, safePath] of [[settlementPath, settlementPath], ["//external.invalid", "/"]]) {
        let requests = 0;
        let pathReads = 0;
        const result = await runSlotMutation(settlementPresentations[index],
          () => mutate(async () => {
            requests++;
            return Response.json({ ok: false, reason, message: "guard error" }, { status });
          }), () => { pathReads++; return currentPath; });
        assert.deepEqual(result, {
          kind: "redirect", path: "/" + destination + "?next=" + encodeURIComponent(safePath), refresh: false,
        }, id + " " + reason);
        assert.equal(requests, 1);
        assert.equal(pathReads, 1);
      }
    }
  }
});

test("MIG-0514 staged Hono: HTTP 200 denial cannot settle or redirect any reservation mutation", async () => {
  const bodies = [
    { ok: false },
    { ok: false, status: 409, reason: "conflict", message: "先に確保されました" },
    { ok: false, reason: "unauthenticated", message: "ログインが必要です。" },
    { ok: false, reason: "tos_required", message: "同意が必要です。" },
  ];
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const body of bodies) {
      let requests = 0, reads = 0;
      const result = await runSlotMutation(settlementPresentations[index], () => mutate(async () => {
        requests++;
        return { status: 200, ok: true, redirected: false,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { reads++; return body; } };
      }), () => { throw new Error("contradictory receipt must not navigate"); });
      assert.equal(result.kind, "communication-error", id);
      assert.equal(result.refresh, true, "reconcile current public and private state before another mutation");
      assert.equal(requests, 1, "one explicit POST, never replay");
      assert.equal(reads, 1, "parse the response only once");
    }
    for (const body of [{ ok: true, slotId: "s", slotCount: 1, groupSize: 1 }, { ok: false, reason: "tos_required" }]) {
      let requests = 0, reads = 0;
      const result = await runSlotMutation(settlementPresentations[index], () => mutate(async () => {
        requests++;
        return { status: 200, ok: true, type: "opaque", redirected: false,
          json: async () => { reads++; return body; } };
      }), () => { throw new Error("opaque receipt must not navigate"); });
      assert.equal(result.kind, "communication-error", id);
      assert.equal(result.refresh, true);
      assert.equal(requests, 1);
      assert.equal(reads, 0, "opaque receipt cannot establish a body");
    }
  }
});

test("U03g ordinary denied settlement preserves CURRENT error and does not replay or refresh", async () => {
  // Valid non-409 HTTP denials retain CURRENT behavior, even if their body claims conflict.
  const denials = [
    [403, { ok: false, status: 409, httpStatus: 409, message: "先に確保されました" }],
    [403, { ok: false, reason: "banned", message: "利用停止中" }],
    [503, { ok: false, reason: "db_unavailable" }],
    [429, { ok: false, reason: "cost_guard_blocked", message: "" }],
  ];
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const [status, payload] of denials) {
      let requests = 0;
      const result = await runSlotMutation(settlementPresentations[index],
        () => mutate(async () => { requests++; return Response.json(payload, { status }); }),
        () => settlementPath);
      assert.deepEqual(result, {
        ...describeSlotMutationResult(settlementPresentations[index], payload), refresh: false,
      }, id);
      assert.equal(requests, 1);
    }
  }
});

test("MIG-0514 U03am: unconfirmed 5xx JSON receipts reconcile without replay or guard navigation", async () => {
  const preMutation = [
    "origin_verification_unavailable", "database_unavailable", "db_unavailable",
    "maintenance_mode", "cost_guard_blocked",
  ];
  const reasons = [undefined, "", "unknown", "unauthenticated", "tos_required", ...preMutation];
  const fallback = "通信エラーが発生しました。状態を再取得してもう一度お試しください。";
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const presentation = settlementPresentations[index];
    for (const status of [500, 502, 503, 504, 599]) {
      for (const reason of reasons) {
        for (const message of [undefined, "", "枠の状態を確定できませんでした。"]) {
          const payload = { ok: false, ...(reason === undefined ? {} : { reason }),
            ...(message === undefined ? {} : { message }) };
          const known = status === 503 && preMutation.includes(reason);
          let requests = 0, paths = 0;
          const result = await runSlotMutation(presentation,
            () => mutate(async (_url, init) => {
              requests++;
              assert.equal(init.method, "POST");
              assert.equal(init.redirect, "error");
              return Response.json(payload, { status });
            }), () => { paths++; return settlementPath; });
          assert.deepEqual(result, known
            ? { ...describeSlotMutationResult(presentation, payload), refresh: false }
            : { kind: "communication-error", message: message || fallback, refresh: true },
            id + " HTTP " + status + " " + reason);
          assert.equal(paths, known ? 1 : 0, "ambiguous 5xx cannot navigate");
          assert.equal(requests, 1, "no automatic mutation replay");
        }
      }
    }
    // The injected settlement seam must not classify a 5xx success as
    // committed either, even if the HTTP adapter is bypassed.
    const injected = await runSlotMutation(presentation,
      async () => ({ status: 503, result: { ok: true, slotId: "s" } }),
      () => { throw new Error("invalid success must not navigate"); });
    assert.deepEqual(injected, { kind: "communication-error", message: fallback, refresh: true });
  }
});

test("U03j T02 actual HTTP 409 requests read-only refresh with guard precedence and no retry", async () => {
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const presentation = settlementPresentations[index];
    for (const payload of [
      { ok: false, message: "先に確保されました" },
      { ok: false, status: 200, httpStatus: 403, message: "" },
      { ok: false, reason: "conflict", pendingPublicReflection: true },
    ]) {
      let requests = 0;
      const outcome = await runSlotMutation(presentation,
        () => mutate(async () => { requests++; return Response.json(payload, { status: 409 }); }),
        () => settlementPath);
      assert.deepEqual(outcome, {
        ...describeSlotMutationResult(presentation, payload), refresh: true,
      }, id);
      assert.equal(requests, 1, id + ": one POST only");
    }
    let requests = 0;
    const guarded = await runSlotMutation(presentation,
      () => mutate(async () => {
        requests++;
        return Response.json({ ok: false, reason: "tos_required", message: "同意が必要です" }, { status: 409 });
      }), () => settlementPath);
    assert.deepEqual(guarded, {
      kind: "redirect", path: "/onboarding?next=" + encodeURIComponent(settlementPath), refresh: false,
    }, id);
    assert.equal(requests, 1);
    for (const respond of [
      () => Response.json({ ok: true }, { status: 409 }),
      () => Response.json({ ok: "false" }, { status: 409 }),
      () => new Response("invalid JSON", { status: 409 }),
    ]) {
      let requests = 0;
      const outcome = await runSlotMutation(presentation,
        () => mutate(async () => { requests++; return respond(); }),
        () => { throw new Error("invalid response must not consult navigation"); });
      assert.deepEqual(outcome, {
        kind: "communication-error",
        message: "通信エラーが発生しました。状態を再取得してもう一度お試しください。",
        refresh: true,
      }, id);
      assert.equal(requests, 1);
    }
  }
});

test("U03g ambiguous communication failures request read refresh, not a second mutation", async () => {
  const failures = [
    () => { throw new Error("private transport detail"); },
    () => new Response("private HTML body", { status: 503 }),
    () => new Response(null, { status: 204 }),
    () => Response.json({ ok: true }, { status: 503 }),
    () => Response.json({ ok: "true" }),
  ];
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const respond of failures) {
      let requests = 0;
      const result = await runSlotMutation(settlementPresentations[index],
        () => mutate(async () => { requests++; return respond(); }),
        () => { throw new Error("communication failure must not consult navigation"); });
      assert.deepEqual(result, {
        kind: "communication-error",
        message: "通信エラーが発生しました。状態を再取得してもう一度お試しください。",
        refresh: true,
      }, id);
      assert.equal(requests, 1);
    }
  }
});

test("U01 RH-014 invalid privilege flags and malformed JSON fail closed", async () => {
  const { parseSlotViewerOverlay, unavailableSlotViewerOverlay, fetchSlotViewerOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const valid = {
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "x", viewerXIdNotice: null,
    slots: [{ id: "s", display_name: "名前", is_owned_by_viewer: true,
      viewer_relation: "active", group_key: "private-1" }],
  };
  assert.equal(parseSlotViewerOverlay(valid)?.canReserveSlot, true);
  for (const invalid of [null, [], {}, { ...valid, loggedIn: "true" },
    { ...valid, canReserveSlot: 1 }, { ...valid, slots: "wrong" }]) {
    assert.equal(parseSlotViewerOverlay(invalid), null);
  }
  const invalid = server(200, { ...valid, loggedIn: "true" });
  assert.deepEqual(await fetchSlotViewerOverlay("event", undefined, invalid.fetcher), unavailableSlotViewerOverlay());
  assert.equal(invalid.calls[0].url, "/api/events/event/slots/viewer-overlay");
  assert.equal(invalid.calls[0].init.cache, "no-store");
  assert.equal(invalid.calls[0].init.credentials, "same-origin");
  assert.equal(invalid.calls[0].init.headers.Accept, "application/json");
});

test("U01 contradictory RH-014 slot actor relation never grants ownership", async () => {
  const { parseSlotViewerOverlay } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const base = {
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "active-x", viewerXIdNotice: null,
  };
  for (const relation of ["none", "account_other"]) {
    const result = parseSlotViewerOverlay({ ...base, slots: [
      { id: "s1", viewer_relation: relation, is_owned_by_viewer: true,
        group_key: "invalid-ownership" },
      { id: "s2", viewer_relation: "active", is_owned_by_viewer: true },
    ] });
    assert.ok(result, "valid sibling rows keep their UI rights");
    assert.deepEqual(result.slots.map(s => s.id), ["s2"],
      `RH-014 ${relation} cannot authorize an owned badge`);
  }
  for (const relation of ["active", "unassigned"]) {
    const result = parseSlotViewerOverlay({ ...base, slots: [
      { id: "s1", viewer_relation: relation, is_owned_by_viewer: true },
    ] });
    assert.equal(result?.slots[0]?.is_owned_by_viewer, true,
      `CURRENT valid ${relation} owner remains supported`);
  }
  // The inverse inconsistency matters too: a false owner flag paired with
  // an authorized relation must not copy private display/X/group data.
  for (const relation of ["active", "unassigned"]) {
    const result = parseSlotViewerOverlay({ ...base, slots: [
      { id: "s1", viewer_relation: relation, is_owned_by_viewer: false,
        display_name: "private-leak", x_user_id: "other-x", group_key: "private-group" },
      { id: "s2", viewer_relation: "active", is_owned_by_viewer: true },
    ] });
    assert.ok(result);
    assert.deepEqual(result.slots.map(slot => slot.id), ["s2"],
      `malformed ${relation}/false flag row must not merge its private identity`);
  }
  const differentAccount = parseSlotViewerOverlay({ ...base, slots: [
    { id: "s1", viewer_relation: "account_other", is_owned_by_viewer: false },
  ] });
  assert.equal(differentAccount?.slots[0]?.is_owned_by_viewer, false,
    "account_other remains visible as a non-owned relation");
});

test("U01 RH-014 relation must be an exact string enum before merging private fields", async () => {
  const { parseSlotViewerOverlay, mergeViewerSlotOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "active-x", viewerXIdNotice: null,
  };
  const sibling = { id: "s2", viewer_relation: "active", is_owned_by_viewer: true };
  const base = [{ id: "s1", display_name: "public-name", group_key: "public-group" },
    { id: "s2", display_name: "public-two" }];
  for (const invalid of [["active"], ["unassigned"], ["account_other"], ["none"],
    [["none"]], { toString: "none" }, true, 1, null, "ACTIVE", ""]) {
    for (const owned of [false, true]) {
      const bad = { id: "s1", viewer_relation: invalid, is_owned_by_viewer: owned,
        display_name: "private-name", reserved_x_id: "private-reserved",
        profile_x_user_id: "private-profile", submitted_icon_url: "https://private.invalid/icon",
        x_user_id: "private-x", group_key: "private-group" };
      const overlay = parseSlotViewerOverlay({ ...flags, slots: [bad, sibling] });
      assert.ok(overlay, "a malformed row must not discard valid siblings");
      assert.deepEqual(overlay.slots.map((slot) => slot.id), ["s2"]);
      const merged = mergeViewerSlotOverlay(base, overlay, true);
      assert.equal(merged[0].display_name, "public-name");
      assert.equal(merged[0].group_key, "public-group");
      assert.equal(merged[0].is_owned_by_viewer, false);
      assert.equal(merged[0].viewer_relation, "none");
      for (const key of ["reserved_x_id", "profile_x_user_id", "submitted_icon_url", "x_user_id"]) {
        assert.equal(merged[0][key], null);
      }
      assert.equal(merged[1].is_owned_by_viewer, true);
    }
  }
  for (const relation of ["active", "unassigned", "account_other", "none"]) {
    const owned = relation === "active" || relation === "unassigned";
    const overlay = parseSlotViewerOverlay({ ...flags, slots: [
      { id: "s1", viewer_relation: relation, is_owned_by_viewer: owned },
    ] });
    assert.equal(overlay?.slots[0]?.viewer_relation, relation);
    assert.equal(overlay?.slots[0]?.is_owned_by_viewer, owned);
  }
});

test("U01 duplicate RH-014 slot IDs cannot elevate ownership regardless of response order", async () => {
  const { parseSlotViewerOverlay, mergeViewerSlotOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "active-x", viewerXIdNotice: null,
  };
  const denied = { id: "s1", display_name: "foreign-private", viewer_relation: "account_other",
    is_owned_by_viewer: false, x_user_id: null };
  const owned = { id: "s1", display_name: "private-owner", viewer_relation: "active",
    is_owned_by_viewer: true, x_user_id: "active-x" };
  const sibling = { id: "s2", viewer_relation: "active", is_owned_by_viewer: true };
  for (const duplicates of [[denied, owned], [owned, denied], [owned, owned]]) {
    const overlay = parseSlotViewerOverlay({ ...flags, slots: [duplicates[0], sibling, duplicates[1]] });
    assert.ok(overlay);
    assert.deepEqual(overlay.slots.map((row) => row.id), ["s2"],
      "every row for an ambiguous slot ID is discarded; independent slots remain");
    const merged = mergeViewerSlotOverlay([
      { id: "s1", display_name: "public-name" }, { id: "s2", display_name: "public-two" },
    ], overlay, true);
    assert.equal(merged[0].is_owned_by_viewer, false,
      "duplicate RH-014 data cannot paint a false owned badge");
    assert.equal(merged[0].display_name, "public-name",
      "duplicate RH-014 data cannot override the public name");
    assert.equal(merged[0].x_user_id, null);
    assert.equal(merged[1].is_owned_by_viewer, true, "an unrelated valid owner still works");
  }
});

test("U01 raw invalid RH-014 duplicate ID is fenced before invalid-row filtering", async () => {
  const { parseSlotViewerOverlay, mergeViewerSlotOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "x", viewerXIdNotice: null,
  };
  const owned = { id: "s1", display_name: "private-owner",
    viewer_relation: "active", is_owned_by_viewer: true, x_user_id: "x" };
  const goodSibling = { id: "s2", viewer_relation: "active", is_owned_by_viewer: true };
  const invalidDuplicates = [
    { id: "s1", viewer_relation: "account_other", is_owned_by_viewer: true },
    { id: "s1", viewer_relation: "invalid-relation", is_owned_by_viewer: true },
    { id: "s1", viewer_relation: "active", is_owned_by_viewer: "true" },
    { id: "s1" },
  ];
  for (const bad of invalidDuplicates) {
    for (const slots of [[owned, bad, goodSibling], [bad, goodSibling, owned]]) {
      const overlay = parseSlotViewerOverlay({ ...flags, slots });
      assert.ok(overlay);
      assert.deepEqual(overlay.slots.map(slot => slot.id), ["s2"],
        "a malformed same-ID row must invalidate every apparently valid private owner");
      const merged = mergeViewerSlotOverlay(
        [{ id: "s1", display_name: "public" }, { id: "s2", display_name: "public-two" }],
        overlay, true,
      );
      assert.equal(merged[0].is_owned_by_viewer, false);
      assert.equal(merged[0].display_name, "public");
      assert.equal(merged[0].x_user_id, null);
      assert.equal(merged[1].is_owned_by_viewer, true);
    }
  }
  const independentMalformed = parseSlotViewerOverlay({
    ...flags, slots: [owned, { id: "bad", viewer_relation: "garbage" }, goodSibling],
  });
  assert.deepEqual(independentMalformed?.slots.map(slot => slot.id), ["s1", "s2"],
    "an invalid row for an unrelated ID must not revoke valid owners");
});

test("U01 viewer overlay RH-014 503/404/network error never grants ownership", async () => {
  const { fetchSlotViewerOverlay } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  for (const status of [404, 503]) {
    const srv = server(status, { loggedIn: true, canReserveSlot: true });
    const result = await fetchSlotViewerOverlay("e", undefined, srv.fetcher);
    assert.equal(result.authUnavailable, true);
    assert.equal(result.canReserveSlot, false);
    assert.deepEqual(result.slots, []);
  }
  const result = await fetchSlotViewerOverlay("e", undefined, async () => { throw new Error("network"); });
  assert.equal(result.authUnavailable, true);
});

test("U01 timeout/abort fail closed without a stale viewer", async () => {
  const { fetchSlotViewerOverlay } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const slow = (_, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const timed = await fetchSlotViewerOverlay("e", undefined, slow, 10);
  assert.equal(timed.authUnavailable, true);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await fetchSlotViewerOverlay("e", controller.signal, async () => {
    throw new Error("should not fetch on an already-aborted signal");
  });
  assert.equal(cancelled.authUnavailable, true);
});

test("U01 RH-014 hard deadline settles even if fetch or JSON ignores AbortSignal forever", async () => {
  const { fetchSlotViewerOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  async function withTestDeadline(promise, message) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), 300);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  let networkSignal;
  const neverFetch = (_url, init) => {
    networkSignal = init.signal;
    return new Promise(() => {});
  };
  const timed = await withTestDeadline(
    fetchSlotViewerOverlay("e", undefined, neverFetch, 5),
    "RH-014 timeout failed to settle a fetch that ignored abort",
  );
  assert.equal(networkSignal.aborted, true);
  assert.equal(timed.authUnavailable, true);
  assert.equal(timed.canReserveSlot, false);
  assert.deepEqual(timed.slots, []);

  let bodySignal;
  const neverJson = async (_url, init) => {
    bodySignal = init.signal;
    return { ok: true, status: 200, json: () => new Promise(() => {}) };
  };
  const body = await withTestDeadline(
    fetchSlotViewerOverlay("e", undefined, neverJson, 5),
    "RH-014 timeout failed to settle a JSON parse that ignored abort",
  );
  assert.equal(bodySignal.aborted, true);
  assert.equal(body.authUnavailable, true);
  assert.equal(body.operatorOverrideAllowed, false);

  const external = new AbortController();
  const cancelledPromise = fetchSlotViewerOverlay("e", external.signal, neverFetch, 10_000);
  external.abort();
  const cancelled = await withTestDeadline(cancelledPromise,
    "parent RH-014 cancellation did not settle a hung fetch");
  assert.equal(cancelled.authUnavailable, true);
  assert.equal(cancelled.loggedIn, false);
});

test("U01 abort wins even when a fetch implementation ignores AbortSignal", async () => {
  const { fetchSlotViewerOverlay } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const privileged = {
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: true, viewerXId: "old", viewerXIdNotice: null,
    slots: [{ id: "s", viewer_relation: "active", is_owned_by_viewer: true }],
  };
  // Promise resolves after timeout without observing the signal: fail closed.
  const lateResponse = async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { ok: true, status: 200, json: async () => privileged };
  };
  const late = await fetchSlotViewerOverlay("e", undefined, lateResponse, 2);
  assert.equal(late.authUnavailable, true);
  assert.equal(late.canReserveSlot, false);
  assert.deepEqual(late.slots, []);

  // Also reject when only the body parsing completes after the deadline.
  const slowJson = async () => ({ ok: true, status: 200, json: async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
    return privileged;
  } });
  const body = await fetchSlotViewerOverlay("e", undefined, slowJson, 2);
  assert.equal(body.authUnavailable, true);
  assert.equal(body.operatorOverrideAllowed, false);

  // Caller cancellation with a fetch that ignores its signal is also safe.
  const controller = new AbortController();
  const pending = fetchSlotViewerOverlay("e", controller.signal, lateResponse, 100);
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.canReserveSlot, false);
});

test("U01 viewer patches retain public base and lose write ownership on auth degradation", async () => {
  const { parseSlotViewerOverlay, mergeViewerSlotOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const overlay = parseSlotViewerOverlay({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "active", viewerXIdNotice: null,
    slots: [
      { id: "a", display_name: "me", reserved_x_id: "private-reserved",
        profile_x_user_id: "active", submitted_icon_url: "https://private.invalid/icon",
        group_key: "own-group", x_user_id: "active",
        is_owned_by_viewer: true, viewer_relation: "active" },
      { id: "NOT_IN_PUBLIC_BASE", is_owned_by_viewer: true, viewer_relation: "active" },
      { id: "b", viewer_relation: "bad", is_owned_by_viewer: true },
    ],
  });
  assert.ok(overlay);
  assert.equal(overlay.slots.length, 2, "invalid slot patch filtered");
  const base = [{ id: "a", display_name: "public", group_key: "public-group" }, { id: "b" }];
  const merged = mergeViewerSlotOverlay(base, overlay, true);
  assert.equal(merged.length, 2, "no private-only rows are added");
  assert.equal(merged[0].display_name, "me");
  assert.equal(merged[0].group_key, "public-group", "CURRENT public_name group is authoritative");
  assert.equal(merged[0].is_owned_by_viewer, true);
  assert.equal(merged[1].is_owned_by_viewer, false);
  const locked = mergeViewerSlotOverlay(base, overlay, false);
  assert.equal(locked[0].is_owned_by_viewer, false);
  assert.equal(locked[0].display_name, "public", "only public base name remains");
  assert.equal(locked[0].group_key, "public-group", "no private opaque group");
  assert.equal(locked[0].viewer_relation, "none");
  for (const key of ["reserved_x_id", "profile_x_user_id", "submitted_icon_url", "x_user_id"]) {
    assert.equal(locked[0][key] ?? null, null, `denied viewer must not expose ${key}`);
  }
  assert.equal(merged[0].x_user_id, "active", "permitted viewer still receives scoped data");
  assert.equal(merged[0].profile_x_user_id, "active");
});

test("U01 Active X changed event invalidates old identity before refetch resolves", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { useEventSlotsViewer } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://flamenode.net/event/e/slots" });
  const domKeys = ["window", "document", "navigator", "HTMLElement", "Node"];
  const previousDom = new Map(domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true, value: dom.window[key],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const previousFetch = globalThis.fetch;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const makeOverlay = (id) => ({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: id, viewerXIdNotice: null,
    slots: [{ id: "s", viewer_relation: "active", is_owned_by_viewer: true, x_user_id: id }],
  });
  const requests = [];
  globalThis.fetch = async (_url, init) => new Promise((resolve) => {
    requests.push({ resolve, signal: init.signal });
  });
  const baseSlots = [{ id: "s" }];
  let snapshot;
  const Harness = () => {
    snapshot = useEventSlotsViewer("e", baseSlots, true);
    return React.createElement("div");
  };
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await React.act(async () => root.render(React.createElement(Harness)));
    assert.equal(requests.length, 1);
    await React.act(async () => {
      requests[0].resolve({ ok: true, status: 200, json: async () => makeOverlay("old") });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(snapshot.canTakeSlot, true);
    assert.equal(snapshot.slots[0].is_owned_by_viewer, true);
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 2);
    assert.equal(snapshot.loading, true);
    assert.equal(snapshot.canTakeSlot, false);
    assert.equal(snapshot.slots[0].is_owned_by_viewer, false);
    await React.act(async () => {
      requests[1].resolve({ ok: true, status: 200, json: async () => makeOverlay("new") });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(snapshot.overlay.viewerXId, "new");
    assert.equal(snapshot.slots[0].x_user_id, "new");
    // When an older request ignores AbortSignal, its late response must not
    // restore the previous viewer's ownership after a subsequent X switch.
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 4);
    await React.act(async () => {
      requests[3].resolve({ ok: true, status: 200, json: async () => makeOverlay("latest") });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(snapshot.overlay.viewerXId, "latest");
    await React.act(async () => {
      requests[2].resolve({ ok: true, status: 200, json: async () => makeOverlay("stale") });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.equal(snapshot.overlay.viewerXId, "latest", "stale response must not restore ownership");
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of previousDom) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    globalThis.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    dom.window.close();
  }
});

test("U03h mutation receipts expire on Active X refresh, public snapshot, event and unmount", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { useEventSlotsViewer } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://flamenode.net/event/e/slots" });
  const domKeys = ["window", "document", "navigator", "HTMLElement", "Node"];
  const previousDom = new Map(domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true, value: dom.window[key],
    });
  }
  const { createRoot } = await import("react-dom/client");
  const previousFetch = globalThis.fetch;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const makeOverlay = (id) => ({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: id, viewerXIdNotice: null,
    slots: [{ id: "s", viewer_relation: "active", is_owned_by_viewer: true, x_user_id: id }],
  });
  const requests = [];
  globalThis.fetch = async (_url, init) => new Promise((resolve) => {
    requests.push({ resolve, signal: init.signal });
  });
  let baseSlots = [{ id: "s" }];
  let eventId = "e";
  let snapshot;
  const Harness = () => {
    snapshot = useEventSlotsViewer(eventId, baseSlots, true);
    return React.createElement("div");
  };
  const root = createRoot(dom.window.document.getElementById("root"));
  const render = () => React.act(async () => root.render(React.createElement(Harness)));
  const settle = (index, overlay) => React.act(async () => {
    requests[index].resolve({ ok: true, status: 200, json: async () => overlay });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  try {
    await render();
    assert.equal(snapshot.captureMutationReceipt(), null, "pending cannot authorize a UI receipt");
    await settle(0, makeOverlay("same"));
    const oldCapture = snapshot.captureMutationReceipt;
    const first = oldCapture();
    assert.equal(typeof first, "function");
    assert.equal(first(), true);
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
      assert.equal(first(), false, "invalidate before React commits a refresh");
      assert.equal(oldCapture(), null, "a stale handler cannot capture the next receipt");
    });
    assert.equal(snapshot.captureMutationReceipt(), null);
    await settle(1, makeOverlay("same"));
    const second = snapshot.captureMutationReceipt();
    assert.equal(second(), true);
    assert.equal(first(), false, "same Active X string must not revive old receipt");
    assert.equal(oldCapture(), null);

    // A new public array can describe the same slot ID owned by a different viewer.
    baseSlots = [{ id: "s" }];
    await render();
    assert.equal(second(), false);
    assert.equal(snapshot.captureMutationReceipt(), null);
    await settle(2, makeOverlay("same"));
    const third = snapshot.captureMutationReceipt();
    assert.equal(third(), true);

    // An event can reuse both its slot IDs and the same Active X string.
    eventId = "other";
    await render();
    assert.equal(third(), false);
    await settle(3, makeOverlay("same"));
    const other = snapshot.captureMutationReceipt();
    assert.equal(other(), true);
    eventId = "e";
    await render();
    assert.equal(other(), false);
    await settle(4, makeOverlay("same"));
    const returned = snapshot.captureMutationReceipt();
    assert.equal(returned(), true);
    assert.equal(third(), false);

    // An explicit refresh fences synchronous old callbacks; a denied result
    // cannot provide a receipt even when it echoes a prior X ID.
    await React.act(async () => {
      snapshot.refresh();
      assert.equal(returned(), false);
    });
    await settle(5, { ...makeOverlay("same"), isBanned: true });
    assert.equal(snapshot.captureMutationReceipt(), null);
    await React.act(async () => snapshot.refresh());
    await settle(6, makeOverlay("same"));
    const beforeOverflow = snapshot.captureMutationReceipt();
    assert.equal(beforeOverflow(), true);
    await React.act(async () => snapshot.refresh());
    const oversized = { ...makeOverlay("same"),
      slots: Array.from({ length: 101 }, (_, i) => ({
        ...makeOverlay("same").slots[0], id: i === 0 ? "s" : "extra-" + i,
        display_name: "PRIVATE_OVERFLOW",
      })) };
    await settle(7, oversized);
    assert.equal(beforeOverflow(), false);
    assert.equal(snapshot.overlay.authUnavailable, true);
    assert.equal(snapshot.canTakeSlot, false);
    assert.equal(snapshot.canManageOwnSlots, false);
    assert.equal(snapshot.slots[0].is_owned_by_viewer, false);
    assert.equal(snapshot.slots[0].display_name, null);
    assert.equal(snapshot.captureMutationReceipt(), null);
    assert.equal(requests.length, 8, "no automatic extra GET after an impossible receipt");
    await React.act(async () => snapshot.refresh());
    await settle(8, makeOverlay("same"));
    const final = snapshot.captureMutationReceipt();
    assert.equal(final(), true);
    assert.equal(beforeOverflow(), false);
    // Render an empty tree to unmount the hook before the final root cleanup.
    await React.act(async () => root.render(null));
    assert.equal(final(), false);
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of previousDom) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    globalThis.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    dom.window.close();
  }
});


test("U03i RH-014 overlay and mutation receipts cannot revive on pending A-B-A or persisted pagehide/pageshow", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { useEventSlotsViewer } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://flamenode.net/event/e/slots" });
  const domKeys = ["window", "document", "navigator", "HTMLElement", "Node"];
  const previousDom = new Map(domKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  }
  const { createRoot } = await import("react-dom/client");
  const previousFetch = globalThis.fetch;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const makeOverlay = label => ({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: false,
    operatorOverrideAllowed: false, viewerXId: null, viewerXIdNotice: label,
    slots: [{ id: "s", viewer_relation: "unassigned", is_owned_by_viewer: true,
      display_name: label, group_key: "private-" + label }],
  });
  const requests = [];
  globalThis.fetch = async (url, init) => new Promise(resolve => {
    requests.push({ url, init, resolve });
  });
  const original = [{ id: "s", display_name: "public" }];
  const alternate = [{ id: "s", display_name: "public" }];
  let baseSlots = original, eventId = "a", snapshot;
  const frames = [];
  const Harness = () => {
    snapshot = useEventSlotsViewer(eventId, baseSlots, true);
    const view = snapshot;
    React.useLayoutEffect(() => {
      frames.push({ eventId, baseSlots, notice: view.overlay.viewerXIdNotice,
        rawSlots: view.overlay.slots.length, name: view.slots[0].display_name,
        owned: view.slots[0].is_owned_by_viewer, group: view.slots[0].group_key,
        take: view.canTakeSlot, manage: view.canManageOwnSlots,
        receipt: view.captureMutationReceipt() !== null, loading: view.loading });
    });
    return React.createElement("div", null, view.overlay.viewerXIdNotice, view.slots[0].display_name);
  };
  const root = createRoot(dom.window.document.getElementById("root"));
  const render = () => React.act(async () => root.render(React.createElement(Harness)));
  const settle = (request, label) => React.act(async () => {
    request.resolve({ ok: true, status: 200, json: async () => makeOverlay(label) });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  const assertHidden = start => {
    assert.ok(frames.length > start);
    for (const frame of frames.slice(start)) {
      assert.equal(frame.notice, null);
      assert.equal(frame.rawSlots, 0);
      assert.equal(frame.name, "public");
      assert.equal(frame.owned, false);
      assert.equal(frame.group, null);
      assert.equal(frame.take, false);
      assert.equal(frame.manage, false);
      assert.equal(frame.receipt, false);
      assert.equal(frame.loading, true);
    }
    assert.equal(snapshot.captureMutationReceipt(), null);
  };
  const pageTransition = (type, persisted) => {
    const event = new dom.window.Event(type);
    Object.defineProperty(event, "persisted", { value: persisted });
    dom.window.dispatchEvent(event);
  };
  const pageShow = persisted => pageTransition("pageshow", persisted);
  const pageHide = persisted => pageTransition("pagehide", persisted);
  try {
    await render();
    assert.equal(requests.length, 1);
    await settle(requests[0], "old-a");
    const first = snapshot.captureMutationReceipt();
    assert.equal(first(), true);
    assert.equal(snapshot.overlay.viewerXIdNotice, "old-a");
    // A and B share the very same array; return while B is still pending.
    let start = frames.length;
    eventId = "b";
    await render();
    assertHidden(start);
    assert.equal(first(), false);
    const obsolete = requests[1];
    start = frames.length;
    eventId = "a";
    await render();
    assertHidden(start);
    assert.equal(obsolete.init.signal.aborted, true);
    assert.equal(requests.length, 3);
    assert.equal(requests[2].url, "/api/events/a/slots/viewer-overlay");
    await settle(obsolete, "late-b");
    assertHidden(start);
    await settle(requests[2], "fresh-a");
    assert.equal(snapshot.overlay.viewerXIdNotice, "fresh-a");
    assert.equal(snapshot.slots[0].display_name, "fresh-a");
    const second = snapshot.captureMutationReceipt();
    assert.equal(second(), true);
    assert.equal(first(), false);

    // The same event with a public-array A-B-A transition also retires raw data.
    start = frames.length;
    baseSlots = alternate;
    await render();
    assertHidden(start);
    start = frames.length;
    baseSlots = original;
    await render();
    assertHidden(start);
    assert.equal(requests.length, 5);
    assert.equal(requests[3].init.signal.aborted, true);
    await settle(requests[3], "late-array");
    assertHidden(start);
    await settle(requests[4], "fresh-array");
    const third = snapshot.captureMutationReceipt();
    assert.equal(third(), true);
    assert.equal(second(), false);

    // Ordinary pageshow is a control; a real persisted signal retires the
    // null-X viewer receipt synchronously even without a prop change.
    await React.act(async () => pageShow(false));
    assert.equal(requests.length, 5);
    assert.equal(third(), true);
    assert.equal(snapshot.overlay.viewerXIdNotice, "fresh-array");
    start = frames.length;
    await React.act(async () => {
      pageShow(true);
      assert.equal(third(), false);
    });
    assertHidden(start);
    assert.equal(requests.length, 6);
    await settle(requests[5], "new-owner");
    assert.equal(snapshot.overlay.viewerXIdNotice, "new-owner");
    const fourth = snapshot.captureMutationReceipt();
    assert.equal(fourth(), true);
    start = frames.length;
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
      assert.equal(fourth(), false);
    });
    assertHidden(start);
    assert.equal(requests.length, 7);
    await settle(requests[6], "new-active");
    assert.equal(snapshot.overlay.viewerXIdNotice, "new-active");
    const last = snapshot.captureMutationReceipt();
    assert.equal(last(), true);
    // Loaded viewer: nonpersisted hide is a control. Persisted hide must
    // synchronously remove the private DTO and commit the public-only DOM.
    await React.act(async () => pageHide(false));
    assert.equal(last(), true);
    assert.equal(requests.length, 7);
    start = frames.length;
    await React.act(async () => {
      pageHide(true);
      assert.equal(last(), false);
      assert.equal(snapshot.captureMutationReceipt(), null);
      assert.equal(snapshot.overlay.viewerXIdNotice, null);
      assert.equal(dom.window.document.getElementById("root").textContent, "public");
      assert.equal(requests.length, 7);
    });
    assertHidden(start);
    // A public-data refresh, changed Active X and duplicate pagehide while
    // frozen must not start a private request or revive the old receipt.
    baseSlots = alternate;
    await render();
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
      pageHide(true);
      pageShow(false);
    });
    assertHidden(start);
    assert.equal(requests.length, 7);
    await React.act(async () => pageShow(true));
    assertHidden(start);
    assert.equal(requests.length, 8);
    await settle(requests[7], "after-hide");
    assert.equal(snapshot.overlay.viewerXIdNotice, "after-hide");
    const restored = snapshot.captureMutationReceipt();
    assert.equal(restored(), true);
    assert.equal(last(), false);
    // Pending viewer: hide aborts the GET immediately. Even if its custom
    // fetcher resolves before pageshow, the private response stays retired.
    await React.act(async () => snapshot.refresh());
    assert.equal(restored(), false);
    assert.equal(requests.length, 9);
    const held = requests[8];
    start = frames.length;
    await React.act(async () => {
      pageHide(true);
      assert.equal(held.init.signal.aborted, true);
    });
    assertHidden(start);
    await settle(held, "late-hidden");
    assertHidden(start);
    assert.equal(requests.length, 9);
    await React.act(async () => pageShow(true));
    assert.equal(requests.length, 10);
    assertHidden(start);
    await settle(requests[9], "fresh-restored");
    assert.equal(snapshot.overlay.viewerXIdNotice, "fresh-restored");
    const finalReceipt = snapshot.captureMutationReceipt();
    assert.equal(finalReceipt(), true);
    await React.act(async () => root.render(null));
    assert.equal(finalReceipt(), false);
    pageShow(true);
    assert.equal(requests.length, 10);
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of previousDom) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    globalThis.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    dom.window.close();
  }
});

test("U01 SSR / JS-disabled public page contains only a safe notice, never reservation controls", async () => {
  const React = (await import("react")).default;
  const { renderToString } = await import("react-dom/server");
  const { EventSlotsViewerIsland } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const html = renderToString(React.createElement(EventSlotsViewerIsland, {
    eventId: "e",
    baseSlots: [{ id: "s" }],
    accepting: false,
    eventStatus: "ended",
    children: (viewer) => React.createElement("span", null,
      viewer.canTakeSlot ? "reserve" : "display-only"),
  }));
  assert.match(html, /終了済みのため新規確保はできません/);
  assert.match(html, /display-only/);
  assert.doesNotMatch(html, /<button|reserve|viewerXId/i);
});

test("U03k host serializes mutations and reconciles only a committed current viewer", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { EventSlotsViewerIsland } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://flamenode.net/event/e/slots",
  });
  const domKeys = ["window", "document", "navigator", "HTMLElement", "Node"];
  const previousDom = new Map(domKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  }
  const { createRoot } = await import("react-dom/client");
  const previousFetch = globalThis.fetch;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const requests = [];
  globalThis.fetch = async (_url, init) => new Promise(resolve => requests.push({ resolve, init }));
  const makeOverlay = id => ({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: id, viewerXIdNotice: null,
    slots: [{ id: "s", viewer_relation: "active", is_owned_by_viewer: true, x_user_id: id }],
  });
  const baseSlots = [{ id: "s" }];
  let snapshot;
  let runMutation;
  let publicReads = 0;
  let publicReadResult = true;
  let holdPublicRead = false;
  const pendingPublicReads = [];
  let mutationCalls = 0;
  const outcomes = [];
  const navigations = [];
  const refreshPublic = async () => {
    publicReads += 1;
    if (holdPublicRead) return new Promise(resolve => pendingPublicReads.push(resolve));
    return publicReadResult;
  };
  const onNavigate = path => navigations.push(path);
  const onOutcome = (outcome, isCurrent) => outcomes.push({
    kind: outcome.kind, message: outcome.message, current: isCurrent(),
  });
  let speculativeReads = 0;
  let suspendedRenders = 0;
  const never = new Promise(() => {});
  const speculativeRefreshPublic = async () => {
    speculativeReads += 1;
    return true;
  };
  const Suspend = () => {
    suspendedRenders += 1;
    throw never;
  };
  const Harness = ({ speculative = false }) => React.createElement(EventSlotsViewerIsland, {
    eventId: "e", baseSlots, accepting: true, eventStatus: "open",
    refreshPublic: speculative ? speculativeRefreshPublic : refreshPublic, onNavigate,
  }, viewer => {
    snapshot = viewer;
    runMutation = viewer.runMutation;
    return speculative
      ? React.createElement(Suspend)
      : React.createElement("div", null, viewer.loading ? "loading" : "ready");
  });
  const root = createRoot(dom.window.document.getElementById("root"));
  const tree = (speculative = false) => React.createElement(
    React.Suspense, { fallback: React.createElement("div", null, "suspended") },
    React.createElement(Harness, { speculative }),
  );
  const render = () => React.act(async () => {
    root.render(tree());
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  const settleOverlay = (index, id) => React.act(async () => {
    requests[index].resolve({ ok: true, status: 200, json: async () => makeOverlay(id) });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  const presentation = { operation: "reserve", requestedCount: 1, canPost: true };

  try {
    await render();
    assert.equal(requests.length, 1);
    await settleOverlay(0, "x1");
    assert.equal(snapshot.canManageOwnSlots, true);
    const firstReceipt = snapshot.captureMutationReceipt();
    assert.equal(firstReceipt(), true);

    let resolveFirst;
    let firstResult;
    let duplicate;
    await React.act(async () => {
      const firstPromise = runMutation(presentation, () => {
        mutationCalls += 1;
        return new Promise(resolve => { resolveFirst = resolve; });
      }, onOutcome);
      duplicate = await runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 200, result: { ok: true, slotId: "s" } };
      }, onOutcome);
      assert.equal(duplicate.kind, "busy");
      assert.equal(mutationCalls, 1, "single-flight must not issue a second POST");
      resolveFirst({ status: 200, result: { ok: true, slotId: "s" } });
      firstResult = await firstPromise;
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(firstResult.kind, "settled");
    assert.equal(firstResult.outcome.kind, "success");
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].current, true, "current result callback runs under its receipt");
    assert.equal(firstReceipt(), false, "the post-mutation refresh retires the old receipt");
    assert.equal(publicReads, 1, "success performs one RH-020 read");
    assert.equal(requests.length, 2, "success is followed by one RH-014 read");
    await settleOverlay(1, "x1");

    let resolveStale;
    let stalePromise;
    let staleResult;
    await React.act(async () => {
      stalePromise = runMutation(presentation, () => {
        mutationCalls += 1;
        return new Promise(resolve => { resolveStale = resolve; });
      }, onOutcome);
    });
    const oldReceipt = snapshot.captureMutationReceipt();
    assert.equal(oldReceipt(), true);
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(oldReceipt(), false);
    assert.equal(requests.length, 3);
    await React.act(async () => {
      resolveStale({ status: 200, result: { ok: true, slotId: "s" } });
      staleResult = await stalePromise;
    });
    assert.equal(staleResult.kind, "stale");
    assert.equal(publicReads, 1, "no successor read starts before a current receipt commits");
    assert.equal(outcomes.length, 1, "stale success cannot update successor UI");

    await settleOverlay(2, "x2");
    assert.equal(publicReads, 2, "the new committed viewer performs a fresh RH-020 read");
    assert.equal(requests.length, 4, "the current host follows with one RH-014 read");
    await settleOverlay(3, "x2");

    let resolveStaleGuard;
    let staleGuardPromise;
    let staleGuardResult;
    await React.act(async () => {
      staleGuardPromise = runMutation(presentation, () => {
        mutationCalls += 1;
        return new Promise(resolve => { resolveStaleGuard = resolve; });
      }, onOutcome);
    });
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 5);
    await React.act(async () => {
      resolveStaleGuard({ status: 403, result: { ok: false, reason: "tos_required", message: "terms" } });
      staleGuardResult = await staleGuardPromise;
    });
    assert.equal(staleGuardResult.kind, "stale");
    assert.equal(navigations.length, 0, "a stale guard cannot navigate the successor");
    assert.equal(publicReads, 2, "a stale guard does not refresh either read");
    await settleOverlay(4, "x3");

    let redirectResult;
    await React.act(async () => {
      redirectResult = await runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 403, result: { ok: false, reason: "tos_required", message: "terms" } };
      }, onOutcome);
    });
    assert.equal(redirectResult.kind, "settled");
    assert.equal(redirectResult.outcome.kind, "redirect");
    assert.deepEqual(navigations, ["/onboarding?next=%2Fevent%2Fe%2Fslots"]);
    assert.equal(publicReads, 2, "a current guard redirects without mutation refresh");

    publicReadResult = true;
    let conflictResult;
    await React.act(async () => {
      conflictResult = await runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 409, result: { ok: false, reason: "slot_conflict", message: "conflict" } };
      }, onOutcome);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(conflictResult.kind, "settled");
    assert.equal(conflictResult.outcome.kind, "failure");
    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[1].kind, "failure");
    assert.equal(publicReads, 3, "typed 409 performs one RH-020 read");
    assert.equal(requests.length, 6, "typed 409 is followed by one RH-014 read");
    assert.equal(mutationCalls, 5, "no mutation path retries its POST");
    await settleOverlay(5, "x3");

    // A stale mutation settles under x4, whose public reconciliation is held.
    // x5 commits before that read settles. The reconciliation must wake again
    // even though the x5 commit's effect already observed pending=false.
    let resolveLate;
    let latePromise;
    let lateResult;
    await React.act(async () => {
      latePromise = runMutation(presentation, () => {
        mutationCalls += 1;
        return new Promise(resolve => { resolveLate = resolve; });
      }, onOutcome);
    });
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 7);
    await settleOverlay(6, "x4");
    holdPublicRead = true;
    await React.act(async () => {
      resolveLate({ status: 200, result: { ok: true, slotId: "s" } });
    });
    assert.equal(publicReads, 4);
    assert.equal(pendingPublicReads.length, 1);
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 8);
    await settleOverlay(7, "x5");
    assert.equal(publicReads, 4, "no overlapping stale reconciliation");
    await React.act(async () => {
      pendingPublicReads[0](true);
      lateResult = await latePromise;
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(lateResult.kind, "stale");
    assert.equal(publicReads, 5, "already-committed successor must not lose the read wakeup");
    assert.equal(pendingPublicReads.length, 2);
    assert.equal(requests.length, 8, "obsolete public completion cannot refresh x5 private state");

    // The original mutation has returned, but its deferred reconciliation
    // still owns the successor read. A new POST must not overtake that read.
    let duringReconcile;
    await React.act(async () => {
      duringReconcile = await runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 200, result: { ok: true, slotId: "s" } };
      }, onOutcome);
    });
    assert.equal(duringReconcile.kind, "busy");
    assert.equal(mutationCalls, 6, "no POST while successor reconciliation is pending");
    assert.equal(publicReads, 5, "no competing RH-020 read while reconciliation is pending");
    assert.equal(requests.length, 8, "no competing RH-014 read while reconciliation is pending");

    await React.act(async () => {
      pendingPublicReads[1](true);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(requests.length, 9);
    await settleOverlay(8, "x5");
    assert.equal(outcomes.length, 2, "stale outcome is not delivered to successor");
    assert.equal(navigations.length, 1);
    assert.equal(mutationCalls, 6, "reconciliation never retries the POST");

    // A current result callback can retire the receipt synchronously.
    // Its requested read-only refresh is still owed by the new host receipt.
    holdPublicRead = false;
    publicReadResult = true;
    let callbackResult;
    await React.act(async () => {
      callbackResult = await runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 200, result: { ok: true, slotId: "s" } };
      }, (outcome, isCurrent) => {
        assert.equal(outcome.kind, "success");
        assert.equal(isCurrent(), true);
        dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
        assert.equal(isCurrent(), false);
      });
    });
    assert.equal(callbackResult.kind, "settled");
    assert.equal(publicReads, 5, "do not read under the retired receipt");
    assert.equal(requests.length, 10);
    await settleOverlay(9, "x6");
    assert.equal(publicReads, 6);
    assert.equal(requests.length, 11, "current successor gets a fresh private read");
    await settleOverlay(10, "x6");
    assert.equal(mutationCalls, 7);

    // A throwing presentation callback is not proof the POST failed. Keep
    // the original error observable while retiring the committed snapshot.
    const presentationError = new Error("presentation callback failed");
    const beforeThrow = snapshot.captureMutationReceipt();
    await React.act(async () => {
      await assert.rejects(runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 200, result: { ok: true, slotId: "s" } };
      }, (outcome, isCurrent) => {
        assert.equal(outcome.kind, "success");
        assert.equal(isCurrent(), true);
        throw presentationError;
      }), error => error === presentationError);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(mutationCalls, 8, "throwing callback cannot replay a successful POST");
    assert.equal(publicReads, 7, "successful write still owes one RH-020 read");
    assert.equal(requests.length, 12, "successful write still owes one RH-014 read");
    assert.equal(beforeThrow(), false, "throwing callback cannot retain a stale receipt");
    await settleOverlay(11, "x6");

    // If the callback retires its receipt and then throws, reconciliation
    // must wait for the successor rather than reading under the old identity.
    await React.act(async () => {
      await assert.rejects(runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 409, result: { ok: false, reason: "slot_conflict", message: "conflict" } };
      }, (outcome, isCurrent) => {
        assert.equal(outcome.kind, "failure");
        assert.equal(isCurrent(), true);
        dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
        assert.equal(isCurrent(), false);
        throw presentationError;
      }), error => error === presentationError);
    });
    assert.equal(mutationCalls, 9);
    assert.equal(publicReads, 7, "retired receipt cannot start a public read");
    assert.equal(requests.length, 13);
    await settleOverlay(12, "x7");
    assert.equal(publicReads, 8, "successor retains the conflict reconciliation");
    assert.equal(requests.length, 14);
    await settleOverlay(13, "x7");

    // A non-refresh denial retains its normal read-free policy even when
    // presentation throws. The host must also release its single-flight lock.
    await React.act(async () => {
      await assert.rejects(runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 400, result: { ok: false, message: "invalid" } };
      }, () => { throw presentationError; }), error => error === presentationError);
    });
    assert.equal(publicReads, 8);
    assert.equal(requests.length, 14);
    assert.equal(mutationCalls, 10);
    let afterThrow;
    await React.act(async () => {
      afterThrow = await runMutation(presentation, async () => {
        mutationCalls += 1;
        return { status: 400, result: { ok: false, message: "invalid" } };
      });
    });
    assert.equal(afterThrow.kind, "settled");
    assert.equal(mutationCalls, 11, "lock released after callback exception");
    assert.equal(publicReads, 8);
    assert.equal(requests.length, 14);

    // A concurrent transition can render a different public-read port without
    // committing it. A late stale write still belongs to the committed host.
    let resolveSpeculativeWrite;
    let speculativeWrite;
    await React.act(async () => {
      speculativeWrite = runMutation(presentation, () => {
        mutationCalls += 1;
        return new Promise(resolve => { resolveSpeculativeWrite = resolve; });
      }, onOutcome);
    });
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 15);
    await settleOverlay(14, "x8");
    const committedReceipt = snapshot.captureMutationReceipt();
    const priorOutcomes = outcomes.length;
    assert.equal(committedReceipt(), true);
    await React.act(async () => {
      React.startTransition(() => root.render(tree(true)));
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.ok(suspendedRenders > 0, "speculative host must actually render");
    assert.equal(dom.window.document.getElementById("root").textContent, "ready",
      "transition has not committed its suspended tree");
    assert.equal(committedReceipt(), true);
    let speculativeResult;
    await React.act(async () => {
      resolveSpeculativeWrite({ status: 200, result: { ok: true, slotId: "s" } });
      speculativeResult = await speculativeWrite;
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(speculativeResult.kind, "stale");
    assert.equal(speculativeReads, 0, "never call an uncommitted RH-020 port");
    assert.equal(publicReads, 9, "committed successor owns the public reconciliation");
    assert.equal(requests.length, 16, "committed successor receives one private read");
    assert.equal(committedReceipt(), false);
    assert.equal(outcomes.length, priorOutcomes, "obsolete result is not presented");
    assert.equal(mutationCalls, 12, "no mutation replay");
    // Abandon the transition and settle the real read.
    await render();
    await settleOverlay(15, "x8");
    assert.equal(snapshot.canManageOwnSlots, true);
    assert.equal(speculativeReads, 0);
    assert.equal(publicReads, 9);
    assert.equal(requests.length, 16);

    // A generic typed 503 may follow a write; the current host must not
    // treat it as a retryable form denial. Hold the public reconciliation.
    const beforeUnknown = snapshot.captureMutationReceipt();
    const unknownMessage = "枠の状態を確定できませんでした。";
    let unknownPromise, unknownResult;
    holdPublicRead = true;
    await React.act(async () => {
      unknownPromise = runMutation(presentation, async () => {
        mutationCalls++;
        return { status: 503, result: { ok: false, message: unknownMessage } };
      }, onOutcome);
    });
    assert.equal(publicReads, 10);
    assert.equal(requests.length, 16);
    assert.equal(outcomes.at(-1).kind, "communication-error");
    assert.equal(outcomes.at(-1).message, unknownMessage);
    assert.equal(mutationCalls, 13);
    await React.act(async () => {
      const duplicate = await runMutation(presentation, async () => {
        mutationCalls++;
        throw new Error("must not issue another mutation");
      });
      assert.equal(duplicate.kind, "busy");
      pendingPublicReads.at(-1)(true);
      unknownResult = await unknownPromise;
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(unknownResult.kind, "settled");
    assert.equal(unknownResult.outcome.refresh, true);
    assert.equal(beforeUnknown(), false);
    assert.equal(requests.length, 17);
    assert.equal(mutationCalls, 13);
    await settleOverlay(16, "x8");
    holdPublicRead = false;

    // A known pre-core 503 retains its existing read-free denial policy.
    await React.act(async () => {
      const denied = await runMutation(presentation, async () => {
        mutationCalls++;
        return { status: 503, result: { ok: false, reason: "cost_guard_blocked" } };
      });
      assert.equal(denied.kind, "settled");
      assert.equal(denied.outcome.kind, "failure");
      assert.equal(denied.outcome.refresh, false);
    });
    assert.equal(publicReads, 10);
    assert.equal(requests.length, 17);
    assert.equal(mutationCalls, 14);

    // An unknown 503 from a retired viewer owes reconciliation to the
    // successor, not a stale callback, navigation, or replay.
    let resolveUnknown, retiredUnknown, retiredResult;
    const priorFeedback = outcomes.length;
    await React.act(async () => {
      retiredUnknown = runMutation(presentation, () => {
        mutationCalls++;
        return new Promise(resolve => { resolveUnknown = resolve; });
      }, onOutcome);
    });
    await React.act(async () => {
      dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT));
    });
    assert.equal(requests.length, 18);
    await React.act(async () => {
      resolveUnknown({ status: 503, result: { ok: false, reason: "unauthenticated", message: "OLD_UNKNOWN" } });
      retiredResult = await retiredUnknown;
    });
    assert.equal(retiredResult.kind, "stale");
    assert.equal(outcomes.length, priorFeedback);
    assert.equal(navigations.length, 1);
    assert.equal(publicReads, 10);
    await settleOverlay(17, "x9");
    assert.equal(publicReads, 11);
    assert.equal(requests.length, 19);
    await settleOverlay(18, "x9");
    assert.equal(mutationCalls, 15);
    assert.equal(outcomes.length, priorFeedback);
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    for (const [key, descriptor] of previousDom) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("U03p CURRENT reserve dialog count, preview, and operator warning preserve slot-part boundaries", () => {
  const slot = (id, order, status = "available", start = null) =>
    ({ id, sort_order: order, start_time: start, status });
  const base = {
    anchorId: "a", reserveCount: "3", eventMaxSlots: 2, effectiveMaxSlots: 4,
    slotGapSec: 900, operatorOverrideAllowed: true, canReserve: true,
  };
  const cases = [
    { name: "untimed order and reserved stop", rows: [slot("c", 3, "reserved"), slot("b", 2), slot("a", 1)],
      expected: [2, ["a", "b"], "2", [1, 2], true] },
    { name: "missing ordinal", rows: [slot("a", 1), slot("b", 3)],
      expected: [1, ["a"], "1", [1], true] },
    { name: "submitted neighbor", rows: [slot("a", 1), slot("b", 2, "submitted"), slot("c", 3)],
      expected: [1, ["a"], "1", [1], true] },
    { name: "effective cap separate from preview", rows: [slot("d", 4), slot("b", 2), slot("a", 1), slot("c", 3)],
      args: { effectiveMaxSlots: 2 }, expected: [2, ["a", "b", "c"], "2", [1, 2], true] },
    { name: "operator before acceptance", rows: [slot("a", 1), slot("b", 2)],
      args: { reserveCount: "1", canReserve: false }, expected: [2, [], "1", [1, 2], true] },
    { name: "ordinary user no override", rows: [slot("a", 1), slot("b", 2)],
      args: { operatorOverrideAllowed: false }, expected: [2, ["a", "b"], "2", [1, 2], false] },
    { name: "nonfinite selection", rows: [slot("a", 1), slot("b", 2)],
      args: { reserveCount: "NaN" }, expected: [2, [], "NaN", [1, 2], false] },
    { name: "missing anchor", rows: [slot("b", 2), slot("c", 3)],
      expected: [0, [], "0", [1], true] },
    { name: "anchor no longer available", rows: [slot("a", 1, "reserved"), slot("b", 2)],
      expected: [0, ["a", "b"], "0", [1], true] },
    { name: "timed part threshold inclusive", rows: [slot("a", 1, "available", 0), slot("b", 2, "available", 900), slot("c", 3, "available", 1801)],
      expected: [2, ["a", "b"], "2", [1, 2], true] },
    { name: "JST midnight cannot join even with short gap",
      rows: [slot("a", 1, "available", 53999), slot("b", 2, "available", 54000)],
      expected: [1, ["a"], "1", [1], true] },
    { name: "timed and untimed cannot join", rows: [slot("a", 1, "available", 0), slot("b", 2)],
      expected: [1, ["a"], "1", [1], true] },
  ];
  for (const { name, rows, args, expected } of cases) {
    const original = rows.slice();
    const model = deriveSlotReserveSelection({ ...base, ...args, slots: rows });
    assert.deepEqual([
      model.reserveMaxCount, model.reservePreviewSlots.map(row => row.id),
      model.nextReserveCount, model.countOptions, model.operatorOverrideRequired,
    ], expected, name);
    assert.deepEqual(rows, original, name + ": do not reorder public rows in place");
    for (const row of model.reservePreviewSlots) assert.ok(rows.includes(row), name + ": preserve row identity");
  }
});


test("U03q release/extend confirmation snapshots the original receipt and sends at most one POST", async () => {
  const { createSlotGroupConfirmation } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const srv = server(200, { ok: true });
  const presentations = [];
  let hostCalls = 0;
  const run = async (presentation, mutate) => {
    hostCalls += 1;
    presentations.push(presentation);
    await mutate();
    return { kind: "busy" }; // The receipt is consumed even if the host reports busy.
  };
  let valid = true;
  const capture = () => () => valid;
  assert.equal(createSlotGroupConfirmation("e", { operation: "release", slotId: "s" }, true, () => null), null);
  const group = createSlotGroupConfirmation("my/event", {
    operation: "release", slotId: "slot?#", group: { slotLabel: "12:00", size: 3, position: 2 },
  }, true, capture);
  assert.equal(group.title, "枠を解放しますか?");
  assert.equal(group.confirmLabel, "解放する");
  assert.equal(group.tone, "danger");
  assert.deepEqual(group.paragraphs, [
    "12:00 の枠を解放しますか？",
    "この枠は連続3枠の2枠目です。解放後は必要に応じて前後の枠が別の連続枠に分かれます。",
  ]);
  assert.equal(srv.calls.length, 0);
  assert.equal((await group.submit(run, undefined, srv.fetcher)).kind, "busy");
  assert.equal((await group.submit(run, undefined, srv.fetcher)).kind, "stale");
  assertPost(srv.calls[0], "/api/events/my%2Fevent/slots/slot%3F%23/release", undefined);
  assert.deepEqual(presentations[0], { operation: "release" });
  assert.equal(hostCalls, 1);

  const intent = { operation: "extend", slotId: "edge", direction: "backward", operatorOverrideRequired: true };
  const back = createSlotGroupConfirmation("e", intent, false, capture);
  assert.equal(back.title, "前の枠を追加しますか?");
  assert.deepEqual(back.paragraphs, ["自分のグループに前方の空き枠を 1 つ追加します。"]);
  intent.slotId = "other";
  intent.direction = "forward";
  intent.operatorOverrideRequired = false;
  await back.submit(run, undefined, srv.fetcher);
  assertPost(srv.calls[1], "/api/events/e/slots/edge/extend", {
    direction: "backward", operator_override: true,
  });
  assert.deepEqual(presentations[1], { operation: "extend", canPost: false });

  const forward = createSlotGroupConfirmation("e", intent, true, capture);
  assert.equal(forward.title, "後ろの枠を追加しますか?");
  assert.equal(forward.confirmLabel, "追加する");
  assert.equal(forward.tone, "default");
  assert.deepEqual(forward.paragraphs, ["自分のグループに後方の空き枠を 1 つ追加します。"]);
  await forward.submit(run, undefined, srv.fetcher);
  assertPost(srv.calls[2], "/api/events/e/slots/other/extend", { direction: "forward" });
  assert.deepEqual(presentations[2], { operation: "extend", canPost: true });

  const canceled = createSlotGroupConfirmation("e", { operation: "release", slotId: "s" }, true, capture);
  assert.deepEqual(canceled.paragraphs, ["この枠を解放します。よろしいですか?"]);
  canceled.cancel();
  assert.equal(canceled.isCurrent(), false);
  assert.equal((await canceled.submit(run, undefined, srv.fetcher)).kind, "stale");
  const stale = createSlotGroupConfirmation("e", intent, true, capture);
  valid = false;
  assert.equal((await stale.submit(run, undefined, srv.fetcher)).kind, "stale");
  assert.equal(hostCalls, 3);
  assert.equal(srv.calls.length, 3, "cancel and stale confirmation never dispatch");
});

test("U03q unmounted confirmation presentation exposes accessible labels and cancel/confirm controls", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createSlotGroupConfirmation, SlotGroupConfirmationDialog } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  let calls = 0;
  const props = {
    confirmation: createSlotGroupConfirmation("e", {
      operation: "extend", slotId: "s", direction: "forward", operatorOverrideRequired: false,
    }, true, () => () => true),
    runMutation: async () => { calls += 1; return { kind: "busy" }; },
    onDismiss: () => { calls += 1; },
    onSubmitted: () => { calls += 1; },
  };
  const html = renderToStaticMarkup(React.createElement(SlotGroupConfirmationDialog, props));
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /aria-labelledby=/);
  assert.match(html, /aria-describedby=/);
  assert.match(html, /後ろの枠を追加しますか/);
  assert.match(html, /キャンセル/);
  assert.match(html, /追加する/);
  const busyHtml = renderToStaticMarkup(React.createElement(SlotGroupConfirmationDialog, { ...props, busy: true }));
  assert.equal((busyHtml.match(/disabled=""/g) ?? []).length, 2);
  assert.match(busyHtml, /処理中/);
  assert.equal(renderToStaticMarkup(React.createElement(SlotGroupConfirmationDialog, {
    ...props, confirmation: null,
  })), "");
  assert.equal(calls, 0, "rendering the candidate never sends or dismisses");
});


test("U03r reserve and merge name forms retain the opening receipt and validate one explicit submission", async () => {
  const { createSlotNameForm } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const srv = server(200, { ok: true });
  let hostCalls = 0;
  const presentations = [];
  const run = async (presentation, mutate) => {
    hostCalls += 1;
    presentations.push(presentation);
    await mutate();
    return { kind: "busy" };
  };
  let current = true;
  const capture = () => () => current;
  const slots = [
    { id: "s", status: "available", start_time: null, sort_order: 1, label: "#1" },
    { id: "t", status: "available", start_time: null, sort_order: 2, label: "#2" },
    { id: "u", status: "reserved", start_time: null, sort_order: 3, label: "#3" },
  ];
  const intent = { operation: "reserve", slotId: "s", slotLabel: "#1", slots,
    eventMaxSlots: 1, effectiveMaxSlots: 4, slotGapSec: 900, operatorOverrideAllowed: true,
    canReserve: true, viewerXId: "viewer", consecutiveGuidance: "連続枠の案内" };
  assert.equal(createSlotNameForm("e", intent, true, () => null), null);
  const form = createSlotNameForm("event/one", intent, false, capture);
  slots[1].status = "reserved";
  intent.slotId = "changed";
  intent.operatorOverrideAllowed = false;
  for (const [name, count] of [[" ", "1"], ["a".repeat(81), "1"], ["name", "0"],
    ["name", "3"], ["name", "1.5"], ["name", "Infinity"], ["name", "NaN"]]) {
    assert.equal(form.submit(name, count, run, undefined, srv.fetcher).kind, "invalid");
    assert.equal(form.isCurrent(), true);
  }
  assert.equal(hostCalls, 0);
  const submitted = form.submit("  制作者  ", "2", run, undefined, srv.fetcher);
  assert.equal(submitted.kind, "submitted");
  assert.equal(form.submit("other", "1", run, undefined, srv.fetcher).kind, "stale");
  assert.equal((await submitted.result).kind, "busy");
  assertPost(srv.calls[0], "/api/events/event%2Fone/slots/s/reserve", {
    display_name: "制作者", consecutive_count: 2, operator_override: true,
  });
  assert.deepEqual(presentations[0], { operation: "reserve", requestedCount: 2, canPost: false });
  const mergeIntent = { operation: "merge", gapSlotId: "gap?#", operatorOverrideRequired: false };
  const merge = createSlotNameForm("e", mergeIntent, true, capture);
  mergeIntent.gapSlotId = "changed";
  mergeIntent.operatorOverrideRequired = true;
  assert.equal(merge.submit("", "ignored", run, undefined, srv.fetcher).kind, "invalid");
  const merged = merge.submit(" name ", "ignored", run, undefined, srv.fetcher);
  assert.equal(merged.kind, "submitted");
  await merged.result;
  assertPost(srv.calls[1], "/api/events/e/slot-groups/merge", {
    gap_slot_id: "gap?#", display_name: "name",
  });
  assert.deepEqual(presentations[1], { operation: "merge", canPost: true });
  const canceled = createSlotNameForm("e", mergeIntent, true, capture);
  canceled.cancel();
  assert.equal(canceled.submit("name", "1", run, undefined, srv.fetcher).kind, "stale");
  const retired = createSlotNameForm("e", mergeIntent, true, capture);
  current = false;
  assert.equal(retired.submit("name", "1", run, undefined, srv.fetcher).kind, "stale");
  assert.equal(hostCalls, 2);
  assert.equal(srv.calls.length, 2);
});

test("U03r unmounted reserve and merge forms render CURRENT selection guidance and accessible fields", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createSlotNameForm, SlotNameFormDialog } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  let effects = 0;
  const noop = () => { effects += 1; };
  const intent = { operation: "reserve", slotId: "s", slotLabel: "#1",
    slots: [1, 2, 3].map(n => ({ id: n === 1 ? "s" : String(n), label: "#" + n,
      status: "available", start_time: null, sort_order: n })),
    eventMaxSlots: 2, effectiveMaxSlots: 3, slotGapSec: 900, operatorOverrideAllowed: true,
    canReserve: true, viewerXId: "creator", consecutiveGuidance: "連続枠の案内",
    reservationLimitMessage: "予約上限の案内" };
  const base = {
    form: createSlotNameForm("e", intent, true, () => () => true),
    displayName: "制作者", reserveCount: "3", runMutation: async () => { effects += 1; return { kind: "busy" }; },
    onNameChange: noop, onCountChange: noop, onInvalid: noop, onDismiss: noop, onSubmitted: noop,
  };
  const render = props => renderToStaticMarkup(React.createElement(SlotNameFormDialog, { ...base, ...props }));
  const html = render({});
  for (const word of ["枠を確保", "表示名・団体名", "取得する枠数", "3枠連続で確保",
    "この選択は1作品分です", "運営権限による例外操作", "取得予定:", "取得 X ID", "@creator",
    "予約上限の案内", "確保する", "キャンセル"]) assert.ok(html.includes(word), word);
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-labelledby=/);
  assert.match(html, /maxLength="80"/i);
  assert.match(render({ busy: true }), /確保中/);
  assert.match(render({ error: "確認してください" }), /role="alert"[^>]*>確認してください/);
  const merge = createSlotNameForm("e", { operation: "merge", gapSlotId: "g", operatorOverrideRequired: true },
    false, () => () => true);
  const mergedHtml = render({ form: merge });
  assert.match(mergedHtml, /role="alertdialog"/);
  assert.match(mergedHtml, /ここを埋めて結合しますか/);
  assert.match(mergedHtml, /結合する/);
  assert.doesNotMatch(mergedHtml, /取得する枠数|取得 X ID/);
  assert.equal(render({ form: null }), "");
  assert.equal(effects, 0);
});


test("U03s reserve-name preference is scoped to the original current X receipt; merge never touches storage", async () => {
  const { createSlotNameForm } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const values = new Map([
    ["fn:lastSlotDisplayName:v2:x:alice", "Alice name"],
    ["fn:lastSlotDisplayName:v2:x:bob", "Bob name"],
    ["fn:lastSlotDisplayName", "legacy name"],
  ]);
  const reads = [], writes = [];
  const store = {
    getItem(key) { reads.push(key); return values.get(key) ?? null; },
    setItem(key, value) { writes.push([key, value]); values.set(key, value); },
  };
  const srv = server(403, { ok: false, reason: "forbidden" });
  const run = async (_presentation, mutate) => {
    await mutate();
    return { kind: "settled" };
  };
  const intent = { operation: "reserve", slotId: "s", slotLabel: "#1",
    slots: [{ id: "s", status: "available", start_time: null, sort_order: 1, label: "#1" }],
    eventMaxSlots: 1, effectiveMaxSlots: 1, slotGapSec: 900, operatorOverrideAllowed: false,
    canReserve: true, viewerXId: " @ALICE ", consecutiveGuidance: "" };
  let receiptCurrent = true;
  const capture = () => () => receiptCurrent;
  const open = (viewerXId, customStore = store) =>
    createSlotNameForm("e", { ...intent, viewerXId }, true, capture, customStore);
  const a = open(" @ALICE ");
  assert.deepEqual(reads, [], "opening controller is not a storage read");
  assert.equal(a.readInitialDisplayName(), "Alice name");
  assert.deepEqual(reads, ["fn:lastSlotDisplayName:v2:x:alice"]);
  assert.equal(a.submit(" ", "1", run, undefined, srv.fetcher).kind, "invalid");
  assert.deepEqual(writes, []);
  const submitted = a.submit("  New Alice  ", "1", run, undefined, srv.fetcher);
  await submitted.result;
  assert.deepEqual(writes, [["fn:lastSlotDisplayName:v2:x:alice", "New Alice"]]);
  assert.equal(srv.calls.length, 1, "a server denial still records the explicit attempted name");
  assert.equal(a.readInitialDisplayName(), "", "consumed dialog cannot expose cached name");
  assert.equal(open("Alice").readInitialDisplayName(), "New Alice");
  assert.equal(open("Bob").readInitialDisplayName(), "Bob name");
  const before = [reads.length, writes.length];
  for (const invalid of [null, "", " @@@ ", "bad/name", "a".repeat(21)]) {
    const noX = open(invalid);
    assert.equal(noX.readInitialDisplayName(), "");
    await noX.submit("Discord name", "1", run, undefined, srv.fetcher).result;
  }
  const merge = createSlotNameForm("e", { operation: "merge", gapSlotId: "g",
    defaultName: "Left reservation", operatorOverrideRequired: false }, true, capture, store);
  assert.equal(merge.readInitialDisplayName(), "Left reservation");
  await merge.submit("Merged name", "1", run, undefined, srv.fetcher).result;
  const busy = open("alice");
  await busy.submit("Not admitted", "1", async () => ({ kind: "busy" }), undefined, srv.fetcher).result;
  const retired = open("alice");
  receiptCurrent = false;
  assert.equal(retired.readInitialDisplayName(), "");
  assert.equal(retired.submit("Old name", "1", run, undefined, srv.fetcher).kind, "stale");
  assert.deepEqual([reads.length, writes.length], before);
  receiptCurrent = true;
  const retiredDuringRead = open("alice", { getItem() { receiptCurrent = false; return "stale secret"; },
    setItem() { assert.fail("retired storage write"); } });
  assert.equal(retiredDuringRead.readInitialDisplayName(), "");
  receiptCurrent = true;
  const unavailable = open("alice", { getItem() { throw Error("disabled"); }, setItem() { throw Error("quota"); } });
  assert.equal(unavailable.readInitialDisplayName(), "");
  const n = srv.calls.length;
  await unavailable.submit("Still usable", "1", run, undefined, srv.fetcher).result;
  assert.equal(srv.calls.length, n + 1);
  assert.equal(values.get("fn:lastSlotDisplayName"), "legacy name");
  assert.equal(values.get("fn:lastSlotDisplayName:v2:x:bob"), "Bob name");
});


test("U03t name-dialog parent retains same-receipt memory and requires explicit retry", async () => {
  const { createSlotNameDialogSession } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const intent = { operation: "reserve", slotId: "s", slotLabel: "#1",
    slots: [{ id: "s", status: "available", start_time: null, sort_order: 1, label: "#1" }],
    eventMaxSlots: 1, effectiveMaxSlots: 1, slotGapSec: 900, operatorOverrideAllowed: false,
    canReserve: true, viewerXId: "wrong", consecutiveGuidance: "" };
  let active = true, state = null;
  const writes = [], reads = [];
  const store = { getItem(key) { reads.push(key); throw Error("unavailable"); },
    setItem(key, value) { writes.push([key, value]); throw Error("quota"); } };
  const session = createSlotNameDialogSession("e", "Alice", false, true, () => active, next => { state = next; }, store);
  const srv = server(403, { ok: false });
  const denial = { kind: "settled", isCurrent: () => active,
    outcome: { kind: "failure", refresh: false, message: "拒否", reason: undefined } };
  let posts = 0;
  const run = async (_presentation, mutate) => { posts++; await mutate(); return denial; };
  assert.equal(session.open(intent), true);
  assert.equal(state.displayName, "");
  const first = state.form;
  assert.equal(first.intent.viewerXId, "Alice");
  session.setName(first, "  creator  ");
  session.setCount(first, "9");
  assert.equal(state.reserveCount, "1");
  const submitted = first.submit(state.displayName, state.reserveCount, run, undefined, srv.fetcher);
  session.observe(first, submitted.result);
  assert.equal(state.busy, true);
  assert.equal(session.open(intent), false);
  session.dismiss(first);
  assert.equal(state.form, first, "busy dismiss ignored");
  await submitted.result;
  await Promise.resolve();
  assert.notEqual(state.form, first);
  assert.equal(state.busy, false);
  assert.equal(state.error, "拒否");
  assert.equal(state.displayName, "  creator  ");
  assert.equal(posts, 1, "typed denial does not replay");
  assert.equal(first.submit("again", "1", run, undefined, srv.fetcher).kind, "stale");
  session.dismiss(state.form);
  assert.equal(state, null);
  assert.equal(session.open(intent), true);
  assert.equal(state.displayName, "creator", "same receipt memory survives quota failure");
  assert.deepEqual(writes, [["fn:lastSlotDisplayName:v2:x:alice", "creator"]]);
  assert.deepEqual(reads, ["fn:lastSlotDisplayName:v2:x:alice"]);
  const pending = state.form;
  let settle;
  const promise = new Promise(resolve => { settle = resolve; });
  session.observe(pending, promise);
  active = false;
  session.retire();
  settle(denial);
  await promise;
  await Promise.resolve();
  assert.equal(state, null);
  assert.equal(session.open(intent), false);
  const successor = createSlotNameDialogSession("e", "Alice", false, true, () => true, next => { state = next; }, store);
  successor.open(intent);
  assert.equal(state.displayName, "", "new receipt cannot revive old in-memory name");
  assert.equal(posts, 1);
  const forbidden = createSlotNameDialogSession("e", "Alice", false, false, () => true, () => assert.fail("unexpected publish"), store);
  assert.equal(forbidden.open(intent), false);
});

test("U03t name-dialog parent closes merge and never reapplies late results to replacement forms", async () => {
  const { createSlotNameDialogSession } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  let state = null;
  const session = createSlotNameDialogSession("e", null, true, true, () => true, next => { state = next; }, {
    getItem() { assert.fail("no storage"); }, setItem() { assert.fail("no storage"); },
  });
  const merge = { operation: "merge", gapSlotId: "g", defaultName: "Left", operatorOverrideRequired: false };
  session.open(merge);
  const old = state.form;
  assert.equal(state.displayName, "Left");
  let complete;
  const result = new Promise(resolve => { complete = resolve; });
  session.observe(old, result);
  assert.equal(state, null, "CURRENT merge closes immediately");
  session.open({ ...merge, gapSlotId: "next", defaultName: "New left" });
  const replacement = state;
  complete({ kind: "busy" });
  await result;
  await Promise.resolve();
  assert.equal(state, replacement);
  session.setName(old, "wrong");
  session.dismiss(old);
  assert.equal(state, replacement);
  session.retire();
  assert.equal(state, null);
});


test("U03u group action candidates use committed full groups and canonical private actor IDs", async () => {
  const { deriveSlotGroupActions } = await import("../apps/site/src/lib/slotReservation.ts");
  const row = (id, n, status = "available", group_key = null, extra = {}) => ({
    id, slot_label: "#" + n, start_time: null, sort_order: n, status,
    group_key, display_name: status === "reserved" ? "Creator" : null,
    is_owned_by_viewer: status === "reserved", viewer_relation: status === "reserved" ? "active" : "none",
    reserved_x_id: status === "reserved" ? "x" : null,
    x_user_id: status === "reserved" ? "actor" : null, ...extra,
  });
  const rows = [row("before", 1), row("l1", 2, "reserved", "left"),
    row("l2", 3, "reserved", "left"), row("gap", 4),
    row("r", 5, "reserved", "right"), row("after", 6)];
  const args = { slots: rows, slotId: "l2", canManageOwnSlots: true, publicReadCurrent: true,
    eventMaxSlots: 3, effectiveMaxSlots: 5, slotGapSec: 900,
    operatorOverrideAllowed: true, canReserve: true };
  const empty = { release: null, backward: null, forward: null, merge: null };
  const run = (changes = {}) => deriveSlotGroupActions({ ...args, ...changes });
  assert.deepEqual(run(), {
    release: { slotId: "l2", groupSize: 2, groupPosition: 2, isGroup: true },
    backward: { slotId: "l1", direction: "backward", operatorOverrideRequired: false },
    forward: { slotId: "l2", direction: "forward", operatorOverrideRequired: false },
    merge: null,
  });
  assert.deepEqual(run({ slotId: "gap" }).merge, {
    ok: true, gapSlotId: "gap", defaultName: "Creator", operatorOverrideRequired: true,
  });
  assert.deepEqual(run({ slotId: "gap", effectiveMaxSlots: 3 }).merge, {
    ok: false, overflowMessage: "結合すると4枠となり、イベント上限3枠を超えます",
  });
  assert.equal(run({ effectiveMaxSlots: 2 }).forward, null);
  assert.equal(run({ canReserve: false }).backward.operatorOverrideRequired, true);
  assert.deepEqual(run({ canManageOwnSlots: false }), empty);
  assert.deepEqual(run({ publicReadCurrent: false }), empty);
  assert.deepEqual(run({ slots: [...rows, rows[0]] }), empty);
  for (const changed of [
    { x_user_id: "different" }, { x_user_id: undefined }, { reserved_x_id: "different" },
    { is_owned_by_viewer: false, viewer_relation: "account_other" }, { status: "submitted" },
    { sort_order: 7 },
  ]) {
    assert.equal(run({ slotId: "gap", slots: rows.map(r => r.id === "r" ? { ...r, ...changed } : r) }).merge, null);
  }
  const partial = rows.map(r => r.id === "l1" ? { ...r, is_owned_by_viewer: false, viewer_relation: "account_other" } : r);
  assert.deepEqual(run({ slots: partial }), empty);
  assert.equal(run({ slotId: "gap", slots: partial }).merge, null);
  const mixedStatus = rows.map(r => r.id === "l1" ? { ...r, status: "submitted" } : r);
  assert.deepEqual(run({ slots: mixedStatus }), empty);
  assert.equal(run({ slotId: "gap", slots: mixedStatus }).merge, null);
  const nullActors = rows.map(r => r.status === "reserved" ? { ...r, x_user_id: null, reserved_x_id: null, viewer_relation: "unassigned" } : r);
  assert.equal(run({ slotId: "gap", slots: nullActors }).merge.ok, true);
  // JST midnight and timed/untimed boundaries cannot be crossed.
  const midnight = Date.UTC(2026, 10, 29, 15, 0, 0) / 1000;
  const times = [row("l", 1, "reserved", null, { start_time: midnight - 60 }),
    row("gap", 2, "available", null, { start_time: midnight }),
    row("r", 3, "reserved", null, { start_time: midnight + 60 })];
  assert.equal(run({ slots: times, slotId: "gap" }).merge, null);
  assert.equal(run({ slots: times, slotId: "l" }).forward, null);
  assert.deepEqual(rows.map(r => r.id), ["before", "l1", "l2", "gap", "r", "after"]);
});


test("U03u group action receipts use original row relations and one shared membership per group", async () => {
  const { deriveSlotGroupActions } = await import("../apps/site/src/lib/slotReservation.ts");
  const row = (id, n, status = "reserved", group_key = "g", extra = {}) => ({
    id, slot_label: "#" + n, start_time: null, sort_order: n, status,
    group_key, display_name: "Creator", is_owned_by_viewer: status === "reserved",
    viewer_relation: status === "reserved" ? "active" : "none",
    reserved_x_id: status === "reserved" ? "x" : null,
    x_user_id: status === "reserved" ? "actor" : null, ...extra,
  });
  const args = { canManageOwnSlots: true, publicReadCurrent: true, eventMaxSlots: 3,
    effectiveMaxSlots: 20, slotGapSec: 900, operatorOverrideAllowed: true, canReserve: true };
  const run = (slots, slotId) => deriveSlotGroupActions({ ...args, slots, slotId });
  const empty = { release: null, backward: null, forward: null, merge: null };
  const a = row("a", 1);
  const b = row("b", 2, "reserved", "g", { viewer_relation: "unassigned", x_user_id: null });
  const gap = row("gap", 3, "available", null);
  const c = row("c", 4, "reserved", "right");
  const rows = [c, b, gap, a];
  assert.deepEqual(run(rows, "b").release, { slotId: "b", groupSize: 2, groupPosition: 2, isGroup: true });
  assert.deepEqual(run(rows, "a").forward, { slotId: "b", direction: "forward", operatorOverrideRequired: false });
  assert.equal(run(rows, "gap").merge, null, "do not replace original null actor with display group relation");
  for (const extra of [
    { viewer_relation: "account_other", is_owned_by_viewer: false },
    { status: "submitted" },
    { is_owned_by_viewer: false },
  ]) {
    const bad = [a, { ...b, ...extra }, gap, c];
    assert.deepEqual(run(bad, "a"), empty);
    assert.equal(run(bad, "gap").merge, null);
  }
  // Deliberately oversized historical grouping, not a valid new reservation.
  // The existing release result remains intact; extension stays capped.
  const wide = Array.from({ length: 1200 }, (_, i) => row("wide-" + i, i + 1));
  const last = wide.at(-1);
  const result = run([...wide].reverse(), last.id);
  assert.deepEqual(result, { ...empty, release: {
    slotId: last.id, groupSize: 1200, groupPosition: 1200, isGroup: true,
  } });
  assert.equal(wide[0].id, "wide-0");
});

test("U03v action rows require complete raw RH-014 identity and a matching nontruncated RH-020 layout", async () => {
  const { parseSlotViewerOverlay, buildSlotActionRows } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: false, viewerXId: "creator", viewerXIdNotice: null,
  };
  const layout = [1, 2, 3].map(n => ({ id: String(n), start_time: null, sort_order: n }));
  const live = { truncated: false, slots: [
    { id: "1", status: "reserved" }, { id: "2", status: "available" }, { id: "3", status: "reserved" },
  ] };
  const owner = { id: "1", display_name: "Private", reserved_x_id: "creator", group_key: "viewer-group-1",
    x_user_id: "actor", viewer_relation: "active", is_owned_by_viewer: true };
  const other = { ...owner, id: "3", group_key: "viewer-group-2" };
  const parse = slots => parseSlotViewerOverlay({ ...flags, slots });
  const overlay = parse([owner, other]);
  const base = { layout, live, overlay, publicReadCurrent: true, canManageOwnSlots: true, visibilityMode: "anonymous" };
  const build = changes => buildSlotActionRows({ ...base, ...changes });
  const rows = build({});
  assert.equal(rows.length, 3);
  assert.equal(rows[0].x_user_id, "actor");
  assert.equal(rows[0].group_key, "viewer-group-1");
  assert.equal(rows[1].is_owned_by_viewer, false);
  assert.equal(rows[1].status, "available");
  assert.equal(rows[2].reserved_x_id, "creator");
  for (const visibilityMode of ["public_name", null, undefined, "unknown"]) assert.equal(build({ visibilityMode }), null);
  assert.equal(build({ visibilityMode: "hidden" }).length, 3);
  for (const changes of [
    { publicReadCurrent: false }, { canManageOwnSlots: false }, { live: null },
    { live: { ...live, truncated: true } }, { live: { ...live, slots: live.slots.slice(0, 2) } },
    { live: { ...live, slots: [...live.slots, live.slots[0]] } },
    { layout: [...layout, layout[0]] }, { layout: layout.slice(0, 2) },
    { overlay: { ...overlay, loggedIn: false } }, { overlay: { ...overlay, authUnavailable: true } },
    { overlay: { ...overlay, isBanned: true } }, { overlay: { ...overlay, needsTermsAcceptance: true } },
    { overlay: parse([owner, { ...other, id: "unknown" }]) },
    { overlay: parse([owner, { ...other, id: "2" }]) },
    { overlay: parse([owner, owner, other]) },
  ]) assert.equal(build(changes), null);
  for (const field of ["x_user_id", "reserved_x_id", "group_key", "display_name"]) {
    const missing = { ...owner };
    delete missing[field];
    const malformed = parse([missing, other]);
    assert.equal(malformed.slots[0].is_owned_by_viewer, true, "legacy read badge stays unchanged");
    assert.equal(malformed.actionRowsComplete, false);
    assert.equal(build({ overlay: malformed }), null);
  }
  for (const invalid of ["", " ", 123, undefined, null]) {
    assert.equal(build({ overlay: parse([{ ...owner, x_user_id: invalid }, other]) }), null);
  }
  const unassigned = { ...owner, x_user_id: null, reserved_x_id: null, viewer_relation: "unassigned" };
  assert.equal(build({ overlay: parse([unassigned, { ...unassigned, id: "3" }]) })[0].x_user_id, null);
  const { actionRowsComplete: _evidence, ...unproven } = overlay;
  assert.equal(build({ overlay: unproven }), null);
  assert.equal(parse([owner, { id: "other", viewer_relation: "bad" }]).actionRowsComplete, false);
});


test("U03w mounted name dialog retires on Active X switch and BFCache; late denial cannot overwrite successor", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { EventSlotsViewerIsland, useSlotNameDialog, useSlotGroupConfirmation } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://flamenode.net/event/e/slots",
  });
  const domKeys = ["window", "document", "navigator", "HTMLElement", "Node"];
  const previousDom = new Map(domKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true, value: dom.window[key],
  });
  const previousFetch = globalThis.fetch;
  const previousAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const gets = [], posts = [], writes = [], reads = [], outcomes = [];
  let publicReads = 0;
  const values = new Map([
    ["fn:lastSlotDisplayName:v2:x:alice", "Alice private preference"],
    ["fn:lastSlotDisplayName:v2:x:bob", "Bob private preference"],
  ]);
  const storage = {
    getItem(key) { reads.push(key); return values.get(key) ?? null; },
    setItem(key, value) { writes.push([key, value]); throw Error("quota"); },
  };
  globalThis.fetch = async (url, init) => new Promise(resolve => {
    const call = { url, init, resolve };
    if (init?.method === "POST") posts.push(call);
    else gets.push(call);
  });
  const makeOverlay = viewerXId => ({
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: false,
    viewerXId, viewerXIdNotice: null, slots: [],
  });
  const slots = [{ id: "s", status: "available", start_time: null, sort_order: 1, label: "#1" }];
  const intent = { operation: "reserve", slotId: "s", slotLabel: "#1", slots,
    eventMaxSlots: 1, effectiveMaxSlots: 1, slotGapSec: 900,
    operatorOverrideAllowed: false, canReserve: true, viewerXId: "untrusted", consecutiveGuidance: "" };
  const baseSlots = [{ id: "s" }];
  let committed, committedGroup;
  const onOutcome = outcome => outcomes.push(outcome);
  const refreshPublic = async () => { publicReads++; return true; };
  function DialogHarness({ viewer }) {
    const nameDialog = useSlotNameDialog("e", viewer, onOutcome, storage);
    const groupDialog = useSlotGroupConfirmation("e", viewer, onOutcome);
    React.useLayoutEffect(() => { committed = nameDialog; committedGroup = groupDialog; }, [nameDialog, groupDialog]);
    return React.createElement(React.Fragment, null, nameDialog.dialog, groupDialog.dialog);
  }
  function Harness() {
    return React.createElement(EventSlotsViewerIsland, {
      eventId: "e", baseSlots, accepting: true, eventStatus: "open", refreshPublic,
    }, viewer => React.createElement(DialogHarness, { viewer }));
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  const settleGet = (index, viewerXId) => React.act(async () => {
    gets[index].resolve({ ok: true, status: 200, json: async () => makeOverlay(viewerXId) });
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  const form = () => dom.window.document.querySelector("form[role='dialog']");
  const name = () => form()?.querySelector("input")?.value;
  const submit = () => form().dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  const page = (type) => {
    const event = new dom.window.Event(type);
    Object.defineProperty(event, "persisted", { value: true });
    dom.window.dispatchEvent(event);
  };
  try {
    await React.act(async () => root.render(React.createElement(Harness)));
    assert.equal(gets.length, 1);
    await React.act(async () => assert.equal(committed.open(intent), false, "pending viewer cannot open"));
    await React.act(async () => assert.equal(committedGroup.open({ operation: "release", slotId: "s" }), false));
    await settleGet(0, "Alice");
    await React.act(async () => assert.equal(committed.open(intent), true));
    const oldOpen = committed.open;
    assert.equal(name(), "Alice private preference");
    assert.equal(posts.length, 0);
    await React.act(async () => submit());
    assert.equal(posts.length, 1);
    assertPost(posts[0], "/api/events/e/slots/s/reserve", {
      display_name: "Alice private preference", consecutive_count: 1,
    });
    assert.equal(form().querySelector("button[type='submit']").disabled, true);
    assert.deepEqual(writes, [["fn:lastSlotDisplayName:v2:x:alice", "Alice private preference"]]);
    // An Active X change retires the old receipt while the POST is unresolved.
    await React.act(async () => dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT)));
    assert.equal(form(), null);
    assert.equal(gets.length, 2);
    await React.act(async () => assert.equal(oldOpen(intent), false));
    await settleGet(1, "Bob");
    await React.act(async () => assert.equal(committed.open(intent), true));
    assert.equal(name(), "Bob private preference");
    await React.act(async () => {
      posts[0].resolve({ ok: false, status: 403, json: async () => ({
        ok: false, message: "Alice old denial", reason: "forbidden",
      }) });
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(name(), "Bob private preference");
    assert.doesNotMatch(form().textContent, /Alice old denial|Alice private preference/);
    assert.equal(outcomes.length, 0, "stale typed denial must not publish");
    assert.equal(publicReads, 0, "non-refresh denial does not reconcile");
    assert.equal(gets.length, 2);
    assert.equal(posts.length, 1);
    const beforeFreeze = committed.open;
    await React.act(async () => page("pagehide"));
    assert.equal(form(), null);
    assert.equal(gets.length, 2, "frozen document must not fetch");
    await React.act(async () => assert.equal(beforeFreeze(intent), false));
    await React.act(async () => page("pageshow"));
    assert.equal(gets.length, 3);
    assert.equal(form(), null);
    await settleGet(2, "Bob");
    assert.equal(form(), null, "restoration never reopens a private dialog automatically");
    await React.act(async () => assert.equal(committed.open(intent), true));
    assert.equal(name(), "Bob private preference");
    assert.deepEqual(reads, [
      "fn:lastSlotDisplayName:v2:x:alice",
      "fn:lastSlotDisplayName:v2:x:bob",
      "fn:lastSlotDisplayName:v2:x:bob",
    ]);
    assert.equal(posts.length, 1, "no replay across viewer switch or BFCache");

    // U03x: the release/extend parent uses the same committed viewer scope.
    // Synthetic intents exercise lifecycle only, not canonical group admission.
    await React.act(async () => form().querySelector("button[type='button']").click());
    const groupDialog = () => dom.window.document.querySelector("[role='alertdialog']");
    const groupConfirm = () => Array.from(groupDialog().querySelectorAll("button")).at(-1).click();
    const release = { operation: "release", slotId: "s",
      group: { slotLabel: "Bob old group", size: 2, position: 1 } };
    const extend = { operation: "extend", slotId: "s", direction: "forward", operatorOverrideRequired: false };
    await React.act(async () => assert.equal(committedGroup.open(release), true));
    assert.match(groupDialog().textContent, /Bob old group/);
    assert.equal(posts.length, 1, "open does not submit");
    // Replacing a confirmation retires the prior one. Escape is cancel only.
    await React.act(async () => assert.equal(committedGroup.open(extend), true));
    assert.doesNotMatch(groupDialog().textContent, /Bob old group/);
    await React.act(async () => dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" })));
    assert.equal(groupDialog(), null);
    assert.equal(posts.length, 1);
    await React.act(async () => assert.equal(committedGroup.open(release), true));
    const oldGroupOpen = committedGroup.open;
    await React.act(async () => groupConfirm());
    assert.equal(groupDialog(), null, "CURRENT closes on confirm before result");
    assert.equal(posts.length, 2);
    assertPost(posts[1], "/api/events/e/slots/s/release", undefined);
    await React.act(async () => dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT)));
    assert.equal(groupDialog(), null);
    assert.equal(gets.length, 4);
    await React.act(async () => assert.equal(oldGroupOpen(release), false));
    await settleGet(3, "Alice");
    await React.act(async () => assert.equal(committedGroup.open(extend), true));
    assert.match(groupDialog().textContent, /後ろの枠/);
    await React.act(async () => {
      posts[1].resolve({ ok: false, status: 403, json: async () => ({
        ok: false, message: "Bob old denial", reason: "forbidden",
      }) });
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.match(groupDialog().textContent, /後ろの枠/);
    assert.doesNotMatch(groupDialog().textContent, /Bob old denial|Bob old group/);
    assert.equal(outcomes.length, 0);
    assert.equal(publicReads, 0);
    const beforeGroupFreeze = committedGroup.open;
    await React.act(async () => page("pagehide"));
    assert.equal(groupDialog(), null);
    assert.equal(gets.length, 4);
    await React.act(async () => assert.equal(beforeGroupFreeze(release), false));
    await React.act(async () => page("pageshow"));
    assert.equal(gets.length, 5);
    await settleGet(4, "Alice");
    assert.equal(groupDialog(), null, "restoration never reopens a confirmation");
    await React.act(async () => assert.equal(committedGroup.open(extend), true));
    await React.act(async () => groupConfirm());
    assert.equal(groupDialog(), null);
    assert.equal(posts.length, 3);
    assertPost(posts[2], "/api/events/e/slots/s/extend", { direction: "forward" });
    await React.act(async () => {
      posts[2].resolve({ ok: false, status: 403, json: async () => ({
        ok: false, message: "current denial", reason: "forbidden",
      }) });
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    assert.equal(groupDialog(), null);
    assert.equal(outcomes.length, 1, "current typed denial is presented by the host");
    assert.equal(publicReads, 0);
    assert.equal(gets.length, 5);
    assert.equal(posts.length, 3, "no implicit retry or replay");
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousAct;
    for (const [key, descriptor] of previousDom) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("MIG-0514 RH-014 rejects redirected private viewer receipts without a second native GET", { timeout: 10000 }, async () => {
  const { fetchSlotViewerOverlay, parseSlotViewerOverlay, unavailableSlotViewerOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const dto = {
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: true,
    viewerXId: "other-event", viewerXIdNotice: null,
    slots: [{ id: "overlap", display_name: "Other event", reserved_x_id: "other-event",
      profile_x_user_id: "x1", submitted_icon_url: null, is_owned_by_viewer: true,
      viewer_relation: "active", group_key: "g1", x_user_id: "x1" }],
  };
  const path = "/api/events/e/slots/viewer-overlay";
  const requests = [];
  let redirectStatus = 0, redirectTarget = "/other-event";
  const send = (res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(dto));
  };
  const other = createServer((req, res) => {
    requests.push(["other", req.method, req.url]);
    send(res);
  });
  const server = createServer((req, res) => {
    requests.push(["source", req.method, req.url]);
    if (req.url === path && redirectStatus) {
      res.writeHead(redirectStatus, { Location: redirectTarget });
      res.end();
    } else send(res);
  });
  try {
    server.listen(0, "127.0.0.1");
    other.listen(0, "127.0.0.1");
    await Promise.all([once(server, "listening"), once(other, "listening")]);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const otherOrigin = `http://127.0.0.1:${other.address().port}`;
    const native = (url, init) => fetch(new URL(url, origin), init);
    assert.deepEqual(await fetchSlotViewerOverlay("e", undefined, native), parseSlotViewerOverlay(dto));
    assert.deepEqual(requests, [["source", "GET", path]]);
    for (const target of ["/other-event", `${otherOrigin}/other-event`]) {
      redirectTarget = target;
      for (const status of [301, 302, 303, 307, 308]) {
        redirectStatus = status;
        requests.length = 0;
        assert.deepEqual(await fetchSlotViewerOverlay("e", undefined, native), unavailableSlotViewerOverlay());
        assert.deepEqual(requests, [["source", "GET", path]], `${status} ${target}: no second native GET`);
        // A custom fetch adapter can ignore redirect:error. Its redirected
        // response must still be rejected before private JSON is consumed.
        requests.length = 0;
        let bodyReads = 0;
        const ignoring = async (url, init) => {
          assert.equal(init.redirect, "error");
          const response = await fetch(new URL(url, origin), { ...init, redirect: "follow" });
          return { ok: response.ok, redirected: response.redirected,
            json: async () => { bodyReads++; return response.json(); } };
        };
        assert.deepEqual(await fetchSlotViewerOverlay("e", undefined, ignoring), unavailableSlotViewerOverlay());
        assert.deepEqual(requests, [["source", "GET", path], [target.startsWith("http") ? "other" : "source", "GET", "/other-event"]]);
        assert.equal(bodyReads, 0);
      }
    }
  } finally {
    await Promise.all([server, other].map(s => new Promise(resolve => s.close(resolve))));
  }
});


test("U03ab reservation resource IDs cannot normalize to another URL or throw synchronously", async () => {
  const input = { display_name: "制作者", consecutive_count: 2 };
  const extend = { direction: "forward" };
  const merge = { gap_slot_id: "gap", display_name: "制作者" };
  const invalid = ["", ".", "..", "\ud800", "\udfff", "x\ud800y", null, undefined, 123,
    " ", " a", "a ", "\tA", "A\n", "\u3000A", "A\u00a0", "\ufeffA", "A\ufeff"];
  let requests = 0;
  const fetcher = async () => { requests++; return Response.json({ ok: true }); };
  for (const id of invalid) {
    const calls = [
      () => reserveSlot(id, "s", input, fetcher),
      () => reserveSlot("e", id, input, fetcher),
      () => releaseSlot(id, "s", fetcher),
      () => releaseSlot("e", id, fetcher),
      () => extendSlot(id, "s", extend, fetcher),
      () => extendSlot("e", id, extend, fetcher),
      () => mergeSlotGroup(id, merge, fetcher),
    ];
    for (const call of calls) {
      let promise;
      assert.doesNotThrow(() => { promise = call(); });
      assert.ok(promise instanceof Promise);
      await assert.rejects(promise, TypeError);
    }
  }
  assert.equal(requests, 0);
  for (const id of ["ordinary", "my/event", "slot?#", "日本語😀", "%2e", "%2E%2E", "...", "a b", "a\\b", "x\0y"]) {
    const encoded = encodeURIComponent(id);
    const srv = server(200, { ok: true });
    await reserveSlot(id, id, input, srv.fetcher);
    await releaseSlot(id, id, srv.fetcher);
    await extendSlot(id, id, extend, srv.fetcher);
    await mergeSlotGroup(id, merge, srv.fetcher);
    assert.deepEqual(srv.calls.map(call => call.url), [
      "/api/events/" + encoded + "/slots/" + encoded + "/reserve",
      "/api/events/" + encoded + "/slots/" + encoded + "/release",
      "/api/events/" + encoded + "/slots/" + encoded + "/extend",
      "/api/events/" + encoded + "/slot-groups/merge",
    ]);
    for (const call of srv.calls) {
      assert.equal(new URL(call.url, "https://flamenode.invalid").pathname, call.url);
    }
  }
});

test("U03 SA-065..068 reject trim-changing mutation IDs without changing the viewer encoder", async () => {
  const { encodeSlotResourceSegment } = await import("../apps/site/src/lib/slotReservation.ts");
  const edgeIds = [" ", "\t", "\u3000", "\ufeff", " gap", "gap ", "\u00a0gap",
    "gap\u00a0", "\ufeffgap", "gap\ufeff", "\ngap", "gap\t"];
  for (const id of edgeIds) {
    const srv = server(200, { ok: true });
    await assert.rejects(mergeSlotGroup("e", { gap_slot_id: id, display_name: "制作者" }, srv.fetcher), TypeError);
    assert.equal(srv.calls.length, 0);
    assert.equal(encodeSlotResourceSegment(id), encodeURIComponent(id),
      "shared viewer path encoding is not tightened by the mutation-only guard");
  }
  for (const id of ["", null, undefined, 1]) {
    const srv = server(200, { ok: true });
    await assert.rejects(mergeSlotGroup("e", { gap_slot_id: id, display_name: "制作者" }, srv.fetcher), TypeError);
    assert.equal(srv.calls.length, 0);
  }
  // Gap IDs are JSON body values, not path segments: do not impose the
  // URL-specific dot-segment restriction or normalize internal whitespace.
  for (const id of [".", "..", "gap id", "a/b", "a%2Fb", "日本語😀", "Gap", "gap", "x\0y"]) {
    const srv = server(200, { ok: true });
    await mergeSlotGroup("e", { gap_slot_id: id, display_name: "制作者" }, srv.fetcher);
    assert.equal(srv.calls.length, 1);
    assert.equal(JSON.parse(srv.calls[0].init.body).gap_slot_id, id);
  }
});

test("U03ab all four mutation ports reject redirected receipts before JSON or guard mapping", async () => {
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    for (const [status, redirected] of [[200,true],[401,true],[403,true],[409,true],[301,false],[302,false],[303,false],[307,false],[308,false]]) {
      let requests = 0, bodyReads = 0;
      const fetcher = async (_path, init) => {
        requests++;
        assert.equal(init.redirect, "error");
        return { status, redirected, ok: status === 200, json: async () => {
          bodyReads++;
          return status === 200 ? { ok: true, slotId: "other" } :
            { ok: false, reason: "unauthenticated", message: "PRIVATE_REDIRECT_CANARY" };
        } };
      };
      const outcome = await runSlotMutation(settlementPresentations[index],
        () => mutate(fetcher), () => { throw Error("redirected receipt consulted navigation"); });
      assert.deepEqual(outcome, { kind: "communication-error",
        message: "通信エラーが発生しました。状態を再取得してもう一度お試しください。", refresh: true }, id);
      assert.equal(requests, 1);
      assert.equal(bodyReads, 0);
    }
  }
});

test("MIG-0514 RH-014 exact event path admission and redirect metadata fail closed before JSON", async () => {
  const { fetchSlotViewerOverlay, parseSlotViewerOverlay, unavailableSlotViewerOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const dto = {
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: true,
    viewerXId: "viewer", viewerXIdNotice: null,
    slots: [{ id: "s", display_name: "Owner", reserved_x_id: "viewer",
      profile_x_user_id: "viewer", submitted_icon_url: null, is_owned_by_viewer: true,
      viewer_relation: "active", group_key: "g", x_user_id: "viewer" }],
  };
  let reads = 0;
  const calls = [];
  const respond = async (path, init) => {
    calls.push([path, init]);
    return { ok: true, status: 200, type: "basic", redirected: false,
      json: async () => { reads++; return dto; } };
  };
  // CURRENT and Hono RH-014 both trim and cap at 128 UTF-16 units.
  // The response does not echo the event ID, so a normalization-changing
  // path must never reach the provider, even if it would return a valid DTO.
  for (const bad of ["", ".", "..", "\uD800", "\uDC00", "a\uD800b", null, 3, {},
    " event", "event ", " 日本語 ", "\tname", "name\n", "\u00a0name",
    "a".repeat(129), "😀".repeat(65), "a".repeat(127) + "😀"]) {
    assert.deepEqual(await fetchSlotViewerOverlay(bad, undefined, respond), unavailableSlotViewerOverlay());
  }
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await fetchSlotViewerOverlay("event", aborted.signal, respond), unavailableSlotViewerOverlay());
  assert.deepEqual(calls, []);
  assert.equal(reads, 0);
  const valid = ["event", "event/1", "a\\b", "%2e%2e", "a?b#c", "日本語", "a b", "😀", "a..b",
    "a".repeat(128), "😀".repeat(64), "a".repeat(126) + "😀"];
  for (const id of valid) {
    assert.deepEqual(await fetchSlotViewerOverlay(id, undefined, respond), parseSlotViewerOverlay(dto));
    const [path, init] = calls.at(-1);
    const expected = "/api/events/" + encodeURIComponent(id) + "/slots/viewer-overlay";
    assert.equal(path, expected);
    assert.equal(new URL(path, "https://flamenode.test").pathname, expected);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Accept, "application/json");
  }
  assert.equal(calls.length, valid.length);
  assert.equal(reads, valid.length);
  for (const meta of [
    { ok: true, status: 0, type: "opaqueredirect" },
    { ok: true, status: 200, type: "basic", redirected: true },
    ...Array.from({ length: 99 }, (_, i) => ({ ok: true, status: 201 + i, type: "basic" })),
    { ok: true, status: undefined, type: "basic" },
    { ok: true, status: "200", type: "basic" },
    { ok: true, status: null, type: "basic" },
    { ok: true, status: 0, type: "opaque" },
    { ok: true, status: 200, type: "opaque" },
    { ok: true, status: 200, type: "error" },
    { ok: "true", status: 200, type: "basic" },
    { ok: 1, status: 200, type: "basic" },
    { ok: true, status: 200, type: "basic", headers: new Headers({ "Content-Range": "bytes 0-9/100" }) },
    { ok: true, status: 200, type: "basic", headers: new Headers({ "Content-Range": "" }) },
    { ok: false, status: 200, type: "basic" },
    ...[301,302,303,304,307,308].map(status => ({ ok: true, status, type: "basic" })),
  ]) {
    let attempted = 0, bodyReads = 0;
    const result = await fetchSlotViewerOverlay("event", undefined, async () => {
      attempted++;
      return { redirected: false, ...meta, json: async () => { bodyReads++; return dto; } };
    });
    assert.deepEqual(result, unavailableSlotViewerOverlay());
    assert.equal(attempted, 1);
    assert.equal(bodyReads, 0);
  }
});

test("U03ad complete action rows produce exact staged reserve, release, extend and merge dialog intents", async () => {
  const { buildSlotDialogCandidates, parseSlotViewerOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const ids = ["before", "l1", "l2", "gap", "r", "after"];
  const layout = ids.map((id, i) => ({ id, start_time: null, sort_order: i + 1 }));
  const live = { truncated: false, slots: ids.map(id => ({
    id, status: ["l1", "l2", "r"].includes(id) ? "reserved" : "available",
  })) };
  const owner = (id, group_key) => ({ id, display_name: "Creator", reserved_x_id: "creator",
    group_key, x_user_id: "actor", viewer_relation: "active", is_owned_by_viewer: true });
  const flags = { loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: true, viewerXId: "creator", viewerXIdNotice: null };
  const overlay = parseSlotViewerOverlay({ ...flags, slots: [
    owner("l1", "left"), owner("l2", "left"), owner("r", "right"),
  ] });
  const slotLabels = new Map(ids.map((id, i) => [id, "#" + (i+1)]));
  const args = { layout, live, overlay, slotLabels, slotId: "l2",
    publicReadCurrent: true, canManageOwnSlots: true, visibilityMode: "anonymous",
    eventMaxSlots: 3, slotGapSec: 900, canReserve: true, canTakeSlot: true,
    consecutiveGuidance: "同じ部のみ", reservationLimitMessage: "上限があります" };
  const run = changes => buildSlotDialogCandidates({ ...args, ...changes });
  const group = run({});
  assert.equal(group.reserve, null);
  assert.deepEqual(group.release, { operation: "release", slotId: "l2",
    group: { slotLabel: "#3", size: 2, position: 2 } });
  assert.deepEqual(group.backward, { operation: "extend", slotId: "l1",
    direction: "backward", operatorOverrideRequired: false });
  assert.deepEqual(group.forward, { operation: "extend", slotId: "l2",
    direction: "forward", operatorOverrideRequired: false });
  assert.equal(group.merge, null);
  const gap = run({ slotId: "gap" });
  assert.deepEqual(gap.merge, { operation: "merge", gapSlotId: "gap",
    defaultName: "Creator", operatorOverrideRequired: true });
  assert.equal(gap.mergeOverflowMessage, null);
  assert.equal(gap.reserve, null, "merge owns the gap");
  assert.deepEqual(run({ slotId: "before" }).reserve, { operation: "reserve", slotId: "before", slotLabel: "#1",
    slots: layout.map(row => ({ ...row, status: live.slots.find(x => x.id === row.id).status,
      label: slotLabels.get(row.id) })),
    eventMaxSlots: 3, effectiveMaxSlots: 20, slotGapSec: 900, operatorOverrideAllowed: true,
    canReserve: true, viewerXId: "creator", consecutiveGuidance: "同じ部のみ",
    reservationLimitMessage: "上限があります" });
  assert.equal(gap.release, null);
  assert.equal(gap.backward, null);
  assert.equal(gap.forward, null);
  const regular = { ...overlay, operatorOverrideAllowed: false };
  const overflow = run({ slotId: "gap", overlay: regular });
  assert.equal(overflow.reserve, null, "disabled merge must not fall through to reserve");
  assert.equal(run({ slotId: "before", overlay: regular }).reserve.effectiveMaxSlots, 3);
  assert.equal(overflow.merge, null);
  assert.equal(overflow.mergeOverflowMessage, "結合すると4枠となり、イベント上限3枠を超えます");
  for (const patch of [
    { canTakeSlot: false }, { overlay: { ...overlay, canReserveSlot: false } },
    { canReserve: false, overlay: regular },
  ]) assert.equal(run({ slotId: "before", ...patch }).reserve, null);
  assert.equal(run({ slotId: "gap", canReserve: false }).reserve, null);
  assert.equal(run({ slotId: "gap", canReserve: false }).merge.operatorOverrideRequired, true);
  assert.equal(run({ slotId: "before", canReserve: false }).reserve.operatorOverrideAllowed, true);
  assert.equal(run({ slotId: "r" }).release.group, undefined);
  for (const patch of [
    { slotId: "absent" }, { publicReadCurrent: false }, { canManageOwnSlots: false },
    { visibilityMode: "public_name" }, { live: { ...live, truncated: true } },
    { overlay: { ...overlay, actionRowsComplete: false } },
    { slotLabels: new Map() }, { slotLabels: new Map([...slotLabels, ["gap", " "]]) },
    { eventMaxSlots: 0 }, { eventMaxSlots: 21 }, { eventMaxSlots: 1.5 },
    { slotGapSec: NaN }, { slotGapSec: -1 },
  ]) assert.equal(run(patch), null);
  assert.deepEqual(layout.map(row => row.id), ids);
  assert.equal(slotLabels.get("gap"), "#4");
});


test("MIG-0514: merge and disabled merge take precedence over ordinary reserve", async () => {
  const { buildSlotDialogCandidates, parseSlotViewerOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  for (const timed of [false, true]) {
    for (const operator of [false, true]) {
      for (const accepting of [false, true]) {
        for (const max of [2, 3, 4, 20]) {
          for (const neighbor of ["same", "different-actor", "different-snapshot", "other-account", "submitted", "available", "part-boundary"]) {
            const ids = ["left", "gap", "right", "ordinary"];
            const layout = ids.map((id, i) => ({
              id, sort_order: i + 1 + (neighbor === "part-boundary" && i >= 2 ? 1 : 0),
              start_time: timed ? 1800000000 + i * 60 + (neighbor === "part-boundary" && i >= 2 ? 3600 : 0) : null,
            }));
            const live = { truncated: false, slots: ids.map(id => ({
              id, status: id === "left" ? "reserved" : id === "right" ?
                neighbor === "submitted" ? "submitted" : neighbor === "available" ? "available" : "reserved" : "available",
            })) };
            const owner = id => ({ id, display_name: "Creator", reserved_x_id: "snapshot",
              group_key: null, x_user_id: "actor", viewer_relation: "active", is_owned_by_viewer: true });
            const right = owner("right");
            if (neighbor === "different-actor") right.x_user_id = "different";
            if (neighbor === "different-snapshot") right.reserved_x_id = "different";
            if (neighbor === "other-account") {
              right.x_user_id = null; right.viewer_relation = "account_other"; right.is_owned_by_viewer = false;
            }
            const overlay = parseSlotViewerOverlay({
              loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
              canReserveSlot: true, canPost: true, operatorOverrideAllowed: operator,
              viewerXId: "actor", viewerXIdNotice: null,
              slots: neighbor === "available" ? [owner("left")] : [owner("left"), right],
            });
            const slotLabels = new Map(ids.map(id => [id, "label-" + id]));
            const args = { layout: [...layout].reverse(), live, overlay, slotLabels,
              slotId: "gap", publicReadCurrent: true, canManageOwnSlots: true, visibilityMode: "anonymous",
              eventMaxSlots: max, slotGapSec: 900, canReserve: accepting,
              canTakeSlot: accepting || operator, consecutiveGuidance: "同じ部のみ" };
            const candidate = buildSlotDialogCandidates(args);
            assert.ok(candidate);
            const merge = neighbor === "same";
            const overflow = merge && !operator && max < 3;
            assert.equal(Boolean(candidate.merge), merge && !overflow);
            assert.equal(candidate.mergeOverflowMessage !== null, overflow);
            assert.equal(Boolean(candidate.reserve), !merge && (accepting || operator));
            if (candidate.merge) assert.equal(candidate.merge.operatorOverrideRequired,
              operator && (!accepting || max < 3));
            if (overflow) assert.equal(candidate.mergeOverflowMessage,
              "結合すると3枠となり、イベント上限2枠を超えます");
            const ordinary = buildSlotDialogCandidates({ ...args, slotId: "ordinary" });
            assert.equal(Boolean(ordinary.reserve), accepting || operator);
            assert.equal(ordinary.merge, null);
            assert.equal(ordinary.mergeOverflowMessage, null);
          }
        }
      }
    }
  }
});

test("U03af SlotStatusBoard preserves CURRENT account_other identity without granting ownership", async () => {
  const { mergeSlotStatusBoardViewer } = await import("../apps/site/src/lib/slotStatusBoardViewer.ts");
  const board = {
    slots: [
      { id: "mine", time: "10:00", date: "12/03", status: "reserved", displayName: null,
        reservedXId: null, profileXUserId: null, groupKey: null, ownedByViewer: false },
      { id: "other", time: "10:05", date: "12/03", status: "reserved", displayName: null,
        reservedXId: null, profileXUserId: null, groupKey: null, ownedByViewer: false },
      { id: "none", time: "10:07", date: "12/03", status: "reserved", displayName: "公開名",
        reservedXId: null, profileXUserId: null, groupKey: null, ownedByViewer: false },
      { id: "bad", time: "10:08", date: "12/03", status: "reserved", displayName: null,
        reservedXId: null, profileXUserId: null, groupKey: null, ownedByViewer: false },
      { id: "open", time: "10:10", date: "12/03", status: "open", displayName: null,
        reservedXId: null, profileXUserId: null, groupKey: null, ownedByViewer: false },
    ],
    eventTitle: "公開イベント",
    slotFormatLabel: "時間枠",
    deadlineLabel: null,
    parts: [],
  };
  const overlay = [
    { id: "mine", is_owned_by_viewer: true, viewer_relation: "active",
      display_name: "自分", reserved_x_id: "private-x", profile_x_user_id: "private-profile",
      group_key: "own-group" },
    { id: "other", is_owned_by_viewer: false, viewer_relation: "account_other",
      display_name: "別X名", reserved_x_id: "other-x", profile_x_user_id: "other-profile",
      group_key: null },
    { id: "none", is_owned_by_viewer: false, viewer_relation: "none",
      display_name: "漏えい名", reserved_x_id: "none-secret", profile_x_user_id: "none-profile",
      group_key: null },
    { id: "bad", is_owned_by_viewer: true, viewer_relation: "none",
      display_name: "矛盾名", reserved_x_id: "bad-secret", profile_x_user_id: "bad-profile",
      group_key: "bad-group" },
    { id: "open", is_owned_by_viewer: true, viewer_relation: "active",
      display_name: "古い所有者", reserved_x_id: "released-secret",
      profile_x_user_id: "released-profile", group_key: "released-group" },
  ];
  assert.equal(mergeSlotStatusBoardViewer(board, overlay, false, false), board);
  assert.equal(mergeSlotStatusBoardViewer(board, overlay, true, true), board);
  const merged = mergeSlotStatusBoardViewer(board, overlay, true, false);
  assert.notEqual(merged, board);

  assert.equal(merged.slots[0].displayName, "自分");
  assert.equal(merged.slots[0].reservedXId, "private-x");
  assert.equal(merged.slots[0].profileXUserId, "private-profile");
  assert.equal(merged.slots[0].groupKey, "own-group");
  assert.equal(merged.slots[0].ownedByViewer, true);

  // CURRENT RH-014 explicitly reveals the same-account alternate-X holder.
  assert.equal(merged.slots[1].displayName, "別X名");
  assert.equal(merged.slots[1].reservedXId, "other-x");
  assert.equal(merged.slots[1].profileXUserId, "other-profile");
  assert.equal(merged.slots[1].groupKey, null);
  assert.equal(merged.slots[1].ownedByViewer, false);

  assert.equal(merged.slots[2].displayName, "公開名");
  assert.equal(merged.slots[2].reservedXId, null, "relation=none must not merge private identity");
  assert.equal(merged.slots[3].reservedXId, null, "contradictory owned/relation receipt must fail closed");
  assert.equal(merged.slots[4].reservedXId, null, "an available row cannot inherit a stale private claim");
});


test("MIG-0514 U03an: private slot profile labels survive unsafe link destinations", async () => {
  const { mergeSlotStatusBoardViewer } = await import("../apps/site/src/lib/slotStatusBoardViewer.ts");
  const valid = ["x1","Legacy-X","@legacy"," x1 ","a/b","a?b#c","%2e","日本語😀","a.b"];
  const invalid = ["",".",".."," ","\t","\u0000","a\nb","a\u007f","\ud800","\udc00","a\ud800b"];
  for (const status of ["reserved","submitted"]) for (const relation of ["active","unassigned","account_other"]) {
    const owned = relation !== "account_other";
    for (const baseProfile of [null,"public-profile","."]) {
      const slot = { id:"s",status,time:"#1",date:null,displayName:"public",reservedXId:"public-x",
        profileXUserId:baseProfile,groupKey:"public-group",ownedByViewer:false };
      const board = { slots:[slot],eventTitle:"Fixture",slotFormatLabel:"番号枠",deadlineLabel:null,parts:[] };
      for (const profile_x_user_id of [...valid,...invalid,null,undefined]) {
        const patch = {id:"s",viewer_relation:relation,is_owned_by_viewer:owned,display_name:"PRIVATE_NAME",
          reserved_x_id:"private-x",profile_x_user_id,group_key:owned?"viewer-group-1":null};
        const result = mergeSlotStatusBoardViewer(board,[patch],true,false);
        const expected = profile_x_user_id == null
          ? baseProfile==="."?null:baseProfile
          : invalid.includes(profile_x_user_id)?null:profile_x_user_id;
        assert.equal(result.slots[0].profileXUserId,expected);
        assert.equal(result.slots[0].displayName,"PRIVATE_NAME");
        assert.equal(result.slots[0].reservedXId,"private-x");
        assert.equal(result.slots[0].ownedByViewer,owned);
        assert.equal(result.slots[0].groupKey,"public-group");
        assert.equal(board.slots[0],slot);
        assert.equal(mergeSlotStatusBoardViewer(board,[patch],false,false),board);
        assert.equal(mergeSlotStatusBoardViewer(board,[patch],true,true),board);
        for (const state of ["open","pending","unknown"]) {
          const noClaim={...board,slots:[{...slot,status:state}]};
          assert.equal(mergeSlotStatusBoardViewer(noClaim,[patch],true,false).slots[0],noClaim.slots[0]);
        }
      }
    }
  }
});

test("MIG-0514 U03an: actual slot board renders malformed profile as text and valid profile as safe new-tab link", async t => {
  const { existsSync } = await import("node:fs");
  if (!existsSync("packages/ui/dist/index.js")) {
    assert.ok(!process.env.REQUIRE_BUILT,"REQUIRE_BUILT requires the built UI");
    t.skip("build @flamenode/ui first"); return;
  }
  const React = (await import("react")).default;
  const { renderToString } = await import("react-dom/server");
  const { JSDOM } = await import("jsdom");
  const { EventSlotsView } = await import("@flamenode/ui");
  const { mergeSlotStatusBoardViewer } = await import("../apps/site/src/lib/slotStatusBoardViewer.ts");
  for (const status of ["reserved","submitted"]) for (const relation of ["active","unassigned","account_other"]) {
    const owned = relation !== "account_other";
    for (const [id,href] of [[".",null],["..",null],["\ud800",null],["a\nb",null],["x_1","/user/x_1"],
      ["legacy/a","/user/legacy%2Fa"],[null,"/user/public-profile"]]) {
      const base = { slots:[{id:"s",time:"#1",date:null,status,displayName:"Public",
        reservedXId:"public-x",profileXUserId:"public-profile",groupKey:null,ownedByViewer:false}],
        eventTitle:"Fixture",slotFormatLabel:"番号枠",deadlineLabel:null,parts:[] };
      const statusBoard=mergeSlotStatusBoardViewer(base,[{id:"s",viewer_relation:relation,is_owned_by_viewer:owned,
        display_name:"PRIVATE_NAME",reserved_x_id:"private-x",profile_x_user_id:id}],true,false);
      const model={eventId:"e",title:"Fixture",statusLabel:"開催中",statusTone:"live",entryBadge:null,periodLabel:null,
        live:"ready",stats:{filled:1,total:1,ratio:100},
        days:[{key:"none",label:"時間なし枠",filled:"1 / 1",blocks:[{kind:"slot",id:"s",time:"#1",state:status,name:"Public"}]}],
        statusBoard};
      const dom=new JSDOM(renderToString(React.createElement(EventSlotsView,{model})));
      try {
        const board=dom.window.document.querySelector(".ev-slots-board");
        assert.ok(board);
        assert.match(board.textContent,/PRIVATE_NAME/);
        assert.match(board.textContent,/@private-x/);
        const link=[...board.querySelectorAll("a")].find(a=>a.textContent==="@private-x");
        assert.equal(link?.getAttribute("href")??null,href);
        if (href) {
          assert.equal(link.getAttribute("target"),"_blank");
          assert.equal(link.getAttribute("rel"),"noopener noreferrer");
        }
        assert.equal(dom.window.document.querySelectorAll("form").length,0);
      } finally {dom.window.close();}
    }
  }
});

test("U03ai private slot identity and grouping follow the CURRENT actor relation", async () => {
  const { parseSlotViewerOverlay, mergeViewerSlotOverlay, buildSlotActionRows } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { mergeSlotStatusBoardViewer } = await import("../apps/site/src/lib/slotStatusBoardViewer.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: false, viewerXId: "actor", viewerXIdNotice: null,
  };
  const parse = slots => parseSlotViewerOverlay({ ...flags, slots });
  const base = [{ id: "s", display_name: "public", reserved_x_id: "public-x",
    profile_x_user_id: "public-profile", submitted_icon_url: "/public-icon", group_key: "public-group" }];
  const noPublicGroup = [{ ...base[0], group_key: null }];
  const layout = [{ id: "s", start_time: null, sort_order: 1 }];
  const live = { truncated: false, slots: [{ id: "s", status: "reserved" }] };
  const actionRows = overlay => buildSlotActionRows({
    layout, live, overlay, publicReadCurrent: true, canManageOwnSlots: true, visibilityMode: "anonymous",
  });
  const privateFields = { id: "s", display_name: "private", reserved_x_id: "private-x",
    profile_x_user_id: "private-profile", submitted_icon_url: "/private-icon" };
  const viewBoard = { slots: [{ id: "s", status: "reserved", displayName: "public",
    reservedXId: "public-x", profileXUserId: "public-profile", groupKey: "public-group", ownedByViewer: false }],
    eventTitle: "event", slotFormatLabel: "slot", deadlineLabel: null, parts: [] };
  for (const relation of ["active", "unassigned", "account_other", "none"]) {
    const owned = relation === "active" || relation === "unassigned";
    const raw = { ...privateFields, viewer_relation: relation, is_owned_by_viewer: owned,
      group_key: owned ? "private-group" : null, x_user_id: relation === "active" ? "actor" : null,
      profile_x_user_id: relation === "active" ? "actor" : relation === "unassigned" ? null : privateFields.profile_x_user_id };
    const overlay = parse([raw]);
    assert.ok(overlay);
    assert.equal(overlay.actionRowsComplete, relation !== "none");
    assert.equal(Boolean(actionRows(overlay)), relation !== "none");
    const [visible] = mergeViewerSlotOverlay(base, overlay, true);
    assert.equal(visible.display_name, relation === "none" ? "public" : "private");
    assert.equal(visible.reserved_x_id, relation === "none" ? "public-x" : "private-x");
    assert.equal(visible.profile_x_user_id, relation === "none" ? "public-profile" : raw.profile_x_user_id ?? "public-profile");
    assert.equal(visible.submitted_icon_url, relation === "none" ? "/public-icon" : "/private-icon");
    assert.equal(visible.is_owned_by_viewer, owned);
    assert.equal(visible.group_key, "public-group");
    const [noGroup] = mergeViewerSlotOverlay(noPublicGroup, overlay, true);
    assert.equal(noGroup.group_key, owned ? "private-group" : null);
    assert.equal(noGroup.x_user_id, relation === "active" ? "actor" : null);
    const result = mergeSlotStatusBoardViewer(viewBoard, [raw], true, false);
    // A null private identity does not erase independently public fields
    // (CURRENT mergeViewerSlots uses nullish fallback for each field).
    const nullIdentity = { ...raw, display_name: null, reserved_x_id: null, profile_x_user_id: null };
    const fallback = mergeSlotStatusBoardViewer(viewBoard, [nullIdentity], true, false).slots[0];
    assert.equal(fallback.displayName, "public");
    assert.equal(fallback.reservedXId, "public-x");
    assert.equal(fallback.profileXUserId, "public-profile");
    const hiddenBoard = { ...viewBoard, slots: [{ ...viewBoard.slots[0],
      displayName: null, reservedXId: null, profileXUserId: null, groupKey: null }] };
    const hidden = mergeSlotStatusBoardViewer(hiddenBoard, [nullIdentity], true, false).slots[0];
    assert.equal(hidden.displayName, null);
    assert.equal(hidden.reservedXId, null);
    assert.equal(hidden.profileXUserId, null);
    assert.equal(mergeSlotStatusBoardViewer(viewBoard, [raw], true, true), viewBoard);
    assert.equal(mergeSlotStatusBoardViewer(viewBoard, [raw], false, false), viewBoard);
    assert.equal(result.slots[0].groupKey, "public-group");
    assert.equal(result.slots[0].displayName, relation === "none" ? "public" : "private");
    const anonymousBoard = { ...viewBoard, slots: [{ ...viewBoard.slots[0], groupKey: null }] };
    assert.equal(mergeSlotStatusBoardViewer(anonymousBoard, [raw], true, false).slots[0].groupKey,
      owned ? "private-group" : null);
    for (const bad of [
      { ...raw, viewer_relation: "account_other", is_owned_by_viewer: false, group_key: "foreign-group", x_user_id: null },
      { ...raw, viewer_relation: "account_other", is_owned_by_viewer: false, group_key: null, x_user_id: "foreign-actor" },
      { ...raw, viewer_relation: "none", is_owned_by_viewer: false, group_key: "foreign-group", x_user_id: "foreign-actor" },
    ]) {
      const malformed = parse([bad]);
      assert.equal(malformed.actionRowsComplete, false);
      assert.equal(actionRows(malformed), null);
      const [merged] = mergeViewerSlotOverlay(noPublicGroup, malformed, true);
      assert.equal(merged.display_name, bad.viewer_relation === "none" ? "public" : "private");
      assert.equal(merged.group_key, null);
      assert.equal(merged.x_user_id, null);
      // Direct DTO callers are subject to the same non-owner boundary.
      const [direct] = mergeViewerSlotOverlay(noPublicGroup, { ...flags, slots: [bad] }, true);
      assert.equal(direct.group_key, null);
      assert.equal(direct.x_user_id, null);
      assert.equal(direct.display_name, merged.display_name);
    }
    const [locked] = mergeViewerSlotOverlay(base, overlay, false);
    assert.equal(locked.display_name, "public");
    assert.equal(locked.group_key, "public-group");
    assert.equal(locked.x_user_id, null);
  }
});

test("U03aj private overlay recovery stays separate from public closure and denied identity notices", async () => {
  const { slotViewerNoticeState } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  for (const accepting of [false,true]) {
    for (const loading of [false,true]) {
      for (const canManageOwnSlots of [false,true]) {
        for (const canReserveSlot of [false,true]) {
          for (const operatorOverrideAllowed of [false,true]) {
            for (const authUnavailable of [false,true]) {
              const overlay = {canReserveSlot,operatorOverrideAllowed,authUnavailable,viewerXIdNotice:"PRIVATE_NOTICE"};
              const result = slotViewerNoticeState({overlay,loading,canManageOwnSlots},accepting);
              const allowed = !loading && canManageOwnSlots && canReserveSlot;
              assert.equal(result.closed,!accepting && !(allowed && operatorOverrideAllowed));
              assert.equal(result.operatorOverride,allowed && operatorOverrideAllowed);
              assert.equal(result.retry,!loading && authUnavailable);
              assert.equal(result.identityNotice,allowed ? "PRIVATE_NOTICE" : null);
            }
          }
        }
      }
    }
  }
});

test("U03aj viewer-only retry recovers even when entry is closed, without replay or stale identity", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { EventSlotsViewerIsland } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>",{url:"https://flamenode.net/event/e/slots"});
  const keys=["window","document","navigator","HTMLElement","Node"];
  const previousDom=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,value:dom.window[key]});
  const { createRoot }=await import("react-dom/client");
  const previousFetch=globalThis.fetch,previousAct=globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const requests=[],frames=[];
  globalThis.fetch=async(url,init)=>new Promise(resolve=>requests.push({url,init,resolve}));
  const baseSlots=[{id:"s",display_name:"PUBLIC_BASE"}];
  let publicReads=0,navigations=0,mutations=0;
  const target=dom.window.document.getElementById("root");
  const root=createRoot(target);
  const valid=(notice,extra={})=>({loggedIn:true,authUnavailable:false,isBanned:false,needsTermsAcceptance:false,
    canReserveSlot:true,canPost:true,operatorOverrideAllowed:false,viewerXId:"x",viewerXIdNotice:notice,
    slots:[],...extra});
  const show=()=>React.act(async()=>root.render(React.createElement(React.Profiler,{id:"retry",onRender:()=>frames.push(target.textContent)},
    React.createElement(EventSlotsViewerIsland,{eventId:"e",baseSlots,accepting:false,eventStatus:"ended",
      refreshPublic:async()=>{publicReads++;return true},onNavigate:()=>{navigations++}},
      state=>React.createElement("div",null,state.slots[0].display_name,state.canTakeSlot?"CAN_TAKE":"READ_ONLY")))));
  const settle=(i,status,body)=>React.act(async()=>requests[i].resolve({status,ok:status===200,json:async()=>body}));
  const retry=()=>[...target.querySelectorAll("button")].find(el=>el.textContent==="ログイン状態を再取得");
  try{
    await show();
    assert.equal(requests.length,1);
    assert.match(target.textContent,/終了済みのため新規確保はできません/);
    assert.equal(retry(),undefined);
    await settle(0,503,{});
    assert.match(target.textContent,/ログイン状態を一時的に確認できません/);
    assert.ok(retry());
    await React.act(async()=>retry().click());
    assert.equal(requests.length,2);
    assert.equal(retry(),undefined);
    assert.match(target.textContent,/PUBLIC_BASE/);
    await React.act(async()=>dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT)));
    assert.equal(requests.length,3);
    assert.equal(requests[1].init.signal.aborted,true);
    await settle(1,200,valid("RETIRED_NOTICE",{operatorOverrideAllowed:true}));
    assert.ok(frames.every(frame=>!frame.includes("RETIRED_NOTICE")));
    await settle(2,200,valid("DENIED_NOTICE",{isBanned:true,operatorOverrideAllowed:true}));
    assert.match(target.textContent,/終了済みのため新規確保はできません/);
    assert.doesNotMatch(target.textContent,/DENIED_NOTICE|CAN_TAKE|イベント運営権限で/);
    assert.equal(retry(),undefined);
    await React.act(async()=>dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT)));
    await settle(3,200,valid("FRESH_NOTICE",{operatorOverrideAllowed:true}));
    assert.match(target.textContent,/FRESH_NOTICE/);
    assert.match(target.textContent,/イベント運営権限で/);
    assert.equal(retry(),undefined);
    assert.equal(publicReads,0);
    assert.equal(navigations,0);
    assert.equal(mutations,0);
    assert.equal(target.querySelector("form"),null);
    assert.ok(requests.every(r=>r.url==="/api/events/e/slots/viewer-overlay"&&
      r.init.method===undefined&&r.init.redirect==="error"&&r.init.cache==="no-store"&&r.init.credentials==="same-origin"));
  }finally{
    await React.act(async()=>root.unmount());
    for(const [key,descriptor] of previousDom){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
    }
    globalThis.fetch=previousFetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT=previousAct;
    dom.window.close();
  }
});

test("MIG-0514 U03ao: explicit owned RH-014 profile and actor IDs must match the slot and relation", async () => {
  const { parseSlotViewerOverlay, mergeViewerSlotOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: false, viewerXId: "viewer",
    viewerXIdNotice: null,
  };
  const sibling = { id: "valid", viewer_relation: "active", is_owned_by_viewer: true,
    display_name: "valid name", reserved_x_id: "historical", group_key: "viewer-group-2",
    x_user_id: "current", profile_x_user_id: "current", submitted_icon_url: null };
  const base = [{ id: "s", display_name: "public", reserved_x_id: "public-x", profile_x_user_id: "public-profile" },
    { id: "valid" }];
  const omitted = Symbol("omitted");
  const actors = [null, "", "x", "X", "x/legacy", "  ", "@", "@@", " @ ", "@  ", "@X", ".", "\uD800", 123, false, undefined, omitted];
  const profiles = [null, "", "x", "X", "x/legacy", "  ", "@", "@@", " @ ", "@  ", "@X", ".", "\uD800", "foreign", 123, false, undefined, omitted];
  for (const relation of ["active", "unassigned"]) {
    for (const actor of actors) {
      for (const profile of profiles) {
        const row = { id: "s", viewer_relation: relation, is_owned_by_viewer: true,
          display_name: "private name", reserved_x_id: "old-reservation-id",
          group_key: "viewer-group-1", submitted_icon_url: null };
        if (actor !== omitted) row.x_user_id = actor;
        if (profile !== omitted) row.profile_x_user_id = profile;
        // Use the CURRENT normalization rule, not the write-handle grammar.
        // Blank and @-only legacy actor values remain unassigned, while
        // legacy noncanonical nonempty IDs remain possible active actors.
        const actorMatches = actor === omitted ||
          ((actor === null || typeof actor === "string") &&
            Boolean(String(actor ?? "").trim().replace(/^@+/, "").toLowerCase()) === (relation === "active"));
        const profileMatches = actor === omitted || profile === omitted ||
          ((actor === null || typeof actor === "string") && profile === (actor || null));
        const valid = actorMatches && profileMatches;
        const result = parseSlotViewerOverlay({ ...flags, slots: [row, sibling] });
        assert.ok(result);
        assert.deepEqual(result.slots.map(s => s.id), valid ? ["s", "valid"] : ["valid"]);
        const merged = mergeViewerSlotOverlay(base, result, true);
        assert.equal(merged[0].is_owned_by_viewer, valid);
        assert.equal(merged[0].display_name, valid ? "private name" : "public");
        assert.equal(merged[0].reserved_x_id, valid ? "old-reservation-id" : "public-x");
        assert.equal(merged[0].profile_x_user_id,
          valid && typeof profile === "string" && profile.length ? profile : "public-profile");
        assert.equal(merged[1].is_owned_by_viewer, true);
        assert.equal(merged[1].profile_x_user_id, "current");
        if (!valid) assert.equal(result.actionRowsComplete, false);
        const denied = mergeViewerSlotOverlay(base, result, false);
        assert.equal(denied[0].is_owned_by_viewer, false);
        assert.equal(denied[0].profile_x_user_id, "public-profile");
      }
    }
  }
  // A same-account alternate X intentionally has a profile ID but no actor
  // X or private group. Never equate reserved_x_id or viewerXId to it.
  const alternate = { ...sibling, id: "s", viewer_relation: "account_other",
    is_owned_by_viewer: false, x_user_id: null, group_key: null,
    profile_x_user_id: "alternate", reserved_x_id: "historical" };
  const receipt = parseSlotViewerOverlay({ ...flags, slots: [alternate] });
  assert.equal(receipt.actionRowsComplete, true);
  const [visible] = mergeViewerSlotOverlay(base, receipt, true);
  assert.equal(visible.profile_x_user_id, "alternate");
  assert.equal(visible.reserved_x_id, "historical");
  assert.equal(visible.x_user_id, null);
  assert.equal(visible.is_owned_by_viewer, false);
  // Explicitly inconsistent duplicate remains ambiguous, even if one row
  // by itself would be valid.
  const duplicate = parseSlotViewerOverlay({ ...flags, slots: [
    sibling, { ...sibling, profile_x_user_id: "foreign" },
  ] });
  assert.deepEqual(duplicate.slots, []);
  assert.equal(duplicate.actionRowsComplete, false);
});

test("MIG-0514 U03ap: RH-014 raw inventory bounds and final-response receipts fail closed", async () => {
  const { parseSlotViewerOverlay, fetchSlotViewerOverlay, unavailableSlotViewerOverlay, mergeViewerSlotOverlay } =
    await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const flags = {
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: true,
    viewerXId: "x", viewerXIdNotice: null,
  };
  const member = id => ({id,display_name:"PRIVATE_NAME",reserved_x_id:"x",profile_x_user_id:"x",
    submitted_icon_url:null,is_owned_by_viewer:true,viewer_relation:"active",group_key:null,x_user_id:"x"});
  const base = [{id:"s0",display_name:"public"}];
  for (const count of [0,1,99,100,101,102]) {
    const good = Array.from({length:count},(_,i)=>member("s"+i));
    for(const rows of [good, count ? [...good.slice(0,-1),{id:"bad"}] : good,
      count ? [...good.slice(0,-1),member("s0")] : good]){
      const dto={...flags,slots:rows};
      const parsed=parseSlotViewerOverlay(dto);
      let calls=0;
      const result=await fetchSlotViewerOverlay("e",undefined,async(path,init)=>{
        calls++;
        assert.equal(path,"/api/events/e/slots/viewer-overlay");
        assert.equal(init.redirect,"error");
        return Response.json(dto);
      });
      assert.equal(calls,1);
      if(count>100){
        assert.equal(parsed,null);
        assert.deepEqual(result,unavailableSlotViewerOverlay());
        const merged=mergeViewerSlotOverlay(base,result,false);
        assert.equal(merged[0].display_name,"public");
        assert.equal(merged[0].is_owned_by_viewer,false);
      }else{
        assert.ok(parsed);
        assert.deepEqual(result,parsed);
      }
    }
  }
  for(const range of ["bytes 0-9/100",""]){
    let calls=0,bodyReads=0;
    const result=await fetchSlotViewerOverlay("e",undefined,async()=>{
      calls++;
      const native=Response.json({...flags,slots:[member("s0")]},{headers:{"Content-Range":range}});
      return {status:native.status,ok:native.ok,type:native.type,headers:native.headers,
        json:async()=>{bodyReads++;return native.json()}};
    });
    assert.equal(calls,1);
    assert.equal(bodyReads,0);
    assert.deepEqual(result,unavailableSlotViewerOverlay());
  }
  const unavailable={...unavailableSlotViewerOverlay(),loggedIn:true,needsTermsAcceptance:true};
  assert.deepEqual(await fetchSlotViewerOverlay("e",undefined,async()=>Response.json(unavailable)),
    parseSlotViewerOverlay(unavailable),"preserve producer's known-viewer unavailable shape");
});

test("MIG-0514 U03k failed public readback blocks new writes until explicit recovery of both reads", async () => {
  const React = (await import("react")).default;
  const { JSDOM } = await import("jsdom");
  const { EventSlotsViewerIsland } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  const { ACTIVE_X_CHANGED_EVENT } = await import("../src/lib/client/activeXSwitchEvents.ts");
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://flamenode.net/event/e/slots" });
  const domKeys = ["window", "document", "navigator", "HTMLElement", "Node"];
  const prior = new Map(domKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of domKeys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: dom.window[key] });
  const { createRoot } = await import("react-dom/client");
  const oldFetch = globalThis.fetch, oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const requests = [], publicReads = [];
  let mutationCalls = 0, snapshot;
  globalThis.fetch = async (url, init) => new Promise(resolve => requests.push({ url, init, resolve }));
  const refreshPublic = () => new Promise((resolve,reject) => publicReads.push({ resolve,reject }));
  const root = createRoot(dom.window.document.getElementById("root"));
  const baseSlots = [{ id: "s" }];
  const presentation = { operation: "reserve", requestedCount: 1, canPost: true };
  const tick = () => new Promise(resolve => setTimeout(resolve, 10));
  const retry = () => [...dom.window.document.querySelectorAll("button")].find(b => b.textContent === "枠の状態を再取得");
  const overlay = id => ({ loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: false, viewerXId: id, viewerXIdNotice: null,
    slots: [{ id: "s", viewer_relation: "active", is_owned_by_viewer: true, x_user_id: id }] });
  const settleViewer = async id => React.act(async () => {
    requests.at(-1).resolve(Response.json(overlay(id))); await tick();
  });
  const mutate = async () => { mutationCalls++; return { status: 409, result: { ok: false, message: "conflict" } }; };
  const block = async kind => {
    let result;
    await React.act(async () => { result = await snapshot.runMutation(presentation, mutate); });
    assert.equal(result.kind, kind);
  };
  try {
    await React.act(async () => {
      root.render(React.createElement(EventSlotsViewerIsland, { eventId: "e", baseSlots, accepting: true,
        eventStatus: "open", refreshPublic }, viewer => { snapshot = viewer; return React.createElement("span", null, viewer.loading ? "pending" : "ready"); }));
      await tick();
    });
    await settleViewer("a");
    let first;
    await React.act(async () => { first = snapshot.runMutation(presentation, mutate); await tick(); });
    assert.equal(mutationCalls, 1);
    assert.equal(publicReads.length, 1);
    await React.act(async () => { publicReads[0].resolve(false); await first; await tick(); });
    assert.equal(requests.length, 2);
    assert.ok(retry());
    assert.equal(retry().disabled, true);
    await settleViewer("a");
    assert.equal(retry().disabled, false);
    await block("busy");
    assert.equal(mutationCalls, 1);
    assert.equal(publicReads.length, 1, "failed receipt does not loop or start reads on another mutation");
    // Repeated clicks while the same explicit recovery is outstanding coalesce.
    await React.act(async () => { retry().click(); retry().click(); await tick(); });
    assert.equal(publicReads.length, 2);
    await block("busy");
    await React.act(async () => { publicReads[1].reject(Error("offline")); await tick(); });
    assert.equal(requests.length, 3);
    await settleViewer("a");
    assert.ok(retry());
    await block("busy");
    // A stale successful recovery cannot clear debt for a new Active X.
    await React.act(async () => { retry().click(); await tick(); });
    assert.equal(publicReads.length, 3);
    await React.act(async () => { dom.window.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT)); await tick(); });
    assert.equal(requests.length, 4);
    await settleViewer("b");
    await React.act(async () => { publicReads[2].resolve(true); await tick(); });
    assert.equal(publicReads.length, 4, "successor owns deferred public reconciliation");
    await block("busy");
    await React.act(async () => { publicReads[3].resolve(false); await tick(); });
    assert.equal(requests.length, 5);
    await settleViewer("b");
    assert.ok(retry());
    await block("busy");
    assert.equal(publicReads.length, 4, "no automatic failure loop");
    await React.act(async () => { retry().click(); await tick(); });
    assert.equal(publicReads.length, 5);
    await React.act(async () => { publicReads[4].resolve(true); await tick(); });
    assert.equal(requests.length, 6);
    await block("stale");
    await settleViewer("b");
    assert.equal(retry(), undefined);
    let next;
    await React.act(async () => {
      next = await snapshot.runMutation(presentation, async () => { mutationCalls++; return { status: 400, result: { ok: false, message: "invalid" } }; });
    });
    assert.equal(next.kind, "settled");
    assert.equal(mutationCalls, 2, "only a new deliberate operation after both reads");
    assert.equal(publicReads.length, 5);
    assert.equal(requests.length, 6);
  } finally {
    await React.act(async () => root.unmount());
    globalThis.fetch = oldFetch; globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
    for (const [key, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("MIG-0514: stalled mutation bodies reconcile both reads without acknowledging, navigating or replaying", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expected = {kind:"communication-error",
    message:"通信エラーが発生しました。状態を再取得してもう一度お試しください。",refresh:true};
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const presentation = settlementPresentations[index];
    for (const status of [200,401,403,409,503]) {
      for (const late of ["resolve","reject"]) {
        let release, reject, enter, calls=0, reads=0, paths=0, signal;
        const entered = new Promise(resolve => { enter=resolve; });
        const body = new Promise((resolve, failure) => { release=resolve; reject=failure; });
        const payload = status===200 ? {ok:true,slotId:id==="SA-067"?"neighbor":"s",
          slotCount:minimumSuccessSize(id),groupSize:minimumSuccessSize(id),pendingPublicReflection:true}
          : {ok:false,reason:status===401?"unauthenticated":status===403?"tos_required":
            status===503?"cost_guard_blocked":"conflict",message:"guard"};
        const pending = runSlotMutation(presentation, () => mutate(async (_url, init) => {
          calls++;
          signal=init.signal;
          assert.equal(init.method,"POST");
          return {status,ok:status===200,type:"basic",redirected:false,
            headers:new Headers({"content-type":"application/json"}),
            json:()=>{reads++;enter();return body;}};
        }),()=>{paths++;return settlementPath;});
        await entered;
        t.mock.timers.tick(5_000);
        assert.deepEqual(await pending,expected,id+" "+status+" "+late);
        if(late==="resolve")release(payload);
        else reject(new Error("late PRIVATE_PROVIDER"));
        await Promise.resolve();
        assert.deepEqual(await pending,expected);
        assert.equal(calls,1,"no POST replay");
        assert.equal(signal.aborted,true,"total request deadline aborts the fetch/body");
        assert.equal(reads,1);
        assert.equal(paths,0,"no navigation on unverified body");
      }
    }
  }
});



test("MIG-0514: stalled mutation headers abort without acknowledging, navigating or replaying", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expected = {kind:"communication-error",
    message:"通信エラーが発生しました。状態を再取得してもう一度お試しください。",refresh:true};
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const presentation = settlementPresentations[index];
    let release, enter, calls=0, reads=0, paths=0, signal;
    const entered = new Promise(resolve => { enter=resolve; });
    const headers = new Promise(resolve => { release=resolve; });
    const pending = runSlotMutation(presentation, () => mutate(async (_url, init) => {
      calls++;
      signal=init.signal;
      assert.equal(init.method,"POST");
      enter();
      return headers;
    }), () => { paths++; return settlementPath; });
    await entered;
    t.mock.timers.tick(5_000);
    assert.deepEqual(await pending,expected,id);
    assert.equal(signal.aborted,true,"header deadline aborts the outstanding POST");
    release({status:200,ok:true,type:"basic",redirected:false,
      headers:new Headers({"content-type":"application/json"}),
      json:()=>{reads++;return Promise.resolve({ok:true,slotId:id==="SA-067"?"neighbor":"s",
        slotCount:minimumSuccessSize(id),groupSize:minimumSuccessSize(id),pendingPublicReflection:true});}});
    await Promise.resolve();
    assert.deepEqual(await pending,expected,"late headers cannot resurrect the outcome");
    assert.equal(calls,1,"no POST replay");
    assert.equal(reads,0,"late response body is never consumed");
    assert.equal(paths,0,"no navigation on an unverified response");
  }
});

test("MIG-0514: one deadline covers both mutation headers and body", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expected = {kind:"communication-error",
    message:"通信エラーが発生しました。状態を再取得してもう一度お試しください。",refresh:true};
  for (const [index, [id, mutate]] of slotMutationCalls.entries()) {
    const presentation = settlementPresentations[index];
    let releaseHeaders, releaseBody, enterHeaders, enterBody, calls=0, reads=0, paths=0, signal;
    const headersEntered = new Promise(resolve => { enterHeaders=resolve; });
    const bodyEntered = new Promise(resolve => { enterBody=resolve; });
    const headers = new Promise(resolve => { releaseHeaders=resolve; });
    const body = new Promise(resolve => { releaseBody=resolve; });
    const pending = runSlotMutation(presentation, () => mutate(async (_url, init) => {
      calls++;
      signal=init.signal;
      enterHeaders();
      return headers;
    }), () => { paths++; return settlementPath; });
    await headersEntered;
    t.mock.timers.tick(3_000);
    releaseHeaders({status:200,ok:true,type:"basic",redirected:false,
      headers:new Headers({"content-type":"application/json"}),
      json:()=>{reads++;enterBody();return body;}});
    await bodyEntered;
    t.mock.timers.tick(2_000);
    assert.deepEqual(await pending,expected,id);
    assert.equal(signal.aborted,true,"the same five-second deadline spans headers and body");
    releaseBody({ok:true,slotId:id==="SA-067"?"neighbor":"s",
      slotCount:minimumSuccessSize(id),groupSize:minimumSuccessSize(id),pendingPublicReflection:true});
    await Promise.resolve();
    assert.deepEqual(await pending,expected,"late body cannot resurrect a timed-out mutation");
    assert.equal(calls,1,"no POST replay");
    assert.equal(reads,1);
    assert.equal(paths,0,"no navigation on an unverified outcome");
  }
});

test("MIG-0514: timely mutation receipts preserve canonical success, guards and conflicts", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [index,[id,mutate]] of slotMutationCalls.entries()) {
    const presentation=settlementPresentations[index];
    for (const status of [200,401,403,409,503]) {
      let release,enter,calls=0,paths=0,signal;
      const entered=new Promise(resolve=>{enter=resolve;});
      const body=new Promise(resolve=>{release=resolve;});
      const payload=status===200?{ok:true,slotId:id==="SA-067"?"neighbor":"s",
        slotCount:minimumSuccessSize(id),groupSize:minimumSuccessSize(id),pendingPublicReflection:true}
        :{ok:false,reason:status===401?"unauthenticated":status===403?"tos_required":
          status===503?"cost_guard_blocked":"conflict",message:"guard"};
      const pending=runSlotMutation(presentation,()=>mutate(async(_url,init)=>{
        calls++;
        signal=init.signal;
        return {status,ok:status===200,type:"basic",redirected:false,
          headers:new Headers({"content-type":"application/json"}),
          json:()=>{enter();return body;}};
      }),()=>{paths++;return settlementPath;});
      await entered;
      t.mock.timers.tick(4_999);
      release(payload);
      const result=await pending;
      const expected=status===200?{...describeSlotMutationResult(presentation,payload),slotId:payload.slotId,refresh:true}
        :status===401||status===403?{kind:"redirect",
          path:(status===401?"/entry":"/onboarding")+"?next="+encodeURIComponent(settlementPath),refresh:false}
        :{...describeSlotMutationResult(presentation,payload),refresh:status===409};
      assert.deepEqual(result,expected);
      assert.equal(signal.aborted,false,"timely receipt does not abort");
      assert.equal(paths,status===200?0:1);
      t.mock.timers.tick(1);
      assert.equal(calls,1);
    }
  }
});


test("MIG-0514 U04: RH-014 rejects non-JSON content-type on HTTP 200 fail-closed before reading JSON", async () => {
  const { fetchSlotViewerOverlay } = await import("../apps/site/src/components/EventSlotsViewerIsland.ts");
  let jsonCalls = 0;
  const fakePayload = {
    authenticated: true,
    activeX: "alice_x",
    approvedXIds: ["alice_x"],
    operatorOverrideAllowed: false,
    slots: [],
  };
  for (const ct of ["text/html; charset=utf-8", "text/plain"]) {
    jsonCalls = 0;
    const res = await fetchSlotViewerOverlay("ev-1", undefined, async () => ({
      status: 200,
      ok: true,
      redirected: false,
      type: "basic",
      headers: new Headers({ "content-type": ct }),
      json: async () => {
        jsonCalls += 1;
        return fakePayload;
      },
    }));
    assert.equal(res.authUnavailable, true, `non-JSON content-type ${ct} must fail closed`);
    assert.equal(jsonCalls, 0, `json() must not be called for ${ct}`);
  }
});
