import { readBoundedR2Json } from "../../src/lib/r2Body.ts";
import { putJsonArtifact } from "./r2Dedup.ts";
import {
  buildMemberSuggestionsV2Artifacts,
  memberSuggestionsV2DirectoryObjectKey,
  memberSuggestionsV2PageObjectKey,
  normalizeMemberSuggestionsV2Manifest,
  MEMBER_SUGGESTIONS_V2_GENERATION_PREFIX,
  MEMBER_SUGGESTIONS_V2_MANIFEST_OBJECT_KEY,
  MEMBER_SUGGESTIONS_V2_MAX_ARTIFACT_BYTES,
} from "../../src/lib/video/memberSuggestionsPostingsV2.ts";
import type { MemberSuggestionItem } from "../../src/lib/video/memberSuggestionsCore.ts";
import { abortGuard } from "../shared/abort.ts";

/**
 * member_suggestions の canonical V1 rebuild と同じ invocation で公開するため、
 * V2 は R2 subrequest を明示的に上限化する。16 bucketではdirectory+page+manifestの
 * 最小構成だけでも最大33 objectになり得るため、40では数百件規模で簡単に
 * V1 fallbackへ戻ってしまう。request側のGET上限は別途8 pageに固定したまま、
 * generatorだけ256 objectまで許可して実運用規模でもV2を成立させる。
 */
const MEMBER_SUGGESTIONS_V2_MAX_PUBLISH_OBJECTS = 256;
const MEMBER_SUGGESTIONS_V2_CLEANUP_LIST_LIMIT = 1000;
const PRIVATE_CACHE_CONTROL = "private, max-age=0, must-revalidate";

type V2DiagnosticResult =
  | "manifest_cleanup_failed"
  | "orphan_cleanup_failed"
  | "previous_generation_cleanup_truncated"
  | "previous_generation_cleanup_failed"
  | "v1_fallback_object_budget"
  | "v1_fallback";

/** Diagnostics must never expose a provider error or change the V1/V2 commit boundary. */
function logV2Diagnostic(
  result: V2DiagnosticResult,
  counts: { object_count?: number; deleted_count?: number; max_objects?: number } = {},
  level: "warn" | "info" = "warn",
): void {
  try {
    const payload = JSON.stringify({ service: "member-suggestions-v2", result, ...counts });
    if (level === "info") console.info(payload);
    else console.warn(payload);
  } catch {
    // A broken logger must not roll back a committed manifest or block V1 fallback.
  }
}


type V2Bucket = Pick<R2Bucket, "get" | "put" | "delete" | "list">;

const throwIfAborted = abortGuard("member suggestions v2 rebuild aborted");

const MEMBER_SUGGESTIONS_V2_UTF8_ENCODER = new TextEncoder();

function assertArtifactFits(key: string, value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized.length * 3 <= MEMBER_SUGGESTIONS_V2_MAX_ARTIFACT_BYTES) {
    return serialized;
  }
  const bytes = MEMBER_SUGGESTIONS_V2_UTF8_ENCODER.encode(serialized).byteLength;
  if (bytes > MEMBER_SUGGESTIONS_V2_MAX_ARTIFACT_BYTES) {
    throw new Error(
      `member_suggestions_v2_artifact_too_large:${key}:${bytes}`,
    );
  }
  return serialized;
}

async function putJson(
  bucket: V2Bucket,
  key: string,
  value: unknown,
  signal?: AbortSignal,
  preSerialized?: string,
): Promise<void> {
  throwIfAborted(signal);
  await putJsonArtifact({ R2: bucket }, key, value, {
    cacheControl: PRIVATE_CACHE_CONTROL,
    schemaVersion: 2,
    deduplicate: false,
    preSerialized,
  });
  throwIfAborted(signal);
}

async function readPreviousGeneration(
  bucket: V2Bucket,
  signal?: AbortSignal,
): Promise<string | null> {
  throwIfAborted(signal);
  try {
    const read = await readBoundedR2Json(
      bucket,
      MEMBER_SUGGESTIONS_V2_MANIFEST_OBJECT_KEY,
      MEMBER_SUGGESTIONS_V2_MAX_ARTIFACT_BYTES,
      signal,
    );
    throwIfAborted(signal);
    if (!read.ok) return null;
    return normalizeMemberSuggestionsV2Manifest(read.value)?.generation ?? null;
  } catch {
    throwIfAborted(signal);
    return null;
  }
}

/**
 * generation object を消す前提になるため、manifest撤去の成否を返す。
 * false時はmanifestがまだgenerationを参照している可能性があるので、
 * callerはimmutable objectを削除してはいけない。
 */
async function deleteManifestBestEffort(bucket: V2Bucket): Promise<boolean> {
  try {
    await bucket.delete(MEMBER_SUGGESTIONS_V2_MANIFEST_OBJECT_KEY);
    return true;
  } catch {
    logV2Diagnostic("manifest_cleanup_failed");
    return false;
  }
}

async function deleteKeysBestEffort(
  bucket: V2Bucket,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  try {
    await bucket.delete([...keys]);
  } catch {
    logV2Diagnostic("orphan_cleanup_failed", { object_count: keys.length });
  }
}

/**
 * manifest commit後に旧generationをbounded cleanupする。
 * 現行writerは1世代256 object以下に制限しているため通常1 list pageで収まるが、
 * 過去の実装/partial objectにも耐えるよう1000件まで削除し、truncatedなら
 * 次回以降に残す。cleanup失敗で新manifestを巻き戻さない。
 */
async function cleanupPreviousGenerationBestEffort(
  bucket: V2Bucket,
  previousGeneration: string | null,
  currentGeneration: string,
): Promise<void> {
  if (!previousGeneration || previousGeneration === currentGeneration) return;
  try {
    const prefix = `${MEMBER_SUGGESTIONS_V2_GENERATION_PREFIX}/${previousGeneration}/`;
    const listed = await bucket.list({
      prefix,
      limit: MEMBER_SUGGESTIONS_V2_CLEANUP_LIST_LIMIT,
    });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length > 0) await bucket.delete(keys);
    if (listed.truncated) {
      logV2Diagnostic("previous_generation_cleanup_truncated", {
        deleted_count: keys.length,
      });
    }
  } catch {
    logV2Diagnostic("previous_generation_cleanup_failed");
  }
}

/**
 * V2 postings は純粋な高速化成果物。V1 正本の成功を V2 障害で失敗扱いにしない。
 * manifest を唯一の commit point とし、generation-specific object を先に書く。
 */
export async function publishMemberSuggestionsV2BestEffort(args: {
  bucket: V2Bucket;
  items: readonly MemberSuggestionItem[];
  generatedAt: number;
  generation: string;
  signal?: AbortSignal;
}): Promise<{ published: boolean; objectCount: number; reason?: string }> {
  const { bucket, items, generatedAt, generation, signal } = args;
  throwIfAborted(signal);

  const previousGeneration = await readPreviousGeneration(bucket, signal);
  throwIfAborted(signal);

  // Posting key と body は content-hash の generation を埋め込むため、
  // live manifest が現在の generation を指す場合は全 object が byte-identic。
  // manifest は唯一の commit point（全 object 書き込み後に PUT）なので、
  // 現在の generation の object が揃っていることを保証できる。
  // search postings / publicIconV2 と同じく再 PUT / cleanup をスキップする。
  if (previousGeneration === generation) {
    return {
      published: true,
      objectCount: 0,
      reason: "generation_same_skip",
    };
  }

  // 古い V2 を読み続けるより canonical V1 へ戻す方が安全。
  await bucket.delete(MEMBER_SUGGESTIONS_V2_MANIFEST_OBJECT_KEY);
  throwIfAborted(signal);

  const writtenKeys: string[] = [];
  try {
    const artifacts = buildMemberSuggestionsV2Artifacts({
      items,
      generatedAt,
      generation,
    });
    const entries = [
      ...artifacts.directories.map(({ bucket: bucketId, directory }) => ({
        key: memberSuggestionsV2DirectoryObjectKey(generation, bucketId),
        value: directory,
      })),
      ...artifacts.pages.map(({ bucket: bucketId, page }) => ({
        key: memberSuggestionsV2PageObjectKey(generation, bucketId, page.page),
        value: page,
      })),
    ];
    const objectCount = entries.length + 1;
    if (objectCount > MEMBER_SUGGESTIONS_V2_MAX_PUBLISH_OBJECTS) {
      logV2Diagnostic("v1_fallback_object_budget", {
        object_count: objectCount,
        max_objects: MEMBER_SUGGESTIONS_V2_MAX_PUBLISH_OBJECTS,
      }, "info");
      return {
        published: false,
        objectCount,
        reason: "object_budget_exceeded",
      };
    }

    const serializedByKey = new Map<string, string>();
    for (const entry of entries) {
      serializedByKey.set(entry.key, assertArtifactFits(entry.key, entry.value));
    }
    const serializedManifest = assertArtifactFits(
      MEMBER_SUGGESTIONS_V2_MANIFEST_OBJECT_KEY,
      artifacts.manifest,
    );

    for (const entry of entries) {
      await putJson(bucket, entry.key, entry.value, signal, serializedByKey.get(entry.key));
      writtenKeys.push(entry.key);
    }
    // 唯一の commit point。これより前の generation-specific object は不可視。
    await putJson(
      bucket,
      MEMBER_SUGGESTIONS_V2_MANIFEST_OBJECT_KEY,
      artifacts.manifest,
      signal,
      serializedManifest,
    );

    await cleanupPreviousGenerationBestEffort(
      bucket,
      previousGeneration,
      generation,
    );
    return { published: true, objectCount };
  } catch (error) {
    // abortがmanifest PUT直後に発生する境界でも、manifestを先に撤去する。
    // ただしmanifest撤去に失敗した場合は、参照先を壊さないためwrittenKeysを残す。
    // immutable orphanを残す方がbroken manifestより安全で、次回rebuildで回収できる。
    const manifestRemoved = await deleteManifestBestEffort(bucket);
    if (manifestRemoved) {
      await deleteKeysBestEffort(bucket, writtenKeys);
    }
    if (signal?.aborted) throw error;

    logV2Diagnostic("v1_fallback");
    return {
      published: false,
      objectCount: 0,
      reason: "publish_failed",
    };
  }
}
