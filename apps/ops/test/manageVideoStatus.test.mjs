import test from "node:test";
import assert from "node:assert/strict";
import { createManageVideoStatusActions } from "../.test-dist/apps/ops/src/api/manageVideoStatus.js";

const result = (status, value) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});
const form = (extra = {}) => {
  const fd = new FormData();
  fd.set("event_id", "event/1");
  fd.set("video_id", "vid/1");
  for (const [key, value] of Object.entries(extra)) fd.set(key, value);
  return fd;
};
test("MIG-0724 U04: all status operations use only event-scoped JSON POST and original FormData keys", async () => {
  const seen = [];
  const api = createManageVideoStatusActions(async (path, init) => {
    seen.push({ path, init, data: JSON.parse(init.body) });
    return result(200, { ok: true, message: "保存しました。" });
  }, "event/1");
  assert.equal((await api.approve(form())).ok, true);
  assert.equal((await api.approveAndNext(form())).ok, true);
  assert.equal((await api.setStatus(form({ status: "private", reason: "保留" }))).ok, true);
  assert.equal(seen.length, 3);
  for (const item of seen) {
    assert.equal(item.path, "/api/manage/events/event%2F1/videos/vid%2F1/status");
    assert.equal(item.init.method, "POST");
    assert.equal(item.init.credentials, "same-origin");
    assert.equal(item.init.cache, "no-store");
    assert.equal(item.init.headers["content-type"], "application/json");
  }
  assert.deepEqual(seen.map(x => x.data), [
    { event_id: "event/1", video_id: "vid/1", status: "public", reason: "", and_next: "0" },
    { event_id: "event/1", video_id: "vid/1", status: "public", reason: "", and_next: "1" },
    { event_id: "event/1", video_id: "vid/1", status: "private", reason: "保留", and_next: "0" },
  ]);
});
test("MIG-0724 U04: disallow other event, missing ID, unknown status without a fetch", async () => {
  let writes = 0;
  const api = createManageVideoStatusActions(async () => { writes++; return result(200, { ok: true }); }, "event/1");
  for (const fd of [
    form({ event_id: "event/2" }), form({ video_id: "" }),
    form({ status: "voided" }), form({ status: "invalid" }),
  ]) {
    assert.equal((await api.setStatus(fd)).ok, false);
  }
  assert.equal(writes, 0);
});
test("MIG-0724 U04: API fails closed on HTTP 401/403/404/501/503, malformed response or network loss", async () => {
  const cases = [
    [401, { ok: true }], [403, { ok: true }], [404, { ok: true }],
    [501, { ok: true }], [503, { ok: true }],
    [200, { ok: "yes" }], [200, { ok: true, nextHref: { to: "/admin" } }],
    [200, { ok: true, pendingPublicReflection: "yes" }],
  ];
  for (const [status, payload] of cases) {
    const api = createManageVideoStatusActions(async () => result(status, payload), "event/1");
    const res = await api.approve(form());
    assert.equal(res.ok, false, `${status} ${JSON.stringify(payload)}`);
  }
  const failed = createManageVideoStatusActions(async () => { throw new Error("offline"); }, "event/1");
  assert.deepEqual(await failed.approve(form()), {
    ok: false, message: "通信状態を確認し、作品の現在の状態を再取得してください。", retryable: true,
  });
});
test("MIG-0724 U04: successful response retains safe typed fields for UI, never follows nextHref itself", async () => {
  const api = createManageVideoStatusActions(async () => result(200, {
    ok: true, message: "承認しました。", nextHref: "/manage/events/event%2F1/videos/next",
    pendingPublicReflection: true,
  }), "event/1");
  const res = await api.approveAndNext(form());
  assert.deepEqual(res, {
    ok: true, message: "承認しました。", nextHref: "/manage/events/event%2F1/videos/next",
    pendingPublicReflection: true,
  }, "expected output should retain CURRENT message without rewriting");
});


test("MIG-0724 U04: reject dot/invalid resource IDs and redirect mutation receipts without retry", async () => {
  for (const mode of ["approve", "approveAndNext", "setStatus"]) {
    for (const eventId of [".", "..", "\uD800", "\uDC00"]) {
      let requests = 0;
      const api = createManageVideoStatusActions(async () => {
        requests++;
        return result(200, { ok: true });
      }, eventId);
      // Override get for lone surrogates, since native FormData normalizes
      // strings to USVString before returning them.
      const fd = form({ status: "public" });
      const get = fd.get.bind(fd);
      fd.get = key => key === "event_id" ? eventId : get(key);
      assert.equal((await api[mode](fd)).ok, false);
      assert.equal(requests, 0);
    }
    for (const videoId of [".", "..", " . ", " .. "]) {
      let requests = 0;
      const api = createManageVideoStatusActions(async () => {
        requests++;
        return result(200, { ok: true });
      }, "event/1");
      assert.equal((await api[mode](form({ video_id: videoId, status: "public" }))).ok, false);
      assert.equal(requests, 0);
    }
    for (const [status, redirected] of [
      [200, true], [401, true], [403, true], [404, true], [503, true],
      [301, false], [302, false], [303, false], [304, false], [307, false], [308, false],
    ]) {
      let requests = 0, bodyReads = 0;
      const api = createManageVideoStatusActions(async (_path, init) => {
        requests++;
        assert.equal(init.redirect, "error");
        return { status, redirected, json: async () => {
          bodyReads++; return { ok: true, nextHref: "/manage/events/else/videos/other" };
        } };
      }, "event/1");
      const res = await api[mode](form({ status: "public" }));
      assert.equal(res.ok, false);
      assert.equal(res.retryable, true);
      assert.equal(res.nextHref, undefined);
      assert.equal(requests, 1);
      assert.equal(bodyReads, 0);
    }
    let requests = 0;
    const blocked = createManageVideoStatusActions(async (_path, init) => {
      requests++;
      assert.equal(init.redirect, "error");
      throw new TypeError("redirect refused");
    }, "event/1");
    assert.equal((await blocked[mode](form({ status: "public" }))).retryable, true);
    assert.equal(requests, 1);

    for (const [eventId, videoId] of [
      ["event/1", "vid/1"], ["日本語😀", "v?#"], ["%2e", "%2e%2e"], ["...", "a\\b"],
    ]) {
      let requests = 0;
      const api = createManageVideoStatusActions(async (path, init) => {
        requests++;
        const expected = "/api/manage/events/" + encodeURIComponent(eventId) +
          "/videos/" + encodeURIComponent(videoId) + "/status";
        assert.equal(path, expected);
        assert.equal(init.redirect, "error");
        return result(200, { ok: true });
      }, eventId);
      assert.equal((await api[mode](form({ event_id: eventId, video_id: videoId, status: "public" }))).ok, true);
      assert.equal(requests, 1);
    }
  }
});


test("MIG-0724 U04: exact body identity matches the requested path before dispatch", async () => {
  for (const operation of ["approve","approveAndNext","setStatus"]) {
    for (const [eventId,videoId] of [
      ["event/1","vid/1"],["日本語😀","a?b#c"],["%2e","%2e%2e"],["...","a\\b"],
    ]) {
      let calls=0;
      const api=createManageVideoStatusActions(async(path,init)=>{
        calls++;
        const body=JSON.parse(init.body);
        assert.equal(path,"/api/manage/events/"+encodeURIComponent(eventId)+"/videos/"+encodeURIComponent(videoId)+"/status");
        assert.deepEqual(body,{event_id:eventId,video_id:videoId,status:operation==="setStatus"?"private":"public",
          reason:"保留",and_next:operation==="approveAndNext"?"1":"0"});
        return result(200,{ok:true});
      },eventId);
      assert.equal((await api[operation](form({event_id:eventId,video_id:videoId,status:" private ",reason:" 保留 "}))).ok,true);
      assert.equal(calls,1);
    }
    for (const [eventId,videoId,formEvent] of [
      [" event/1","v"," event/1"],["event/1 ","v","event/1 "],["event\0","v","event\0"],
      ["event/1"," v","event/1"],["event/1","v ","event/1"],["event/1","v\0","event/1"],
      ["event/1","v"," event/1"],["event/1",new Blob(["vid/1"]),"event/1"],
    ]) {
      let calls=0;
      const api=createManageVideoStatusActions(async()=>{calls++;return result(200,{ok:true})},eventId);
      assert.equal((await api[operation](form({event_id:formEvent,video_id:videoId,status:"private"}))).ok,false);
      assert.equal(calls,0);
    }
  }
});

test("MIG-0724 U04: require final readable coherent HTTP metadata before acknowledging a write",async()=>{
  for(const operation of ["approve","approveAndNext","setStatus"]){
    for(const metadata of [
      {status:0,ok:false},{status:201,ok:true},{status:202,ok:true},{status:204,ok:true},
      {status:299,ok:true},{status:200,ok:false},{status:401,ok:true},{status:403,ok:true},
      {status:200,ok:true,type:"opaque"},{status:200,ok:true,type:"opaqueredirect"},
      {status:200,ok:true,type:"error"},{status:401,ok:false,type:"error"},
      {status:200,ok:true,redirected:true},{status:401,ok:false,redirected:true},
      {status:200.5,ok:false},{status:600,ok:false},
    ]){
      let calls=0,reads=0;
      const api=createManageVideoStatusActions(async()=>{
        calls++;return {...metadata,json:async()=>{reads++;return {ok:true,nextHref:"/manage/events/other/videos/v"}}};
      },"event/1");
      const out=await api[operation](form({status:"public"}));
      assert.equal(out.ok,false);assert.equal(out.retryable,true);assert.equal(out.nextHref,undefined);
      assert.equal(calls,1);assert.equal(reads,0);
    }
    for(const status of [200,400,401,403,404,409,413,501,503]){
      let calls=0;
      const href="/manage/events/event%2F1/videos/next";
      const api=createManageVideoStatusActions(async()=>{
        calls++;return result(status,{ok:true,message:"保存しました。",nextHref:href,pendingPublicReflection:true});
      },"event/1");
      const out=await api[operation](form({status:"public"}));
      assert.equal(out.ok,status===200);
      assert.equal(out.nextHref,status===200&&operation==="approveAndNext"?href:undefined);
      assert.equal(calls,1);
    }
    const denied=createManageVideoStatusActions(async()=>result(200,{ok:false,nextHref:"/admin",message:"却下"}),"event/1");
    assert.deepEqual(await denied[operation](form({status:"public"})),{ok:false,message:"却下"});
  }
});
