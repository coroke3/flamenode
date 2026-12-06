import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCronExpressions, parseQueueConsumerBlocks, readWorkerConfigs, checkQueueConsumerBudget, checkQueueTopology, checkStaticAssetsBypassWorker } from "./free-tier-worker-configs.mjs";
import { WORKER_TARGETS } from "./new-worker-dry-run.mjs";

function withFixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-free-tier-"));
  try {
    fs.mkdirSync(path.join(root, "workers", "current"), { recursive: true });
    fs.mkdirSync(path.join(root, "workers", "unconfigured"));
    fs.writeFileSync(path.join(root, "wrangler.toml"), 'name = "legacy-web"\n');
    fs.writeFileSync(path.join(root, "workers", "current", "wrangler.toml"), 'name = "current"\n');
    for (const name of ["content-jobs", "fast-jobs", "sync-jobs"]) {
      const dir = path.join(root, "workers", name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "wrangler.toml"), `name = "${name}"\n`);
    }
    for (const target of WORKER_TARGETS) {
      const configPath = path.join(root, target.config);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, `name = "${target.name}"\n`);
    }
    fs.mkdirSync(path.join(root, "apps", "ops"), { recursive: true });
    fs.writeFileSync(path.join(root, "apps", "ops", "wrangler.toml"), 'name = "ops"\n');
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("static asset bypass must be an explicit boolean in the assets table", () => {
  for (const valid of [
    "[assets]\nrun_worker_first = false",
    "  [ assets ] # comment\n  run_worker_first = false # bypass",
    "[assets]\nrun_worker_first = false\n[vars]\nrun_worker_first = true",
    "name = \"example\"\n[assets]\nbinding = \"ASSETS\"\nrun_worker_first = false\n[vars]\nrun_worker_first = false",
  ]) assert.doesNotThrow(() => checkStaticAssetsBypassWorker(valid));

  for (const invalid of [
    "[assets]\nrun_worker_first = true\n[vars]\nrun_worker_first = false",
    "[assets]\nbinding = \"ASSETS\"\n[vars]\nrun_worker_first = false",
    "[assets]\nrun_worker_first = \"false\"",
    "[assets]\nrun_worker_first = [\"/*\"]\n[vars]\nrun_worker_first = false",
    "run_worker_first = false\n[assets]\nbinding = \"ASSETS\"",
    "[vars]\nrun_worker_first = false",
    "[assets]\n# run_worker_first = false",
  ]) assert.throws(() => checkStaticAssetsBypassWorker(invalid), /must be explicitly false/);

  assert.throws(() => checkStaticAssetsBypassWorker(
    "[assets]\nrun_worker_first = true\nrun_worker_first = false",
  ), /Duplicate Wrangler key/);
  assert.throws(() => checkStaticAssetsBypassWorker(
    "[assets]\nrun_worker_first = true\n[assets]\nrun_worker_first = false",
  ), /Duplicate Wrangler table/);
});

test("free-tier audit includes CURRENT and all TARGET Worker configs", () => {
  withFixture((root) => {
    const configs = readWorkerConfigs(root);
    const paths = configs.map(({ filePath }) => path.relative(root, filePath).split(path.sep).join("/"));
    assert.deepEqual(paths, [
      "wrangler.toml", "workers/content-jobs/wrangler.toml", "workers/current/wrangler.toml",
      "workers/fast-jobs/wrangler.toml", "workers/sync-jobs/wrangler.toml",
      ...WORKER_TARGETS.map((target) => target.config), "apps/ops/wrangler.toml",
    ]);
    assert.deepEqual(configs.map(({ text }) => text.trim()), [
      'name = "legacy-web"', 'name = "content-jobs"', 'name = "current"',
      'name = "fast-jobs"', 'name = "sync-jobs"', 'name = "site"', 'name = "api"', 'name = "app"', 'name = "ops"',
    ]);
  });
});

test("free-tier audit refuses a missing TARGET Worker config", () => {
  withFixture((root) => {
    fs.rmSync(path.join(root, "apps", "api", "wrangler.toml"));
    assert.throws(() => readWorkerConfigs(root), /ENOENT/);
  });
});

test("free-tier parsers see cron and consumer lines with end-of-line comments", () => {
  const text = [
    "[triggers]",
    'crons = ["*/5 * * * *", "0 # x * * *"] # nightly',
    "[[queues.consumers]] # wake",
    'queue = "q"',
    "max_retries = 3 # bounded",
    '# crons = ["commented"]',
  ].join("\n");
  assert.deepEqual(parseCronExpressions(text), ["*/5 * * * *", "0 # x * * *"]);
  const blocks = parseQueueConsumerBlocks(text);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /^max_retries\s*=\s*3\s*$/m);
});

test("free-tier audit passes TARGET limits, cron and consumer declarations to the checker", () => {
  withFixture((root) => {
    const apiConfig = path.join(root, "apps", "api", "wrangler.toml");
    fs.writeFileSync(apiConfig, '[limits]\ncpu_ms = 100\n[triggers]\ncrons = ["* * * * *"]\n[[queues.consumers]]\nqueue = "example"\n');
    const configs = readWorkerConfigs(root);
    assert.match(configs.find(({ filePath }) => filePath === apiConfig).text, /cpu_ms = 100[\s\S]*crons = \[[\s\S]*\[\[queues\.consumers\]\]/);
  });
});

test("missing legacy and Ops templates cannot silently shrink the audited set", () => {
  for (const config of ["wrangler.toml", "apps/ops/wrangler.toml"]) {
    withFixture((root) => {
      fs.rmSync(path.join(root, config));
      assert.throws(() => readWorkerConfigs(root), /ENOENT/);
    });
  }
});

test("CURRENT Worker templates cannot disappear from the Free Tier audit", () => {
  for (const name of ["content-jobs", "fast-jobs", "sync-jobs"]) {
    withFixture(root => {
      fs.unlinkSync(path.join(root, "workers", name, "wrangler.toml"));
      assert.throws(() => readWorkerConfigs(root), /ENOENT/);
    });
    withFixture(root => {
      fs.rmSync(path.join(root, "workers", name), { recursive: true });
      assert.throws(() => readWorkerConfigs(root), /ENOENT/);
    });
  }
});

test("Worker audit rejects nonregular configs and invalid UTF-8", () => {
  const paths = [
    "wrangler.toml", "workers/content-jobs/wrangler.toml", "workers/fast-jobs/wrangler.toml",
    "workers/sync-jobs/wrangler.toml", "workers/current/wrangler.toml",
    ...WORKER_TARGETS.map(target => target.config), "apps/ops/wrangler.toml",
  ];
  for (const relative of paths) {
    withFixture(root => {
      fs.writeFileSync(path.join(root, relative), Buffer.from([0xc3, 0x28]));
      assert.throws(() => readWorkerConfigs(root), /encoded data/);
    });
    withFixture(root => {
      const file = path.join(root, relative);
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      assert.throws(() => readWorkerConfigs(root), /regular file/);
    });
  }
});

test("Worker audit refuses symbolic config files and parent directories", { skip: process.platform === "win32" }, () => {
  for (const relative of [
    "wrangler.toml", "workers/fast-jobs/wrangler.toml", "workers/current/wrangler.toml",
    "apps/api/wrangler.toml", "apps/ops/wrangler.toml",
  ]) {
    withFixture(root => {
      const file = path.join(root, relative);
      const saved = path.join(root, "saved-config.toml");
      fs.renameSync(file, saved);
      fs.symlinkSync(saved, file);
      assert.throws(() => readWorkerConfigs(root), /regular file/);
    });
  }
  for (const relative of ["workers", "workers/content-jobs", "apps", "apps/api"]) {
    withFixture(root => {
      const dir = path.join(root, relative);
      const saved = path.join(root, "saved-directory");
      fs.renameSync(dir, saved);
      fs.symlinkSync(saved, dir, "dir");
      assert.throws(() => readWorkerConfigs(root), /real directory|Symbolic Worker entry/);
    });
  }
  withFixture(root => {
    fs.symlinkSync("missing.toml", path.join(root, "workers", "unconfigured", "wrangler.toml"));
    assert.throws(() => readWorkerConfigs(root), /regular file/);
  });
});

const boundedConsumer = [
  "  [[ queues . consumers ]] # whitespace is valid TOML",
  '  queue = "q"',
  '  dead_letter_queue = "q-dlq"',
  "  max_retries = 3",
  "  max_concurrency = 1",
  "  max_batch_size = 10",
].join("\n");

test("root and Ops consumers are checked, and whitespace cannot hide them", () => {
  withFixture((root) => {
    for (const config of ["wrangler.toml", "apps/ops/wrangler.toml"]) {
      fs.appendFileSync(path.join(root, config), boundedConsumer + "\n");
    }
    assert.equal(checkQueueConsumerBudget(readWorkerConfigs(root), 1, root), 2);
    for (const config of ["wrangler.toml", "apps/ops/wrangler.toml"]) {
      const file = path.join(root, config);
      const original = fs.readFileSync(file, "utf8");
      for (const size of [0, 11]) {
        fs.writeFileSync(file, original.replace("max_batch_size = 10", "max_batch_size = " + size));
        assert.throws(() => checkQueueConsumerBudget(readWorkerConfigs(root), 1, root), /batch size must be between 1 and 10/);
      }
      fs.writeFileSync(file, original);
    }
  });
});

test("consumer options cannot be borrowed from a following singleton table", () => {
  const text = boundedConsumer.replace("  max_batch_size = 10", "[vars]\nmax_batch_size = 10");
  const configs = [{filePath: "/fixture/wrangler.toml", text}];
  assert.equal(parseQueueConsumerBlocks(text).length, 1);
  assert.doesNotMatch(parseQueueConsumerBlocks(text)[0], /max_batch_size/);
  assert.throws(() => checkQueueConsumerBudget(configs, 1, "/fixture"), /batch size/);
  assert.throws(() => parseQueueConsumerBlocks('[["queues".consumers]]\nqueue = "q"'), /Unsupported Wrangler table syntax/);
  assert.throws(() => parseQueueConsumerBlocks("[queues.consumers]"), /array table/);
});

test("consumer budget rejects duplicate, unsafe or malformed required values", () => {
  const check = (text) => checkQueueConsumerBudget([{filePath: "/fixture/wrangler.toml", text}], 1, "/fixture");
  assert.equal(check(boundedConsumer), 1);
  for (const size of ["0", "11", "01", "9007199254740992", "-1", '"10"']) {
    assert.throws(() => check(boundedConsumer.replace("max_batch_size = 10", "max_batch_size = " + size)), /batch size|Unsupported Wrangler value syntax/);
  }
  for (const [field, value] of [
    ["max_retries", "4"], ["max_concurrency", "2"],
    ["max_batch_size", "10"], ["dead_letter_queue", '"q-dlq"'],
  ]) {
    assert.throws(() => check(boundedConsumer + "\n" + field + " = " + value), /Duplicate Wrangler key/);
  }
});


test("Cron audit counts only triggers and handles multiline arrays and comments", () => {
  const text = [
    "[vars]", 'crons = ["not-a-trigger"]', "[ triggers ] # real triggers",
    "crons = [", '  "0 * * * *", # first', "  '7,52 * * * *',", "]",
    "[assets]", 'directory = "./dist"',
  ].join("\n");
  assert.deepEqual(parseCronExpressions(text), ["0 * * * *", "7,52 * * * *"]);
  assert.deepEqual(parseCronExpressions("[triggers]\ncrons = []"), []);
  assert.deepEqual(parseCronExpressions('[vars]\ncrons = "not-a-trigger"'), []);
  assert.deepEqual(parseQueueConsumerBlocks(text), []);
});

test("unsupported syntax cannot silently hide Cron, Queue or CPU overrides", () => {
  const cases = [
    'triggers.crons = ["* * * * *"]',
    'triggers = { crons = ["* * * * *"] }',
    '[triggers]\n"crons" = ["* * * * *"]',
    '[env.preview.triggers]\ncrons = ["* * * * *"]',
    '[[env.preview.queues.consumers]]\nqueue = "q"',
    'queues.consumers = [{ queue = "q" }]',
    '["triggers"]\ncrons = ["* * * * *"]',
    '[ env.preview.limits ]\ncpu_ms = 100',
    '[ limits ] # override\ncpu_ms = 100',
    'limits.cpu_ms = 100',
    'limits = { cpu_ms = 100 }',
    '[vars]\ntext = """\n[triggers]\ncrons = []\n"""',
  ];
  for (const config of cases) {
    assert.throws(() => parseCronExpressions(config), /budget audit/);
    assert.throws(() => parseQueueConsumerBlocks(config), /budget audit/);
  }
});

test("malformed Cron arrays and duplicate declarations fail closed", () => {
  for (const value of [
    '["one" "two"]', '["one",, "two"]', '["one", 2]', '["one"',
    '"one"', '[""]', '["   "]', '["\\u0030 * * * *"]',
  ]) assert.throws(() => parseCronExpressions("[triggers]\ncrons = " + value), /budget audit/);
  assert.throws(() => parseCronExpressions('[triggers]\ncrons = []\ncrons = []'), /Duplicate Wrangler key/);
  assert.throws(() => parseCronExpressions('[triggers]\ncrons = []\n[triggers]\ncrons = []'), /Duplicate Wrangler table/);
  assert.throws(() => parseCronExpressions('[triggers]\nother = "x"'), /Unsupported Cron declaration/);
  assert.throws(() => parseCronExpressions('[[triggers]]\ncrons = []'), /table shape/);
});

const topologyNames = {
  notificationWake: "notification-wake", notificationDlq: "notification-dlq",
  staticRebuildWake: "static-wake", staticRebuildDlq: "static-dlq",
  youtubeSyncWake: "youtube-wake", youtubeSyncDlq: "youtube-dlq",
};
const topologyBindings = {
  notificationWake: "NOTIFICATION_WAKE_QUEUE", staticRebuildWake: "STATIC_REBUILD_WAKE_QUEUE",
  youtubeSyncWake: "YOUTUBE_SYNC_WAKE_QUEUE",
};
const topologyKeys = Object.keys(topologyBindings);
const producer = (key) => ['[[queues.producers]]', 'binding = "' + topologyBindings[key] + '"', 'queue = "' + topologyNames[key] + '"'].join("\n");
const consumer = (key) => boundedConsumer.replace('queue = "q"', 'queue = "' + topologyNames[key] + '"').replace('dead_letter_queue = "q-dlq"', 'dead_letter_queue = "' + topologyNames[key.replace(/Wake$/, "Dlq")] + '"');
const topologyFixture = () => [
  { filePath: "root.toml", text: topologyKeys.map(producer).join("\n") },
  ...topologyKeys.map((key) => ({ filePath: key + ".toml", text: producer(key) + "\n" + consumer(key) })),
];
const verifyTopology = (configs) => checkQueueTopology(configs, topologyNames, topologyBindings);

test("Queue topology accepts canonical wake/DLQ pairs and multiple producer Workers", () => {
  const configs = topologyFixture();
  assert.deepEqual(verifyTopology(configs), { producers: 6, consumers: 3, queues: 6 });
  assert.equal(checkQueueConsumerBudget(configs, 1, "."), 3);
  configs[0].text += '\n[vars]\nqueue = "unrelated"';
  assert.deepEqual(verifyTopology(configs), { producers: 6, consumers: 3, queues: 6 });
});

test("Queue topology rejects undeclared targets, swapped pairs and invalid names", () => {
  const cases = [
    [0, 'queue = "notification-wake"', 'queue = "unknown-wake"', /producer binding\/target mismatch/],
    [0, 'queue = "notification-wake"', 'queue = "static-wake"', /producer binding\/target mismatch/],
    [0, 'queue = "notification-wake"', 'queue = "notification-dlq"', /producer binding\/target mismatch/],
    [0, 'binding = "NOTIFICATION_WAKE_QUEUE"', 'binding = "UNKNOWN_QUEUE"', /producer binding\/target mismatch/],
    [1, 'dead_letter_queue = "notification-dlq"', 'dead_letter_queue = "notification-wake"', /consumer wake\/DLQ mismatch/],
    [1, 'dead_letter_queue = "notification-dlq"', 'dead_letter_queue = "static-dlq"', /consumer wake\/DLQ mismatch/],
    [1, 'dead_letter_queue = "notification-dlq"', 'dead_letter_queue = "unknown-dlq"', /consumer wake\/DLQ mismatch/],
    [1, 'dead_letter_queue = "notification-dlq"', 'dead_letter_queue = " "', /unsupported Queue dead_letter_queue/],
    [1, 'dead_letter_queue = "notification-dlq"', '', /unsupported Queue dead_letter_queue/],
  ];
  for (const [index, before, after, error] of cases) {
    const configs = topologyFixture();
    assert.ok(configs[index].text.includes(before));
    configs[index].text = configs[index].text.replace(before, after);
    assert.throws(() => verifyTopology(configs), error);
  }
});

test("Queue topology rejects duplicate consumers, bindings and missing routes", () => {
  const duplicateConsumer = topologyFixture();
  duplicateConsumer.push({filePath: "duplicate.toml", text: consumer("notificationWake")});
  assert.throws(() => verifyTopology(duplicateConsumer), /Duplicate Queue consumer/);
  const duplicateProducer = topologyFixture();
  duplicateProducer[0].text += "\n" + producer("notificationWake");
  assert.throws(() => verifyTopology(duplicateProducer), /Duplicate Queue producer binding/);
  const missingConsumer = topologyFixture();
  missingConsumer[1].text = producer("notificationWake");
  assert.throws(() => verifyTopology(missingConsumer), /Missing canonical Queue consumer/);
  const missingProducer = topologyFixture();
  missingProducer[0].text = topologyKeys.filter((key) => key !== "notificationWake").map(producer).join("\n");
  missingProducer[1].text = consumer("notificationWake");
  assert.throws(() => verifyTopology(missingProducer), /Missing canonical Queue producer/);
  assert.throws(() => checkQueueTopology(topologyFixture(), {...topologyNames, notificationDlq: topologyNames.staticRebuildDlq}, topologyBindings), /Canonical Queue names must be distinct/);
});
