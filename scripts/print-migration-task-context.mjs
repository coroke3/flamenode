#!/usr/bin/env node
// A compact navigational packet only; never a replacement for CURRENT code, AGENTS or canonical ledgers.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseTaskRows, expandDependencies, REQUIRED_DECISIONS, hasValidSkipApprovalRecord } from "./check-migration-execution.mjs";
import { parseFileRows } from "./check-migration-file-progress.mjs";
import { readWorkItems } from "./check-migration-work-items.mjs";
import { TASK_CARD_FILES, collectTaskCards, specFileFor, extractWorkOrder, validateWorkOrder } from "./check-migration-task-cards.mjs";

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const read=(root,file)=>fs.readFileSync(path.join(root,file),"utf8");
const readOptional=(root,file)=>{try{return read(root,file);}catch(error){if(error.code==="ENOENT")return undefined;throw error;}};
export function getWorkOrder(id,root=ROOT){
  const file=specFileFor(id);
  const order=file?extractWorkOrder(readOptional(root,file),id):null;
  const errors=validateWorkOrder(id,order);
  return {file,order,errors,smallReady:errors.length===0&&order?.model==="small"&&order?.readiness==="READY_FOR_SMALL_MODEL"};
}
// Recipe sections and runtime budgets that a work order points to, so the packet carries the code shape and the 1102 budget.
function markdownSection(text,heading){
  const start=text.indexOf("\n"+heading);
  if(start===-1)return null;
  const next=text.indexOf("\n## ",start+1);
  return text.slice(start+1,next===-1?undefined:next).trim();
}
export function getRecipeContext(orderText,root=ROOT){
  if(!orderText)return [];
  const recipes=readOptional(root,"docs/migration/IMPLEMENTATION_RECIPES.md")??"";
  const zero=readOptional(root,"docs/migration/ZERO_1102.md")??"";
  const names=(orderText.match(/\*\*Recipe:\*\*([^\n]*)/)?.[1].match(/R-[A-Z]+/g))??[];
  const runtimes=(orderText.match(/\*\*Runtime:\*\*([^\n]*)/)?.[1].split(/[,、\s]+/).filter(Boolean))??[];
  const sections=["## 全レシピ共通",...names.map(n=>"## "+n+":")].map(h=>markdownSection(recipes,h)).filter(Boolean);
  const budgetRows=zero.split("\n").filter(line=>runtimes.some(r=>line.startsWith("| `"+r+"` |")));
  return [
    "## Recipe (docs/migration/IMPLEMENTATION_RECIPES.md)",
    ...(sections.length?sections:["No Recipe line: NEEDS_REFINEMENT."]),
    "",
    "## Runtime budget (docs/migration/ZERO_1102.md §3; design rules §4)",
    ...(budgetRows.length?["| ID | 種別 | 例 | Worker | CPU 最大値の予算 | 構造上の上限 |","| --- | --- | --- | --- | --- | --- |",...budgetRows]:["No Runtime line: NEEDS_REFINEMENT."]),
    "",
  ];
}
export function getTaskContext(id,root=ROOT,{smallOnly=false}={}){
  if(!/^MIG-\d{4}$/.test(id))throw new Error("Provide one exact MIG-XXXX task ID");
  const status=read(root,"docs/migration/STATUS.md");
  const tasks=parseTaskRows(status),task=tasks.get(id);
  if(!task)throw new Error("Unknown MIG task: "+id);
  const decisions=read(root,"docs/migration/OPEN_DECISIONS.md");
  const {cards}=collectTaskCards(Object.fromEntries(TASK_CARD_FILES.map(p=>[p,read(root,p)])));
  const card=cards.get(id);
  const {rows}=parseFileRows(read(root,"docs/migration/FILE_MIGRATION_MATRIX.md"));
  const owned=[...rows.values()].filter(row=>row.owner===id).sort((a,b)=>a.path.localeCompare(b.path));
  const dependencies=expandDependencies(task.dependencies);
  const decisionIds=[...(REQUIRED_DECISIONS[id]||[])];
  const visualGateIsInformational=["MIG-0401","MIG-0404","MIG-0405","MIG-0406"].includes(id);
  const decisionRows=decisions.split("\n").filter(line=>decisionIds.some(d=>new RegExp("^\\|\\s*"+d+"\\s*\\|").test(line)));
  const {file:specFile,order,smallReady,errors}=getWorkOrder(id,root);
  if(smallOnly&&!smallReady)throw new Error(id+": no complete READY_FOR_SMALL_MODEL work order; "+errors.join("; "));
  const dir="docs/migration/";
  const lines=[
    "# "+id+" — narrow source-of-truth navigation packet",
    "> Read root AGENTS.md, the relevant AGENT_PROTOCOL.md and GIT_WORKFLOW.md rules. This output is a **locator**, not permission to omit CURRENT code/test or independent review.",
    "",
    "## STATUS: "+task.state+" — "+task.title,
    "Work order: Model="+(order?.model??"unset")+" Readiness="+(order?.readiness??"unset")+(smallReady?" -> structurally complete for small models; dependencies/live owners/approvals still required":" -> lead only (small models must not claim it)"),
    "Dependencies: "+(dependencies.map(d=>d+":"+String(tasks.get(d)?.state??"UNKNOWN")).join("; ")||"none"),
    "Required decisions / approval (inspect full relevant subsection):",
    ...(decisionRows.length?decisionRows:["none explicit for this task; production approvals remain separate"]),
    ...(visualGateIsInformational?["D-08 visual HTML remains a gate for later visual work; it does NOT block this nonvisual task."]:[]),
    "",
    "## Exact task card ("+(card?.path??"no Phase2–9 card")+")",
    card?.heading??"",
    card?.text.trim()??"See STATUS and CURRENT code; no runnable Phase2–9 card recorded for this historical task.",
    "",
    "## Work order ("+(specFile??"no phase spec")+")",
    order?.text??("No '### "+id+":' work order section yet: NEEDS_REFINEMENT. A lead must write it (IMPLEMENTATION_RUNBOOK.md Work Order format) before a small model starts."),
    "",
    ...getRecipeContext(order?.text,root),
    "## Assigned source-file rows ("+owned.length+"; full ledger remains authoritative)",
    ...owned.map(row=>" - "+row.path+" | "+row.kind+" | "+row.state+" | "+row.target),
    "",
    "## Next files to open (filtered by the task)",
    "- "+dir+"STATUS.md: merged task/dependency row; owner/PR is LIVE on GitHub and task work-items/MIG-XXXX.md",
    "- "+dir+"OPEN_DECISIONS.md: only cited D-xx sections",
    "- "+dir+"FILE_MIGRATION_MATRIX.md: task-owned rows and impacted consumer rows",
    "- "+dir+"FILE_PROGRESS_PROTOCOL.md: required evidence and file states",
    "- CURRENT source files, importer graph and test files cited by the task card",
    "- "+dir+"DOC_MAP.md: only if an unknown source-of-truth question remains",
    "",
    "STOP: A READY task is not DONE, and a data-only PoC is not approved visual/production cutover.",
  ];
  const output=lines.join("\n")+"\n";
  return {output,chars:output.length,fileRows:owned.length};
}

// Live ownership hint from open PR branch names (migration/mig-XXXX-*). Never a lock; the PR itself stays authoritative.
export function parseOwnedTasks(prs){
  if(!Array.isArray(prs))throw new Error("Invalid open PR owner snapshot");
  const owned=new Map();
  for(const [index,pr] of prs.entries()){
    // A partial/malformed GitHub response must never make an already-owned MIG
    // appear claimable. MCP-provided branch snapshots use a nonempty string
    // surrogate for number; gh JSON snapshots use a positive integer.
    const validNumber=(Number.isSafeInteger(pr?.number)&&pr.number>0)
      ||(typeof pr?.number==="string" && (
        // A string PR number must be a canonical positive GitHub number,
        // or the exact branch-tied placeholder produced by --open-pr-branches.
        // Any arbitrary string would make a corrupt snapshot look complete.
        /^[1-9]\d*$/.test(pr.number) && Number.isSafeInteger(Number(pr.number))
        || pr.number==="?("+pr.headRefName+")"
      ));
    if(!pr||typeof pr!=="object"||Array.isArray(pr)
      ||!Object.hasOwn(pr,"number")||!Object.hasOwn(pr,"headRefName")
      ||typeof pr.headRefName!=="string"||!pr.headRefName.trim()
      ||pr.headRefName!==pr.headRefName.trim()||!validNumber){
      throw new Error("Invalid open PR record at index "+index+"; migration ownership cannot be verified");
    }
    const match=/^migration\/mig-(\d{4})-/.exec(pr.headRefName);
    if(!match)continue;
    const id="MIG-"+match[1];
    if(owned.has(id)){
      throw new Error("Duplicate open PR ownership for "+id+": PR#"+owned.get(id)+" and PR#"+pr.number+"; reconcile the owners before selecting another task");
    }
    owned.set(id,pr.number);
  }
  return owned;
}
// The gh CLI only returns the first N open PRs. At the configured limit,
// ownership is NOT exhaustive: the next page could own the selected task.
// Stop instead of silently treating an incomplete set as a live lock registry.
export function parseOpenPrSnapshot(prs,limit=100){
  if(!Array.isArray(prs)||!Number.isSafeInteger(limit)||limit<1){
    throw new Error("Invalid open PR owner snapshot or page limit");
  }
  if(prs.length>=limit){
    throw new Error("Open PR list reached the "+limit+"-PR fetch limit; ownership may be incomplete. Paginate all open PRs or stop");
  }
  return parseOwnedTasks(prs);
}
export function parseGitHubRepoSlug(remoteUrl){
  if(typeof remoteUrl!=="string")return null;
  const trimmed=remoteUrl.trim();
  const match=/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(trimmed);
  return match?match[1]:null;
}
export function mapGitHubApiPullRequests(apiPrs,limit=100){
  if(!Array.isArray(apiPrs)||!Number.isSafeInteger(limit)||limit<1){
    throw new Error("Invalid open PR owner snapshot or page limit");
  }
  const normalized=apiPrs.map((pr)=>
    pr&&typeof pr==="object"&&!Array.isArray(pr)
      ?{number:pr.number,headRefName:pr.head?.ref}
      :{},
  );
  return parseOpenPrSnapshot(normalized,limit);
}
function readGitHubToken(root){
  const envToken=(process.env.GITHUB_TOKEN||process.env.GH_TOKEN||"").trim();
  if(envToken)return envToken;
  try{
    const out=execFileSync("git",["credential","fill"],{
      cwd:root,
      env:{...process.env,GIT_TERMINAL_PROMPT:"0"},
      input:"protocol=https\nhost=github.com\n\n",
      encoding:"utf8",
      timeout:5000,
      stdio:["pipe","pipe","ignore"],
    });
    const line=out.split("\n").find((x)=>x.startsWith("password="));
    const token=line?line.slice("password=".length).trim():"";
    return token||null;
  }catch{return null;}
}
export function readOpenPrOwners(root=ROOT){
  let prs;
  let fromRestApi=false;
  try{
    const out=execFileSync("gh",["pr","list","--state","open","--limit","100","--json","number,headRefName"],{cwd:root,encoding:"utf8",timeout:15000,stdio:["ignore","pipe","ignore"]});
    prs=JSON.parse(out);
  }catch{
    let slug=null;
    try{
      const remoteUrl=execFileSync("git",["config","--get","remote.origin.url"],{cwd:root,encoding:"utf8",timeout:5000,stdio:["ignore","pipe","ignore"]});
      slug=parseGitHubRepoSlug(remoteUrl);
    }catch{return {owned:new Map(),live:false};}
    if(!slug)return {owned:new Map(),live:false};
    const token=readGitHubToken(root);
    try{
      const fetchScript=[
        "const slug=process.argv[1];",
        "const headers={Accept:'application/vnd.github+json','User-Agent':'flamenode-migration-context'};",
        "if(process.env.MIGRATION_GH_TOKEN)headers.Authorization='Bearer '+process.env.MIGRATION_GH_TOKEN;",
        "const res=await fetch('https://api.github.com/repos/'+slug+'/pulls?state=open&per_page=100',{headers,signal:AbortSignal.timeout(12000)});",
        "if(!res.ok)process.exit(1);",
        "process.stdout.write(await res.text());",
      ].join("");
      const out=execFileSync(process.execPath,["--input-type=module","-e",fetchScript,slug],{
        cwd:root,
        env:token?{...process.env,MIGRATION_GH_TOKEN:token}:process.env,
        encoding:"utf8",
        timeout:15000,
        stdio:["ignore","pipe","ignore"],
      });
      prs=JSON.parse(out);
      fromRestApi=true;
    }catch{return {owned:new Map(),live:false};}
  }
  // A real owner collision or fetch-limit truncation must surface as an error, not masquerade as an unavailable CLI/API.
  return {owned:fromRestApi?mapGitHubApiPullRequests(prs,100):parseOpenPrSnapshot(prs),live:true};
}

// Phase 4 Gate prerequisites on the 1102 measurement track, in an order that respects STATUS dependencies (tested).
export const CRITICAL_PATH=["MIG-0401","MIG-0404","MIG-0405","MIG-0406"]; // 0409/0410/0411 left the Gate dependencies by owner decision 2026-10-23
// Advisory selector: merged STATUS dependency state, minus tasks already owned by an open PR when known.
export function pickNextTask(statusText,decisionText,owned=new Map(),eligible=()=>true){
  // CI's status-card validator rejects duplicate MIG IDs, but migration:next
  // can run before CI. Do not allow Map.set(last-row-wins) in parseTaskRows
  // to convert an IN_PROGRESS/BLOCKED dependency into a fake DONE/READY.
  const observedTaskIds=new Set();
  for(const line of statusText.split("\n")){
    const cells=line.split("|").map(x=>x.trim());
    if(cells.length<6||!/^MIG-\d{4}$/.test(cells[1]||""))continue;
    if(observedTaskIds.has(cells[1])){
      throw new Error("Duplicate task ID in migration:next: "+cells[1]+"; reconcile STATUS before claiming a task");
    }
    observedTaskIds.add(cells[1]);
  }
  const tasks=parseTaskRows(statusText);
  const decisions=new Map();
  for(const line of decisionText.split("\n")){
    const cells=line.split("|").map(x=>x.trim());
    if(/^D-\d{2}$/.test(cells[1]||"")){
      // The main migration gate validator also rejects duplicate Decision IDs.
      // Do not permit a second row to overwrite OPEN with DECIDED in the
      // task selector, even before that validator's PR has been merged.
      if(decisions.has(cells[1]))throw new Error("Duplicate Decision ID in migration:next: "+cells[1]+"; reconcile the decision ledger before claiming a task");
      decisions.set(cells[1],cells[3]);
    }
  }
  // The migration execution gate accepts an explicitly approved SKIPPED task as
  // a completed dependency. Require that same approval record here; an
  // unapproved SKIPPED must never unlock another task.
  const dependencyComplete=(id)=>{
    const state=tasks.get(id)?.state;
    if(state==="DONE")return true;
    if(state!=="SKIPPED")return false;
    return hasValidSkipApprovalRecord(statusText,id);
  };
  const candidates=[];
  for(const [id,task] of tasks){
    if(task.state!=="READY")continue;
    const deps=expandDependencies(task.dependencies);
    if(deps.some(d=>!dependencyComplete(d)))continue;
    if((REQUIRED_DECISIONS[id]||[]).some(d=>decisions.get(d)!=="DECIDED"))continue;
    if(!eligible(id))continue;
    candidates.push(id);
  }
  // Optimize for 1102 first when independent performance PoC is already unblocked.
  // A lead takes the Phase 4 measurement track before other READY work; small models only see READY_FOR_SMALL_MODEL tasks.
  const rank=id=>{const i=CRITICAL_PATH.indexOf(id);return i===-1?CRITICAL_PATH.length:i;};
  candidates.sort((a,b)=>rank(a)-rank(b)||a.localeCompare(b));
  const ownedByPr=candidates.filter(id=>owned.has(id));
  return {selected:candidates.find(id=>!owned.has(id))??null,candidates,ownedByPr};
}
// A merged implementation can leave a READY task with an active historical
// checkpoint (e.g. provider/CPU acceptance still outstanding). Such work is
// recovery, not a new claim. Do not report its historical PR as a live lock.
// The live PR remains authoritative when one exists.
export function reconcileCheckpointReservations(next,entries){
  // Match the work-item checker's canonical filename rule before selecting.
  // A renamed checkpoint must not silently become an unclaimed task.
  for(const filename of Object.keys(entries)){
    if(!/^MIG-\d{4}\.md$/.test(filename))
      throw new Error("Invalid checkpoint filename: "+filename+"; reconcile before claiming");
  }
  const owned=new Set(next.ownedByPr);
  const reservedByCheckpoint=new Map();
  for(const id of next.candidates){
    if(owned.has(id)||!Object.hasOwn(entries,id+".md"))continue;
    const body=entries[id+".md"];
    const field=name=>{
      const matches=[...body.matchAll(new RegExp("^"+name+":[ \\t]*(.*)$","gm"))];
      if(matches.length!==1||!matches[0][1].trim())
        throw new Error(id+": expected one checkpoint "+name+"; reconcile before claiming");
      return matches[0][1].trim();
    };
    if(field("Task")!==id)throw new Error(id+": checkpoint Task mismatch; reconcile before claiming");
    const state=field("State"),pr=field("PR");
    if(state==="READY"){
      if(pr!=="none"||field("Owner")!=="none"||field("Branch")!=="none")
        throw new Error(id+": READY checkpoint is not unclaimed; reconcile before claiming");
      continue;
    }
    if(!["IN_PROGRESS","REVIEW","BLOCKED","DONE"].includes(state)||!/^#[1-9][0-9]*$/.test(pr))
      throw new Error(id+": invalid checkpoint State/PR; reconcile before claiming");
    reservedByCheckpoint.set(id,{state,pr});
  }
  const selected=next.candidates.find(id=>!owned.has(id)&&!reservedByCheckpoint.has(id))??null;
  return {...next,selected,reservedByCheckpoint};
}
export function readSelectorWorkItems(root){
  // Reuse the canonical reader's directory/regular-file validation first.
  const entries=readWorkItems(root);
  // Its Markdown-only filter omits renamed checkpoint-shaped entries.
  // Reserve the MIG- filename namespace without rejecting unrelated files.
  for(const name of fs.readdirSync(path.join(root,"docs","migration","work-items"))){
    if(/^mig-/i.test(name)&&!/^MIG-\d{4}\.md$/.test(name))
      throw new Error("Invalid checkpoint filename: "+name+"; reconcile before claiming");
  }
  return entries;
}
export function getNextTaskContext(root=ROOT,owners=readOpenPrOwners(root),{smallOnly=false}={}){
  if (!owners.live && !owners.offline) throw new Error("Open PRs could not be read with gh. Read the head branch of every open PR with the GitHub MCP (list_pull_requests state=open) and rerun with --open-pr-branches \"<branch>,<branch>\" (\"\" when none), or stop. --offline is for docs/CI checks only");
  const eligible=smallOnly?(id=>getWorkOrder(id,root).smallReady):()=>true;
  const next=reconcileCheckpointReservations(
    pickNextTask(read(root,"docs/migration/STATUS.md"),read(root,"docs/migration/OPEN_DECISIONS.md"),owners.owned,eligible),
    readSelectorWorkItems(root));
  const ownedNote=next.ownedByPr.map(id=>id+"=PR#"+owners.owned.get(id)).join(",");
  const checkpointNote=[...next.reservedByCheckpoint].map(([id,{state,pr}])=>id+"="+state+"/"+pr).join(",");
  if(!next.selected){
    if(checkpointNote)throw new Error("No unclaimed dependency-ready MIG; reconcile historical checkpoint(s) ("+checkpointNote+")"+(ownedNote?"; owned-by-open-PR="+ownedNote:"")+"; resume only with verified ownership, review, or stop");
    if(ownedNote)throw new Error("Every dependency-ready MIG is owned by an open PR ("+ownedNote+"); resume your own PR, review another agent's REVIEW PR, or stop");
    throw new Error(smallOnly?"No dependency-ready MIG with a READY_FOR_SMALL_MODEL work order; a lead must refine one (AGENT_PROTOCOL.md Wake decision 4) or stop":"No dependency-ready MIG in merged STATUS; check blockers, approvals and active owner PRs");
  }
  const result=getTaskContext(next.selected,root,{smallOnly});
  return {...result,selected:next.selected,candidates:next.candidates,ownedNote,checkpointNote,live:owners.live};
}

export function parseContextArgs(args){
  let task=null,automatic=false,offline=false,model=null,openPrBranches=null;
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==="--next"&&!automatic&&!task)automatic=true;
    else if(arg==="--offline"&&!offline)offline=true;
    else if(arg==="--open-pr-branches"&&openPrBranches===null){
      // Head branch names of open PRs, read with the GitHub MCP when gh is unavailable ("" = no open PR).
      const value=args[++i];
      if(value===undefined)throw new Error("--open-pr-branches needs a comma-separated list (\"\" when no PR is open)");
      openPrBranches=value.split(",").map(x=>x.trim()).filter(Boolean);
    }
    else if(arg==="--model"&&model===null){
      model=args[++i];
      if(!["small","lead"].includes(model))throw new Error("--model must be small or lead");
    }else if(/^MIG-\d{4}$/.test(arg)&&!task&&!automatic)task=arg;
    else throw new Error("Unknown or duplicate argument: "+arg);
  }
  if(!automatic&&!task)throw new Error("Provide --next or one exact MIG-XXXX task ID");
  if(offline&&openPrBranches)throw new Error("--offline and --open-pr-branches are exclusive");
  return {task,automatic,offline,openPrBranches,smallOnly:model==="small"};
}

const invoked=process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url);
if(invoked){
 try{
  const {task,automatic,offline,openPrBranches,smallOnly}=parseContextArgs(process.argv.slice(2));
  const owners=offline?{owned:new Map(),live:false,offline:true}
    :openPrBranches?{owned:parseOwnedTasks(openPrBranches.map(headRefName=>({number:"?("+headRefName+")",headRefName}))),live:true}
    :undefined;
  const {output,chars,fileRows,selected,candidates,ownedNote,checkpointNote,live}=automatic?getNextTaskContext(ROOT,owners,{smallOnly}):getTaskContext(task,ROOT,{smallOnly});
  if(automatic)process.stderr.write("[migration-context] advisory candidate="+selected+" READY candidates="+candidates.join(",")+(ownedNote?" owned-by-open-PR="+ownedNote:"")+(checkpointNote?" reserved-by-checkpoint="+checkpointNote:"")+(live?"":" (open PRs not checked)")+"; verify live GitHub PRs and decisions before claiming\n");
  process.stdout.write(output);
  process.stderr.write("[migration-context] chars="+chars+" assigned source rows="+fileRows+" (source/test and policy are additional required reads)\n");
  if(chars>24000)process.stderr.write("[migration-context] NOTE: large packet; split by TASK_MICRO_UNITS.md and scoped source rows before passing to a model\n");
 }catch(error){console.error("[migration-context] "+error.message);process.exitCode=1;}
}
