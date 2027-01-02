import type { CanonicalLegacyPlan, LegacyImportStrategy } from "./normalize.ts";

/**
 * Exact CURRENT RH-002 v4 R2 preview record byte estimator.
 * Contract: src/lib/import/legacy/previewStore.ts#estimateLegacyImportStoredPlanBytes
 * The UTF-8 size counts the complete stored envelope, not just plan JSON.
 * No R2 access, token creation or network operation occurs here.
 */
export const LEGACY_IMPORT_PREVIEW_RECORD_VERSION = 4 as const;

function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function legacyImportPreviewLifecycleHeadroom(record: {
  status: string;
  attempt: number;
  expiresAt: number;
  claimId?: string;
  claimExpiresAt?: number;
  completedAt?: number;
  progress: {
    stage: string;
    index: number;
    counts: Record<string, number>;
  };
}): number {
  const { status, attempt, expiresAt, claimId, claimExpiresAt, completedAt } = record;
  const rawProgress = record.progress && typeof record.progress === "object" ? record.progress : { stage: "", index: 0, counts: {} };
  const stage = rawProgress.stage;
  const index = rawProgress.index;
  const counts = rawProgress.counts && typeof rawProgress.counts === "object" ? rawProgress.counts : {};
  const current = {
    status, attempt, expiresAt, claimId, claimExpiresAt, completedAt,
    progress: { stage, index, counts },
  };
  const maxNumber = "0".repeat(32);
  const normalClaimId = "0".repeat(32);
  const maxString = (value: unknown, floor: string): string => {
    if (typeof value !== "string") return floor;
    return utf8Bytes(JSON.stringify(value)) > utf8Bytes(JSON.stringify(floor)) ? value : floor;
  };
  const maxSafeIntBytes = utf8Bytes(JSON.stringify(Number.MAX_SAFE_INTEGER));
  const largest = {
    status: maxString(status, "completed"),
    attempt: maxNumber,
    expiresAt: maxNumber,
    claimId: typeof claimId === "string" ? maxString(claimId, normalClaimId) : normalClaimId,
    claimExpiresAt: maxNumber,
    completedAt: maxNumber,
    progress: {
      stage: maxString(stage, "custom_questions"),
      index: Number.MAX_SAFE_INTEGER,
      counts: Object.fromEntries(Object.entries(counts).map(([key, value]) => {
        const serialized = value === undefined ? undefined : JSON.stringify(value);
        const curBytes = typeof serialized === "string" ? utf8Bytes(serialized) : 0;
        return [key, curBytes < maxSafeIntBytes ? Number.MAX_SAFE_INTEGER : value];
      })),
    },
  };
  return Math.max(0, utf8Bytes(JSON.stringify(largest)) - utf8Bytes(JSON.stringify(current)));
}

export function estimateLegacyImportStoredPlanBytes(input: {
  authUserId: string;
  strategy: LegacyImportStrategy;
  plan: CanonicalLegacyPlan;
}): number {
  const record = {
    version: LEGACY_IMPORT_PREVIEW_RECORD_VERSION,
    previewToken: "0".repeat(32),
    authUserId: input.authUserId,
    strategy: input.strategy,
    planHash: "0".repeat(64),
    plan: input.plan,
    createdAt: 0,
    expiresAt: 0,
    status: "ready",
    attempt: 0,
    progress: {
      stage: "system_user",
      index: 0,
      counts: {
        createdEvents: 0,
        replacedEvents: 0,
        skippedEvents: 0,
        createdVideos: 0,
        replacedVideos: 0,
        skippedVideos: 0,
        createdXUsers: 0,
        createdAuthUsers: 0,
        createdSoftwares: 0,
        createdCustomQuestions: 0,
        reusedCustomQuestions: 0,
      },
      skipExistingEventIds: [],
      skipExistingVideoIds: [],
    },
  };
  return utf8Bytes(JSON.stringify(record)) + legacyImportPreviewLifecycleHeadroom(record);
}
