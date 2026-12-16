import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const MAX_DECODED_WIRE_BYTES = 64 * 1024;

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function stopTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", resolve);
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 2500);
  });
}

test(
  "MIG-0657 / #716: D1 decoded-wire bounds across reserve, release, extend, and merge on local Workerd",
  { timeout: 120_000 },
  async () => {
    const wranglerBin = path.join(REPO_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
    assert.ok(fs.existsSync(wranglerBin), "wrangler CLI missing from root node_modules");

    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const workDir = fs.mkdtempSync(path.join(testDir, ".slot-wire-workerd-"));
    const stateDir = path.join(workDir, "state");
    const configPath = path.join(workDir, "wrangler.toml");
    const port = await freePort();
    const inspectorPort = await freePort();
    assert.notEqual(inspectorPort, port);
    const base = `http://127.0.0.1:${port}`;

    fs.writeFileSync(
      configPath,
      [
        'name = "flamenode-slot-wire-probe"',
        'main = "../slotReservationWorkerdWire.worker.mjs"',
        'compatibility_date = "2026-07-21"',
        'compatibility_flags = ["nodejs_compat"]',
        "workers_dev = false",
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "slot-wire-probe"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        'migrations_dir = "../../../../migrations"',
        "",
      ].join("\n"),
    );

    const migrate = spawnSync(
      process.execPath,
      [
        wranglerBin,
        "d1",
        "migrations",
        "apply",
        "slot-wire-probe",
        "--local",
        "--config",
        configPath,
        "--persist-to",
        stateDir,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );
    assert.equal(
      migrate.status,
      0,
      `wrangler d1 migrations apply failed: ${migrate.stdout}
${migrate.stderr}`,
    );

    let log = "";
    const child = spawn(
      process.execPath,
      [
        wranglerBin,
        "dev",
        "--local",
        "--config",
        configPath,
        "--persist-to",
        stateDir,
        "--port",
        String(port),
        "--ip",
        "127.0.0.1",
        "--inspector-port",
        String(inspectorPort),
      ],
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      },
    );
    child.stdout.on("data", (chunk) => {
      log += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      log += chunk.toString();
    });

    try {
      const deadline = Date.now() + 60_000;
      let ready = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) break;
        try {
          const response = await fetch(`${base}/health`);
          if (response.ok) {
            ready = true;
            break;
          }
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      assert.ok(ready, `wrangler dev did not start: ${log.slice(-2500)}`);

      const response = await fetch(`${base}/probe`);
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.ok, true, JSON.stringify(body));

      for (const [name, scenario] of Object.entries(body.scenarios)) {
        assert.ok(
          scenario.maxDecodedWireBytes < MAX_DECODED_WIRE_BYTES,
          `${name}: decoded wire bytes ${scenario.maxDecodedWireBytes} exceeded ${MAX_DECODED_WIRE_BYTES}`,
        );
      }

      const malformed = body.scenarios.malformed_utf8_3x_overflow_reserve;
      assert.ok(malformed, "missing malformed_utf8_3x_overflow_reserve scenario");
      assert.equal(malformed.status, 503, JSON.stringify(malformed.body));
      assert.equal(malformed.batchCalls, 0, "malformed UTF-8 overflow must not execute write batch");
      assert.ok(
        malformed.maxDecodedWireBytes < 1024,
        `expected sentinel-bounded row < 1024 B, got ${malformed.maxDecodedWireBytes}`,
      );
      const malformedSnapshotRow = malformed.records.find((r) => r.shape === "reserve")?.row ?? null;
      const hasOuterSentinel =
        (malformedSnapshotRow?.invalidSnapshot ?? malformedSnapshotRow?.invalid_snapshot) === 1;
      const hasEventProjectionSentinel =
        typeof malformedSnapshotRow?.event_json === "string" &&
        malformedSnapshotRow.event_json.includes('"__invalid_projection":1');
      assert.ok(
        hasOuterSentinel || hasEventProjectionSentinel,
        `expected invalidSnapshot=1 or event_json __invalid_projection sentinel, got ${JSON.stringify(malformedSnapshotRow)} (status=${malformed.status}, body=${JSON.stringify(malformed.body)}, records=${JSON.stringify(malformed.records.map((r) => ({ shape: r.shape, method: r.method, bytes: r.decodedWireBytes })))})`,
      );
    } finally {
      await stopTree(child);
      try {
        fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
      } catch {}
    }
  },
);
