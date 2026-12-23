import type { CanonicalLegacyPlan, LegacyImportStrategy } from "./normalize.ts";

/**
 * Exact CURRENT RH-002 v4 R2 preview record byte estimator.
 * Contract: src/lib/import/legacy/previewStore.ts#estimateLegacyImportStoredPlanBytes
 * The UTF-8 size counts the complete stored envelope, not just plan JSON.
 * No R2 access, token creation or network operation occurs here.
 */
export const LEGACY_IMPORT_PREVIEW_RECORD_VERSION = 4 as const;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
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
  const { stage, index, counts } = record.progress;
  const current = {
    status, attempt, expiresAt, claimId, claimExpiresAt, completedAt,
    progress: { stage, index, counts },
  };
  const maxNumber = "0".repeat(32);
  const normalClaimId = "0".repeat(32);
  const largest = {
    status: "completed",
    attempt: maxNumber,
    expiresAt: maxNumber,
    claimId: typeof claimId === "string" &&
      utf8Bytes(JSON.stringify(claimId)) > utf8Bytes(JSON.stringify(normalClaimId))
      ? claimId : normalClaimId,
    claimExpiresAt: maxNumber,
    completedAt: maxNumber,
    progress: {
      stage: "custom_questions",
      index: Number.MAX_SAFE_INTEGER,
      counts: Object.fromEntries(Object.entries(counts).map(([key, value]) => [
        key, Number.isSafeInteger(value) && value >= 0 ? Number.MAX_SAFE_INTEGER : value,
      ])),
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
