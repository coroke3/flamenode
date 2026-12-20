import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = address.port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function stopTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once("exit", resolve);
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio:"ignore" });
    } else {
      child.kill("SIGTERM");
    }
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 2500);
  });
}

test("U04AR/U04AS/U04AT/U04AU: actual Auth.js adapter, Discord-link and Hono Active X actor history on local Workerd/D1", { timeout:120_000 }, async () => {
  const wranglerBin = path.join(REPO_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  assert.ok(fs.existsSync(wranglerBin), "wrangler CLI missing from root node_modules");
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const workDir = fs.mkdtempSync(path.join(testDir, ".u04ar-auth-adapter-"));
  const stateDir = path.join(workDir, "state");
  const configPath = path.join(workDir, "wrangler.toml");
  const port = await freePort();
  const inspectorPort = await freePort();
  assert.notEqual(inspectorPort, port);
  const base = "http://127.0.0.1:" + port;
  fs.writeFileSync(configPath, [
    'name = "flamenode-u04ar-auth-adapter"',
    'main = "../actorSnapshotAuthAdapter.worker.mjs"',
    'compatibility_date = "2026-07-21"',
    'compatibility_flags = ["nodejs_compat"]',
    "workers_dev = false",
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "u04ar-auth-adapter"',
    'database_id = "00000000-0000-0000-0000-000000000000"',
    "",
  ].join("\n"));
  let log = "";
  const child = spawn(process.execPath, [
    wranglerBin, "dev", "--local", "--config", configPath,
    "--persist-to", stateDir, "--port", String(port), "--ip", "127.0.0.1",
    "--inspector-port", String(inspectorPort),
  ], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  child.stdout.on("data", chunk => { log += chunk.toString(); });
  child.stderr.on("data", chunk => { log += chunk.toString(); });
  try {
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(base + "/health");
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(ready, "wrangler dev did not start: " + log.slice(-2500));
    const response = await fetch(base + "/probe");
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.actualAuthJsAdapterFactory, true);
    assert.equal(body.adapterVersion, "1.11.3");
    assert.equal(body.inheritedUpdateDeleteMethods, true);
    assert.deepEqual(body.checkpoints, {
      afterCreate: 1,
      afterNameUpdate: 2,
      afterEmailOnly: 2,
      afterImageUpdate: 3,
      afterDeleteSequence: 4,
      afterDeleteUserExists: false,
      afterRecreate: 5,
      afterRestrictedDeleteAttempt: { sequence:6, history:6, user:1 },
      afterRestrictedDelete: 7,
    });
    assert.deepEqual(body.cascadeAfterDelete, { accounts:0, sessions:0, history:4 });
    assert.equal(body.restrictedDeleteRejected, true);
    assert.deepEqual(body.beforeRestrictedDelete, body.checkpoints.afterRestrictedDeleteAttempt);
    assert.deepEqual(body.oldHistory, { version:1, name:"Created", image:"avatar-v1", operation:"INSERT" });
    assert.deepEqual(body.history.map(row => ({
      version:row.version, id:row.id, name:row.name, image:row.image, operation:row.operation,
    })), [
      { version:1, id:"u04ar-user", name:"Created", image:"avatar-v1", operation:"INSERT" },
      { version:2, id:"u04ar-user", name:"Renamed", image:"avatar-v1", operation:"UPDATE" },
      { version:3, id:"u04ar-user", name:"Renamed", image:"avatar-v2", operation:"UPDATE" },
      { version:4, id:"u04ar-user", name:"Renamed", image:"avatar-v2", operation:"DELETE" },
      { version:5, id:"u04ar-user", name:"Recreated", image:"avatar-v3", operation:"INSERT" },
      { version:6, id:"u04ar-restricted", name:"Restricted", image:null, operation:"INSERT" },
      { version:7, id:"u04ar-restricted", name:"Restricted", image:null, operation:"DELETE" },
    ]);
    assert.equal(body.finalSequence, 7);
    assert.deepEqual(body.discordLink, {
      mutationCalls: 1,
      beforeVersion: 8,
      afterVersion: 9,
      afterDiscordId: "discord-after",
      afterNoopVersion: 9,
      afterConflictVersion: 9,
      afterConflictDiscordId: "discord-after",
      sequenceAfterLink: 9,
      sequenceAfterConflict: 10,
      conflictRejected: true,
      conflictAccountCount: 0,
      accountRow: {
        providerAccountId: "discord-after",
        access_token: null,
        refresh_token: null,
        id_token: null,
      },
      audit: {
        target_id: "u04ar-link-user",
        actor_user_id: "u04ar-link-user",
        before_discord_id: "discord-before",
        after_discord_id: "discord-after",
      },
      assertion: { id: "discord-link-updated" },
      history: [
        { version: 8, id: "u04ar-link-user", discord_id: "discord-before", operation: "INSERT" },
        { version: 9, id: "u04ar-link-user", discord_id: "discord-after", operation: "UPDATE" },
      ],
    });
    assert.equal(body.activeX.firstStatus, 200);
    assert.deepEqual(body.activeX.firstBody, { ok: true, message: "アクティブ X ID を切り替えました。" });
    assert.equal(body.activeX.afterVersion, body.activeX.beforeVersion + 1);
    assert.equal(body.activeX.afterActiveX, "u04ar_active_x");
    assert.equal(body.activeX.secondStatus, 200);
    assert.deepEqual(body.activeX.secondBody, { ok: true, message: "すでにこの X ID がアクティブです。" });
    assert.equal(body.activeX.secondVersion, body.activeX.afterVersion);
    assert.equal(body.activeX.auditCount, 1);
    assert.deepEqual(body.activeX.audit, {
      table_name: "user",
      target_id: "u04ar-active-x-user",
      operation: "UPDATE",
      actor_x_user_id: "u04ar_active_x",
      beforeActiveX: null,
      afterActiveX: "u04ar_active_x",
      actorSnapshot: {
        discord_id: "discord-active",
        discord_name: "Active User",
        x_user_id: null,
        x_name: null,
        icon_url: "avatar-active.png",
      },
    });
    assert.deepEqual(body.activeX.history, [
      { version: body.activeX.beforeVersion, active_x_user_id: null, operation: "INSERT" },
      { version: body.activeX.afterVersion, active_x_user_id: "u04ar_active_x", operation: "UPDATE" },
    ]);
    assert.equal(body.activeX.unlink.firstStatus, 200);
    assert.equal(body.activeX.unlink.firstBody.ok, true);
    assert.equal(body.activeX.unlink.afterVersion, body.activeX.afterVersion + 1);
    assert.equal(body.activeX.unlink.afterActiveX, null);
    assert.equal(body.activeX.unlink.linkCount, 0);
    assert.equal(body.activeX.unlink.secondStatus, 403);
    assert.equal(body.activeX.unlink.secondBody.ok, false);
    assert.equal(body.activeX.unlink.secondVersion, body.activeX.unlink.afterVersion);
    assert.equal(body.activeX.unlink.auditCount, 3);
    assert.deepEqual(body.activeX.unlink.audit, {
      userAuditCount: 2,
      userBeforeActiveX: "u04ar_active_x",
      userAfterActiveX: null,
      userActorXId: "u04ar_active_x",
      userOperation: "UPDATE",
      userActorSnapshot: {
        discord_id: "discord-active",
        discord_name: "Active User",
        x_user_id: "u04ar_active_x",
        x_name: "Active X",
        icon_url: "avatar-active.png",
      },
      linkAudit: {
        table_name: "x_user_account_links",
        operation: "DELETE",
        actor_x_user_id: "u04ar_active_x",
        beforeLinkRole: "owner",
        afterJson: null,
      },
    });
    assert.deepEqual(body.activeX.unlink.history, [
      { version: body.activeX.beforeVersion, active_x_user_id: null, operation: "INSERT" },
      { version: body.activeX.afterVersion, active_x_user_id: "u04ar_active_x", operation: "UPDATE" },
      { version: body.activeX.unlink.afterVersion, active_x_user_id: null, operation: "UPDATE" },
    ]);
    const costGuardCases = [
      ["mode raw NUL", null, "maintenance_mode"],
      ["disabled unrelated raw NUL", null, "cost_guard_blocked"],
      ["disabled empty raw NUL", null, "cost_guard_blocked"],
      ["exception raw NUL", null, "cost_guard_blocked"],
      ["disabled matching raw NUL", "cost_guard_blocked", "cost_guard_blocked"],
      ["expired exception raw NUL", null, "cost_guard_blocked"],
      ["disabled escaped NUL", "cost_guard_blocked", "cost_guard_blocked"],
      ["exception escaped NUL", "cost_guard_blocked", "cost_guard_blocked"],
      ["healthy normal", null, null],
      ["healthy unrelated", null, null],
      ["healthy exception", null, null],
      ["healthy maintenance", "maintenance_mode", "maintenance_mode"],
    ];
    assert.equal(body.costGuardNul.length, costGuardCases.length);
    for (const [i, [label, prefixDenied, compactDenied]] of costGuardCases.entries()) {
      const receipt = body.costGuardNul[i];
      assert.equal(receipt.label, label);
      assert.ok((i < 6 ? ["full", "prefix"] : ["no-raw-NUL"]).includes(receipt.decoder), label);
      assert.equal(receipt.oldDenied, receipt.decoder === "prefix" ? prefixDenied : compactDenied, label);
      assert.equal(receipt.joinedDenied, compactDenied, label);
      assert.equal(receipt.standaloneDenied, compactDenied, label);
    }
    console.log("MIG_0689_COSTGUARD_NUL_WORKERD", JSON.stringify(body.costGuardNul));
    const bomLabels = ["canonical positive","canonical negative","canonical economy pending","canonical normal rejected","BOM normal approved","BOM economy rejected","BOM maintenance","double BOM","BOM NUL tail","short raw NUL","BOM suffix","BOM space","null","empty"];
    assert.deepEqual(body.admissionBom.map(row=>row.label),bomLabels);
    for (const row of body.admissionBom) {
      assert.ok(["full","strip-bom","prefix","strip-bom-prefix","null"].includes(row.modeDecoder),row.label);
      assert.ok(["full","strip-bom","prefix","strip-bom-prefix","null"].includes(row.statusDecoder),row.label);
      assert.equal(row.compactModeDenied,["canonical positive","canonical economy pending","canonical normal rejected"].includes(row.label)?null:"maintenance_mode",row.label);
      assert.equal(row.modeParity,row.oldModeDenied===row.compactModeDenied,row.label);
      assert.deepEqual(row.approval.map(v=>[v.requireApprovedActiveXId,v.joined]),[[false,false],[false,true],[true,false],[true,true]],row.label);
      for (const v of row.approval) {
        assert.equal(v.prepares,1,row.label);
        assert.equal(v.actual,v.expected,row.label);
        if (row.label === "canonical positive") assert.equal(v.actual,null,row.label);
        if (["canonical negative","canonical normal rejected"].includes(row.label)) assert.equal(v.actual,"active_x_rejected",row.label);
        if (row.label === "canonical economy pending") assert.equal(v.actual,v.requireApprovedActiveXId?"active_x_not_approved":null,row.label);
        if (row.label === "null") assert.equal(v.actual,"active_x_required",row.label);
      }
    }
    console.log("MIG_0689_ADMISSION_BOM_WORKERD",JSON.stringify(body.admissionBom));

    const expiryLabels = ["null","expired integer","future integer","empty BLOB","zero byte","one byte","255 byte",
      "ASCII decimal","ASCII exponent","ASCII Infinity","ASCII future","ASCII radix","malformed bytes","large numeric bytes","large zero BLOB",
      "NUL future prefix","NUL expired prefix","NUL Infinity prefix","NUL empty prefix","NUL trailing future",
      "NUL large future prefix","NUL large first","NUL large padding prefix","NUL boundary 8192","NUL boundary 8193",
      "NUL late future","NUL late invalid","NUL late radix","NUL late overflow","NUL late signed zero"];
    const expiry = body.costGuardExpiryBlob;
    assert.deepEqual(expiry.map(row=>row.label),expiryLabels);
    for (const row of expiry) {
      assert.equal(row.storageUnchanged,true,row.label);
      assert.deepEqual(row.observations.map(r=>r.kind),["legacy","joined","standalone"],row.label);
      assert.equal(row.runtimeParity,true,row.label);
      for (const obs of row.observations) {
        assert.equal(obs.prepares,1,row.label);
        assert.equal(obs.reads,1,row.label);
        assert.equal(obs.failedAt,null,row.label);
        assert.equal(obs.decisions.length,9,row.label);
      }
      if (row.storage==="blob") {
        assert.deepEqual(row.observations[0].decoded,{kind:"array",size:row.bytes},row.label);
        for (const obs of row.observations.slice(1)) {
          assert.deepEqual(obs.decoded,row.multi
            ? {kind:"string",size:1,marker:true}
            : {kind:"array",size:row.bytes},row.label);
        }
        assert.equal(row.runtimeMarker,row.multi?true:null,row.label);
      } else if (row.storage!=="text") {
        for (const obs of row.observations.slice(1)) {
          assert.deepEqual(obs.decoded,row.observations[0].decoded,row.label);
        }
      }
      if (row.storage==="text") {
        // Full-NUL and prefix-only provider decoders have different Number
        // semantics. The candidate preserves each decoder's own decision.
        const decoded=row.observations[0].decoded;
        const prefixSizes={"NUL future prefix":10,"NUL expired prefix":10,"NUL Infinity prefix":8,
          "NUL empty prefix":0,"NUL trailing future":10,"NUL large future prefix":10,
          "NUL large first":0,"NUL large padding prefix":8204,"NUL boundary 8192":8191,"NUL boundary 8193":8192,
          "NUL late future":8202,"NUL late invalid":8194,"NUL late radix":8196,
          "NUL late overflow":8194,"NUL late signed zero":8195};
        const full=decoded.containsNul===true;
        assert.deepEqual(decoded,full
          ? {kind:"string",size:row.bytes,marker:false,containsNul:true}
          : {kind:"string",size:prefixSizes[row.label],marker:false},row.label);
        const prefixSize=prefixSizes[row.label];
        const lateCompactSizes={"NUL large padding prefix":10,"NUL boundary 8193":2,
          "NUL late future":10,"NUL late invalid":1,"NUL late radix":4,
          "NUL late overflow":8,"NUL late signed zero":2};
        const compactPrefixSize=lateCompactSizes[row.label]??prefixSize;
        const compactSize=row.bytes>8192 ? compactPrefixSize+1 : row.bytes;
        assert.ok(compactSize<=8192,row.label);
        for (const obs of row.observations.slice(1)) {
          assert.deepEqual(obs.decoded,full
            ? {kind:"string",size:compactSize,marker:false,containsNul:true}
            : {kind:"string",size:compactPrefixSize,marker:row.label==="NUL late invalid"},row.label);
        }
        const prefixAllows=["NUL future prefix","NUL Infinity prefix","NUL trailing future",
          "NUL large future prefix","NUL large padding prefix","NUL late future","NUL late overflow"].includes(row.label);
        assert.deepEqual(row.observations[0].decisions[4],
          ["maintenance match @epoch", !full&&prefixAllows?null:"maintenance_mode"],row.label);
      }
      if (["null","expired integer","future integer"].includes(row.label)) {
        const expected=row.label==="future integer"?null:"maintenance_mode";
        assert.deepEqual(row.observations[0].decisions[4],["maintenance match @epoch",expected],row.label);
      }
    }
    console.log("MIG_0689_COSTGUARD_EXPIRY_BLOB_WORKERD",JSON.stringify(expiry));
    assert.equal(body.productionRowsScanned, 0);
  } finally {
    await stopTree(child);
    try { fs.rmSync(workDir, { recursive:true, force:true, maxRetries:20, retryDelay:300 }); } catch {}
  }
});
