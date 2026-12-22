/**
 * Build-time snapshot access from the environment (MIG-0501 about-stats, MIG-0505 listings).
 * FLAMENODE_SNAPSHOT_DIR (holds `snapshot/...json`), FLAMENODE_SNAPSHOT_MANIFEST_FILE, FLAMENODE_SNAPSHOT_GENERATION.
 * null = no snapshot configured. An incomplete or unreadable configuration throws.
 */
import fs from "node:fs";
import path from "node:path";
import { MAX_OBJECT_BYTES, parseUniqueSnapshotJson, type SnapshotLoadOptions, type SnapshotSource } from "./publicDataLoader.ts";

// Local build admission limit, not a Cloudflare quota. A manifest indexes
// many objects, so it has a separate budget from an individual envelope.
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

export type SnapshotAccess = Readonly<{ source: SnapshotSource; options: SnapshotLoadOptions }>;

type SnapshotRootIdentity = Readonly<{ realRoot: string; dev: number; ino: number }>;

/** A snapshot key must resolve to a file inside the configured root, not an ancestor or sibling. */
function isInsideSnapshotRoot(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return Boolean(relative) && relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveSnapshotRoot(root: string): SnapshotRootIdentity {
  let realRoot: string;
  let stat: fs.Stats;
  try {
    realRoot = fs.realpathSync(root);
    stat = fs.statSync(realRoot);
  } catch {
    throw new Error("Snapshot root is unreadable");
  }
  if (!stat.isDirectory()) throw new Error("Snapshot root is not a directory");
  return { realRoot, dev: stat.dev, ino: stat.ino };
}

function assertSnapshotRootUnchanged(root: string, expected: SnapshotRootIdentity): void {
  const current = resolveSnapshotRoot(root);
  if (current.realRoot !== expected.realRoot ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino) {
    throw new Error("Snapshot root changed during build");
  }
}

// Read no more than the selected byte limit plus one actual byte. That
// extra byte is an oversize receipt, not a truncated admissible snapshot.
// A stat size is only an allocation hint: the file may grow or shrink.
function readBoundedSnapshotFile(file: string, maxBytes = MAX_OBJECT_BYTES, noFollow = false): Uint8Array | null {
  // A checked regular file can become a FIFO or symlink before open; do not wait for
  // a writer or follow a swapped leaf symlink before fstat can reject the changed file type.
  const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  let fd: number;
  try {
    fd = fs.openSync(file, flags);
  } catch (error) {
    if (noFollow && (error as NodeJS.ErrnoException)?.code === "ELOOP") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const limit = maxBytes + 1;
    let bytes = new Uint8Array(Math.min(limit, Math.max(1, stat.size + 1)));
    let used = 0;
    while (used < limit) {
      if (used === bytes.byteLength) {
        const larger = new Uint8Array(Math.min(limit, bytes.byteLength * 2));
        larger.set(bytes);
        bytes = larger;
      }
      const count = fs.readSync(fd, bytes, used, bytes.byteLength - used, used);
      if (count === 0) break;
      used += count;
    }
    return bytes.subarray(0, used);
  } finally {
    fs.closeSync(fd);
  }
}

// Reject a known oversized or non-regular manifest before opening it. The
// bounded descriptor read still checks actual bytes in case its size changes.
function readSnapshotManifest(file: string): SnapshotLoadOptions["manifest"] {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error("Snapshot manifest is not a regular file");
  if (stat.size > MAX_MANIFEST_BYTES) throw new Error("Snapshot manifest exceeds build size limit");
  const bytes = readBoundedSnapshotFile(file, MAX_MANIFEST_BYTES);
  if (!bytes) throw new Error("Snapshot manifest is not a regular file");
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new Error("Snapshot manifest exceeds build size limit");
  try {
    // Preserve rejection of a leading BOM, and reject malformed UTF-8 rather
    // than silently replacing bytes in the public allow/deny inventory.
    return parseUniqueSnapshotJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as SnapshotLoadOptions["manifest"];
  } catch {
    throw new Error("Snapshot manifest is not valid JSON/UTF-8");
  }
}

export function snapshotAccessFromEnv(env: Record<string, string | undefined> = process.env): SnapshotAccess | null {
  const dir = env.FLAMENODE_SNAPSHOT_DIR?.trim();
  const manifestFile = env.FLAMENODE_SNAPSHOT_MANIFEST_FILE?.trim();
  const generation = env.FLAMENODE_SNAPSHOT_GENERATION?.trim();
  if (!dir && !manifestFile && !generation) return null;
  if (!dir || !manifestFile || !generation) {
    throw new Error("Snapshot env incomplete: set FLAMENODE_SNAPSHOT_DIR, _MANIFEST_FILE and _GENERATION together");
  }
  const root = path.resolve(dir);
  const manifest = readSnapshotManifest(manifestFile);
  const pinnedRoot = resolveSnapshotRoot(root);
  return {
    source: {
      async read(key) {
        // Snapshot keys are validated by the normal build loader, but
        // this filesystem adapter must not allow a malformed key or symlink to escape the root.
        if (!key || path.isAbsolute(key) || key.includes("\\") || key.includes("\0")) return null;
        const file = path.resolve(root, key);
        if (!isInsideSnapshotRoot(root, file)) return null;

        // Verify the configured root has not moved, been replaced, or vanished
        // before resolving the target; realpathSync maps ENOENT to null while propagating ELOOP/EACCES.
        assertSnapshotRootUnchanged(root, pinnedRoot);
        let actualFile: string;
        try {
          actualFile = fs.realpathSync(file);
        } catch (error) {
          assertSnapshotRootUnchanged(root, pinnedRoot);
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
          throw error;
        }
        assertSnapshotRootUnchanged(root, pinnedRoot);
        if (!isInsideSnapshotRoot(pinnedRoot.realRoot, actualFile) || !fs.statSync(actualFile).isFile()) {
          return null;
        }
        const bytes = readBoundedSnapshotFile(actualFile, MAX_OBJECT_BYTES, true);
        assertSnapshotRootUnchanged(root, pinnedRoot);
        return bytes;
      },
    },
    options: { manifest, generation },
  };
}
