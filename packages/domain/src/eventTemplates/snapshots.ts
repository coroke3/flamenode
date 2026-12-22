/** Pure event-template snapshot representation extracted from CURRENT (MIG-0655 U01).
 * Keep the serialized JSON and form defaults identical to the legacy Next bridge.
 */
import { serializeRequiredVideoFields } from "../video/requiredFields.ts";

export type CustomQuestionType = "text" | "textarea" | "select" | "radio" | "checkbox";
export type CustomQuestionVisibility = "review" | "private" | "public";

/** Only the database columns needed to create a snapshot; no Drizzle/Next dependency. */
export interface EventRow {
  event_type: string | null;
  explanation: string | null;
  youtube_description_template: string | null;
  required_video_fields_json: string | null;
  icon_url: string | null;
  img_url: string | null;
  accent_color: string | null;
  allow_user_video_event_links: number;
  allow_unslotted_posts: number;
  allow_user_video_edits: number;
  user_video_edit_permission_keys_json: string | null;
  max_slots_per_video: number;
  max_slot_reservation_groups_per_xid: number | null;
  slot_interval_minutes: number | null;
  slot_part_gap_minutes: number | null;
  slot_type: string | null;
  slot_visibility_mode: string | null;
  parts_json: string | null;
  review_settings: string | null;
  editable_fields: string | null;
  repeat_rules: string | null;
}

// CURRENT src/lib/video/customQuestions.ts scalar normalization semantics.
const QUESTION_TYPES: ReadonlySet<string> = new Set(["text", "textarea", "select", "radio", "checkbox"]);
const QUESTION_VISIBILITY: ReadonlySet<string> = new Set(["review", "private", "public"]);
function parseQuestionType(value: unknown): CustomQuestionType {
  return typeof value === "string" && QUESTION_TYPES.has(value) ? value as CustomQuestionType : "textarea";
}
function parseVisibility(value: unknown): CustomQuestionVisibility {
  return typeof value === "string" && QUESTION_VISIBILITY.has(value) ? value as CustomQuestionVisibility : "review";
}
function normalizeQuestionKey(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) : "";
}
function parseOptionsJson(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const clipped = item.trim().slice(0, 200);
      // Do not persist an orphan high surrogate when the UTF-16 limit cuts an emoji.
      const trimmed = /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= 50) break;
    }
    return out;
  } catch {
    return [];
  }
}
// CURRENT src/lib/video/formSettings.ts, src/lib/event/youtubeDescriptionTemplate.ts.
function isStagePermissionQuestionKey(key: string): boolean {
  return key === "stage_permission" || key.startsWith("stage_permission_");
}
const MAX_YOUTUBE_DESCRIPTION_TEMPLATE_LENGTH = 10_000;
function normalizeYoutubeDescriptionTemplate(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\r\n?/g, "\n").trim();
  return normalized || null;
}

export type EventTemplateQuestionRow = {
  question_key: string;
  label: string;
  description: string | null;
  type: string;
  required: number;
  options_json: string | null;
  placeholder: string | null;
  max_length: number | null;
  sort_order: number;
  is_active: number;
  visibility: string;
};

export interface EventTemplateQuestionDefinition {
  question_key: string;
  label: string;
  description: string | null;
  type: CustomQuestionType;
  required: boolean;
  options_json: string | null;
  placeholder: string | null;
  max_length: number | null;
  sort_order: number;
  is_active: boolean;
  visibility: CustomQuestionVisibility;
}

/** テンプレートに保存する設定。開催日時・スタッフ承認は含めない。 */
export interface EventTemplateSnapshot {
  event_type: "event" | "collabo" | "type" | "other";
  explanation: string | null;
  youtube_description_template: string | null;
  required_video_fields_json: string | null;
  icon_url: string | null;
  img_url: string | null;
  accent_color: string | null;
  allow_user_video_event_links: number;
  allow_unslotted_posts: number;
  allow_user_video_edits: number;
  user_video_edit_permission_keys_json: string | null;
  video_form_settings_json: string | null;
  max_slots_per_video: number;
  max_slot_reservation_groups_per_xid: number;
  slot_interval_minutes: number | null;
  slot_part_gap_minutes: number;
  slot_type: "time" | "count";
  slot_visibility_mode: "public_name" | "anonymous" | "hidden";
  parts_json: string | null;
  custom_question_definitions: EventTemplateQuestionDefinition[];
  review_settings: string | null;
  editable_fields: string | null;
  repeat_rules: string | null;
}

const EVENT_TEMPLATE_EVENT_TYPES = [
  "event",
  "collabo",
  "type",
  "other",
] as const;
const EVENT_TEMPLATE_SLOT_TYPES = ["time", "count"] as const;
const EVENT_TEMPLATE_SLOT_VISIBILITY_MODES = [
  "public_name",
  "anonymous",
  "hidden",
] as const;

function isEventTemplateEventType(
  value: unknown,
): value is EventTemplateSnapshot["event_type"] {
  return (
    typeof value === "string" &&
    (EVENT_TEMPLATE_EVENT_TYPES as readonly string[]).includes(value)
  );
}

function isEventTemplateSlotType(
  value: unknown,
): value is EventTemplateSnapshot["slot_type"] {
  return (
    typeof value === "string" &&
    (EVENT_TEMPLATE_SLOT_TYPES as readonly string[]).includes(value)
  );
}

function isEventTemplateSlotVisibilityMode(
  value: unknown,
): value is EventTemplateSnapshot["slot_visibility_mode"] {
  return (
    typeof value === "string" &&
    (EVENT_TEMPLATE_SLOT_VISIBILITY_MODES as readonly string[]).includes(value)
  );
}

function nullableSnapshotString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function finiteSnapshotNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function binarySnapshotNumber(value: unknown, fallback: 0 | 1): 0 | 1 {
  return value === 0 || value === 1 ? value : fallback;
}

function nullablePositiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const normalized = Math.floor(value);
  return normalized >= 1 && normalized <= 1440 ? normalized : null;
}

function questionRowToTemplateDefinition(
  row: EventTemplateQuestionRow,
): EventTemplateQuestionDefinition {
  return {
    question_key: row.question_key,
    label: row.label,
    description: row.description,
    type: parseQuestionType(row.type),
    required: row.required === 1,
    options_json: row.options_json,
    placeholder: row.placeholder,
    max_length: row.max_length,
    sort_order: row.sort_order,
    is_active: row.is_active === 1,
    visibility: parseVisibility(row.visibility),
  };
}

function normalizeTemplateQuestionDefinition(
  raw: unknown,
  index: number,
): EventTemplateQuestionDefinition | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  const questionKey = normalizeQuestionKey(item.question_key);
  const label =
    typeof item.label === "string" ? item.label.trim().slice(0, 120) : "";
  if (!questionKey || !label) return null;
  const optionsJson =
    typeof item.options_json === "string" && item.options_json.trim()
      ? item.options_json
      : null;
  const maxLength =
    typeof item.max_length === "number" && Number.isFinite(item.max_length)
      ? Math.max(1, Math.min(5000, Math.floor(item.max_length)))
      : null;
  const sortOrder =
    typeof item.sort_order === "number" && Number.isFinite(item.sort_order)
      ? Math.floor(item.sort_order)
      : index;

  return {
    question_key: questionKey,
    label,
    description:
      typeof item.description === "string"
        ? item.description.trim().slice(0, 1000) || null
        : null,
    type: parseQuestionType(item.type),
    required:
      item.required === true || item.required === 1 || item.required === "1",
    options_json: optionsJson,
    placeholder:
      typeof item.placeholder === "string"
        ? item.placeholder.trim().slice(0, 1000) || null
        : null,
    max_length: maxLength,
    sort_order: sortOrder,
    is_active:
      item.is_active !== false &&
      item.is_active !== 0 &&
      item.is_active !== "0",
    visibility: parseVisibility(item.visibility),
  };
}

export function normalizeTemplateQuestionDefinitions(
  raw: unknown,
): EventTemplateQuestionDefinition[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const definitions: EventTemplateQuestionDefinition[] = [];
  for (const [index, item] of raw.entries()) {
    const normalized = normalizeTemplateQuestionDefinition(item, index);
    if (!normalized || seen.has(normalized.question_key)) continue;
    seen.add(normalized.question_key);
    definitions.push(normalized);
  }
  return definitions;
}

export function snapshotFromEvent(
  event: EventRow,
  customQuestions: EventTemplateQuestionRow[] = [],
  videoFormSettingsJson: string | null = null,
): EventTemplateSnapshot {
  return {
    event_type: (event.event_type ?? "event") as EventTemplateSnapshot["event_type"],
    explanation: event.explanation,
    youtube_description_template: event.youtube_description_template,
    required_video_fields_json: event.required_video_fields_json ?? null,
    icon_url: event.icon_url,
    img_url: event.img_url,
    accent_color: event.accent_color,
    allow_user_video_event_links: event.allow_user_video_event_links,
    allow_unslotted_posts: event.allow_unslotted_posts,
    allow_user_video_edits: event.allow_user_video_edits,
    user_video_edit_permission_keys_json:
      event.user_video_edit_permission_keys_json,
    video_form_settings_json: videoFormSettingsJson,
    max_slots_per_video: event.max_slots_per_video,
    max_slot_reservation_groups_per_xid:
      event.max_slot_reservation_groups_per_xid ?? 0,
    slot_interval_minutes: event.slot_interval_minutes ?? null,
    slot_part_gap_minutes: event.slot_part_gap_minutes ?? 15,
    slot_type: (event.slot_type ?? "time") as "time" | "count",
    slot_visibility_mode: (event.slot_visibility_mode ?? "public_name") as
      | "public_name"
      | "anonymous"
      | "hidden",
    parts_json: event.parts_json,
    custom_question_definitions: customQuestions.map(questionRowToTemplateDefinition),
    review_settings: event.review_settings,
    editable_fields: event.editable_fields,
    repeat_rules: event.repeat_rules,
  };
}

const MAX_SNAPSHOT_JSON_LENGTH = 262_144;
const MAX_SNAPSHOT_URL_LENGTH = 2048;

function normalizeSnapshotUrl(value: unknown): string | null {
  const raw = nullableSnapshotString(value);
  if (!raw || raw.length > MAX_SNAPSHOT_URL_LENGTH || /[\u0000-\u0020\u007f\\]/.test(raw)) {
    return null;
  }
  if (raw.startsWith("/") && !raw.startsWith("//") && !raw.includes("..")) {
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function parseEventTemplateSnapshot(
  raw: string,
): EventTemplateSnapshot | null {
  if (typeof raw !== "string" || raw.length > MAX_SNAPSHOT_JSON_LENGTH) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as EventTemplateSnapshot & {
      custom_question_definitions?: unknown;
    };
    if (!parsed || typeof parsed !== "object") return null;
    if (
      !isEventTemplateEventType(parsed.event_type) ||
      !isEventTemplateSlotType(parsed.slot_type)
    ) {
      return null;
    }
    const slotVisibilityMode = parsed.slot_visibility_mode ?? "public_name";
    if (!isEventTemplateSlotVisibilityMode(slotVisibilityMode)) return null;
    const { custom_question_definitions } = parsed;
    const snapshot: Omit<EventTemplateSnapshot, "custom_question_definitions"> = {
      event_type: parsed.event_type,
      explanation: nullableSnapshotString(parsed.explanation),
      youtube_description_template: (() => {
        if (typeof parsed.youtube_description_template !== "string") {
          return null;
        }
        const normalized = normalizeYoutubeDescriptionTemplate(
          parsed.youtube_description_template,
        );
        return normalized &&
          normalized.length <= MAX_YOUTUBE_DESCRIPTION_TEMPLATE_LENGTH
          ? normalized
          : null;
      })(),
      required_video_fields_json: serializeRequiredVideoFields(
        parsed.required_video_fields_json,
      ),
      icon_url: normalizeSnapshotUrl(parsed.icon_url),
      img_url: normalizeSnapshotUrl(parsed.img_url),
      accent_color: nullableSnapshotString(parsed.accent_color),
      allow_user_video_event_links: binarySnapshotNumber(
        parsed.allow_user_video_event_links,
        0,
      ),
      allow_unslotted_posts: binarySnapshotNumber(
        parsed.allow_unslotted_posts,
        0,
      ),
      allow_user_video_edits: binarySnapshotNumber(
        parsed.allow_user_video_edits,
        0,
      ),
      user_video_edit_permission_keys_json: nullableSnapshotString(
        parsed.user_video_edit_permission_keys_json,
      ),
      video_form_settings_json: nullableSnapshotString(
        parsed.video_form_settings_json,
      ),
      max_slots_per_video: Math.max(
        1,
        Math.min(20, Math.floor(finiteSnapshotNumber(parsed.max_slots_per_video, 1))),
      ),
      max_slot_reservation_groups_per_xid: Math.max(
        0,
        Math.min(
          100,
          Math.floor(
            finiteSnapshotNumber(
              parsed.max_slot_reservation_groups_per_xid,
              0,
            ),
          ),
        ),
      ),
      slot_interval_minutes: nullablePositiveInteger(parsed.slot_interval_minutes),
      slot_part_gap_minutes: (() => {
        const clamped = Math.max(
          0,
          Math.min(1440, Math.floor(finiteSnapshotNumber(parsed.slot_part_gap_minutes, 15))),
        );
        return clamped === 0 ? 0 : clamped;
      })(),
      slot_type: parsed.slot_type,
      slot_visibility_mode: slotVisibilityMode,
      parts_json: nullableSnapshotString(parsed.parts_json),
      review_settings: nullableSnapshotString(parsed.review_settings),
      editable_fields: nullableSnapshotString(parsed.editable_fields),
      repeat_rules: nullableSnapshotString(parsed.repeat_rules),
    };
    return {
      ...snapshot,
      custom_question_definitions: normalizeTemplateQuestionDefinitions(
        custom_question_definitions,
      ),
    };
  } catch {
    return null;
  }
}

/** 新規イベントフォーム用の初期値。日時は空、公開状態は下書き。 */
export function snapshotToFormInitial(
  snapshot: EventTemplateSnapshot,
) {
  return {
    event_type: snapshot.event_type,
    explanation: snapshot.explanation,
    youtube_description_template: snapshot.youtube_description_template,
    required_video_fields_json: snapshot.required_video_fields_json,
    icon_url: snapshot.icon_url,
    img_url: snapshot.img_url,
    accent_color: snapshot.accent_color,
    start_time: null,
    end_time: null,
    entry_start_time: null,
    entry_end_time: null,
    visibility_status: "private" as const,
    allow_user_video_event_links: snapshot.allow_user_video_event_links,
    allow_unslotted_posts: snapshot.allow_unslotted_posts ?? 0,
    allow_user_video_edits: snapshot.allow_user_video_edits,
    user_video_edit_permission_keys_json:
      snapshot.user_video_edit_permission_keys_json,
    video_form_settings_json: snapshot.video_form_settings_json,
    max_slots_per_video: snapshot.max_slots_per_video,
    max_slot_reservation_groups_per_xid:
      snapshot.max_slot_reservation_groups_per_xid,
    slot_interval_minutes: snapshot.slot_interval_minutes,
    slot_part_gap_minutes: snapshot.slot_part_gap_minutes,
    slot_type: snapshot.slot_type,
    slot_visibility_mode: snapshot.slot_visibility_mode,
    parts_json: snapshot.parts_json,
    editable_fields: snapshot.editable_fields,
    review_settings: snapshot.review_settings,
    custom_questions: snapshot.custom_question_definitions
      .filter((definition) => !isStagePermissionQuestionKey(definition.question_key))
      .map(
        (definition) => ({
          clientId: definition.question_key,
          question_key: definition.question_key,
          label: definition.label,
          description: definition.description ?? "",
          type: definition.type,
          required: definition.required,
          options: parseOptionsJson(definition.options_json),
          placeholder: definition.placeholder ?? "",
          enabled: definition.is_active,
        }),
      ),
  };
}
