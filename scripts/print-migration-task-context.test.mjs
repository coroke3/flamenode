import test from "node:test";
import assert from "node:assert/strict";
import { getTaskContext, getWorkOrder, getNextTaskContext, parseContextArgs } from "./print-migration-task-context.mjs";
import { CRITICAL_PATH } from "./print-migration-task-context.mjs";
import { parseTaskRows, expandDependencies } from "./check-migration-execution.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("MIG-0401 packet shows READY, direct dependency and no unrelated cards",()=>{
 const r=getTaskContext("MIG-0401");
 assert.match(r.output,/MIG-0401 — narrow/);
 assert.match(r.output,/STATUS: (?:READY|DONE)/);
 assert.match(r.output,/MIG-0105:DONE/);
 assert.match(r.output,/public snapshot loader PoC/);
 assert.doesNotMatch(r.output,/### MIG-0405/);
 assert.doesNotMatch(r.output,/^\| D-08 \|/m);
 assert.match(r.output,/D-08 visual HTML remains a gate for later visual work/);
 assert.ok(r.chars<12000,"single PoC context should be compact");
});
test("large Manage/Admin task yields bounded navigation, not complete feature ledgers",()=>{
 const r=getTaskContext("MIG-0705");
 assert.ok(r.fileRows>0,"some admin source rows should exist");
 assert.ok(r.chars<24000,"MIG scope > context budget: choose micro-unit");
 assert.doesNotMatch(r.output,/^# FlameNode Platform Migration/m);
});
test("unknown or malformed task is rejected",()=>{
 assert.throws(()=>getTaskContext("MIG-9999"),/Unknown MIG task/);
 assert.throws(()=>getTaskContext("all tasks"),/exact MIG/);
});

import { pickNextTask, reconcileCheckpointReservations, readSelectorWorkItems } from "./print-migration-task-context.mjs";

test("next-task advisory prioritizes performance without requiring D-08 for nonvisual PoC",()=>{
 const status=[
  "| MIG-0105 | site | DONE | — |",
  "| MIG-0108 | boundary | DONE | — |",
  "| MIG-0301 | domain | READY | MIG-0108 |",
  "| MIG-0401 | perf | READY | MIG-0105 |",
  "| MIG-0402 | visual | BLOCKED | MIG-0401 |",
 ].join("\n");
 const decisions="| D-08 | HTML | BLOCKED_ON_USER | user |";
 const next=pickNextTask(status,decisions);
 assert.equal(next.selected,"MIG-0401");
 assert.deepEqual(next.candidates,["MIG-0401","MIG-0301"]);
});
import { parseOwnedTasks,parseOpenPrSnapshot,parseGitHubRepoSlug,mapGitHubApiPullRequests } from "./print-migration-task-context.mjs";

test("migration:next rejects duplicate MIG task IDs regardless of row order",()=>{
 const site="| MIG-0105 | site | DONE | — |";
 const blocked="| MIG-0105 | site | BLOCKED | — |";
 const perf="| MIG-0401 | perf | READY | MIG-0105 |";
 for(const status of [site+"\n"+blocked+"\n"+perf,blocked+"\n"+site+"\n"+perf,site+"\n"+site+"\n"+perf]){
   assert.throws(()=>pickNextTask(status,""),/Duplicate task ID in migration:next: MIG-0105/);
 }
 assert.equal(pickNextTask(blocked+"\n"+perf,"").selected,null);
 assert.equal(pickNextTask(site+"\n"+perf,"").selected,"MIG-0401");
});

test("migration:next rejects duplicate Decision IDs before picking a READY task",()=>{
 const status=[
  "| Task | Purpose | State | Dependencies |",
  "| --- | --- | --- | --- |",
  "| MIG-0201 | visual | READY | - |",
 ].join("\n");
 const open="| D-08 | HTML | OPEN | user |";
 const decided="| D-08 | HTML | DECIDED | user |";
 assert.throws(()=>pickNextTask(status,open+"\n"+decided),/Duplicate Decision ID in migration:next: D-08/);
 assert.throws(()=>pickNextTask(status,decided+"\n"+open),/Duplicate Decision ID in migration:next: D-08/);
 assert.throws(()=>pickNextTask(status,decided+"\n"+decided),/Duplicate Decision ID in migration:next: D-08/);
 assert.equal(pickNextTask(status,open).selected,null);
 assert.equal(pickNextTask(status,decided).selected,"MIG-0201");
});

test("next-task advisory skips READY tasks already owned by an open PR",()=>{
 const status=[
  "| MIG-0105 | site | DONE | — |",
  "| MIG-0108 | boundary | DONE | — |",
  "| MIG-0301 | domain | READY | MIG-0108 |",
  "| MIG-0401 | perf | READY | MIG-0105 |",
 ].join("\n");
 const owned=parseOwnedTasks([{number:283,headRefName:"migration/mig-0401-public-snapshot-loader"},{number:290,headRefName:"fix/docs"}]);
 assert.deepEqual([...owned],[["MIG-0401",283]]);
 const next=pickNextTask(status,"",owned);
 assert.equal(next.selected,"MIG-0301");
 assert.deepEqual(next.ownedByPr,["MIG-0401"]);
 assert.equal(pickNextTask(status,"",new Map([["MIG-0401",1],["MIG-0301",2]])).selected,null);
});
test("duplicate open PRs for one MIG are rejected before task selection",()=>{
 const prs=[
  {number:481,headRefName:"migration/mig-0723-staff-view"},
  {number:488,headRefName:"migration/mig-0723-staff-actions"},
 ];
 assert.throws(()=>parseOwnedTasks(prs),/Duplicate open PR ownership for MIG-0723: PR#481 and PR#488/);
 assert.deepEqual([...parseOwnedTasks([{number:481,headRefName:"migration/mig-0723-staff-view"},{number:489,headRefName:"chore/migration-docs"}])],[["MIG-0723",481]]);
});


test("incomplete open PR records fail closed instead of silently releasing MIG ownership",()=>{
 const malformed=[
  null,
  "unexpected",
  {number:1},
  {number:2,headRefName:null},
  {number:3,headRefName:""},
  {number:4,headRefName:"   "},
  {number:5,headRefName:" migration/mig-0651-submit"},
  {number:6,headRefName:"migration/mig-0651-submit "},
  {number:7,headRefName:"\tmigration/mig-0651-submit"},
  {number:8,headRefName:"migration/mig-0651-submit\n"},
  {number:null,headRefName:"migration/mig-0651-submit"},
  {number:"0",headRefName:"migration/mig-0651-submit"},
  {number:"not-an-id",headRefName:"migration/mig-0651-submit"},
  {number:" ?(migration/mig-0651-submit)",headRefName:"migration/mig-0651-submit"},
  {number:"?(migration/mig-0652-other)",headRefName:"migration/mig-0651-submit"},
  {number:"9007199254740992",headRefName:"migration/mig-0651-submit"},
  {headRefName:"migration/mig-0651-submit"},
  Object.assign(Object.create({headRefName:"migration/mig-0651-submit"}),{number:9}),
  Object.assign(Object.create({number:9}),{headRefName:"migration/mig-0651-submit"}),
  Object.assign([],{number:9,headRefName:"migration/mig-0651-submit"}),
 ];
 for(const record of malformed){
  assert.throws(()=>parseOwnedTasks([record]),/Invalid open PR record at index 0/);
  assert.throws(()=>parseOpenPrSnapshot([record]),/Invalid open PR record at index 0/);
 }
 assert.throws(()=>parseOwnedTasks(null),/Invalid open PR owner snapshot/);
 const valid=[
  {number:481,headRefName:"migration/mig-0723-staff-view"},
  {number:482,headRefName:"fix/standalone"},
  {number:"483",headRefName:"fix/another-standalone"},
  {number:"?(migration/mig-0651-submit)",headRefName:"migration/mig-0651-submit"},
 ];
 assert.deepEqual([...parseOwnedTasks(valid)],[["MIG-0723",481],["MIG-0651","?(migration/mig-0651-submit)"]]);
});

test("100-open-PR owner snapshot fails closed instead of losing the next page",()=>{
 const prs=Array.from({length:100},(_,index)=>({
  number:index+1,
  headRefName:"migration/mig-"+String(index+1).padStart(4,"0")+"-owner",
 }));
 const partial=parseOpenPrSnapshot(prs.slice(0,99));
 assert.equal(partial.size,99);
 assert.throws(()=>parseOpenPrSnapshot(prs),/reached the 100-PR fetch limit/);
 assert.throws(()=>parseOpenPrSnapshot(prs,50),/reached the 50-PR fetch limit/);
 assert.throws(()=>parseOpenPrSnapshot({},100),/Invalid open PR owner snapshot/);
 assert.deepEqual([...parseOpenPrSnapshot([])],[]);
});

test("next-task advisory stops on unmerged dependencies",()=>{
 const status="| MIG-0105 | site | IN_PROGRESS | — |\n| MIG-0401 | perf | READY | MIG-0105 |";
 assert.equal(pickNextTask(status,"").selected,null);
});

test("visual tasks include D-08 and are never labelled nonvisual",()=>{
 for(const id of ["MIG-0201","MIG-0403","MIG-0407","MIG-0501","MIG-0508"]){
  const {output}=getTaskContext(id);
  assert.match(output,/^\| D-08 \|/m,id);
  assert.doesNotMatch(output,/does NOT block this nonvisual task/,id);
 }
});
test("unregistered HTML blocks a READY design task in the advisory selector",()=>{
 const status="| MIG-0200 | register | DONE | — |\n| MIG-0201 | extract | READY | MIG-0200 |";
 assert.equal(pickNextTask(status,"| D-08 | HTML | BLOCKED_ON_USER | user |").selected,null);
 assert.equal(pickNextTask(status,"| D-08 | HTML | DECIDED | user |").selected,"MIG-0201");
});
test("small-model advisory only offers tasks whose work order is READY_FOR_SMALL_MODEL",()=>{
 const status="| MIG-0108 | boundary | DONE | — |\n| MIG-0201 | tokens | READY | MIG-0108 |\n| MIG-0301 | domain | READY | MIG-0108 |";
 const next=pickNextTask(status,"",new Map(),id=>id==="MIG-0301");
 assert.equal(next.selected,"MIG-0301");
 assert.deepEqual(next.candidates,["MIG-0301"]);
 assert.equal(pickNextTask(status,"",new Map(),()=>false).selected,null);
});

test("small-model selection requires the full recipe, not only readiness labels", () => {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"migration-context-"));
 try {
  fs.mkdirSync(path.join(root,"docs/migration"),{recursive:true});
  const file=path.join(root,"docs/migration/PHASE_3_SPEC.md");
  const labels="### MIG-0301: incomplete\n- **Model:** small\n- **Readiness:** READY_FOR_SMALL_MODEL\n";
  fs.writeFileSync(file,labels);
  assert.equal(getWorkOrder("MIG-0301",root).smallReady,false);
  fs.writeFileSync(file,labels+"\n"+labels);
  assert.equal(getWorkOrder("MIG-0301",root).smallReady,false);
 } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test("explicit MIG IDs cannot bypass the small-model restriction", () => {
 assert.throws(()=>getTaskContext("MIG-0401",undefined,{smallOnly:true}),/no complete READY_FOR_SMALL_MODEL/);
});

test("unknown, missing and duplicate CLI model options are rejected", () => {
 assert.deepEqual(parseContextArgs(["--next","--model","small","--offline"]),{task:null,automatic:true,offline:true,openPrBranches:null,smallOnly:true});
 assert.equal(parseContextArgs(["MIG-0301","--model","small"]).smallOnly,true);
 for(const args of [["--next","--model"],["--next","--model","smal"],["--next","--model","small","--model","lead"],["--next","--nonsense"],["--next","MIG-0301"]]){
  assert.throws(()=>parseContextArgs(args),/--model must|Unknown or duplicate/);
 }
});

test("packet carries the recipe shape and the 1102 budget named by the work order",()=>{
 const api=getTaskContext("MIG-0603").output;
 assert.match(api,/## R-API:/);
 assert.match(api,/^\| `S2` \|/m);
 assert.match(api,/^\| `S3` \|/m);
 assert.doesNotMatch(api,/## R-PAGE:/);
 const domain=getTaskContext("MIG-0301").output;
 assert.match(domain,/## R-DOMAIN:/);
 assert.match(domain,/## 全レシピ共通/);
});

test("--next fails closed when open PRs were not read, unless --offline was given", () => {
 assert.throws(()=>getNextTaskContext(undefined,{owned:new Map(),live:false}),/Open PRs could not be read/);
 assert.doesNotThrow(()=>{try{getNextTaskContext(undefined,{owned:new Map(),live:false,offline:true});}catch(error){if(/Open PRs could not be read/.test(error.message))throw error;}});
});

test("CLI exits non-zero for a misspelled model and for an explicit lead task under --model small", () => {
 const script=fileURLToPath(new URL("./print-migration-task-context.mjs",import.meta.url));
 const run=(...args)=>spawnSync(process.execPath,[script,...args],{encoding:"utf8"});
 for(const args of [["--next","--model","smal","--offline"],["--next","--model"],["MIG-0401","--next"]]){
  const r=run(...args);
  assert.equal(r.status,1,args.join(" "));
  assert.match(r.stderr,/--model must|Unknown or duplicate/);
 }
 const lead=run("MIG-0401","--model","small");
 assert.equal(lead.status,1);
 assert.match(lead.stderr,/MIG-0401: no complete READY_FOR_SMALL_MODEL/);
 assert.equal(lead.stdout,"");
});

test("--open-pr-branches carries MCP-read ownership into the selector", () => {
 const a=parseContextArgs(["--next","--model","small","--open-pr-branches","migration/mig-0201-tokens, fix/docs"]);
 assert.deepEqual(a.openPrBranches,["migration/mig-0201-tokens","fix/docs"]);
 assert.deepEqual(parseContextArgs(["--next","--open-pr-branches",""]).openPrBranches,[]);
 assert.throws(()=>parseContextArgs(["--next","--open-pr-branches"]),/comma-separated/);
 assert.throws(()=>parseContextArgs(["--next","--offline","--open-pr-branches",""]),/exclusive/);
 const owned=parseOwnedTasks(a.openPrBranches.map(headRefName=>({number:"?("+headRefName+")",headRefName})));
 assert.deepEqual([...owned.keys()],["MIG-0201"]);
});

test("the MCP branch-list CLI fails closed on conflicting task ownership", () => {
 const script=fileURLToPath(new URL("./print-migration-task-context.mjs",import.meta.url));
 const result=spawnSync(process.execPath,[script,"--next","--open-pr-branches","migration/mig-0723-staff-a,migration/mig-0723-staff-b"],{encoding:"utf8"});
 assert.equal(result.status,1);
 assert.equal(result.stdout,"");
 assert.match(result.stderr,/Duplicate open PR ownership for MIG-0723/);
});

test("a lead takes the 1102 measurement path before other READY work", () => {
 const status=["| MIG-0108 | b | DONE | — |","| MIG-0401 | p | DONE | — |","| MIG-0201 | t | READY | MIG-0108 |","| MIG-0404 | r | READY | MIG-0401 |","| MIG-0801 | a | READY | MIG-0108 |"].join("\n");
 assert.deepEqual(pickNextTask(status,"| D-08 | HTML | DECIDED | user |").candidates,["MIG-0404","MIG-0201","MIG-0801"]);
});

test("CLI drops tasks owned by the branches passed with --open-pr-branches", () => {
 const script=fileURLToPath(new URL("./print-migration-task-context.mjs",import.meta.url));
 const status=fs.readFileSync(fileURLToPath(new URL("../docs/migration/STATUS.md",import.meta.url)),"utf8");
 const ready=[...parseTaskRows(status)].filter(([,t])=>t.state==="READY").map(([id])=>id);
 const free=spawnSync(process.execPath,[script,"--next","--open-pr-branches",""],{encoding:"utf8"});
 if(!ready.length){assert.equal(free.status,1);return;}  // late migration: nothing READY, the selector stops
 if(free.status===1&&/No unclaimed dependency-ready MIG; reconcile historical checkpoint/.test(free.stderr))return;
 assert.equal(free.status,0,free.stderr);
 const first=/advisory candidate=(MIG-\d{4})/.exec(free.stderr)[1];
 const slug="migration/mig-"+first.slice(4)+"-x";
 const owned=spawnSync(process.execPath,[script,"--next","--open-pr-branches",slug],{encoding:"utf8"});
 assert.match(owned.stderr,new RegExp("owned-by-open-PR="+first+"=PR#\\?\\("+slug.replace(/[/]/g,"\\/")+"\\)"));
 assert.doesNotMatch(owned.stderr,new RegExp("advisory candidate="+first+" "));
});

test("CRITICAL_PATH lists Phase 4 Gate prerequisites in an order STATUS allows", () => {
 const status=fs.readFileSync(fileURLToPath(new URL("../docs/migration/STATUS.md",import.meta.url)),"utf8");
 const tasks=parseTaskRows(status);
 const ancestors=id=>{const seen=new Set(),stack=[id];while(stack.length){for(const d of expandDependencies(tasks.get(stack.pop())?.dependencies??""))if(!seen.has(d)){seen.add(d);stack.push(d);}}return seen;};
 const gate=ancestors("MIG-0407");
 CRITICAL_PATH.forEach((id,i)=>{
  assert.ok(tasks.has(id),id+" missing from STATUS");
  assert.ok(gate.has(id),id+" is not a Phase 4 Gate prerequisite");
  for(const later of CRITICAL_PATH.slice(i+1))assert.ok(!ancestors(id).has(later),id+" depends on later "+later);
 });
});

test("migration:next unlocks only dependencies with a recorded SKIP_APPROVAL",()=>{
 const rows=[
   "| ID | Task | State | Depends on |",
   "| --- | --- | --- | --- |",
   "| MIG-0105 | obsolete gate | SKIPPED | — |",
   "| MIG-0108 | approved alternate | DONE | — |",
   "| MIG-0401 | independent PoC | READY | MIG-0105 |",
 ].join("\n");
 const approval="SKIP_APPROVAL: MIG-0105 | PR#404 | APPROVAL=https://github.com/coroke3/flamenode/pull/404#issuecomment-123456789 | ALTERNATIVE=MIG-0108";
 const selected=pickNextTask(rows+"\n\n"+approval,"");
 assert.equal(selected.selected,"MIG-0401");
 assert.deepEqual(selected.candidates,["MIG-0401"]);
 assert.equal(pickNextTask(rows.replace("SKIPPED","DONE"),"").selected,"MIG-0401");
 assert.equal(pickNextTask(rows,"").selected,null);
 for(const invalid of [
   approval.replace("MIG-0105 | PR#","MIG-9999 | PR#"),
   approval.replace("PR#404","PR#invalid"),
   approval.replace(" | ALTERNATIVE=MIG-0108",""),
   approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE="),
   approval.replace("APPROVAL=https://github.com/coroke3/flamenode/pull/404#issuecomment-123456789","APPROVAL="),
   approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE=MIG-9999"),
   approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE=none"),
   approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE=MIG-0105"),
   approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE=pending independent review"),
   approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE=not-approved by lead"),
   approval.replace("PR#404","PR#0"),
   approval.replace("pull/404#","pull/405#"),
   approval.replace("github.com/coroke3","example.test/coroke3"),
   approval.replace("github.com/coroke3/flamenode","github.com/untrusted/test-repo"),
   "```md\n"+approval+"\n```",
   "<!--\n"+approval+"\n-->",
 ]) {
   assert.equal(pickNextTask(rows+"\n\n"+invalid,"").selected,null,invalid);
 }
 for (const invalidState of ["READY","BLOCKED","SKIPPED","IN_PROGRESS"]) {
   const invalidRows = rows.replace("| MIG-0108 | approved alternate | DONE |",
     "| MIG-0108 | approved alternate | " + invalidState + " |");
   const invalidSelection = pickNextTask(invalidRows+"\n\n"+approval,"");
   assert.ok(!invalidSelection.candidates.includes("MIG-0401"),
     invalidState+": unfinished alternate cannot unlock its SKIPPED dependent");
 }
 assert.throws(() => pickNextTask(rows+"\n| MIG-0108 | duplicate alternate | DONE | — |\n"+approval,""),
   /Duplicate task ID in migration:next: MIG-0108/,
   "duplicate DONE alternative must fail closed instead of unlocking a dependency");
 for (const hidden of [
   "<!--\n| MIG-9999 | fake alternative | DONE | — |\n-->",
   "```md\n| MIG-9999 | fake alternative | DONE | — |\n```",
 ]) {
   const withoutRealAlt = rows.replace("| MIG-0108 | approved alternate | DONE | — |\n","");
   assert.equal(pickNextTask(withoutRealAlt+"\n\n"+hidden+"\n"+
     approval.replace("ALTERNATIVE=MIG-0108","ALTERNATIVE=MIG-9999"),"").selected,null,hidden);
 }
});

test("historical active checkpoint is reserved separately from live PR ownership",()=>{
 const status="| MIG-0644 | X merge recovery | READY | — |\n| MIG-0645 | next | READY | — |";
 const checkpoint=(id,state,pr,owner="agent",branch="migration/mig-0644-x")=>
   "Task: "+id+"\nState: "+state+"\nPR: "+pr+"\nOwner: "+owner+"\nBranch: "+branch+"\n";
 for(const state of ["IN_PROGRESS","REVIEW","BLOCKED","DONE"]){
  const entries={"MIG-0644.md":checkpoint("MIG-0644",state,"#522")};
  const original=pickNextTask(status,"");
  const result=reconcileCheckpointReservations(original,entries);
  assert.equal(original.selected,"MIG-0644");
  assert.equal(result.selected,"MIG-0645");
  assert.deepEqual(result.ownedByPr,[]);
  assert.deepEqual([...result.reservedByCheckpoint],[["MIG-0644",{state,pr:"#522"}]]);
  const withOwner=reconcileCheckpointReservations(pickNextTask(status,"",new Map([["MIG-0644",999]])),entries);
  assert.equal(withOwner.selected,"MIG-0645");
  assert.deepEqual(withOwner.ownedByPr,["MIG-0644"]);
  assert.equal(withOwner.reservedByCheckpoint.size,0);
  const noFree=reconcileCheckpointReservations(pickNextTask(status,"",new Map([["MIG-0645",999]])),entries);
  assert.equal(noFree.selected,null);
  assert.deepEqual(noFree.ownedByPr,["MIG-0645"]);
 }
 assert.equal(reconcileCheckpointReservations(pickNextTask(status,""),{}).selected,"MIG-0644");
 assert.equal(reconcileCheckpointReservations(pickNextTask(status,""),{
  "MIG-0644.md":checkpoint("MIG-0644","READY","none","none","none")}).selected,"MIG-0644");
 for(const malformed of [checkpoint("MIG-9999","IN_PROGRESS","#522"),checkpoint("MIG-0644","UNKNOWN","#522"),
   checkpoint("MIG-0644","IN_PROGRESS","none"),checkpoint("MIG-0644","READY","#522"),
   checkpoint("MIG-0644","READY","none"),checkpoint("MIG-0644","IN_PROGRESS","#522")+"State: READY\n",
   checkpoint("MIG-0644","IN_PROGRESS","#522").replace("State: IN_PROGRESS\n","")]){
  assert.throws(()=>reconcileCheckpointReservations(pickNextTask(status,""),{"MIG-0644.md":malformed}),/reconcile before claiming/);
 }
});

test("next-task checkpoint reservations fail closed on noncanonical ledger filenames",()=>{
 const next={selected:"MIG-0644",candidates:["MIG-0644","MIG-0645"],ownedByPr:[]};
 const active="Task: MIG-0644\nState: IN_PROGRESS\nPR: #522\nOwner: agent\nBranch: migration/mig-0644-x\n";
 const ready="Task: MIG-0644\nState: READY\nPR: none\nOwner: none\nBranch: none\n";
 for(const name of ["mig-0644.md","Mig-0644.md","MIG-0644-copy.md","MIG-0644 .md","MIG-0644.md.md"]){
  assert.throws(()=>reconcileCheckpointReservations(next,{[name]:active}),/Invalid checkpoint filename:.*reconcile before claiming/);
  assert.throws(()=>reconcileCheckpointReservations(next,{"MIG-0644.md":ready,[name]:active}),/Invalid checkpoint filename:.*reconcile before claiming/);
 }
 assert.equal(reconcileCheckpointReservations(next,{"MIG-0644.md":active}).selected,"MIG-0645");
 assert.equal(reconcileCheckpointReservations(next,{"MIG-0644.md":ready}).selected,"MIG-0644");
 const live={...next,ownedByPr:["MIG-0644"]};
 assert.equal(reconcileCheckpointReservations(live,{"MIG-0644.md":active}).reservedByCheckpoint.size,0);
 assert.equal(reconcileCheckpointReservations(live,{"MIG-0644.md":active}).selected,"MIG-0645");
});

test("next-task selector rejects omitted checkpoint aliases at directory ingestion",()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"migration-selector-"));
 try{
  const dir=path.join(root,"docs","migration","work-items");
  fs.mkdirSync(dir,{recursive:true});
  const next={selected:"MIG-0644",candidates:["MIG-0644","MIG-0645"],ownedByPr:[]};
  const active="Task: MIG-0644\nState: IN_PROGRESS\nPR: #522\nOwner: agent\nBranch: migration/mig-0644-x\n";
  const ready=id=>"Task: "+id+"\nState: READY\nPR: none\nOwner: none\nBranch: none\n";
  fs.writeFileSync(path.join(dir,"MIG-0645.md"),ready("MIG-0645"));
  for(const name of ["README.md","TEMPLATE.md","notes.txt"])fs.writeFileSync(path.join(dir,name),"auxiliary");
  const canonical=path.join(dir,"MIG-0644.md");
  fs.writeFileSync(canonical,active);
  assert.equal(reconcileCheckpointReservations(next,readSelectorWorkItems(root)).selected,"MIG-0645");
  for(const name of ["MIG-0644.MD","mig-0644.Md","MIG-0644.md.bak","MIG-0644","MIG-0644.txt","MIG-0644.md~"]){
   const alias=path.join(dir,name);
   fs.rmSync(canonical);
   fs.writeFileSync(alias,active);
   assert.throws(()=>readSelectorWorkItems(root),/Invalid checkpoint filename:.*reconcile before claiming/);
   // Case-only names may share a path on case-insensitive filesystems.
   if(!fs.existsSync(canonical)){
    fs.writeFileSync(canonical,ready("MIG-0644"));
    assert.throws(()=>readSelectorWorkItems(root),/Invalid checkpoint filename:.*reconcile before claiming/);
    fs.rmSync(canonical);
   }
   fs.rmSync(alias);
   fs.writeFileSync(canonical,active);
  }
  fs.writeFileSync(canonical,ready("MIG-0644"));
  assert.equal(reconcileCheckpointReservations(next,readSelectorWorkItems(root)).selected,"MIG-0644");
  fs.writeFileSync(canonical,active);
  const live={...next,ownedByPr:["MIG-0644"]};
  assert.equal(reconcileCheckpointReservations(live,readSelectorWorkItems(root)).selected,"MIG-0645");
  fs.rmSync(canonical);
  fs.mkdirSync(canonical);
  assert.throws(()=>readSelectorWorkItems(root),/not a regular file/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test("GitHub REST PR fallback parses repo slugs and enforces ownership and 100-PR invariants", () => {
  assert.equal(parseGitHubRepoSlug("https://github.com/coroke3/flamenode.git"), "coroke3/flamenode");
  assert.equal(parseGitHubRepoSlug("https://github.com/coroke3/flamenode"), "coroke3/flamenode");
  assert.equal(parseGitHubRepoSlug("git@github.com:coroke3/flamenode.git"), "coroke3/flamenode");
  assert.equal(parseGitHubRepoSlug("ssh://git@github.com/coroke3/flamenode.git"), "coroke3/flamenode");
  assert.equal(parseGitHubRepoSlug("https://example.com/coroke3/flamenode.git"), null);

  const owned = mapGitHubApiPullRequests([
    { number: 456, head: { ref: "migration/mig-0639-cpu" } },
    { number: 525, head: { ref: "chore/unblock" } },
  ]);
  assert.deepEqual([...owned.entries()], [["MIG-0639", 456]]);

  const fullPage = Array.from({ length: 100 }, (_, i) => ({
    number: i + 1,
    head: { ref: "migration/mig-" + String(i + 1).padStart(4, "0") + "-x" },
  }));
  assert.throws(() => mapGitHubApiPullRequests(fullPage, 100), /reached the 100-PR fetch limit/);
  assert.throws(() => mapGitHubApiPullRequests([
    { number: 1, head: { ref: "migration/mig-0650-a" } },
    { number: 2, head: { ref: "migration/mig-0650-b" } },
  ]), /Duplicate open PR ownership for MIG-0650/);
  assert.throws(() => mapGitHubApiPullRequests([null]), /Invalid open PR record/);
  assert.throws(() => mapGitHubApiPullRequests({}), /Invalid open PR owner snapshot/);
});
