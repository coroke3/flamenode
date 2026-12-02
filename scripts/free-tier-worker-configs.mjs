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
export function readWorkerConfigs(repoRoot) {
  const workersRoot = path.join(repoRoot, "workers");
  const currentConfigs = fs
    .readdirSync(workersRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(workersRoot, entry.name, "wrangler.toml"))
    .filter((filePath) => fs.existsSync(filePath));
  const targetConfigs = WORKER_TARGETS.map((target) => path.join(repoRoot, target.config));

  const opsConfig = path.join(repoRoot, "apps/ops/wrangler.toml");
  return [path.join(repoRoot, "wrangler.toml"), ...currentConfigs, ...targetConfigs, opsConfig].map((filePath) => ({
    filePath,
    text: fs.readFileSync(filePath, "utf8"),
  }));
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

function stripTomlComments(configText) {
  return configText.split("\n").map(stripTomlComment).join("\n");
}

export function parseCronExpressions(configText) {
  return [...stripTomlComments(configText).matchAll(/^\s*crons\s*=\s*\[([^\]]*)\]\s*$/gm)]
    .flatMap(([, body]) => [...body.matchAll(/["']([^"']+)["']/g)])
    .map(([, cron]) => cron);
}

export function parseQueueConsumerBlocks(configText) {
  const blocks = [];
  let current = null;
  for (const raw of stripTomlComments(configText).split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      // Checked-in templates use bare-key table names. Accept whitespace
      // around dots and brackets; unsupported syntax must not hide a consumer.
      const header = /^(\[\[?)[ \t]*([A-Za-z0-9_-]+(?:[ \t]*\.[ \t]*[A-Za-z0-9_-]+)*)[ \t]*(\]\]?)$/.exec(line);
      if (!header || header[1].length !== header[3].length) {
        throw new Error("Unsupported Wrangler table syntax (budget audit)");
      }
      const name = header[2].replace(/[ \t]/g, "");
      current = null;
      if (name === "queues.consumers") {
        if (header[1] !== "[[") throw new Error("Queue consumer must be an array table");
        current = ["[[queues.consumers]]"];
        blocks.push(current);
      }
    } else if (current && line) {
      current.push(line);
    }
  }
  return blocks.map((block) => block.join("\n"));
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
