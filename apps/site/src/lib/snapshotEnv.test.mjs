import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_OBJECT_BYTES } from "./publicDataLoader.ts";
import { MAX_MANIFEST_BYTES, snapshotAccessFromEnv } from "./snapshotEnv.ts";

function fixture(run) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-snapshot-root-"));
  const root = path.join(temp, "public");
  const manifestFile = path.join(temp, "manifest.json");
  fs.mkdirSync(path.join(root, "snapshot", "video"), { recursive: true });
  fs.writeFileSync(path.join(root, "snapshot", "video", "public.json"), '{"ok":true}');
  fs.writeFileSync(path.join(temp, "secret.json"), '{"private":true}');
  fs.writeFileSync(manifestFile, '{"schemaVersion":1,"generation":"generation-1","allowedKeys":[],"blockedKeys":[]}');
  const access = snapshotAccessFromEnv({
    FLAMENODE_SNAPSHOT_DIR: root,
    FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
    FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
  });
  assert.ok(access);
  return Promise.resolve().then(() => run({ temp, root, access })).finally(() => {
    fs.rmSync(temp, { recursive: true, force: true });
  });
}

test("unset snapshot config remains disabled, partially configured builds fail closed", () => {
  assert.equal(snapshotAccessFromEnv({}), null);
  assert.throws(
    () => snapshotAccessFromEnv({ FLAMENODE_SNAPSHOT_DIR: "/tmp/fixture" }),
    /Snapshot env incomplete/,
  );
});

test("snapshot adapter reads ordinary nested keys without changing manifest or bytes", () =>
  fixture(async ({ access }) => {
    assert.deepEqual(access.options.manifest, {
      schemaVersion: 1, generation: "generation-1", allowedKeys: [], blockedKeys: [],
    });
    const bytes = await access.source.read("snapshot/video/public.json");
    assert.equal(new TextDecoder().decode(bytes), '{"ok":true}');
    assert.equal(await access.source.read("snapshot/video/missing.json"), null);
  }));

test("snapshot adapter rejects lexical traversal, sibling prefix and absolute paths", () =>
  fixture(async ({ temp, access }) => {
    for (const key of [
      "../secret.json", "snapshot/../../secret.json", "snapshot/video/../../../secret.json",
      path.join(temp, "secret.json"), "snapshot\\..\\..\\secret.json",
      ".", "", "snapshot/video/../../../../", "snapshot/video/\0private.json",
    ]) {
      assert.equal(await access.source.read(key), null, `must reject: ${JSON.stringify(key)}`);
    }
  }));

test("snapshot adapter rejects symlinked files/directories that point outside root", () =>
  fixture(async ({ temp, root, access }) => {
    fs.symlinkSync(path.join(temp, "secret.json"), path.join(root, "snapshot", "video", "external.json"));
    fs.symlinkSync(temp, path.join(root, "snapshot", "outsider"), "dir");
    assert.equal(await access.source.read("snapshot/video/external.json"), null);
    assert.equal(await access.source.read("snapshot/outsider/secret.json"), null);

    // Symlinks that resolve inside the configured root remain valid snapshots.
    fs.symlinkSync(
      path.join(root, "snapshot", "video", "public.json"),
      path.join(root, "snapshot", "video", "alias.json"),
    );
    const bytes = await access.source.read("snapshot/video/alias.json");
    assert.equal(new TextDecoder().decode(bytes), '{"ok":true}');
  }));

test("snapshot adapter fails closed instead of returning null when physical root moves, swaps or vanishes", () =>
  fixture(async ({ temp, root }) => {
    const manifestFile = path.join(temp, "manifest.json");
    assert.throws(() => snapshotAccessFromEnv({
      FLAMENODE_SNAPSHOT_DIR: path.join(temp, "missing-root"),
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    }), /Snapshot root is unreadable/);
    assert.throws(() => snapshotAccessFromEnv({
      FLAMENODE_SNAPSHOT_DIR: path.join(temp, "secret.json"),
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    }), /Snapshot root is not a directory/);

    const altRoot = path.join(temp, "public-next");
    fs.mkdirSync(path.join(altRoot, "snapshot", "video"), { recursive: true });
    fs.writeFileSync(path.join(altRoot, "snapshot", "video", "public.json"), '{"ok":"moved"}');

    // Case 1: configured root symlink retargeted to a different physical directory.
    const symlinkRoot = path.join(temp, "current-root");
    fs.symlinkSync(root, symlinkRoot, "dir");
    const symlinkAccess = snapshotAccessFromEnv({
      FLAMENODE_SNAPSHOT_DIR: symlinkRoot,
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    });
    assert.ok(symlinkAccess);
    assert.equal(new TextDecoder().decode(await symlinkAccess.source.read("snapshot/video/public.json")), '{"ok":true}');
    fs.rmSync(symlinkRoot);
    fs.symlinkSync(altRoot, symlinkRoot, "dir");
    await assert.rejects(() => symlinkAccess.source.read("snapshot/video/public.json"), /Snapshot root changed during build/);
    await assert.rejects(() => symlinkAccess.source.read("snapshot/video/missing.json"), /Snapshot root changed during build/);

    // Case 2: real directory replaced in-place with a different directory (same path, new inode).
    const directAccess = snapshotAccessFromEnv({
      FLAMENODE_SNAPSHOT_DIR: root,
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    });
    assert.ok(directAccess);
    const displaced = path.join(temp, "public-displaced");
    fs.renameSync(root, displaced);
    try {
      // Case 3: configured root moved away completely must not degrade to optional omission.
      await assert.rejects(() => directAccess.source.read("snapshot/video/public.json"), /Snapshot root is unreadable/);
      await assert.rejects(() => directAccess.source.read("snapshot/video/missing.json"), /Snapshot root is unreadable/);

      fs.renameSync(altRoot, root);
      await assert.rejects(() => directAccess.source.read("snapshot/video/public.json"), /Snapshot root changed during build/);
      await assert.rejects(() => directAccess.source.read("snapshot/video/missing.json"), /Snapshot root changed during build/);
    } finally {
      if (fs.existsSync(root) && !fs.existsSync(altRoot)) fs.renameSync(root, altRoot);
      if (fs.existsSync(displaced) && !fs.existsSync(root)) fs.renameSync(displaced, root);
    }
    assert.equal(new TextDecoder().decode(await directAccess.source.read("snapshot/video/public.json")), '{"ok":true}');
    assert.equal(await directAccess.source.read("snapshot/video/missing.json"), null);
  }));

test("snapshot adapter bounds actual file reads and never admits a truncated oversize object", async t => {
  await fixture(async ({ root, access }) => {
    const key = "snapshot/video/bounded.json";
    const file = path.join(root, key);
    const limit = MAX_OBJECT_BYTES;
    const read = fs.readSync;
    let consumed = 0;
    const spy = t.mock.method(fs, "readSync", (...args) => {
      const count = read(...args);
      consumed += count;
      return count;
    });
    try {
      for (const size of [0, 1, limit - 1, limit, limit + 1, limit + 65536]) {
        fs.writeFileSync(file, Buffer.from([42]));
        fs.truncateSync(file, size);
        consumed = 0;
        const bytes = await access.source.read(key);
        assert.equal(bytes.byteLength, Math.min(size, limit + 1));
        assert.equal(consumed, bytes.byteLength);
        if (size) assert.equal(bytes[0], 42);
        if (size > 1) assert.equal(bytes.at(-1), 0);
      }
    } finally {
      spy.mock.restore();
    }
    // Growth after fstat must not turn an over-limit file into a valid
    // short receipt, and the adapter must not read the entire grown file.
    fs.writeFileSync(file, Buffer.from([42]));
    let grown = false;
    consumed = 0;
    const grow = t.mock.method(fs, "readSync", (...args) => {
      if (!grown) {
        grown = true;
        fs.truncateSync(file, limit + 65536);
      }
      const count = read(...args);
      consumed += count;
      return count;
    });
    try {
      const bytes = await access.source.read(key);
      assert.equal(bytes.byteLength, limit + 1);
      assert.equal(consumed, limit + 1);
      assert.equal(bytes[0], 42);
      assert.equal(bytes.at(-1), 0);
    } finally {
      grow.mock.restore();
    }
  });
});

test("snapshot manifest rejects invalid UTF-8, nonregular input and oversize receipts", async t => {
  await fixture(async ({ temp, root, access }) => {
    const manifestFile = path.join(temp, "manifest.json");
    const env = {
      FLAMENODE_SNAPSHOT_DIR: root,
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    };
    const expected = { ...access.options.manifest, allowedKeys: ["snapshot/video/public.json"] };
    const json = Buffer.from(JSON.stringify(expected));
    const writePadded = size => {
      fs.writeFileSync(manifestFile, json);
      fs.appendFileSync(manifestFile, Buffer.alloc(size - json.length, 0x20));
    };
    // The manifest has a separate limit from one envelope, with an inclusive boundary.
    for (const size of [json.length, MAX_OBJECT_BYTES + 1, MAX_MANIFEST_BYTES]) {
      writePadded(size);
      assert.deepEqual(snapshotAccessFromEnv(env).options.manifest, expected);
    }
    fs.appendFileSync(manifestFile, " ");
    const read = fs.readSync;
    let consumed = 0;
    const spy = t.mock.method(fs, "readSync", (...args) => {
      const count = read(...args);
      consumed += count;
      return count;
    });
    try {
      assert.throws(() => snapshotAccessFromEnv(env), /manifest exceeds build size limit/);
      assert.equal(consumed, 0, "known oversized files are not read");
    } finally { spy.mock.restore(); }
    for (const bad of [
      Buffer.concat([Buffer.from('{"generation":"'), Buffer.from([0xff]), Buffer.from('"}')]),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json]),
      Buffer.from('{"private":"DO-NOT-LOG"'),
      Buffer.alloc(0),
    ]) {
      fs.writeFileSync(manifestFile, bad);
      assert.throws(() => snapshotAccessFromEnv(env), {
        message: "Snapshot manifest is not valid JSON/UTF-8",
      });
    }
    assert.throws(() => snapshotAccessFromEnv({ ...env, FLAMENODE_SNAPSHOT_MANIFEST_FILE: root }),
      /manifest is not a regular file/);
    // Grow a small file after descriptor fstat, before the first read. The
    // size hint cannot authorize a truncated JSON prefix or unbounded read.
    fs.writeFileSync(manifestFile, json);
    consumed = 0;
    let grown = false;
    const grow = t.mock.method(fs, "readSync", (...args) => {
      if (!grown) {
        grown = true;
        fs.truncateSync(manifestFile, MAX_MANIFEST_BYTES + 65536);
      }
      const count = read(...args);
      consumed += count;
      return count;
    });
    try {
      assert.throws(() => snapshotAccessFromEnv(env), /manifest exceeds build size limit/);
      assert.equal(consumed, MAX_MANIFEST_BYTES + 1);
    } finally { grow.mock.restore(); }
    fs.writeFileSync(manifestFile, json);
    assert.deepEqual(snapshotAccessFromEnv(env).options.manifest, expected);
    // The separate configured manifest can still be outside the object root.
    assert.equal(new TextDecoder().decode(await snapshotAccessFromEnv(env).source.read("snapshot/video/public.json")), '{"ok":true}');
  });
});


test("snapshot object and manifest reject a FIFO substituted after the regular-file check", { skip: process.platform !== "linux" }, async t => {
  const { spawnSync } = await import("node:child_process");
  await fixture(async ({ temp, root, access }) => {
    const key = "snapshot/video/public.json";
    const manifestFile = path.join(temp, "manifest.json");
    const env = {
      FLAMENODE_SNAPSHOT_DIR: root,
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    };
    const cases = [
      { file: fs.realpathSync(path.join(root, key)), read: async () => assert.equal(await access.source.read(key), null) },
      { file: manifestFile, read: async () => assert.throws(() => snapshotAccessFromEnv(env), /manifest is not a regular file/) },
    ];
    for (const [i, entry] of cases.entries()) {
      const fifo = path.join(temp, "replacement-" + i);
      const saved = fs.readFileSync(entry.file);
      const made = spawnSync("mkfifo", [fifo], { encoding: "utf8", timeout: 5000 });
      assert.equal(made.status, 0, "create a real local FIFO");
      const open = fs.openSync;
      let swapped = false;
      const spy = t.mock.method(fs, "openSync", (file, flags, ...args) => {
        if (file === entry.file && !swapped) {
          // Avoid hanging the test on a regressed blocking open. Swap only
          // after the actual adapter has performed its regular-file check.
          assert.equal(typeof flags, "number");
          assert.equal(flags & fs.constants.O_NONBLOCK, fs.constants.O_NONBLOCK);
          fs.renameSync(fifo, entry.file);
          swapped = true;
        }
        return open(file, flags, ...args);
      });
      try {
        await entry.read();
        assert.equal(swapped, true);
      } finally {
        spy.mock.restore();
        fs.rmSync(entry.file, { force: true });
        fs.writeFileSync(entry.file, saved);
      }
    }
    assert.equal(new TextDecoder().decode(await access.source.read(key)), '{"ok":true}');
    assert.deepEqual(snapshotAccessFromEnv(env).options.manifest, access.options.manifest);
  });
});


test("snapshot manifest rejects duplicate policy members before any snapshot access", async () => {
  await fixture(async ({ temp, root, access }) => {
    const manifestFile = path.join(temp, "manifest.json");
    const env = {
      FLAMENODE_SNAPSHOT_DIR: root,
      FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
      FLAMENODE_SNAPSHOT_GENERATION: "generation-1",
    };
    const canonical = '{"schemaVersion":1,"generation":"generation-1","allowedKeys":["snapshot/video/public.json"],"blockedKeys":[]}';
    for (const raw of [
      canonical.replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1'),
      canonical.replace('"generation":', '"generation":"stale","generation":'),
      canonical.replace('"allowedKeys":', '"allowedKeys":[],"allowedKeys":'),
      canonical.replace('"blockedKeys":[]', '"blockedKeys":["snapshot/video/public.json"],"blockedKeys":[]'),
      canonical.replace('"blockedKeys":[]', '"blockedKeys":["DO-NOT-LOG"],"blocke\\u0064Keys":[]'),
      canonical.slice(0, -1) + ',"extra":{"x":1,"x":1}}',
    ]) {
      fs.writeFileSync(manifestFile, raw);
      assert.throws(() => snapshotAccessFromEnv(env), { message: "Snapshot manifest is not valid JSON/UTF-8" });
    }
    for (const raw of [canonical, canonical.replace('"blockedKeys"', '"blocke\\u0064Keys"'),
      canonical.slice(0, -1) + ',"extra":[{"x":1},{"x":2}]}']) {
      fs.writeFileSync(manifestFile, raw);
      assert.deepEqual(snapshotAccessFromEnv(env).options.manifest, JSON.parse(raw));
    }
    assert.deepEqual(access.options.manifest.allowedKeys, []);
  });
});

test("snapshot adapter fails closed when physical root swaps or vanishes during bounded file read", async t => {
  await fixture(async ({ temp, root, access }) => {
    const key = "snapshot/video/public.json";
    const actualFile = fs.realpathSync(path.join(root, key));
    const altRoot = path.join(temp, "public-swapped");
    const displaced = path.join(temp, "public-displaced");
    fs.mkdirSync(path.join(altRoot, "snapshot", "video"), { recursive: true });
    fs.writeFileSync(path.join(altRoot, "snapshot", "video", "public.json"), '{"ok":"swapped"}');

    // Case 1: same-path in-place root swap right before openSync (after pre-read root check).
    const open = fs.openSync;
    let swapped = false;
    const openSpy = t.mock.method(fs, "openSync", (file, flags, ...args) => {
      if (file === actualFile && !swapped) {
        fs.renameSync(root, displaced);
        fs.renameSync(altRoot, root);
        swapped = true;
      }
      return open(file, flags, ...args);
    });
    try {
      await assert.rejects(() => access.source.read(key), /Snapshot root changed during build/);
      assert.equal(swapped, true);
    } finally {
      openSpy.mock.restore();
      if (fs.existsSync(root) && !fs.existsSync(altRoot)) fs.renameSync(root, altRoot);
      if (fs.existsSync(displaced) && !fs.existsSync(root)) fs.renameSync(displaced, root);
    }

    // Case 2: physical root moved away during readSync before bytes are returned.
    const read = fs.readSync;
    let moved = false;
    const readSpy = t.mock.method(fs, "readSync", (...args) => {
      const count = read(...args);
      if (!moved) {
        fs.renameSync(root, displaced);
        moved = true;
      }
      return count;
    });
    try {
      await assert.rejects(() => access.source.read(key), /Snapshot root is unreadable/);
      assert.equal(moved, true);
    } finally {
      readSpy.mock.restore();
      if (fs.existsSync(displaced) && !fs.existsSync(root)) fs.renameSync(displaced, root);
    }

    assert.equal(new TextDecoder().decode(await access.source.read(key)), '{"ok":true}');
  });
});

test("MIG-0627: snapshot adapter refuses leaf symlink swap before openSync and propagates ELOOP", async t => {
  await fixture(async ({ temp, root, access }) => {
    const key = "snapshot/video/public.json";
    const actualFile = fs.realpathSync(path.join(root, key));
    const outside = path.join(temp, "outside-secret.json");
    fs.writeFileSync(outside, '{"secret":true}');
    const saved = fs.readFileSync(actualFile);
    const open = fs.openSync;
    let swapped = false;
    const openSpy = t.mock.method(fs, "openSync", (file, flags, ...args) => {
      if (file === actualFile && !swapped) {
        fs.rmSync(actualFile);
        fs.symlinkSync(outside, actualFile);
        swapped = true;
      }
      return open(file, flags, ...args);
    });
    try {
      const result = await access.source.read(key);
      assert.equal(swapped, true);
      assert.equal(result, null);
    } finally {
      openSpy.mock.restore();
      fs.rmSync(actualFile, { force: true });
      fs.writeFileSync(actualFile, saved);
    }

    const loopA = path.join(root, "snapshot", "loop-a");
    const loopB = path.join(root, "snapshot", "loop-b");
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);
    await assert.rejects(() => access.source.read("snapshot/loop-a"), { code: "ELOOP" });
  });
});
