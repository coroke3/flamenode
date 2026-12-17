// MIG-0656 U03a: SA-056/057 offline submitted danger selection, UNMOUNTED.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  selectSubmittedDangerSnapshot,
  completeSubmittedDangerSelection,
} from "../src/routes/manage/slotSubmittedDangerSelection.ts";

const video = { id:"v1", scheduling_type:"slotted", updated_at:400 };
const slot=(id,patch={})=>({
  id,event_id:"ev",reserved_by_user_id:"u1",x_user_id:"x1",
  reserved_x_id_snapshot:"x1",display_name:"Person",slot_label:"Keep",
  start_time:null,sort_order:1,reservation_group_id:"raw  ",
  video_id:"v1",status:"submitted",updated_at:100,version:1,...patch,
});
function input(kind="keep-reservation",rows=[slot("a"),slot("b")]){
  return {kind,eventId:"ev",slotId:rows[0].id,anchor:rows[0],
    groupedRows:rows,videoBefore:video,
    submittedVideoRefs:rows.map(row=>({id:row.id}))};
}
const select=updates=>selectSubmittedDangerSnapshot({...input(),...updates});

test("SA-056: force release can select a complete 20-row raw group",()=>{
  const rows=Array.from({length:20},(_,i)=>slot("id-"+i));
  const result=selectSubmittedDangerSnapshot(input("force-release",rows));
  assert.equal(result.ok,true);
  if(!result.ok)throw Error("expected selection");
  assert.equal(result.rows.length,20);
  assert.equal(result.groupId,"raw");
  assert.equal(result.videoId,"v1");
  assert.equal(result.shouldDetachVideoSchedulingAtRead,true);
  assert.equal(result.rows[0].reservation_group_id,"raw  ");
});

test("SA-057: keeping reservation selects same raw group with valid subject",()=>{
  const result=select({});
  assert.equal(result.ok,true);
  if(!result.ok)throw Error("expected selection");
  assert.equal(result.rows.length,2);
  assert.equal(result.videoBefore.id,"v1");
  assert.equal(result.shouldDetachVideoSchedulingAtRead,true);
  assert.deepEqual(result.submittedVideoRefIds,["a","b"]);
});

test("SA-056/057: 21 members, anchor omission, duplicate, raw group mismatch rejected",()=>{
  const rows=Array.from({length:21},(_,i)=>slot("id-"+i));
  assert.equal(selectSubmittedDangerSnapshot(input("force-release",rows)).ok,false);
  assert.equal(select({groupedRows:[slot("b")]}).ok,false);
  assert.equal(select({groupedRows:[slot("a"),slot("a")]}).ok,false);
  assert.equal(select({groupedRows:[slot("a"),slot("b",{reservation_group_id:"raw"})]}).ok,false);
  assert.equal(select({anchor:null}).ok,false);
  assert.equal(select({slotId:"not-a"}).ok,false);
});

test("SA-057: mixed reservation fields, changed video, non-submitted and missing owner reject",()=>{
  for(const patch of [
    {reserved_by_user_id:"u2"}, {x_user_id:"x2"},
    {reserved_x_id_snapshot:"x2"},{display_name:"Other"},
    {video_id:"v2"},{status:"reserved"},{event_id:"other"},
    {updated_at:NaN},{version:1.5},
  ]) assert.equal(select({groupedRows:[slot("a"),slot("b",patch)]}).ok,false,JSON.stringify(patch));
  const absent=slot("a",{reserved_by_user_id:null});
  assert.equal(selectSubmittedDangerSnapshot(input("keep-reservation",[absent])).ok,false);
});

test("SA-056/057: submitted video missing is invalid for keep but allowed in legacy force",()=>{
  const solo=slot("a",{reservation_group_id:null,video_id:null});
  const dangerous=selectSubmittedDangerSnapshot({
    ...input("force-release",[solo]),videoBefore:null,submittedVideoRefs:[],
  });
  assert.equal(dangerous.ok,true);
  if(!dangerous.ok)throw Error("expected force-release selection");
  assert.equal(dangerous.videoId,null);
  assert.deepEqual(dangerous.submittedVideoRefIds,[]);
  assert.equal(dangerous.shouldDetachVideoSchedulingAtRead,false);
  assert.equal(selectSubmittedDangerSnapshot({
    ...input("keep-reservation",[solo]),videoBefore:null,submittedVideoRefs:[],
  }).ok,false);
});

test("SA-056/057: other submitted video references preserve video scheduling",()=>{
  const result=select({submittedVideoRefs:[{id:"a"},{id:"b"},{id:"other"}]});
  assert.equal(result.ok,true);
  if(!result.ok)throw Error("expected selection");
  assert.equal(result.shouldDetachVideoSchedulingAtRead,false);
  const manual=select({videoBefore:{...video,scheduling_type:"manual"}});
  assert.equal(manual.ok,true);
  if(!manual.ok)throw Error("expected selection");
  assert.equal(manual.shouldDetachVideoSchedulingAtRead,false);
  const unset=select({videoBefore:{...video,scheduling_type:null}});
  assert.equal(unset.ok,true,"legacy nullable video schedule must remain actionable");
  if(unset.ok)assert.equal(unset.shouldDetachVideoSchedulingAtRead,false);
});

test("SA-056/057: ref overflow, incomplete reference set and missing video fail closed",()=>{
  const refs=Array.from({length:21},(_,i)=>({id:"ref-"+i}));
  assert.equal(select({submittedVideoRefs:refs}).ok,false);
  assert.equal(select({submittedVideoRefs:[{id:"a"}]}).ok,false);
  assert.equal(select({submittedVideoRefs:[{id:"a"},{id:"a"}]}).ok,false);
  assert.equal(select({videoBefore:null}).ok,false);
  assert.equal(select({videoBefore:{...video,id:"wrong"}}).ok,false);
});

test("SA-056/057: Unicode whitespace raw group must be treated as solo",()=>{
  const anchor=slot("a",{reservation_group_id:"\u3000"});
  for(const kind of ["force-release","keep-reservation"]){
    const result=selectSubmittedDangerSnapshot({
      ...input(kind,[anchor]),groupedRows:[anchor,slot("b",{reservation_group_id:"\u3000"})],
      submittedVideoRefs:[{id:"a"}],
    });
    assert.equal(result.ok,true);
    if(result.ok){
      assert.equal(result.rows.length,1);
      assert.equal(result.groupId,null);
    }
  }
});

test("SA-056/057: expected event, legal kind and snapshot shape, no route mount",async()=>{
  assert.equal(select({kind:"unknown"}).ok,false);
  assert.equal(select({eventId:"other"}).ok,false);
  assert.equal(select({eventId:" ev "}).ok,false);
  assert.equal(select({slotId:" a "}).ok,false);
  assert.equal(select({anchor:slot("a",{slot_label:42})}).ok,false);
  const index=await readFile(new URL("../src/routes/manage/index.ts",import.meta.url),"utf8");
  assert.doesNotMatch(index,/slotSubmittedDangerSelection/);
});

test("SA-056/057: complete audit rows and identical anchor images required across reads",()=>{
  const fields=["id","event_id","reserved_by_user_id","x_user_id","reserved_x_id_snapshot",
    "display_name","slot_label","start_time","sort_order","reservation_group_id",
    "video_id","status","updated_at","version"];
  for(const kind of ["force-release","keep-reservation"]){
    const base=input(kind),a=base.anchor,b=base.groupedRows[1];
    assert.equal(selectSubmittedDangerSnapshot(base).ok,true);
    for(const [key,value] of [["slot_label","Changed"],["start_time",123],["sort_order",null]]){
      const result=selectSubmittedDangerSnapshot({...base,groupedRows:[{...a,[key]:value},b]});
      assert.equal(result.ok,false,kind+" same-revision "+key);
    }
    for(const target of ["anchor","member"]){
      for(const key of fields){
        const source=target==="anchor"?a:b;
        const malformed={...source};
        delete malformed[key];
        const updates=target==="anchor"?{anchor:malformed}:{groupedRows:[a,malformed]};
        assert.equal(selectSubmittedDangerSnapshot({...base,...updates}).ok,false,kind+" missing "+target+" "+key);
      }
      for(const patch of [{unexpected:"not a column"},{slot_label:"\ud800"},{display_name:"\udc00"}]){
        const malformed={...(target==="anchor"?a:b),...patch};
        const updates=target==="anchor"?{anchor:malformed}:{groupedRows:[a,malformed]};
        assert.equal(selectSubmittedDangerSnapshot({...base,...updates}).ok,false,kind+" malformed "+target);
      }
    }
    assert.equal(selectSubmittedDangerSnapshot({...base,groupedRows:[null,b]}).ok,false);
    const valid=slot("a",{slot_label:"\u0000\u3000😀�",start_time:null,sort_order:null});
    const keep=selectSubmittedDangerSnapshot(input(kind,[valid,b]));
    assert.equal(keep.ok,true,kind+" valid legacy text");
    assert.equal(keep.rows[0].slot_label,valid.slot_label);
  }
});

test("SA-056/057: distinguish CURRENT domain refusals without relaxing strict receipts",()=>{
  const changed="提出グループの状態が変わりました。画面を更新して再試行してください。";
  const mixed="提出グループの予約情報または作品が一致しないため中止しました。";
  const forceMixed="対象グループに状態・予約者・作品の異なる枠が混在しています。";
  for(const kind of ["force-release","keep-reservation"]){
    const base=input(kind),a=base.anchor,b=base.groupedRows[1],force=kind==="force-release";
    const cases=[
      [{anchor:{...a,status:"reserved"}},force?"提出済みの枠だけ強制解放できます。":"提出済みの枠だけを操作できます。"],
      [{groupedRows:[]},force?"一度に強制解放できる枠は 20 件までです。":changed],
      [{groupedRows:Array.from({length:21},(_,i)=>slot("s"+i))},force?"一度に強制解放できる枠は 20 件までです。":changed],
      [{groupedRows:[b]},force?"指定した枠の状態が変わりました。再試行してください。":changed],
      ...[{status:"reserved"},{status:"available"},{reserved_by_user_id:"other"},{x_user_id:"other"},{video_id:"other"}].map(p=>[
        {groupedRows:[a,{...b,...p}]},force?forceMixed:mixed]),
      ...[{display_name:"Other"},{reserved_x_id_snapshot:"other"}].map(p=>[{groupedRows:[a,{...b,...p}]},mixed]),
      ...[{event_id:"other"},{reservation_group_id:"raw"},{version:NaN},{slot_label:42}].map(p=>[{groupedRows:[a,{...b,...p}]},changed]),
      [{groupedRows:[a,a]},changed],
      [{groupedRows:[{...a,slot_label:"changed"},b]},changed],
      [{videoBefore:null},force?"提出済み枠に紐づく作品が見つからないため、安全のため解放を中止しました。":"提出済み枠に紐づく作品が見つからないため中止しました。"],
      [{videoBefore:{...video,id:"wrong"}},"提出済み枠に紐づく作品が見つからないため中止しました。"],
      [{submittedVideoRefs:Array.from({length:21},(_,i)=>({id:"s"+i}))},force?"作品に紐づく提出済み枠数が上限を超えているため、安全のため解放を中止しました。":"作品を参照する提出済み枠が上限を超えているため中止しました。"],
      [{submittedVideoRefs:[{id:"a"}]},"作品の提出枠参照が不整合なため中止しました。"],
    ];
    for(const [patch,message] of cases){
      assert.deepEqual(selectSubmittedDangerSnapshot({...base,...patch}),{ok:false,message});
    }
    assert.equal(selectSubmittedDangerSnapshot(base).ok,true);
    assert.equal(selectSubmittedDangerSnapshot({...base,submittedVideoRefs:[...base.submittedVideoRefs,{id:"other"}]}).shouldDetachVideoSchedulingAtRead,false);
  }
});

test("SA-056/057: complete ordered reference receipts and invalid entries",()=>{
  const invalid="作品を参照する提出済み枠が上限を超えているため中止しました。";
  for (const kind of ["force-release","keep-reservation"]) {
    for (let count=1;count<=20;count++) {
      const rows=Object.freeze(Array.from({length:count},(_,i)=>Object.freeze(slot("s"+i))));
      const group={ok:true,kind,rows,groupId:"raw",videoId:"v1"};
      const ids=rows.map(row=>row.id).reverse();
      const refs=Object.freeze(ids.map(id=>Object.freeze({id})));
      for (const scheduling_type of ["slotted","manual",null]) {
        const receipt={videoBefore:{...video,scheduling_type},submittedVideoRefs:refs};
        const result=completeSubmittedDangerSelection(group,receipt);
        assert.equal(result.ok,true);
        assert.deepEqual(result.submittedVideoRefIds,ids);
        assert.equal(result.shouldDetachVideoSchedulingAtRead,scheduling_type==="slotted");
        assert.notStrictEqual(result.submittedVideoRefIds,refs);
        if (count<20) {
          const more=completeSubmittedDangerSelection(group,{
            ...receipt,submittedVideoRefs:[...refs,{id:"another"}],
          });
          assert.equal(more.ok,true);
          assert.equal(more.shouldDetachVideoSchedulingAtRead,false);
          assert.deepEqual(more.submittedVideoRefIds,[...ids,"another"]);
        }
      }
      const invalidReceipts=[null,{},[null],[{id:" "}],[{id:1}],
        [{id:"s0"},{id:"s0"}],Array(count).fill(undefined)];
      if(count<20){
        const sparse=[...refs];sparse.length++;
        invalidReceipts.push(sparse);
      }
      for (const bad of invalidReceipts) {
        assert.deepEqual(completeSubmittedDangerSelection(group,{
          videoBefore:video,submittedVideoRefs:bad,
        }),{ok:false,message:invalid});
      }
      if(count>1) assert.equal(completeSubmittedDangerSelection(group,{
        videoBefore:video,submittedVideoRefs:refs.slice(1),
      }).ok,false);
    }
  }
});
