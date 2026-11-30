/**
 * MIG-0666 U01/U02: build-only, injected-bucket publisher for CURRENT public
 * event API JSON. Never creates credentials, clients or production bindings.
 */
import { createHash } from "node:crypto";
import { isUint8Array } from "node:util/types";
import { EVENT_INDEX_KEY, eventDetailKey, eventReleaseKey } from "../src/lib/publicDataLoader.ts";
import { eventReleaseObjectKey } from "../../../src/lib/publicData/staticEventDetailCore.ts";
import { EVENT_RELEASE_MAX_VIDEOS, EVENT_RELEASE_MAX_MEMBERS_PER_VIDEO } from "../../../src/lib/publicData/staticEventReleaseCore.ts";
import { MAX_SNAPSHOT_BYTES, type ProduceResult, type ProducedSnapshot } from "./produceSnapshots.ts";

const RELEASE_SOURCE_PATTERN = /^snapshot\/event-release\/([A-Za-z0-9_-]{1,128})\.json$/;
const EVENT_DETAIL_SOURCE_PATTERN = /^snapshot\/event-detail\/([A-Za-z0-9_-]{1,128})\.json$/;
const MAX_API_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_API_RELEASE_OBJECTS = 5000;
// CURRENT rebuildEventsIndex selects the latest 200 non-point public events.
const MAX_EVENT_INDEX_ROWS = 200;
// CURRENT rebuildEventGroupSections caps groups and members independently.
const MAX_EVENT_GROUP_ROWS = 50;
const MAX_EVENT_GROUP_MEMBERS = 20;
// Same path-safe legacy ID set as the build producer (leading _/- valid).
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_READBACK_RETRIES = 3;

export interface ApiArtifactBucket {
  get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size?: number } | null>;
  put(key: string, body: string): Promise<unknown>;
}

export interface ApiArtifactToPublish {
  key: string;
  body: string;
  sha256: string;
}

export interface ApiArtifactPublishReport {
  artifacts: number;
  puts: number;
  skipped: number;
  retries: number;
  verified: number;
  bytes: number;
}

function hasNonblankText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function digest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

/**
 * Extract only manifest-authorized build artifacts. Snapshots are envelopes
 * for Astro SSG, while the CURRENT API R2 objects have bare JSON payloads.
 * Publishing an envelope instead would silently break the Hono readers.
 */
export function selectApiArtifacts(result: Pick<ProduceResult, "snapshots" | "manifest" | "publicEventIds">): ApiArtifactToPublish[] {
  const allowed = new Set(result.manifest.allowedKeys);
  const blocked = new Set(result.manifest.blockedKeys);
  if (allowed.size !== result.manifest.allowedKeys.length ||
      result.manifest.schemaVersion !== 1) {
    throw new Error("api artifact publish: invalid or duplicate manifest entries");
  }
  // The index is filtered to 200 rows, while valid public events can be
  // off-index. The manifest is derived from successful snapshot adds, so it
  // cannot itself prove that every public event produced its release.
  const expectedIds = result.publicEventIds;
  if (!Array.isArray(expectedIds) || expectedIds.length > MAX_API_RELEASE_OBJECTS ||
      expectedIds.some((id) => typeof id !== "string" || !EVENT_ID_PATTERN.test(id)) ||
      new Set(expectedIds).size !== expectedIds.length) {
    throw new Error("api artifact publish: invalid public event inventory");
  }
  const expectedPublicIds = new Set(expectedIds);
  const sources = new Map<string, ProducedSnapshot>();
  for (const snapshot of result.snapshots) {
    if (sources.has(snapshot.key)) throw new Error("api artifact publish: duplicate snapshot key");
    sources.set(snapshot.key, snapshot);
  }
  const detailIds = new Set<string>();
  const releaseIds = new Set<string>();
  for (const key of allowed) {
    const detail = EVENT_DETAIL_SOURCE_PATTERN.exec(key);
    if (detail) detailIds.add(detail[1]!);
    const release = RELEASE_SOURCE_PATTERN.exec(key);
    if (release) releaseIds.add(release[1]!);
  }
  if (releaseIds.size !== expectedPublicIds.size ||
      detailIds.size !== expectedPublicIds.size ||
      [...expectedPublicIds].some((id) => !releaseIds.has(id) || !detailIds.has(id) ||
        !allowed.has(eventDetailKey(id)) || !allowed.has(eventReleaseKey(id)))) {
    throw new Error("api artifact publish: incomplete event release coverage");
  }
  // A failed release PUT/readback must never promote an index pointing at it.
  // This is index-last ordering, not an atomic cross-key transaction: existing
  // readers can still see a changed release before index promotion.
  // Detail snapshots are not PUT by this publisher, but an allowed manifest
  // key alone cannot prove the expected public detail body exists or is valid.
  // Validate all detail envelopes before any remote GET/PUT, including events
  // omitted from CURRENT's period-filtered, 200-row index.
  const detailKeys = [...expectedPublicIds].sort().map(eventDetailKey);
  const sourceKeys = [...[...releaseIds].sort().map(eventReleaseKey), EVENT_INDEX_KEY];
  const publishedSourceKeys = new Set(sourceKeys);
  const verifiedBodies = new Map<string, string>();
  for (const sourceKey of [...detailKeys, ...sourceKeys]) {
    if (!allowed.has(sourceKey) || blocked.has(sourceKey)) {
      throw new Error("api artifact publish: event artifact is not allowed by build manifest");
    }
    const snapshot = sources.get(sourceKey);
    if (!snapshot) throw new Error("api artifact publish: manifest-listed snapshot missing");
    if (typeof snapshot.json !== "string") {
      throw new Error("api artifact publish: invalid snapshot envelope");
    }
    if (Buffer.byteLength(snapshot.json, "utf8") > MAX_SNAPSHOT_BYTES) {
      throw new Error("api artifact publish: snapshot envelope exceeds byte budget");
    }
    let envelope: any;
    try { envelope = JSON.parse(snapshot.json); }
    catch { throw new Error("api artifact publish: invalid snapshot envelope"); }
    if (!envelope || envelope.schemaVersion !== 1 ||
        envelope.generation !== result.manifest.generation ||
        envelope.key !== sourceKey || envelope.visibility !== "public") {
      throw new Error("api artifact publish: snapshot identity or visibility mismatch");
    }
    const body = JSON.stringify(envelope.payload);
    if (typeof body !== "string" || !body || Buffer.byteLength(body, "utf8") > MAX_API_ARTIFACT_BYTES ||
        digest(body) !== snapshot.sha256 || digest(body) !== envelope.sha256) {
      throw new Error("api artifact publish: payload digest or byte budget mismatch");
    }
    // The digest binds bytes to the envelope, not their event identity. A
    // validly hashed index or another event's body must not satisfy a detail
    // or release key (notably the legacy events/index.json collision).
    const detail = EVENT_DETAIL_SOURCE_PATTERN.exec(sourceKey);
    const release = RELEASE_SOURCE_PATTERN.exec(sourceKey);
    const expectedId = (detail ?? release)?.[1];
    if (expectedId !== undefined) {
      const payload = envelope.payload;
      const event = payload?.event;
      if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
          !event || typeof event !== "object" || Array.isArray(event) ||
          event.id !== expectedId || event.visibility_status !== "public" ||
          typeof event.title !== "string" || !event.title.trim() ||
          (release && payload.schema_version !== 1)) {
        throw new Error("api artifact publish: event payload identity, visibility or schema mismatch");
      }
      if (release && (!Array.isArray(payload.videos) ||
          payload.videos.length > EVENT_RELEASE_MAX_VIDEOS)) {
        throw new Error("api artifact publish: event release videos are invalid or over budget");
      }
      if (release) {
        const videoIds = new Set<string>();
        for (const video of payload.videos) {
          if (!video || typeof video !== "object" || Array.isArray(video)) {
            throw new Error("api artifact publish: event release member rows are invalid or over budget");
          }
          const row = video as { id?: unknown; title?: unknown; visibility_status?: unknown; status?: unknown; members?: unknown };
          // CURRENT trims IDs, deduplicates videos through a Map, and selects a NOT NULL title.
          // It preserves a blank legacy title verbatim, so require the field/type but do not add a new nonblank-title policy.
          if (typeof row.id !== "string" || !row.id.trim() || row.id !== row.id.trim() ||
              typeof row.title !== "string" || videoIds.has(row.id)) {
            throw new Error("api artifact publish: event release video identity mismatch");
          }
          videoIds.add(row.id);
          const members = row.members;
          if (!Array.isArray(members) || members.length > EVENT_RELEASE_MAX_MEMBERS_PER_VIDEO ||
              members.some((member: unknown) => !member || typeof member !== "object" || Array.isArray(member))) {
            throw new Error("api artifact publish: event release member rows are invalid or over budget");
          }
          // Match the canonical release reader's nested visibility fence without
          // normalizing or rewriting the exact bytes selected for publication.
          if (row.visibility_status !== "public" ||
              (row.status != null && row.status !== "public") ||
              members.some((member: { is_public_member?: unknown }) =>
                member.is_public_member != null && member.is_public_member !== 1 && member.is_public_member !== true)) {
            throw new Error("api artifact publish: event release nested visibility mismatch");
          }
          // The CURRENT producer trims and skips blank member names before emission.
          if (members.some((member: { name?: unknown }) => {
            const name = member.name;
            return !hasNonblankText(name) || name !== name.trim();
          })) {
            throw new Error("api artifact publish: event release member identity mismatch");
          }
        }
      }
    }
    if (publishedSourceKeys.has(sourceKey)) {
      verifiedBodies.set(sourceKey, body);
    }
  }
  const artifacts = sourceKeys.map((sourceKey) => {
    const body = verifiedBodies.get(sourceKey)!;
    const match = RELEASE_SOURCE_PATTERN.exec(sourceKey);
    const key = match ? eventReleaseObjectKey(match[1]!) : "events/index.json";
    return { key, body, sha256: digest(body) };
  });
  // Check index-specific contracts separately: CURRENT filters point/half-
  // bounded events and caps at 200, so the index is only a subset of the
  // authoritative source publicEventIds that we checked above.
  let eventIndex: unknown;
  try { eventIndex = JSON.parse(artifacts[artifacts.length - 1]!.body); }
  catch { throw new Error("api artifact publish: event index JSON is invalid"); }
  const items = eventIndex && typeof eventIndex === "object" &&
    !Array.isArray(eventIndex) ? (eventIndex as { items?: unknown }).items : undefined;
  if (!Array.isArray(items) || items.length > MAX_EVENT_INDEX_ROWS) {
    throw new Error("api artifact publish: event index items are invalid or over budget");
  }
  const indexIds = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("api artifact publish: invalid event index entry");
    }
    const row = item as { id?: unknown; title?: unknown; visibility_status?: unknown };
    // The CURRENT projection includes title and visibility_status. Readers
    // discard entries without either; a verified release alone is insufficient.
    if (typeof row.id !== "string" || !EVENT_ID_PATTERN.test(row.id) ||
        !hasNonblankText(row.title) || row.visibility_status !== "public" ||
        indexIds.has(row.id)) {
      throw new Error("api artifact publish: invalid, duplicate or nonpublic event index entry");
    }
    indexIds.add(row.id);
  }
  // CURRENT index filters point/half-bounded events and caps rows at 200,
  // while the build creates releases for every public event. Extra releases
  // are valid; every index entry must still have a verified release.
  if ([...indexIds].some((id) => !releaseIds.has(id))) {
    throw new Error("api artifact publish: event index / release set mismatch");
  }
  // CURRENT emits public group events separately from the capped global list.
  // A group-only event is valid, but it must have the same verified release
  // coverage as a global item. Groups historically omit visibility_status.
  // Keep historical group identity handling in the reader: a legacy source
  // group with a blank id/slug/name is omitted there, not a whole-build failure.
  const groups = (eventIndex as { group_sections?: unknown }).group_sections;
  if (groups !== undefined) {
    if (!Array.isArray(groups) || groups.length > MAX_EVENT_GROUP_ROWS) {
      throw new Error("api artifact publish: invalid event group sections or over budget");
    }
    for (const group of groups) {
      if (!group || typeof group !== "object" || Array.isArray(group) ||
          (group.visibility_status != null && group.visibility_status !== "public") ||
          !Array.isArray(group.events) || group.events.length > MAX_EVENT_GROUP_MEMBERS) {
        throw new Error("api artifact publish: invalid event group section");
      }
      const groupEventIds = new Set<string>();
      for (const row of group.events) {
        if (!row || typeof row !== "object" || Array.isArray(row) ||
            typeof row.id !== "string" || !EVENT_ID_PATTERN.test(row.id) ||
            !hasNonblankText(row.title) || row.visibility_status !== "public" ||
            !releaseIds.has(row.id) || groupEventIds.has(row.id)) {
          throw new Error("api artifact publish: invalid event group reference");
        }
        groupEventIds.add(row.id);
      }
    }
  }
  return artifacts;
}

async function readExisting(bucket: ApiArtifactBucket, target: ApiArtifactToPublish): Promise<boolean> {
  const object = await bucket.get(target.key);
  if (!object) return false;
  if (object.size !== undefined &&
      (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > MAX_API_ARTIFACT_BYTES)) {
    // Reject before reading, but dispose of the body already returned by the adapter.
    try { void object.body.cancel().catch(() => {}); } catch { /* Preserve the size rejection. */ }
    throw new Error("api artifact publish: remote object exceeds comparison budget");
  }
  // Hash the stored bytes, not decoded UTF-8 text (which can lose a BOM or
  // replace malformed bytes). Stream the comparison to enforce the cap even
  // when the adapter omits or understates its size receipt.
  const reader = object.body.getReader();
  const hash = createHash("sha256");
  let bytes = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      if (!isUint8Array(value)) {
        throw new Error("api artifact publish: invalid remote byte chunk");
      }
      bytes += value.byteLength;
      if (bytes > MAX_API_ARTIFACT_BYTES) {
        throw new Error("api artifact publish: remote object exceeds comparison budget");
      }
      hash.update(value);
    }
  } finally {
    if (!complete) {
      // Cancellation is best effort; a stalled adapter must not delay a terminal rejection.
      try { void reader.cancel().catch(() => {}); } catch { /* Preserve the comparison failure. */ }
    }
    reader.releaseLock();
  }
  if (object.size !== undefined && object.size !== bytes) {
    throw new Error("api artifact publish: remote object size mismatch");
  }
  return hash.digest("hex") === target.sha256;
}

/**
 * Initial PUT + at most three verification-driven retry PUTs. A failed readback
 * does not become a successful build, and an unchanged object is never PUT.
 */
export async function publishApiArtifacts(
  result: Pick<ProduceResult, "snapshots" | "manifest" | "publicEventIds">,
  bucket: ApiArtifactBucket,
): Promise<ApiArtifactPublishReport> {
  const artifacts = selectApiArtifacts(result);
  const report: ApiArtifactPublishReport = {
    artifacts: artifacts.length, puts: 0, skipped: 0, retries: 0,
    verified: 0, bytes: 0,
  };
  for (const target of artifacts) {
    report.bytes += Buffer.byteLength(target.body, "utf8");
    if (await readExisting(bucket, target)) {
      report.skipped += 1;
      report.verified += 1;
      continue;
    }
    let verified = false;
    for (let attempt = 0; attempt <= MAX_READBACK_RETRIES; attempt++) {
      await bucket.put(target.key, target.body);
      report.puts += 1;
      if (attempt > 0) report.retries += 1;
      if (await readExisting(bucket, target)) {
        verified = true;
        report.verified += 1;
        break;
      }
    }
    if (!verified) {
      throw new Error("api artifact publish: readback integrity failed after 3 retries");
    }
  }
  return report;
}
