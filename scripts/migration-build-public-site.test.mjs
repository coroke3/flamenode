import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {readR2Json,MAX_R2_JSON_BYTES,MAX_R2_JSON_CHUNKS} from "../apps/site/scripts/readR2Object.ts";
import {buildPublicSite,buildPublicSiteArgs,safeBuildEnv,captureD1RowReceipts,astroBuildCommand} from "../apps/site/scripts/buildPublicSite.ts";
import {parseSnapshotCliArgs} from "../apps/site/scripts/produceSnapshots.ts";

const opts={accountId:"a".repeat(32),bucket:"flamenode-storage",
  key:"analytics/trending.json",token:"secret-from-test"};
test("MIG-0509 T07: R2 trending 200 returns exact JSON without exposing token or changing method",async()=>{
  let calls=0;
  const data={schema_version:1,items:[{video_id:"a"}]};
  const result=await readR2Json({...opts,fetchFn:async(url,init)=>{
    calls++;
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    assert.equal(init.headers.Authorization,"Bearer "+opts.token);
    assert.equal(url,"https://api.cloudflare.com/client/v4/accounts/"+opts.accountId+
      "/r2/buckets/flamenode-storage/objects/analytics/trending.json");
    return new Response(JSON.stringify(data),{status:200});
  }});
  assert.deepEqual(result,data);
  assert.equal(calls,1);
});

test("MIG-0509 T07: R2 404 is null; 401 and malformed payload fail closed without token",async()=>{
  assert.equal(await readR2Json({...opts,fetchFn:async()=>new Response(null,{status:404})}),null);
  for(const response of [new Response(null,{status:401}),new Response("<bad>",{status:200})]){
    await assert.rejects(readR2Json({...opts,fetchFn:async()=>response}),error=>{
      assert.equal(String(error).includes(opts.token),false);
      return true;
    });
  }
});

test("MIG-0509 U02: stream budget enforces 2MiB without trusting content-length",async()=>{
  const tooLarge=new Uint8Array(MAX_R2_JSON_BYTES+1);
  await assert.rejects(readR2Json({...opts,fetchFn:async()=>new Response(tooLarge,{status:200})}),/byte budget/);
  const headerResponse=()=>new Response("{}",{status:200,headers:{"content-length":String(MAX_R2_JSON_BYTES+1)}});
  await assert.rejects(readR2Json({...opts,fetchFn:async()=>headerResponse()}),/byte budget/);
  await assert.rejects(readR2Json({accountId:"bad",bucket:opts.bucket,key:opts.key,token:opts.token}),/R2 read requires/);
});

test("MIG-0509 U02: R2 fragmented response keeps exact bytes and failure precedence",async()=>{
  const enc=new TextEncoder();
  const data={value:"a".repeat(4081)+"😀中\uFEFF\t\u0000"+"z".repeat(8192)};
  const payload=enc.encode("\uFEFF"+JSON.stringify(data));
  // The first supplementary code point spans the initial 4096-byte growth boundary.
  assert.equal(payload.findIndex(byte=>byte===0xf0),4094);
  const malformed=Uint8Array.from([0x22,0xff,0x22]);
  function stream(bytes,widths,{fail=false}={}){
    let offset=0,index=0,empty=false;
    return new ReadableStream({
      pull(controller){
        if(offset===bytes.length){
          if(fail)controller.error(new Error("private provider detail"));
          else controller.close();
          return;
        }
        if(!empty){empty=true;controller.enqueue(new Uint8Array());return;}
        empty=false;
        const end=Math.min(bytes.length,offset+widths[index++%widths.length]);
        controller.enqueue(bytes.subarray(offset,end));offset=end;
      },
    },{highWaterMark:0});
  }
  for(const widths of [[1],[2,4093,7],[payload.byteLength]]){
    const body=stream(payload,widths);
    assert.deepEqual(await readR2Json({...opts,maxBytes:payload.byteLength,
      fetchFn:async()=>new Response(body,{headers:{"content-length":"1"}})}),data);
    assert.equal(body.locked,false);
  }
  for(const [bytes,budget,fail,message] of [
    [malformed,3,false,"R2 object is not valid UTF-8 JSON"],
    [malformed,2,false,"R2 object exceeds build JSON byte budget"],
    [malformed,3,true,"R2 read failed (stream)"],
    [new Uint8Array(),1,false,"R2 object is not valid UTF-8 JSON"],
  ]){
    const body=stream(bytes,[1],{fail});
    await assert.rejects(readR2Json({...opts,maxBytes:budget,fetchFn:async()=>new Response(body)}),{message});
    assert.equal(body.locked,false);
  }
});

test("MIG-0509 U02: R2 stream fragment cap counts empty chunks and releases the reader",async()=>{
  let fragments=0,cancels=0;
  const body=new ReadableStream({
    pull(controller){
      if(fragments>=MAX_R2_JSON_CHUNKS+1){controller.close();return;}
      fragments++;
      controller.enqueue(new Uint8Array(0));
    },
    cancel(){cancels++;return new Promise(()=>{});},
  },{highWaterMark:0});
  await assert.rejects(readR2Json({...opts,maxBytes:1,fetchFn:async()=>new Response(body,{status:200})}),
    {message:"R2 read failed (stream)"});
  assert.equal(fragments,MAX_R2_JSON_CHUNKS+1);
  assert.equal(cancels,1);
  assert.equal(body.locked,false);
});

test("MIG-0509 U02/U03: CLI mutually excludes trending-file and --trending-r2",()=>{
  assert.throws(()=>parseSnapshotCliArgs(["--sqlite","x","--out","z","--generation","g",
    "--trending-file","a","--trending-r2"]),/expected exactly one/);
  assert.equal(parseSnapshotCliArgs(["--d1-api","--out","x","--generation","g","--trending-r2"]).trendingR2,true);
});

test("MIG-0509 U03: explicit Windows npm launcher keeps command text fixed",()=>{
  const env={FLAMENODE_SNAPSHOT_DIR:"C:\\fixture dir & literal",
    FLAMENODE_SNAPSHOT_GENERATION:"fixture-generation",SAFE_FLAG:"%PATH% & exit 1"};
  const windows=astroBuildCommand(env,"win32");
  assert.equal(windows.command,"cmd.exe");
  assert.deepEqual(windows.args,["/d","/s","/c","npm.cmd run build --workspace=@flamenode/site"]);
  assert.equal(windows.env,env);
  for(const platform of ["linux","darwin","freebsd"]){
    const command=astroBuildCommand(env,platform);
    assert.equal(command.command,"npm");
    assert.deepEqual(command.args,["run","build","--workspace=@flamenode/site"]);
    assert.equal(command.env,env);
  }
  const second=astroBuildCommand({}, "win32");
  windows.args.push("unexpected");
  assert.deepEqual(second.args,["/d","/s","/c","npm.cmd run build --workspace=@flamenode/site"]);
});

test("MIG-0509 U03: build entry requires remote generation and isolates credentials",()=>{
  assert.throws(()=>buildPublicSiteArgs(["--d1-api","--trending-r2"],{}),/usage/);
  assert.deepEqual(buildPublicSiteArgs(["--sqlite","seed"],{}),["--sqlite","seed","--generation","local-fixture"]);
  assert.deepEqual(buildPublicSiteArgs(["--d1-api"],{WORKERS_CI_COMMIT_SHA:"abc"}),["--d1-api","--generation","abc"]);
  assert.throws(()=>buildPublicSiteArgs(["--sqlite","a","--out","/tmp/x"],{}),/temporary snapshot/);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-env-"));
  fs.writeFileSync(path.join(temp,"rules-current.json"),"{}");
  const env=safeBuildEnv({FLAMENODE_D1_READ_TOKEN:"secret1",
    FLAMENODE_R2_READ_TOKEN:"secret2",CLOUDFLARE_API_TOKEN:"secret3",
    OTHER_SAFE:"ok"},temp,"generation");
  assert.equal(env.FLAMENODE_D1_READ_TOKEN,undefined);
  assert.equal(env.FLAMENODE_R2_READ_TOKEN,undefined);
  assert.equal(env.CLOUDFLARE_API_TOKEN,undefined);
  assert.equal(env.OTHER_SAFE,"ok");
  assert.equal(env.FLAMENODE_SNAPSHOT_GENERATION,"generation");
  assert.ok(env.FLAMENODE_RULES_SNAPSHOT_FILE.endsWith("rules-current.json"));
});


test("MIG-0509 regression: each build selects its own rules snapshot, never an inherited one", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-rules-isolation-"));
  try {
    const snapshotDir = path.join(base, "new-build");
    fs.mkdirSync(snapshotDir);
    const previousRules = path.join(base, "previous-rules.json");
    fs.writeFileSync(previousRules, JSON.stringify({ body: "old build" }));
    const inherited = {
      FLAMENODE_RULES_SNAPSHOT_FILE: previousRules,
      FLAMENODE_SNAPSHOT_DIR: path.join(base, "previous-build"),
      FLAMENODE_SNAPSHOT_GENERATION: "previous-generation",
    };

    // No published rules in the new snapshot means CURRENT's built-in terms.
    // The previous build's valid on-disk file must not override this fallback.
    const withoutRules = safeBuildEnv(inherited, snapshotDir, "new-generation");
    assert.equal(withoutRules.FLAMENODE_RULES_SNAPSHOT_FILE, undefined);
    assert.equal(withoutRules.FLAMENODE_SNAPSHOT_DIR, snapshotDir);
    assert.equal(withoutRules.FLAMENODE_SNAPSHOT_GENERATION, "new-generation");
    assert.equal(inherited.FLAMENODE_RULES_SNAPSHOT_FILE, previousRules, "caller env is not mutated");

    // A newly produced rules file must take precedence over the inherited path.
    const currentRules = path.join(snapshotDir, "rules-current.json");
    fs.writeFileSync(currentRules, JSON.stringify({ body: "new build" }));
    const withRules = safeBuildEnv(inherited, snapshotDir, "new-generation");
    assert.equal(withRules.FLAMENODE_RULES_SNAPSHOT_FILE, currentRules);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});


test("MIG-0509 regression: managed snapshot environment names are case-insensitive and unique", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-env-casing-"));
  try {
    const snapshotDir = path.join(base, "new-build");
    fs.mkdirSync(snapshotDir);
    const oldRules = path.join(base, "old-rules.json");
    fs.writeFileSync(oldRules, "{}");
    const expected = {
      FLAMENODE_SNAPSHOT_DIR: snapshotDir,
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: path.join(snapshotDir, "manifest.json"),
      FLAMENODE_SNAPSHOT_GENERATION: "new-generation",
    };
    const rulesKey = "FLAMENODE_RULES_SNAPSHOT_FILE";
    const managed = [...Object.keys(expected), rulesKey];
    const inherited = { PATH: "/fixture/bin", OTHER_SAFE: "keep", FLAMENODE_SNAPSHOT_DIR_EXTRA: "unmanaged" };
    for (const key of managed) {
      for (const spelling of [key, key.toLowerCase(), key.slice(0, 4) + key.slice(4).toLowerCase()]) {
        inherited[spelling] = key === rulesKey ? oldRules : "old-value";
      }
    }
    inherited.cloudflare_api_token = "fixture-secret";
    const original = { ...inherited };
    function assertManaged(env, currentRules) {
      const actual = Object.keys(env).filter(key => managed.includes(key.toUpperCase())).sort();
      const want = currentRules === undefined ? expected : { ...expected, [rulesKey]: currentRules };
      assert.deepEqual(actual, Object.keys(want).sort());
      for (const [key, value] of Object.entries(want)) assert.equal(env[key], value);
      assert.equal(env[rulesKey], currentRules);
      assert.equal(env.cloudflare_api_token, undefined);
      assert.equal(env.PATH, inherited.PATH);
      assert.equal(env.OTHER_SAFE, inherited.OTHER_SAFE);
      assert.equal(env.FLAMENODE_SNAPSHOT_DIR_EXTRA, inherited.FLAMENODE_SNAPSHOT_DIR_EXTRA);
      assert.deepEqual(inherited, original);
    }
    assertManaged(safeBuildEnv(inherited, snapshotDir, "new-generation"), undefined);
    const currentRules = path.join(snapshotDir, "rules-current.json");
    fs.writeFileSync(currentRules, "{}");
    assertManaged(safeBuildEnv(inherited, snapshotDir, "new-generation"), currentRules);
    // A later build without rules must not retain the previous build's path,
    // regardless of the casing used by the supplied environment.
    const previous = safeBuildEnv(inherited, snapshotDir, "new-generation");
    const nextDir = path.join(base, "next-build");
    fs.mkdirSync(nextDir);
    const next = safeBuildEnv({ ...previous, [rulesKey.toLowerCase()]: currentRules }, nextDir, "next-generation");
    assert.equal(next[rulesKey], undefined);
    assert.equal(next[rulesKey.toLowerCase()], undefined);
    assert.equal(next.FLAMENODE_SNAPSHOT_DIR, nextDir);
    assert.equal(next.FLAMENODE_SNAPSHOT_MANIFEST_FILE, path.join(nextDir, "manifest.json"));
    assert.equal(next.FLAMENODE_SNAPSHOT_GENERATION, "next-generation");
    assert.equal(previous[rulesKey], currentRules);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("MIG-0509 regression: Astro and budget children never inherit unrelated credentials", () => {
  const inherited = {
    FLAMENODE_D1_READ_TOKEN: "d1-secret",
    FLAMENODE_R2_READ_TOKEN: "r2-secret",
    GITHUB_TOKEN: "github-secret",
    GH_TOKEN: "gh-secret",
    AWS_ACCESS_KEY_ID: "aws-id",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    AWS_SESSION_TOKEN: "aws-session",
    GOOGLE_APPLICATION_CREDENTIALS: "/tmp/private-credentials.json",
    SENTRY_AUTH_TOKEN: "sentry-secret",
    DATABASE_URL: "postgres://private:secret@host/db",
    npm_config_registry_authToken: "npm-secret",
    CLOUDFLARE_API_KEY: "cf-secret",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/test",
    DISCORD_WEBHOOK_URL_FORUM_ACCOUNT: "https://discord.com/api/webhooks/account",
    DISCORD_WEBHOOK_URL_FORUM_EVENT: "https://discord.com/api/webhooks/event",
    DISCORD_WEBHOOK_URL_FORUM_SYSTEM: "https://discord.com/api/webhooks/system",
    SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/test",
    PATH: "/usr/bin",
    NODE_ENV: "production",
    CI: "true",
    OTHER_SAFE: "preserved",
  };
  const result = safeBuildEnv(inherited, "/tmp/public-snapshot", "new-generation");
  for (const key of [
    "FLAMENODE_D1_READ_TOKEN", "FLAMENODE_R2_READ_TOKEN",
    "GITHUB_TOKEN", "GH_TOKEN", "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN",
    "GOOGLE_APPLICATION_CREDENTIALS", "SENTRY_AUTH_TOKEN",
    "DATABASE_URL", "npm_config_registry_authToken", "CLOUDFLARE_API_KEY",
    "DISCORD_WEBHOOK_URL", "DISCORD_WEBHOOK_URL_FORUM_ACCOUNT",
    "DISCORD_WEBHOOK_URL_FORUM_EVENT", "DISCORD_WEBHOOK_URL_FORUM_SYSTEM",
    "SLACK_WEBHOOK_URL",
  ]) {
    assert.equal(result[key], undefined, key + " must not reach child processes");
    assert.equal(inherited[key] !== undefined, true, "do not mutate caller env");
  }
  assert.equal(result.PATH, inherited.PATH);
  assert.equal(result.NODE_ENV, "production");
  assert.equal(result.CI, "true");
  assert.equal(result.OTHER_SAFE, "preserved");
  assert.equal(result.FLAMENODE_SNAPSHOT_DIR, "/tmp/public-snapshot");
  assert.equal(result.FLAMENODE_SNAPSHOT_GENERATION, "new-generation");
});

test("MIG-0509 U02: R2 terminal rejection and missing-object disposal never await a stalled cancellation",async()=>{
  const pending=Symbol("pending");
  for(const [status,headers,chunk,error] of [
    [404,{},null,null],
    [401,{},null,"R2 read failed (status=401)"],
    [503,{},null,"R2 read failed (status=503)"],
    [200,{"content-length":"5"},null,"R2 object exceeds build JSON byte budget"],
    [200,{},new Uint8Array(5),"R2 object exceeds build JSON byte budget"],
  ]){
    for(const rejectCancel of [false,true]){
      let settle,cancels=0,calls=0;
      const cancellation=new Promise((resolve,reject)=>{settle=rejectCancel?reject:resolve;});
      const body=new ReadableStream({
        start(controller){if(chunk)controller.enqueue(chunk);},
        cancel(){cancels++;return cancellation;},
      });
      const result=readR2Json({...opts,maxBytes:4,fetchFn:async()=>{
        calls++;return new Response(body,{status,headers});
      }}).then(value=>({value}),failure=>({error:failure.message}));
      try{
        const observed=await Promise.race([result,new Promise(resolve=>setImmediate(()=>resolve(pending)))]);
        assert.deepEqual(observed,error===null?{value:null}:{error});
        assert.equal(cancels,1);
        assert.equal(body.locked,false);
        assert.equal(calls,1);
      }finally{
        settle(rejectCancel?new Error("cancel failed"):undefined);
        // Consume late rejection in the negative control too, when cancellation was never requested.
        await cancellation.catch(()=>undefined);
        await result;
      }
    }
  }
});

test("MIG-0509 U02: R2 stream failures cannot spoof the byte-budget error or expose provider details",async()=>{
  for(const failure of [new Error("provider secret-from-test byte budget"),
    Object.defineProperty(new Error("provider"),"message",{get(){throw new Error("private getter");}})]){
    const body=new ReadableStream({start(controller){controller.error(failure);}});
    await assert.rejects(readR2Json({...opts,fetchFn:async()=>new Response(body)}),{
      message:"R2 read failed (stream)",
    });
    assert.equal(body.locked,false);
  }
});


test("MIG-0509 U02: R2 accepts only a direct complete 200 or direct 404",async()=>{
  const json=JSON.stringify({schema_version:1,items:[{video_id:"a"}]});
  for(const [status,headers,redirected,message] of [
    [201,{},false,"R2 read failed (status=201)"],
    [202,{},false,"R2 read failed (status=202)"],
    [203,{},false,"R2 read failed (status=203)"],
    [206,{"content-range":"bytes 0-48/100"},false,"R2 read failed (status=206)"],
    [226,{},false,"R2 read failed (status=226)"],
    [200,{"content-range":"bytes 0-48/100"},false,"R2 read failed (incomplete response)"],
    [200,{},true,"R2 read failed (redirect)"],
    [404,{},true,"R2 read failed (redirect)"],
    [302,{},false,"R2 read failed (status=302)"],
  ]){
    let calls=0;
    const response=new Response(json,{status,headers});
    if(redirected)Object.defineProperty(response,"redirected",{value:true});
    await assert.rejects(readR2Json({...opts,fetchFn:async(url,init)=>{
      calls++;
      assert.equal(init.method,"GET");
      assert.equal(init.redirect,"error");
      assert.equal(init.headers.Range,undefined);
      return response;
    }}),error=>{
      assert.equal(error.message,message);
      assert.equal(String(error).includes(opts.token),false);
      return true;
    });
    assert.equal(calls,1);
    assert.equal(response.bodyUsed,true);
  }
  await assert.rejects(readR2Json({...opts,fetchFn:async(_url,init)=>{
    assert.equal(init.redirect,"error");
    throw new Error("redirect refused: "+opts.token);
  }}),{message:"R2 read failed (network or timeout)"});
});


test("MIG-0509 U02: build report carries maximum D1 response bytes and exact snapshot inventory", async () => {
  const inventory = {
    publicEvents: 4,
    publicVideos: 6,
    indexedCreators: 3,
    builtCreators: 2,
    skippedCreators: 1,
    blockedCreators: 1,
    hiddenEvents: 1,
    hiddenVideos: 0,
    blockedKeys: 3,
    mirroredRows: 5,
  };
  const receipts = [{
    scope: "mirror:videos",
    statements: 2,
    responseBytes: 99,
    maxResponseBytes: 70,
    rowsRead: 17,
    rowsWritten: 0,
  }];
  const expectedReceipts=structuredClone(receipts);
  const staticAssets = {
    totalFiles: 123,
    largestAssetBytes: 456,
    maxAssetBytes: 25 * 1024 * 1024,
    maxAllowed: 20_000,
    warnThreshold: 18_000,
    margin: 19_877,
    status: "OK",
    breakdown: { html: 10, js: 20, css: 3, font: 0, image: 80, redirect: 0, other: 10 },
  };
  let checkedDistDir;
  const commands = [];
  const logged = [];
  const originalLog = console.log;
  console.log = (value) => logged.push(value);
  try {
    const report = await buildPublicSite(["--sqlite", "fixture.sqlite"], {
      env: { ...process.env },
      produce: async () => ({
        snapshots: [{ key: "snapshot/fixture-one" }, { key: "snapshot/fixture-two" }],
        manifest: { schemaVersion: 1, generation: "fixture-generation", allowedKeys: ["snapshot/fixture-one", "snapshot/fixture-two"], blockedKeys: [] },
        publicEventIds: ["event-1"],
        rules: null,
        report: {
          generation: "fixture-generation",
          keys: 2,
          bytes: 100,
          d1Statements: 3,
          d1ResponseBytes: 99,
          d1ReadReceipts: receipts,
          mirrorTables: { videos: { statements: 2, rows: 5, pageRows: [5, 0] } },
          inventory,
          creators: 2,
          mirroredRows: 5,
          skippedCreators: ["creator-missing"],
          blockedKeys: 3,
          trending: "produced",
          rules: true,
          elapsedMs: 12,
        },
      }),
      run: async (command) => {
        commands.push(command);
        receipts[0].rowsRead=999;
        receipts[0].rowsWritten=1;
        receipts.push({scope:"late"});
      },
      checkBudget: (distDir) => { checkedDistDir = distDir; return staticAssets; },
    });
    assert.deepEqual(report.inventory, inventory);
    assert.deepEqual(report.d1ReadReceipts, expectedReceipts);
    assert.equal(report.d1RowsRead, 17);
    assert.equal(report.d1RowsWritten, 0);
    assert.deepEqual(report.staticAssets, staticAssets);
    assert.match(checkedDistDir, /apps[\\/]site[\\/]dist$/);
    assert.equal(commands.length, 1);
    assert.deepEqual(commands[0], astroBuildCommand(commands[0].env));
    assert.equal(logged.length, 1);
    assert.deepEqual(JSON.parse(logged[0]).buildPublicSite.inventory, inventory);
    assert.deepEqual(JSON.parse(logged[0]).buildPublicSite.d1ReadReceipts, expectedReceipts);
    assert.equal(JSON.parse(logged[0]).buildPublicSite.d1RowsRead, 17);
    assert.equal(JSON.parse(logged[0]).buildPublicSite.d1RowsWritten, 0);
    assert.deepEqual(JSON.parse(logged[0]).buildPublicSite.staticAssets, staticAssets);
  } finally {
    console.log = originalLog;
  }
});


test("MIG-0509: contradictory D1 row metrics stop before build or optional publication",async()=>{
  const base={scope:"mirror:videos",statements:1,responseBytes:10,maxResponseBytes:10,rowsRead:7,rowsWritten:0};
  const result=row=>({
    snapshots:[],manifest:{schemaVersion:1,generation:"fixture",allowedKeys:[],blockedKeys:[]},
    publicEventIds:[],rules:null,report:{generation:"fixture",keys:0,trending:"produced",d1ReadReceipts:[row]},
  });
  let runs=0,budgets=0,gets=0,puts=0;
  const bucket={async get(){gets++;return null;},async put(){puts++;}};
  for(const damage of [
    {rowsRead:-1},{rowsRead:1.5},{rowsRead:"7"},{rowsRead:Infinity},{rowsRead:NaN},{rowsRead:false},
    {rowsWritten:1},{rowsWritten:-1},{rowsWritten:"0"},{rowsWritten:false},{rowsWritten:Infinity},
  ]){
    await assert.rejects(buildPublicSite(["--d1-api","--generation","fixture","--publish-api-artifacts"],{
      produce:async()=>result({...base,...damage}),run:async()=>{runs++;},
      checkBudget:()=>{budgets++;throw Error("unexpected budget");},apiArtifactBucket:bucket,
    }),/invalid D1 row-count receipt/);
    assert.deepEqual([runs,budgets,gets,puts],[0,0,0,0]);
  }
  assert.deepEqual(captureD1RowReceipts([{...base,rowsRead:undefined,rowsWritten:undefined}]),
    [{...base,rowsRead:null,rowsWritten:null}]);
  for(const bad of [null,{},[null],[[]],[,]])assert.throws(()=>captureD1RowReceipts(bad),/invalid D1 row-count receipt/);
});

test("MIG-0509 capacity receipt: 16,000-file target is distinct from the 18,000 warning threshold", async () => {
  const originalLog = console.log;
  try {
    for (const [totalFiles, expected] of [
      [16_000, { maxFiles: 16_000, margin: 0, status: "WITHIN_TARGET" }],
      [16_001, { maxFiles: 16_000, margin: -1, status: "OVER_TARGET" }],
    ]) {
      const logged = [];
      console.log = (value) => logged.push(value);
      const report = await buildPublicSite(["--sqlite", "fixture.sqlite"], {
        env: { ...process.env },
        produce: async () => ({
          snapshots: [],
          manifest: { schemaVersion: 1, generation: "fixture-generation", allowedKeys: [], blockedKeys: [] },
          publicEventIds: [],
          rules: null,
          report: {
            generation: "fixture-generation",
            keys: 0,
            bytes: 0,
            d1Statements: 0,
            d1ResponseBytes: null,
            d1ReadReceipts: [],
            mirrorTables: {},
            inventory: {
              publicEvents: 0, publicVideos: 0, indexedCreators: 0, builtCreators: 0,
              skippedCreators: 0, blockedCreators: 0, hiddenEvents: 0, hiddenVideos: 0,
              blockedKeys: 0, mirroredRows: 0,
            },
            creators: 0,
            mirroredRows: 0,
            skippedCreators: [],
            blockedKeys: 0,
            trending: "produced",
            rules: true,
            elapsedMs: 1,
          },
        }),
        run: async () => {},
        checkBudget: () => ({
          totalFiles,
          largestAssetBytes: 1,
          maxAssetBytes: 25 * 1024 * 1024,
          maxAllowed: 20_000,
          warnThreshold: 18_000,
          margin: 20_000 - totalFiles,
          // The existing checker correctly reports OK below 18,000; the
          // separate 16,000-file acceptance target must still be visible.
          status: "OK",
          breakdown: { html: totalFiles, js: 0, css: 0, font: 0, image: 0, redirect: 0, other: 0 },
        }),
      });
      assert.equal(report.staticAssets.status, "OK");
      assert.deepEqual(report.staticAssetCapacity80, expected);
      assert.deepEqual(JSON.parse(logged[0]).buildPublicSite.staticAssetCapacity80, expected);
    }
  } finally {
    console.log = originalLog;
  }
});

test("MIG-0509: producer report, manifest and snapshot count must share one generation before Astro or R2",async()=>{
  const base={
    snapshots:[],
    manifest:{schemaVersion:1,generation:"manifest-generation",allowedKeys:[],blockedKeys:[]},
    publicEventIds:[],rules:null,
    report:{generation:"manifest-generation",keys:0,bytes:0,d1Statements:0,d1ResponseBytes:null,
      d1ReadReceipts:[],mirrorTables:{},inventory:{},creators:0,mirroredRows:0,skippedCreators:[],
      blockedKeys:0,trending:"produced",rules:false,elapsedMs:1},
  };
  let runs=0,budgets=0,gets=0,puts=0,logs=0;
  const originalLog=console.log;
  console.log=()=>{logs++};
  const bucket={async get(){gets++;return null},async put(){puts++}};
  try{
    for(const damage of [
      {report:{...base.report,generation:"other-generation"}},
      {manifest:{...base.manifest,generation:""}},
      {report:{...base.report,keys:1}},
      {manifest:{...base.manifest,allowedKeys:["snapshot/video-detail/v1.json"]}},
      {snapshots:[{key:"snapshot/video-detail/v1.json"}]},
    ]){
      await assert.rejects(buildPublicSite(["--d1-api","--generation","fixture","--publish-api-artifacts"],{
        produce:async()=>({...base,...damage}),run:async()=>{runs++},
        checkBudget:()=>{budgets++;throw Error("unexpected budget")},apiArtifactBucket:bucket,
      }),/inconsistent snapshot generation receipt/);
      assert.deepEqual([runs,budgets,gets,puts,logs],[0,0,0,0,0]);
    }
    const accepted=await buildPublicSite(["--sqlite","fixture.sqlite"],{
      produce:async()=>base,run:async()=>{runs++},checkBudget:()=>({totalFiles:1,largestAssetBytes:1,
        maxAssetBytes:25*1024*1024,maxAllowed:20000,warnThreshold:18000,margin:19999,status:"OK",
        breakdown:{html:1,js:0,css:0,font:0,image:0,redirect:0,other:0}}),
    });
    assert.equal(accepted.generation,"manifest-generation");
    assert.equal(runs,1);
  }finally{console.log=originalLog}
});
