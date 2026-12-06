import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WORKER_TARGETS } from "./new-worker-dry-run.mjs";

/**
 * Free-tier limits apply to the whole account: inspect both CURRENT workers
 * (including the legacy root) and all four TARGET templates, even before cutover.
 * Ops is static-only and not in the three-target dry-run list, but must still
 * be audited. Missing templates fail rather than silently reducing the budget.
 */
const REQUIRED_CURRENT_WORKERS = ["content-jobs", "fast-jobs", "sync-jobs"];

function assertWorkerDirectory(directory) {
  if (!fs.lstatSync(directory).isDirectory()) {
    throw new Error("Wrangler config parent must be a real directory (budget audit)");
  }
}

export function readWorkerConfigs(repoRoot) {
  const workersRoot = path.join(repoRoot, "workers");
  assertWorkerDirectory(workersRoot);
  // Keep the three CURRENT templates mandatory even when a checkout has lost
  // a file. Discover additional templates too; code-only worker directories
  // are not deployments and need no wrangler.toml.
  const currentNames = new Set(REQUIRED_CURRENT_WORKERS);
  for (const entry of fs.readdirSync(workersRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error("Symbolic Worker entry (budget audit)");
    if (!entry.isDirectory()) continue;
    const candidate = path.join(workersRoot, entry.name, "wrangler.toml");
    if (fs.lstatSync(candidate, { throwIfNoEntry: false })) currentNames.add(entry.name);
  }
  const currentConfigs = [...currentNames].sort().map(name => `workers/${name}/wrangler.toml`);
  const targetConfigs = WORKER_TARGETS.map(target => target.config);
  const configPaths = ["wrangler.toml", ...currentConfigs, ...targetConfigs, "apps/ops/wrangler.toml"];
  return configPaths.map(relative => {
    const segments = relative.split("/");
    let parent = repoRoot;
    for (const segment of segments.slice(0, -1)) {
      parent = path.join(parent, segment);
      assertWorkerDirectory(parent);
    }
    const filePath = path.join(repoRoot, relative);
    if (!fs.lstatSync(filePath).isFile()) {
      throw new Error("Wrangler config must be a regular file (budget audit)");
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(filePath));
    return { filePath, text };
  });
}

/** Drops a TOML end-of-line comment while keeping `#` inside quoted strings. */
export function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

// Budget auditing intentionally supports the checked-in template grammar,
// not every TOML/Wrangler feature. Reject unfamiliar shapes before counting:
// inline/dotted keys, environment overlays and multiline strings can conceal
// Cron/Queue/CPU settings from a line-oriented check.
const BUDGET_TABLES = new Map([
  ["build", false], ["observability", false], ["placement", false],
  ["triggers", false], ["assets", false], ["vars", false],
  ["services", true], ["queues.producers", true], ["queues.consumers", true],
  ["d1_databases", true], ["r2_buckets", true], ["kv_namespaces", true],
]);
const STRING_TOKEN = /^(?:"(?:[^"\\\u0000-\u0008\u000a-\u001f\u007f]|\\(?:[btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}))*"|'[^'\u0000-\u0008\u000a-\u001f\u007f]*')/;

function parseStringArray(raw) {
  let rest = raw.slice(1).trimStart();
  const values = [];
  for (;;) {
    if (rest === "]") return values;
    const token = STRING_TOKEN.exec(rest)?.[0];
    if (!token) throw new Error("Unsupported Wrangler array syntax (budget audit)");
    values.push(token);
    rest = rest.slice(token.length).trimStart();
    if (rest === "]") return values;
    if (!rest.startsWith(",")) throw new Error("Unsupported Wrangler array syntax (budget audit)");
    rest = rest.slice(1).trimStart();
  }
}

function readBudgetTables(configText) {
  const lines = configText.split(/\r?\n/).map((raw) => stripTomlComment(raw).trim());
  const root = { name: "", entries: new Map() };
  const tables = [root];
  const singleton = new Set();
  let current = root;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (line.startsWith("[")) {
      const header = /^(\[\[?)[ \t]*([A-Za-z0-9_-]+(?:[ \t]*\.[ \t]*[A-Za-z0-9_-]+)*)[ \t]*(\]\]?)$/.exec(line);
      if (!header || header[1].length !== header[3].length) {
        throw new Error("Unsupported Wrangler table syntax (budget audit)");
      }
      const name = header[2].replace(/[ \t]/g, "");
      if (name === "limits" || name.startsWith("limits.")) {
        throw new Error("Wrangler CPU limits override requires review (budget audit)");
      }
      if (!BUDGET_TABLES.has(name)) {
        throw new Error("Unreviewed Wrangler table (budget audit)");
      }
      const array = header[1] === "[[";
      if (array !== BUDGET_TABLES.get(name)) {
        throw new Error(name === "queues.consumers" ? "Queue consumer must be an array table" : "Unsupported Wrangler table shape (budget audit)");
      }
      if (!array && singleton.has(name)) throw new Error("Duplicate Wrangler table (budget audit)");
      if (!array) singleton.add(name);
      current = { name, entries: new Map() };
      tables.push(current);
      continue;
    }
    // Only ordinary bare assignments. A quoted or dotted key could otherwise
    // introduce a real budget-affecting declaration without being counted.
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!assignment) throw new Error("Unsupported Wrangler assignment syntax (budget audit)");
    const [, key] = assignment;
    let raw = assignment[2].trim();
    if (current.entries.has(key)) throw new Error("Duplicate Wrangler key (budget audit)");
    if (key === "cpu_ms" && current.name !== "vars") throw new Error("Wrangler CPU limits override requires review (budget audit)");
    let arrayTokens;
    if (raw.startsWith("[")) {
      // String arrays may span lines and have comments or a trailing comma.
      while (!raw.endsWith("]") && i + 1 < lines.length) raw += "\n" + lines[++i];
      arrayTokens = parseStringArray(raw.trimEnd());
    } else if (STRING_TOKEN.exec(raw)?.[0] !== raw && !/^(?:true|false|-?(?:0|[1-9]\d*))$/.test(raw)) {
      throw new Error("Unsupported Wrangler value syntax (budget audit)");
    }
    current.entries.set(key, { raw, arrayTokens });
  }
  return tables;
}

/** Require an explicit boolean false in the actual [assets] table. */
export function checkStaticAssetsBypassWorker(configText) {
  const assets = readBudgetTables(configText).find(({ name }) => name === "assets");
  assert.equal(assets?.entries.get("run_worker_first")?.raw, "false",
    "Root Wrangler [assets].run_worker_first must be explicitly false (budget audit)");
}

export function parseCronExpressions(configText) {
  return readBudgetTables(configText).filter(({ name }) => name === "triggers").flatMap(({ entries }) => {
    const tokens = entries.get("crons")?.arrayTokens;
    if (!tokens || entries.size !== 1) throw new Error("Unsupported Cron declaration (budget audit)");
    return tokens.map((token) => {
      const value = token.slice(1, -1);
      // Counting escaped strings without interpreting them would obscure the
      // effective schedule. Require explicit review of that uncommon form.
      if (!value.trim() || (token.startsWith('"') && value.includes("\\"))) {
        throw new Error("Unsupported Cron expression (budget audit)");
      }
      return value;
    });
  });
}

export function parseQueueConsumerBlocks(configText) {
  return readBudgetTables(configText).filter(({ name }) => name === "queues.consumers").map(({ entries }) => [
    "[[queues.consumers]]", ...Array.from(entries, ([key, { raw }]) => key + " = " + raw),
  ].join("\n"));
}

/** Validate actual consumer declarations in every audited template. */
export function checkQueueConsumerBudget(configs, maxConcurrency, repoRoot) {
  let consumers = 0;
  for (const { filePath, text } of configs) {
    const file = path.relative(repoRoot, filePath);
    for (const block of parseQueueConsumerBlocks(text)) {
      consumers += 1;
      const lines = block.split("\n");
      const integer = (name) => {
        const matches = lines.filter((line) => new RegExp("^" + name + "\\s*=").test(line));
        if (matches.length !== 1) return NaN;
        const raw = matches[0].slice(matches[0].indexOf("=") + 1).trim();
        return /^(?:0|[1-9]\d*)$/.test(raw) ? Number(raw) : NaN;
      };
      const retries = integer("max_retries");
      const concurrency = integer("max_concurrency");
      const batchSize = integer("max_batch_size");
      const dlqLines = lines.filter((line) => /^dead_letter_queue\s*=/.test(line));
      const deadLetterQueue = dlqLines.length === 1 &&
        /^dead_letter_queue\s*=\s*["']([^"']+)["']\s*$/.exec(dlqLines[0])?.[1];
      assert.ok(Number.isSafeInteger(retries) && retries <= 3, file + ": queue retries must stay bounded to at most 3");
      assert.equal(concurrency, maxConcurrency, file + ": queue concurrency drift");
      assert.ok(Number.isSafeInteger(batchSize) && batchSize >= 1 && batchSize <= 10, file + ": queue batch size must be between 1 and 10");
      assert.ok(deadLetterQueue, file + ": every queue consumer must route exhausted retries to a DLQ");
    }
  }
  return consumers;
}

/** Source-only topology guard: the wake budget is meaningful only if the
 * actual producer/consumer declarations use the canonical wake/DLQ pairs.
 * Retirement of a pair requires an explicit update to this audited contract.
 */
export function checkQueueTopology(configs, queueNames, bindingNames) {
  const pairs = ["notification", "staticRebuild", "youtubeSync"].map((kind) => ({
    wake: queueNames[kind + "Wake"], dlq: queueNames[kind + "Dlq"],
    binding: bindingNames[kind + "Wake"],
  }));
  const validName = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value);
  assert.ok(pairs.every(({ wake, dlq, binding }) => [wake, dlq, binding].every(validName)), "Invalid canonical Queue topology");
  assert.equal(new Set(pairs.flatMap(({ wake, dlq }) => [wake, dlq])).size, 6, "Canonical Queue names must be distinct");
  assert.equal(new Set(pairs.map(({ binding }) => binding)).size, 3, "Canonical Queue bindings must be distinct");
  const byWake = new Map(pairs.map((pair) => [pair.wake, pair]));
  const byBinding = new Map(pairs.map((pair) => [pair.binding, pair]));
  const consumers = new Set();
  const produced = new Set();
  let producerCount = 0;
  function name(entries, key) {
    const raw = entries.get(key)?.raw;
    const match = typeof raw === "string" && /^(?:"([a-zA-Z0-9_-]+)"|'([a-zA-Z0-9_-]+)')$/.exec(raw);
    if (!match) throw new Error("Missing or unsupported Queue " + key + " (budget audit)");
    return match[1] ?? match[2];
  }
  for (const { text } of configs) {
    const bindings = new Set();
    for (const { name: table, entries } of readBudgetTables(text)) {
      if (table === "queues.producers") {
        const binding = name(entries, "binding");
        const wake = name(entries, "queue");
        assert.ok(byBinding.get(binding)?.wake === wake, "Queue producer binding/target mismatch (budget audit)");
        assert.ok(!bindings.has(binding), "Duplicate Queue producer binding in Worker (budget audit)");
        bindings.add(binding);
        produced.add(wake);
        producerCount += 1;
      } else if (table === "queues.consumers") {
        const wake = name(entries, "queue");
        const dlq = name(entries, "dead_letter_queue");
        assert.ok(byWake.get(wake)?.dlq === dlq, "Queue consumer wake/DLQ mismatch (budget audit)");
        assert.ok(!consumers.has(wake), "Duplicate Queue consumer across templates (budget audit)");
        consumers.add(wake);
      }
    }
  }
  assert.equal(consumers.size, pairs.length, "Missing canonical Queue consumer (budget audit)");
  assert.equal(produced.size, pairs.length, "Missing canonical Queue producer (budget audit)");
  return { producers: producerCount, consumers: consumers.size, queues: pairs.length * 2 };
}
