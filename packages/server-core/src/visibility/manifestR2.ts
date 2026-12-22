import { cancelR2BodyBestEffort } from "../r2Body.ts";
import {
  emptyPublicVisibilityBlockedEntitiesManifest,
  normalizePublicVisibilityBlockedEntitiesManifest,
  PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY,
  PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES,
  type PublicVisibilityBlockedEntitiesManifest,
} from "./manifestCore.ts";

/** Web と Worker が共有する blocked-entities manifest の R2 読み書き。 */

export const MANIFEST_PUT_MAX_RETRIES = 3;
const NON_RETRYABLE_MANIFEST_ERRORS = new Set([
  "public_visibility_manifest_malformed",
  "public_visibility_manifest_too_large",
  "public_visibility_manifest_precondition_failed",
  "public_visibility_fence_token_mismatch",
]);

/** Structural subset of R2PutOptions so the core does not depend on workers-types globals. */
export type VisibilityManifestPutOptions = {
  httpMetadata?: { cacheControl?: string };
  onlyIf?: { etagMatches?: string } | Headers;
};

export type VisibilityManifestBucket = {
  get(key: string): Promise<{
    text(): Promise<string>;
    etag?: string;
    size?: number;
    body?: unknown;
  } | null>;
  put(key: string, value: string, options?: VisibilityManifestPutOptions): Promise<unknown>;
};

const NON_ASCII_RE = /[^\x00-\x7f]/;

/** Exact UTF-8 cap without allocating an encoded body. */
export function utf8TextFitsLimit(text: string, max: number): boolean {
  let bytes = text.length;
  if (bytes > max) return false;
  if (bytes * 3 <= max) return true;
  const firstNonAscii = text.search(NON_ASCII_RE);
  if (firstNonAscii < 0) return true;
  for (let i = firstNonAscii; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) {
      bytes += 1;
    } else {
      bytes += 2;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      }
    }
    if (bytes > max) return false;
  }
  return true;
}

/** 未作成なら空 manifest（etag null）を返す。壊れた・大きすぎる object は throw。 */
const NON_RETRYABLE_MANIFEST_ERROR_CODES = new Set([
  "public_visibility_manifest_too_large",
  "public_visibility_manifest_malformed",
  "public_visibility_manifest_precondition_failed",
]);

function isNonRetryableManifestError(error: unknown): boolean {
  return error instanceof Error && NON_RETRYABLE_MANIFEST_ERROR_CODES.has(error.message);
}

export async function readVisibilityManifestObject(
  bucket: Pick<VisibilityManifestBucket, "get">,
): Promise<{
  manifest: PublicVisibilityBlockedEntitiesManifest;
  etag: string | null;
}> {
  const object = await bucket.get(PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY);
  // Only native R2's explicit not-found sentinel may mean an empty
  // manifest. A missing/malformed adapter acknowledgement is not absence.
  if (object === null) {
    return {
      manifest: emptyPublicVisibilityBlockedEntitiesManifest(
        Math.floor(Date.now() / 1000),
      ),
      etag: null,
    };
  }
  if (typeof object !== "object" || Array.isArray(object)) {
    throw new Error("public_visibility_manifest_malformed");
  }
  // R2 exposes the exact object size before the body is read. Reject oversized
  // manifests before text() can allocate a large string in the Worker.
  // Capture native metadata once. A nonconforming accessor must not pass
  // the type check with one value and the byte cap with another.
  const size = object.size;
  const hasKnownSize = typeof size === "number";
  if (
    typeof size === "number" &&
    (!Number.isSafeInteger(size) ||
      size < 0 ||
      size > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)
  ) {
    // Cleanup must not mask the bounded, fixed-code refusal, even if
    // a malformed provider exposes a throwing body/cancel accessor.
    try { await cancelR2BodyBestEffort(object); } catch { /* best effort */ }
    throw new Error("public_visibility_manifest_too_large");
  }
  let text: unknown;
  try {
    text = await object.text();
  } catch (error) {
    try { await cancelR2BodyBestEffort(object); } catch { /* best effort */ }
    throw error;
  }
  // JSON.parse and TextEncoder can coerce objects into strings. The R2
  // text() receipt must actually be a string; do not invoke coercion hooks.
  if (typeof text !== "string") {
    try { await cancelR2BodyBestEffort(object); } catch { /* best effort */ }
    throw new Error("public_visibility_manifest_malformed");
  }
  // Real R2 reads already supplied an exact byte size above. Avoid a second
  // full TextEncoder pass on every public request; retain the body check for
  // tests/custom bucket doubles that omit size.
  if (!hasKnownSize && !utf8TextFitsLimit(text, PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)) {
    try { await cancelR2BodyBestEffort(object); } catch { /* best effort */ }
    throw new Error("public_visibility_manifest_too_large");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("public_visibility_manifest_malformed");
  }
  const parsed = normalizePublicVisibilityBlockedEntitiesManifest(raw);
  if (!parsed) {
    throw new Error("public_visibility_manifest_malformed");
  }
  return { manifest: parsed, etag: object.etag ?? null };
}

function entityKey(
  entry: PublicVisibilityBlockedEntitiesManifest["entities"][number],
): string {
  return `${entry.entity_type}:${entry.entity_type === "x_user" ? entry.entity_id.toLowerCase() : entry.entity_id}`;
}

/** 競合相手が先に作った manifest へ、candidate にだけある entity を足す。 */
function mergeCandidateAdditions(
  latest: PublicVisibilityBlockedEntitiesManifest,
  candidate: PublicVisibilityBlockedEntitiesManifest,
): PublicVisibilityBlockedEntitiesManifest {
  // Keep every already-committed row, including legacy duplicate keys with
  // different tokens. Collapsing them would erase another writer's fence and
  // let a later release bypass the conflicting-token guard.
  const entities = [...latest.entities];
  const keys = new Set(latest.entities.map(entityKey));
  for (const entry of candidate.entities) {
    const key = entityKey(entry);
    if (!keys.has(key)) {
      keys.add(key);
      entities.push(entry);
    }
  }
  return {
    ...latest,
    revision: Math.max(latest.revision, candidate.revision) + 1,
    generated_at: Math.max(latest.generated_at, candidate.generated_at),
    entities,
  };
}

/**
 * manifest を CAS 付きで PUT する。
 * - `ifMatchEtag` が文字列: その ETag と一致するときだけ書く。
 * - `null`: 未作成のときだけ書く（If-None-Match: *）。競合相手が先に作っていたら
 *   再読込して candidate の追加分を merge し、その ETag で再試行する。
 * - `undefined`: 無条件に書く。
 * `mutateOnConflict` があれば、CAS 失敗時に最新 manifest へ変更を再適用して再試行する。
 */
export async function putVisibilityManifestWithCas(
  bucket: VisibilityManifestBucket,
  manifest: PublicVisibilityBlockedEntitiesManifest,
  ifMatchEtag: string | null | undefined,
  mutateOnConflict?: (
    latest: PublicVisibilityBlockedEntitiesManifest,
  ) => PublicVisibilityBlockedEntitiesManifest,
): Promise<void> {
  // An invalid CAS token must never be interpreted as an unconditional PUT.
  if (ifMatchEtag !== undefined && ifMatchEtag !== null &&
      (typeof ifMatchEtag !== "string" || ifMatchEtag.trim().length === 0)) {
    throw new Error("public_visibility_manifest_precondition_failed");
  }
  let candidate = manifest;
  let condition = ifMatchEtag;
  let lastError: unknown;
  const NON_RETRYABLE_ERRORS = new Set([
    "public_visibility_manifest_malformed",
    "public_visibility_manifest_too_large",
    "public_visibility_manifest_precondition_failed",
    "public_visibility_fence_token_mismatch",
    "public_visibility_manifest_put_failed",
  ]);
  for (let attempt = 0; attempt < MANIFEST_PUT_MAX_RETRIES; attempt += 1) {
    try {
      // A successful PUT must not make the next read reject our own revision.
      // In particular, a create-conflict merge or mutator can advance the
      // last safe integer to an unsafe one. Never overwrite that manifest.
      const revision = candidate.revision;
      if (!Number.isSafeInteger(revision) || revision < 0) {
        throw new Error("public_visibility_manifest_malformed");
      }
      const body = JSON.stringify(candidate);
      if (!utf8TextFitsLimit(body, PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)) {
        throw new Error("public_visibility_manifest_too_large");
      }
      const putOptions: VisibilityManifestPutOptions = {
        httpMetadata: { cacheControl: "no-store" },
      };
      if (typeof condition === "string") {
        putOptions.onlyIf = { etagMatches: condition };
      } else if (condition === null) {
        // HTTP If-None-Match: * is the R2 create-if-absent condition. A
        // missing manifest must not be written unconditionally, otherwise two
        // first producers can overwrite each other's blocked entity.
        putOptions.onlyIf = new Headers({ "If-None-Match": "*" });
      }
      const result = await bucket.put(
        PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY,
        body,
        putOptions,
      );
      if (result !== null) {
        // Native R2 returns an object on a successful PUT and null on a
        // conditional conflict. Do not treat a boolean, primitive, missing
        // result or array from a malformed adapter as a committed fence.
        // Keep the structural object contract (including existing test
        // doubles); acknowledgement shape alone does not prove durability.
        if (typeof result !== "object" || Array.isArray(result)) {
          throw new Error("public_visibility_manifest_put_failed");
        }
        return;
      }
      // R2 resolves a failed onlyIf precondition with null instead of
      // throwing. Never report a lost CAS as a committed write.
      if (!mutateOnConflict && condition !== null) {
        throw new Error("public_visibility_manifest_precondition_failed");
      }
      const latest = await readVisibilityManifestObject(bucket);
      if (typeof latest.etag !== "string" || latest.etag.trim().length === 0) {
        throw new Error("public_visibility_manifest_precondition_failed");
      }
      // The create-if-absent merge is what makes concurrent first upserts
      // lossless; a caller mutator re-applies its own change instead.
      candidate = mutateOnConflict
        ? mutateOnConflict(latest.manifest)
        : mergeCandidateAdditions(latest.manifest, candidate);
      condition = latest.etag;
    } catch (error) {
      if (error instanceof Error && NON_RETRYABLE_ERRORS.has(error.message)) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("public_visibility_manifest_put_failed");
}
