import { z } from "zod";

/**
 * MIG-0656 (SA-056..064): JSON boundary for Hono manage slot writes.
 * The eventId/slotId is supplied by the route and must be checked against the
 * authorized event before touching D1. These schemas do NOT grant permission.
 *
 * CURRENT: src/lib/actions/slot-admin.ts and slot-admin-danger.ts (FormData).
 * Unlike FormData's z.coerce.number(), JSON counts are actual numbers; bool,
 * null and numeric strings must not silently become counts.
 * This module only describes requests and consumes receipts.
 */
const slotCount = z.number().int().min(1).max(100);
const slotInterval = z.number().int().min(1).max(1440);
const slotStartIndex = z.number().int().min(0).max(9999);
/** CURRENT receives these scalar text fields as FormData USVStrings.
 * JSON permits isolated UTF-16 surrogates; normalize them before preparing
 * D1 and strict audit so the same valid UTF-8 bytes reach both.
 */
function normalizeSlotFormText(value: string): string {
  return value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
    part => part.length === 2 ? part : "\uFFFD");
}
const slotLabelPrefix = z.string().trim().max(40).transform(normalizeSlotFormText).nullish();

/**
 * CURRENT has one batchSchema for both generation modes, so the fields of the
 * inactive mode are ALSO validated (e.g. time + count:101 must fail).
 * Keep that shared boundary even though the future Hono JSON transport uses
 * actual numbers instead of FormData's numeric strings.
 *
 * Output contains only the chosen mode's fields. Valid inactive fields may be
 * present on input for CURRENT parity but never flow to a write handler.
 * Unknown keys retain CURRENT z.object's stripping behavior.
 */
export const SlotGenerateBodySchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("time"),
    start_at: z.string().nullish(),
    end_at: z.string().nullish(),
    interval_minutes: slotInterval.default(5),
    count: slotCount.optional(),
    label_prefix: slotLabelPrefix,
    start_index: slotStartIndex.optional(),
  }),
  z.object({
    mode: z.literal("count"),
    start_at: z.string().nullish(),
    end_at: z.string().nullish(),
    interval_minutes: slotInterval.optional(),
    count: slotCount.default(1),
    label_prefix: slotLabelPrefix,
    start_index: slotStartIndex.default(1),
  }),
]).transform((parsed) => {
  if (parsed.mode === "time") {
    return {
      mode: parsed.mode,
      ...(parsed.start_at !== undefined ? { start_at: parsed.start_at } : {}),
      ...(parsed.end_at !== undefined ? { end_at: parsed.end_at } : {}),
      interval_minutes: parsed.interval_minutes,
    };
  }
  return {
    mode: parsed.mode,
    count: parsed.count,
    start_index: parsed.start_index,
    ...(parsed.label_prefix !== undefined ? { label_prefix: parsed.label_prefix } : {}),
  };
});
export type SlotGenerateBody = z.infer<typeof SlotGenerateBodySchema>;

/**
 * CURRENT parseSlotIds deduplicates trimmed ids *before* enforcing the atomic
 * maximum of 3 rows. Preserve that order for typed JSON array bodies.
 * Unsupported scalar IDs fail rather than being silently stringified.
 */
const SLOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const SlotBatchIdsBodySchema = z.object({
  slot_ids: z.array(z.string().trim().regex(SLOT_ID_PATTERN))
    .min(1)
    .max(100)
    .transform((ids) => Array.from(new Set(ids)))
    .pipe(z.array(z.string()).min(1).max(3)),
});
export type SlotBatchIdsBody = z.infer<typeof SlotBatchIdsBodySchema>;

export const SlotBatchLabelsBodySchema = SlotBatchIdsBodySchema.and(
  z.object({ label: z.string().trim().min(1).max(200).transform(normalizeSlotFormText) }),
);
export type SlotBatchLabelsBody = z.infer<typeof SlotBatchLabelsBodySchema>;

/**
 * SA-059 deletes all available slots; SA-060/061 release/delete one slot;
 * SA-056/057 are dangerous submitted-slot operations. All use eventId/slotId
 * from the URL. Hono accepts an absent or zero-byte body, or a JSON empty
 * object, before reading the mutation target. CURRENT has no confirmation
 * FormData field for SA-056/057.
 */
export const SlotNoBodySchema = z.object({}).strict();

export const SlotAdminWriteBodySchemas = {
  generateSlotsBatch: SlotGenerateBodySchema,
  deleteAvailableSlots: SlotNoBodySchema,
  releaseSlot: SlotNoBodySchema,
  deleteSlot: SlotNoBodySchema,
  batchDeleteAvailableSlots: SlotBatchIdsBodySchema,
  batchReleaseReservedSlots: SlotBatchIdsBodySchema,
  batchUpdateSlotLabels: SlotBatchLabelsBodySchema,
  forceReleaseSubmittedSlot: SlotNoBodySchema,
  releaseSubmittedVideoKeepReservation: SlotNoBodySchema,
} as const;

type SlotBatchRequest = { path: string; body?: Readonly<SlotGenerateBody> };
type SlotBatchResult =
  | { ok: true; created: number; completionVerified: true; pendingPublicReflection: boolean }
  | { ok: false; confirmed: number; completionVerified: false; pendingPublicReflection: boolean };

const generationReceipt = z.object({
  ok: z.literal(true),
  offset: z.number().int().min(0).max(99),
  total: slotCount,
  createdThisChunk: z.number().int().min(1).max(3),
  completionVerified: z.boolean(),
  pendingPublicReflection: z.boolean(),
});
const deletionReceipt = z.object({
  ok: z.literal(true),
  deletedThisChunk: z.number().int().min(0).max(3),
  moreAtSnapshot: z.boolean(),
  completionVerified: z.boolean(),
  pendingPublicReflection: z.boolean(),
});

/**
 * One uninterrupted CURRENT operation. Yield one POST at a time to the
 * authenticated caller. Supply only its direct 200 JSON receipt, or null
 * on failure/unknown outcome. No dispatch, replay or persistent resume here.
 * Drop the iterator on cancellation or a change of user/event.
 */
export function* slotBatchOperation(input:
  | { action: "generateSlotsBatch"; eventId: string; body: unknown }
  | { action: "deleteAvailableSlots"; eventId: string }
): Generator<SlotBatchRequest, SlotBatchResult, unknown> {
  let confirmed = 0;
  let pendingPublicReflection = false;
  const stop = () => ({ ok: false, confirmed, completionVerified: false, pendingPublicReflection } as const);
  const eventId = input.eventId;
  if (typeof eventId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(eventId)) return stop();
  const base = `/api/manage/events/${eventId}/slots`;
  if (input.action === "generateSlotsBatch") {
    const parsed = SlotGenerateBodySchema.safeParse(input.body);
    if (!parsed.success) return stop();
    const body = Object.freeze(parsed.data);
    let total = body.mode === "count" ? body.count : undefined;
    do {
      const receipt = generationReceipt.safeParse(yield {
        path: `${base}/generate-chunk?offset=${confirmed}`, body,
      });
      if (!receipt.success) return stop();
      const chunk = receipt.data;
      total ??= chunk.total;
      if (chunk.offset !== confirmed || chunk.total !== total ||
          chunk.createdThisChunk !== Math.min(3, total - confirmed) ||
          chunk.completionVerified !== (total <= 3)) return stop();
      confirmed += chunk.createdThisChunk;
      pendingPublicReflection ||= chunk.pendingPublicReflection;
    } while (confirmed < total);
  } else if (input.action === "deleteAvailableSlots") {
    for (;;) {
      const receipt = deletionReceipt.safeParse(yield { path: `${base}/delete-available-chunk` });
      if (!receipt.success) return stop();
      const chunk = receipt.data;
      if (chunk.deletedThisChunk === 0) {
        if (!chunk.completionVerified || chunk.moreAtSnapshot || chunk.pendingPublicReflection) return stop();
        break;
      }
      if (chunk.completionVerified || (chunk.moreAtSnapshot && chunk.deletedThisChunk !== 3)) return stop();
      confirmed += chunk.deletedThisChunk;
      pendingPublicReflection ||= chunk.pendingPublicReflection;
    }
  } else {
    return stop();
  }
  // CURRENT reports the deletion total under the historical name "created".
  return { ok: true, created: confirmed, completionVerified: true, pendingPublicReflection };
}
