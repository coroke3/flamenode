import { z } from "zod";
import { normalizeXId, isCanonicalXId } from "../xid/format.ts";
import { MAX_COLLABORATOR_PERMISSION_BATCH } from "./atomicLimits.ts";

/** Shared CURRENT/Hono collaborator permission request validation. */
const optionalXIdSchema = z
  .string()
  .trim()
  .max(32)
  .optional()
  .refine(
    (value) => {
      if (!value) return true;
      const normalized = normalizeXId(value);
      return Boolean(normalized) && isCanonicalXId(normalized);
    },
    {
      message: "X ID は英数字とアンダースコア20文字以内で入力してください。",
    },
  )
  .transform((value) => normalizeXId(value ?? ""));

const permissionXIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .transform((value) => normalizeXId(value))
  .refine((value) => isCanonicalXId(value), {
    message: "X ID は英数字とアンダースコア20文字以内で入力してください。",
  });

export const upsertSchema = z.object({
  video_id: z.string().trim().min(1).max(64),
  x_user_id: optionalXIdSchema,
  user_id: z.string().trim().max(128).optional().nullable(),
  display_name: z.string().trim().min(1).max(80),
  can_edit: z
    .union([z.boolean(), z.literal("1"), z.literal("0"), z.literal("true"), z.literal("false")])
    .optional()
    .transform((value) => value === true || value === "1" || value === "true" || value === undefined),
  notify: z
    .union([z.boolean(), z.literal("1"), z.literal("0"), z.literal("true"), z.literal("false")])
    .optional()
    .transform((value) => value === true || value === "1" || value === "true"),
});

const permissionIntentSchema = z.object({
  x_user_id: permissionXIdSchema,
  display_name: z.string().trim().min(1).max(80),
  intent: z.union([z.literal("on"), z.literal("off")]),
});

export const permissionBatchSchema = z.object({
  video_id: z.string().trim().min(1).max(64),
  edit_privilege_mode: z.enum(["normal", "admin", "event"]).optional(),
  notify: z.boolean().optional().default(true),
  intents: z
    .array(permissionIntentSchema)
    .min(1)
    .max(MAX_COLLABORATOR_PERMISSION_BATCH),
});

export type CollaboratorPermissionIntent = {
  x_user_id: string;
  display_name: string;
  intent: "on" | "off";
};

/**
 * Post-alias-resolution intent selection shared by CURRENT and Hono.
 * Any aliases that resolve to the same canonical X ID must be rejected,
 * rather than silently selecting the first authorization mutation.
 */
export function prepareCollaboratorPermissionIntents(
  canonicalIntents: readonly CollaboratorPermissionIntent[],
):
  | { ok: true; intents: Map<string, { displayName: string; intent: "on" | "off" }> }
  | { ok: false; message: string } {
  // Future Hono callers must not bypass the Zod array cap after alias resolution.
  // Bound the work before creating Maps/normalizing hostile oversized inputs.
  if (canonicalIntents.length > MAX_COLLABORATOR_PERMISSION_BATCH) {
    return { ok: false, message: "権限指定が多すぎます。" };
  }
  const intents = new Map<string, { displayName: string; intent: "on" | "off" }>();
  const duplicateXids = new Set<string>();
  for (const item of canonicalIntents) {
    if (!item || typeof item !== "object" || typeof item.x_user_id !== "string") {
      return { ok: false, message: "有効な X ID を指定してください。" };
    }
    const xid = normalizeXId(item.x_user_id);
    if (!xid || !isCanonicalXId(xid)) {
      return { ok: false, message: "有効な X ID を指定してください。" };
    }
    if (intents.has(xid)) {
      duplicateXids.add(xid);
      continue;
    }
    const displayName = typeof item.display_name === "string" ? item.display_name.trim() : "";
    intents.set(xid, {
      displayName: displayName || `@${xid}`,
      intent: item.intent,
    });
  }
  if (duplicateXids.size > 0) {
    return {
      ok: false,
      message: `同じ X ID の権限指定が重複しています: ${Array.from(duplicateXids)
        .map((xid) => `@${xid}`)
        .join("、")}`,
    };
  }
  return { ok: true, intents };
}

/** CURRENT SA-083 FormData-compatible delete input normalization. */
export function parseVideoCollaboratorDeleteInput(input: {
  video_id?: unknown;
  x_user_id?: unknown;
}):
  | { ok: true; videoId: string; xUserId: string }
  | { ok: false; message: string } {
  if (
    (input.video_id !== null && input.video_id !== undefined && (typeof input.video_id === "object" || typeof input.video_id === "symbol")) ||
    (input.x_user_id !== null && input.x_user_id !== undefined && (typeof input.x_user_id === "object" || typeof input.x_user_id === "symbol"))
  ) {
    return { ok: false, message: "video_id と有効な X ID が必要です。" };
  }
  const videoId = String(input.video_id ?? "").trim();
  const rawXId = String(input.x_user_id ?? "").trim();
  // Match upsert/batch body bounds before X-ID normalization or
  // permission-specific D1 lookups. The outer writeGuard may read D1 first.
  // Preserve the legacy failure message and normal FormData coercion.
  if (videoId.length > 64 || rawXId.length > 32) {
    return { ok: false, message: "video_id と有効な X ID が必要です。" };
  }
  const xUserId = normalizeXId(rawXId);
  if (!videoId || !xUserId || !isCanonicalXId(xUserId)) {
    return { ok: false, message: "video_id と有効な X ID が必要です。" };
  }
  return { ok: true, videoId, xUserId };
}
