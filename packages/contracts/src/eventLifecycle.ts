import { z } from "zod";

/**
 * MIG-0652 canonical transport contracts for event lifecycle APIs (SA-021..024).
 *
 * Sync notes (packages/contracts has no dependency on @flamenode/domain):
 * - EVENT_LIFECYCLE_ID_PATTERN mirrors @flamenode/domain/event/eventIdInput.ts
 * - Field length/range bounds mirror packages/domain/src/event/form.ts,
 *   packages/domain/src/slots/limits.ts, and
 *   packages/domain/src/event/youtubeDescriptionTemplate.ts
 *
 * These schemas validate HTTP payloads and responses only. Authorization,
 * D1 CAS, R2 visibility fencing, audit, and queue side effects live in apps/api
 * and @flamenode/server-core.
 */

export const EVENT_LIFECYCLE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const EVENT_LIFECYCLE_MIN_SLOTS_PER_VIDEO = 1;
export const EVENT_LIFECYCLE_MAX_SLOTS_PER_VIDEO = 20;
export const EVENT_LIFECYCLE_MAX_YOUTUBE_DESCRIPTION_TEMPLATE_LENGTH = 10_000;

/** FormData-equivalent JSON scalar or repeated control array. */
const FormControlValueSchema = z.union([z.string(), z.array(z.string())]);

const EventTypeSchema = z.enum(["event", "collabo", "type", "other"]);
const EventVisibilityStatusSchema = z.enum(["private", "public"]);
const EventSlotTypeSchema = z.enum(["time", "count"]);
const EventSlotVisibilityModeSchema = z.enum([
  "public_name",
  "anonymous",
  "hidden",
]);

/** Common text/flag fields accepted by CURRENT parseEventForm (SA-022 / SA-023). */
const EventFormBaseFields = {
  id: z.string().trim().max(64).optional(),
  title: z.string().trim().min(1).max(200),
  event_type: EventTypeSchema.optional(),
  explanation: z.string().trim().max(4000).nullable().optional(),
  youtube_description_template: z
    .string()
    .max(EVENT_LIFECYCLE_MAX_YOUTUBE_DESCRIPTION_TEMPLATE_LENGTH)
    .nullable()
    .optional(),
  icon_url: z.string().trim().max(500).nullable().optional(),
  img_url: z.string().trim().max(500).nullable().optional(),
  accent_color: z.string().trim().max(20).nullable().optional(),
  start_time: z.string().trim().nullable().optional(),
  end_time: z.string().trim().nullable().optional(),
  entry_start_time: z.string().trim().nullable().optional(),
  entry_end_time: z.string().trim().nullable().optional(),
  visibility_status: EventVisibilityStatusSchema.optional(),
  allow_user_video_event_links: z.coerce.number().int().min(0).max(1).optional(),
  allow_unslotted_posts: z.coerce.number().int().min(0).max(1).optional(),
  allow_user_video_edits: z.coerce.number().int().min(0).max(1).optional(),
  user_video_edit_permission_keys_json: z
    .string()
    .trim()
    .max(2000)
    .nullable()
    .optional(),
  max_slots_per_video: z.coerce
    .number()
    .int()
    .min(EVENT_LIFECYCLE_MIN_SLOTS_PER_VIDEO)
    .max(EVENT_LIFECYCLE_MAX_SLOTS_PER_VIDEO)
    .optional(),
  max_slot_reservation_groups_per_xid: z.coerce
    .number()
    .int()
    .min(0)
    .max(100)
    .optional(),
  slot_interval_minutes: z.coerce.number().int().min(1).max(1440).nullable().optional(),
  slot_part_gap_minutes: z.coerce.number().int().min(1).max(1440).optional(),
  slot_type: EventSlotTypeSchema.optional(),
  slot_visibility_mode: EventSlotVisibilityModeSchema.optional(),
  parts_text: z.string().max(2000).nullable().optional(),
  template_id: z.string().trim().max(64).nullable().optional(),
  editable_fields: z.string().trim().max(4000).nullable().optional(),
  review_settings: z.string().trim().max(4000).nullable().optional(),
};

/**
 * SA-021 (`POST /api/admin/events/:eventId/rename`):
 * Wire-level strict body schema allowing exact CURRENT Japanese error
 * precedence in the route handler (empty -> pattern -> no-op -> confirm).
 */
export const EventRenameWireBodySchema = z
  .object({
    old_event_id: z.string().optional(),
    new_event_id: z.string().optional(),
    confirm: z.string().optional(),
  })
  .strict();

/** SA-021 strict validated body for typed callers. */
export const EventRenameBodySchema = z
  .object({
    old_event_id: z.string().trim().min(1),
    new_event_id: z
      .string()
      .trim()
      .min(1)
      .regex(EVENT_LIFECYCLE_ID_PATTERN),
    confirm: z.string().trim().min(1),
  })
  .strict();

/** Authoritative URI `:eventId` segment contract for SA-021. */
export const EventRenameEventIdSchema = z
  .string()
  .min(1)
  .refine(
    (value) => value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value),
    { message: "イベントIDが不正です。" },
  );

export const EventRenameResultSchema = z
  .object({
    ok: z.boolean(),
    eventId: z.string().optional(),
    message: z.string().optional(),
    pendingPublicReflection: z.boolean().optional(),
  })
  .strict();

/**
 * SA-022 (`POST /api/admin/events`):
 * Accepts FormData-shaped JSON records (repeated controls as ordered string
 * arrays) as well as validated structured create payloads.
 */
export const EventCreateFormBodySchema = z.record(z.string(), FormControlValueSchema);

export const EventCreateBodySchema = z
  .object({
    ...EventFormBaseFields,
    id: z
      .string()
      .trim()
      .regex(EVENT_LIFECYCLE_ID_PATTERN)
      .optional(),
  })
  .passthrough();

export const EventCreateResultSchema = z
  .object({
    ok: z.boolean(),
    eventId: z.string().optional(),
    message: z.string().optional(),
    pendingPublicReflection: z.boolean().optional(),
  })
  .strict();

/**
 * Strict safe-integer revision accepted by SA-023 `updateRoute.ts`:
 * accepts non-negative safe integers or decimal digit strings without
 * coercing booleans, null, or empty strings.
 */
export const EventUpdateRevisionSchema = z.union([
  z.number().int().safe().nonnegative(),
  z
    .string()
    .trim()
    .regex(/^\d+$/)
    .transform((v) => Number(v))
    .refine((v) => Number.isSafeInteger(v), {
      message: "リビジョンが不正です。",
    }),
]);

/**
 * SA-023 (`PATCH /api/manage/events/:eventId`):
 * Accepts FormData-shaped JSON records (string / string[]) plus numeric
 * `revision` matching `updateRoute.ts#readUpdateForm`.
 */
export const EventUpdateFormBodySchema = z
  .record(z.string(), FormControlValueSchema)
  .or(
    z
      .object({
        revision: z.union([z.string(), z.number().int().safe().nonnegative()]),
      })
      .catchall(FormControlValueSchema),
  );

export const EventUpdateBodySchema = z
  .object({
    ...EventFormBaseFields,
    title: EventFormBaseFields.title.optional(),
    id: z.string().trim().min(1),
    revision: EventUpdateRevisionSchema,
  })
  .passthrough();

export const EventUpdateResultSchema = z
  .object({
    ok: z.boolean(),
    eventId: z.string().optional(),
    message: z.string().optional(),
    pendingPublicReflection: z.boolean().optional(),
  })
  .strict();

/**
 * SA-024 (`DELETE /api/admin/events/:eventId`):
 * Archive / depublicize confirmation payload matching CURRENT
 * `src/lib/actions/event-admin.ts#deleteEvent`.
 */
export const EventArchiveBodySchema = z
  .object({
    event_id: z.string().trim().min(1),
    confirm: z.string().trim().min(1),
  })
  .strict();

export const EventArchiveResultSchema = z
  .object({
    ok: z.boolean(),
    message: z.string().optional(),
    pendingPublicReflection: z.boolean().optional(),
  })
  .strict();

export type EventRenameWireBody = z.infer<typeof EventRenameWireBodySchema>;
export type EventRenameBody = z.infer<typeof EventRenameBodySchema>;
export type EventRenameResult = z.infer<typeof EventRenameResultSchema>;
export type EventCreateBody = z.infer<typeof EventCreateBodySchema>;
export type EventCreateResult = z.infer<typeof EventCreateResultSchema>;
export type EventUpdateBody = z.infer<typeof EventUpdateBodySchema>;
export type EventUpdateResult = z.infer<typeof EventUpdateResultSchema>;
export type EventArchiveBody = z.infer<typeof EventArchiveBodySchema>;
export type EventArchiveResult = z.infer<typeof EventArchiveResultSchema>;
