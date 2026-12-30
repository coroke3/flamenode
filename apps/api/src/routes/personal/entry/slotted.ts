import { Hono } from "hono";
import type { SlottedEntryResponse, SlottedEventOption } from "@flamenode/contracts";
import type { AppEnv } from "../../../env.ts";
import { loadPersonalContext } from "../context.ts";
import { groupCustomQuestions, readCompleteEventQuestionRows, MAX_VIDEO_CUSTOM_QUESTIONS_READ, stageSettingsJsonByEvent, STAGE_PERMISSION_QUESTION_KEY, STAGE_PERMISSION_KEY_PREFIX, type CustomQuestionRow, type StageQuestionRow } from "./customQuestions.ts";
import {
  approvedXRows,
  channelCandidatesOf,
  iconCandidatesOf,
  initialProfileOf,
  slottedSubmitBlock,
  softwareSuggestionsOf,
  type ActiveXRow,
} from "./formData.ts";
import {
  armOf,
  armOne,
  assertResponseBytes,
  ENTRY_PAGE_ROWS,
  MAX_ENTRY_OFFSET,
  jsonBytes,
  loadArmRows,
  MAX_RESPONSE_BYTES,
  takeWithinBytes,
} from "./rows.ts";
import { partNameAt, SLOT_PART_CTES } from "./slotPart.ts";
import { createEntryReadScope, parseEntryReadReceipt } from "./readScope.ts";
import {
  activeXArm,
  candidateArms,
  customQuestionArm,
  MAX_STAGE_QUESTIONS_PER_EVENT,
  softwareArms,
  stageQuestionArm,
} from "./sql.ts";

// CURRENT: app/(auth)/entry/slotted/page.tsx. GET only. CURRENT's redirect() calls are returned as
// `{ kind: "redirect", to }` (200) and notFound() as 404 `{ error: "not_found" }`.
// D1 (S2, 3 statements incl. the session lookup): context = 1, then ONE data statement (slot + event + group span +
// active X + software + candidates + accepting event options (ENTRY_PAGE_ROWS per `?offset=` page, cut earlier to keep
// the response <= 64 KiB; `truncated` + `nextOffset`) + their questions + the part index of the slot computed in SQL).

interface SlotRow {
  id: string;
  event_id: string;
  status: string | null;
  video_id: string | null;
  x_user_id: string | null;
  start_time: number | null;
  slot_label: string | null;
  display_name: string | null;
  reservation_group_id: string | null;
  reserved_x_id_snapshot: string | null;
}

interface EventOptionRow {
  id: string;
  title: string;
  parts_json: string | null;
  youtube_description_template: string | null;
  required_video_fields_json: string | null;
  slot_part_gap_minutes?: number | null;
}

// BINARY key range: the underscore at the end of the canonical prefix precedes ASCII 0x60.
const STAGE_PERMISSION_PREFIX_END = STAGE_PERMISSION_QUESTION_KEY + "\x60";
// Reachable non-fixed accepting-event window (1,000 rows, offsets 0..999).
// Keeping offset up to 999 with pageLimit = min(100, 1000 - offset) lets byte-cut short pages
// continue all the way to the 1,000-row terminal boundary without exceeding SQL LIMIT <= 100.
const MAX_SLOTTED_EVENTS = MAX_ENTRY_OFFSET + ENTRY_PAGE_ROWS;
const MAX_SLOTTED_OFFSET = MAX_SLOTTED_EVENTS - 1;

function parseSlottedOffset(value: string | undefined): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_SLOTTED_OFFSET) : 0;
}

const optionObject = (alias: string) =>
  `json_object('id', ${alias}.id, 'title', ${alias}.title, 'parts_json', ${alias}.parts_json,
     'youtube_description_template', ${alias}.youtube_description_template,
     'required_video_fields_json', ${alias}.required_video_fields_json`;

export const personalEntrySlottedRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const sessionUser = c.get("user");
  if (!sessionUser) return c.json({ error: "Unauthorized" }, 401);
  const db = c.env.DB;
  const slotId = c.req.query("slot") ?? "";
  const offset = parseSlottedOffset(c.req.query("offset"));
  const pageLimit = Math.min(ENTRY_PAGE_ROWS, MAX_SLOTTED_EVENTS - offset);
  const isTerminalPage = offset + pageLimit === MAX_SLOTTED_EVENTS;
  const ctx = await loadPersonalContext(db, sessionUser, {});
  if (!ctx) return c.json({ error: "Unauthorized" }, 401);
  const user = ctx.user;
  if (!slotId) return c.json({ kind: "redirect", to: "/entry" } satisfies SlottedEntryResponse);

  const activeXId = user.active_x_user_id;
  const requestNow = Math.floor(Date.now() / 1000);
  const receipt = parseEntryReadReceipt(new URL(c.req.url).searchParams, offset, requestNow, {
    requireReceiptOnContinuation: false,
    maxOffset: MAX_SLOTTED_OFFSET,
  });
  // Preserve CURRENT early redirects/404s even when a continuation query is malformed.
  const now = receipt?.optionsSnapshotAt ?? requestNow;
  // x_user_id is the reservation's identity snapshot, not its owner (CURRENT comment): the owner continues the flow;
  // another Discord account may open an unsubmitted slot only when its active X ID matches the snapshot.
  const owner = activeXId
    ? {
        sql: `((slots.reserved_by_user_id = ? AND (slots.x_user_id = ? OR slots.x_user_id IS NULL))
          OR (slots.status = 'reserved' AND slots.x_user_id = ?))`,
        params: [user.id, activeXId, activeXId],
      }
    : { sql: "slots.reserved_by_user_id = ?", params: [user.id] };

  // The terminal receipt is a primary-key successor probe after the final emitted ID.
  // It reuses the current page CTE and excludes the pinned slot event from the accepting list.
  const terminalProbeSql = isTerminalPage
    ? `
         UNION ALL
         SELECT 'acc_terminal' AS k, json_object('more', EXISTS (
           SELECT 1 FROM events
           WHERE EXISTS (SELECT 1 FROM go)
             AND events.visibility_status = 'public'
             AND (events.entry_start_time IS NOT NULL OR events.entry_end_time IS NOT NULL)
             AND (events.entry_start_time IS NULL OR events.entry_start_time <= ?)
             AND (events.entry_end_time IS NULL OR events.entry_end_time > ?)
             AND (events.start_time IS NULL OR events.end_time IS NULL OR events.end_time > ?)
             AND events.allow_user_video_event_links = 1
             AND events.id <> (SELECT id FROM ev)
             AND events.id > (SELECT id FROM acc ORDER BY id DESC LIMIT 1)
           ORDER BY events.id
           LIMIT 1
         )) AS j
         WHERE EXISTS (SELECT 1 FROM go)
      `
    : "";
  const terminalProbeBinds = isTerminalPage ? [now, now, now] : [];

  const stage = stageQuestionArm("opt_ids");
  const questions = customQuestionArm("opt_ids");
  const arms = await loadArmRows(
    db
      .prepare(
        `WITH slot AS (
           SELECT slots.id AS id, slots.event_id AS event_id, slots.status AS status, slots.video_id AS video_id,
             slots.x_user_id AS x_user_id, slots.start_time AS start_time, slots.slot_label AS slot_label,
             slots.display_name AS display_name, slots.reservation_group_id AS reservation_group_id,
             slots.reserved_x_id_snapshot AS reserved_x_id_snapshot
           FROM slots WHERE slots.id = ? AND ${owner.sql} LIMIT 1
         ),
         -- Form-only arms must not precede the CURRENT early redirect/404 boundary.
         ev AS (
           SELECT events.id AS id, events.title AS title, events.slot_part_gap_minutes AS slot_part_gap_minutes,
             events.parts_json AS parts_json, events.youtube_description_template AS youtube_description_template,
             events.required_video_fields_json AS required_video_fields_json
           FROM events WHERE events.id = (SELECT event_id FROM slot WHERE status = 'reserved') LIMIT 1
         ),
         go AS (SELECT 1 AS v FROM ev),
         ax AS (SELECT NULLIF(COALESCE((SELECT x_user_id FROM slot), ?), '') AS id FROM go),
         acc AS (
           SELECT events.id AS id, events.title AS title, events.parts_json AS parts_json,
             events.youtube_description_template AS youtube_description_template,
             events.required_video_fields_json AS required_video_fields_json
           FROM events
           WHERE EXISTS (SELECT 1 FROM go)
             AND events.visibility_status = 'public'
             AND (events.entry_start_time IS NOT NULL OR events.entry_end_time IS NOT NULL)
             AND (events.entry_start_time IS NULL OR events.entry_start_time <= ?)
             AND (events.entry_end_time IS NULL OR events.entry_end_time > ?)
             AND (events.start_time IS NULL OR events.end_time IS NULL OR events.end_time > ?)
             AND events.allow_user_video_event_links = 1
             AND (? = 0 OR events.id <> (SELECT id FROM ev))
           ORDER BY events.id
           LIMIT ? OFFSET ?
         ),
         opt_ids AS (SELECT id FROM acc UNION SELECT id FROM ev WHERE ? = 0),
         ${SLOT_PART_CTES}
         SELECT 'slot' AS k, json_object('id', slot.id, 'event_id', slot.event_id, 'status', slot.status,
             'video_id', slot.video_id, 'x_user_id', slot.x_user_id, 'start_time', slot.start_time,
             'slot_label', slot.slot_label, 'display_name', slot.display_name,
             'reservation_group_id', slot.reservation_group_id,
             'reserved_x_id_snapshot', slot.reserved_x_id_snapshot) AS j
           FROM slot
         UNION ALL
         SELECT 'ev' AS k, ${optionObject("ev")}, 'slot_part_gap_minutes', ev.slot_part_gap_minutes) AS j FROM ev
         UNION ALL
         SELECT 'group' AS k, json_object('n', COUNT(*), 'min', MIN(CASE WHEN typeof(slots.start_time) IN ('integer', 'real') THEN slots.start_time END), 'max', MAX(CASE WHEN typeof(slots.start_time) IN ('integer', 'real') THEN slots.start_time END)) AS j
           FROM slots
           WHERE EXISTS (SELECT 1 FROM go)
             AND slots.event_id = (SELECT event_id FROM slot)
             AND slots.reservation_group_id = (SELECT reservation_group_id FROM slot)
             AND (SELECT reservation_group_id FROM slot) <> ''
           HAVING EXISTS (SELECT 1 FROM go)
         UNION ALL
         ${activeXArm()}
         UNION ALL
         SELECT 'acc' AS k, ${optionObject("acc")}) AS j FROM acc
         UNION ALL
         ${stage.sql}
         UNION ALL
         -- Check the 101st stage row in the same page, using disjoint event/key index seeks.
         SELECT 'stage_overflow' AS k, json_object('truncated', EXISTS (
           SELECT 1 FROM opt_ids e WHERE EXISTS (
             SELECT 1 FROM event_custom_questions WHERE event_id = e.id AND question_key = '${STAGE_PERMISSION_QUESTION_KEY}'
             UNION ALL
             SELECT 1 FROM event_custom_questions WHERE event_id = e.id AND question_key >= '${STAGE_PERMISSION_KEY_PREFIX}'
               AND question_key < '${STAGE_PERMISSION_PREFIX_END}'
             LIMIT 1 OFFSET ${MAX_STAGE_QUESTIONS_PER_EVENT}))) AS j
         WHERE EXISTS (SELECT 1 FROM go)
         UNION ALL
         ${questions.sql}
         UNION ALL
         SELECT 'pidx' AS k, json_object('idx', pn.idx) AS j FROM pn WHERE pn.id = (SELECT id FROM slot)
         UNION ALL
         ${softwareArms("EXISTS (SELECT 1 FROM go)")}
         UNION ALL
         ${candidateArms()}${terminalProbeSql}`,
      )
      .bind(slotId, ...owner.params, activeXId, now, now, now, offset, pageLimit, offset, offset, ...terminalProbeBinds),
  );

  const slot = armOne<SlotRow>(arms, "slot");
  if (!slot) return c.json({ error: "not_found" }, 404);
  if (slot.status === "submitted" && slot.video_id) {
    return c.json({ kind: "redirect", to: `/dashboard/edit/${encodeURIComponent(slot.video_id)}` } satisfies SlottedEntryResponse);
  }
  if (slot.status !== "reserved") return c.json({ kind: "redirect", to: "/entry" } satisfies SlottedEntryResponse);
  if (slot.x_user_id && activeXId && slot.x_user_id !== activeXId) {
    return c.json({ kind: "redirect", to: "/entry" } satisfies SlottedEntryResponse);
  }
  const ev = armOne<EventOptionRow>(arms, "ev");
  if (!ev) return c.json({ error: "not_found" }, 404);
  if (!receipt) return c.json({ error: "invalid_query" }, 400, { "Cache-Control": "private, no-store" });

  // group span (連続枠): CURRENT reads every slot of the group and takes min/max of the numeric start times.
  let slotStart = slot.start_time ?? null;
  let slotEnd = slot.start_time ?? null;
  let groupSize = 1;
  const group = slot.reservation_group_id ? armOne<{ n: number; min: number | null; max: number | null }>(arms, "group") : null;
  if (group && group.n > 0) {
    groupSize = group.n;
    if (group.min != null && group.max != null) {
      slotStart = group.min;
      const configuredGapMinutes = ev.slot_part_gap_minutes ?? 15;
      const slotGapSeconds =
        Number.isFinite(configuredGapMinutes) && configuredGapMinutes >= 0 ? configuredGapMinutes * 60 : 15 * 60;
      slotEnd = group.max + slotGapSeconds;
    }
  }

  const activeX = slot.x_user_id ?? activeXId;
  const xRow = armOne<ActiveXRow>(arms, "x");
  const xIdOptions = approvedXRows(ctx.linkedRows).sort((a, b) => a.x_name.localeCompare(b.x_name, "ja"));

  const accepting = armOf<EventOptionRow>(arms, "acc");
  // Every accepting page is capped by the SQL LIMIT; never construct a partial form
  // from a provider result that violates that bound.
  if (accepting.length > pageLimit) throw new Error("entry_continuation_invalid");
  let terminalMore = false;
  if (isTerminalPage) {
    const terminalRows = armOf<{ more?: unknown }>(arms, "acc_terminal");
    const more = terminalRows[0]?.more;
    // In this same statement, a successor after the terminal page exists only
    // when the current accepting page fills the remaining window (pageLimit).
    if (terminalRows.length !== 1 || (more !== 0 && more !== 1) ||
        (more === 1 && accepting.length !== pageLimit)) {
      throw new Error("entry_continuation_invalid");
    }
    terminalMore = more === 1;
  }
  const slotEventOption: EventOptionRow = {
    id: ev.id,
    title: ev.title,
    parts_json: ev.parts_json,
    youtube_description_template: ev.youtube_description_template,
    required_video_fields_json: ev.required_video_fields_json,
  };
  // Keep an eligible slot event in CURRENT order on page 0. If it is outside
  // the first accepting page (or is not eligible), pin it once at the front.
  const prependSlotEvent = offset === 0 && !accepting.some((option) => option.id === ev.id);
  const rawEventOptions = prependSlotEvent ? [slotEventOption, ...accepting] : accepting;
  // A partial stage-settings list can silently omit a required question. Retain the existing bound
  // and reject an incomplete page after the existing slot/access checks, never a successful partial form.
  const stageOverflow = armOf<{ truncated: number }>(arms, "stage_overflow");
  if (stageOverflow.length !== 1 || (stageOverflow[0]?.truncated !== 0 && stageOverflow[0]?.truncated !== 1)) {
    throw new Error("slotted_entry_stage_overflow_invalid");
  }
  if (stageOverflow[0].truncated === 1) throw new Error("slotted_entry_stage_options_read_limit_exceeded");
  const optionIds = rawEventOptions.map(option => option.id);
  const stageRows = readCompleteEventQuestionRows<StageQuestionRow>(
    armOf(arms, "stage"), optionIds, MAX_STAGE_QUESTIONS_PER_EVENT,
  );
  const stageSettings = stageSettingsJsonByEvent(stageRows);
  const questionsByEvent = groupCustomQuestions(
    readCompleteEventQuestionRows<CustomQuestionRow>(
      armOf(arms, "cq"), optionIds, MAX_VIDEO_CUSTOM_QUESTIONS_READ + 1,
    ),
    optionIds,
  );
  const allOptions: SlottedEventOption[] = rawEventOptions.map((option) => ({
    id: option.id,
    title: option.title,
    parts_json: option.parts_json ?? null,
    youtube_description_template: option.youtube_description_template ?? null,
    required_video_fields_json: option.required_video_fields_json ?? null,
    video_form_settings_json: stageSettings.get(option.id) ?? null,
    custom_questions: questionsByEvent.get(option.id) ?? [],
  }));

  const slotPart = partNameAt(ev.parts_json ?? null, armOne<{ idx: number }>(arms, "pidx")?.idx ?? null);
  const readScope = await createEntryReadScope("slotted", [
    user.id,
    activeXId ?? null,
    activeX ?? null,
    slot.id,
    slot.event_id,
    slot.status,
    slot.video_id ?? null,
    slot.x_user_id ?? null,
    slot.reserved_x_id_snapshot ?? null,
    slot.reservation_group_id ?? null,
    slot.display_name ?? null,
    slot.slot_label ?? null,
    ev.id,
    ev.title,
    ev.parts_json ?? null,
    slotStart,
    slotEnd,
    groupSize,
    slotPart,
    xRow?.x_name ?? null,
  ], receipt.optionsSnapshotAt);
  if (receipt.expectedReadScope !== null && receipt.expectedReadScope !== readScope) {
    return c.json({ error: "read_scope_changed" }, 409, { "Cache-Control": "private, no-store" });
  }

  const rest = {
    kind: "ready" as const,
    optionsSnapshotAt: receipt.optionsSnapshotAt,
    readScope,
    user,
    activeXId: activeX ?? null,
    submitBlock: slottedSubmitBlock(activeXId, xRow),
    initialProfile: initialProfileOf(slot.display_name ?? xRow?.x_name ?? user.name, xRow, user),
    xIdOptions,
    softwareSuggestions: softwareSuggestionsOf(arms),
    iconCandidates: activeX ? iconCandidatesOf(arms) : [],
    channelCandidates: activeX ? channelCandidatesOf(arms) : [],
    slot: {
      id: slot.id,
      slot_label: slot.slot_label ?? null,
      display_name: slot.display_name ?? null,
      has_reservation_group: Boolean(slot.reservation_group_id),
      reserved_at_x_id: slot.reserved_x_id_snapshot ?? slot.x_user_id ?? null,
      start_time: slotStart,
      end_time: slotEnd,
      group_size: groupSize,
    },
    event: { id: ev.id, title: ev.title },
    activeXName: xRow?.x_name ?? null,
    slotPart,
  };
  // Options are cut by bytes (after the row page) so the whole response stays <= 64 KiB; nextOffset continues from the cut
  // (counted in accepting rows other than the fixed slot event, wherever it appears).
  const fit = takeWithinBytes(
    allOptions,
    MAX_RESPONSE_BYTES - jsonBytes({ ...rest, eventOptions: [], truncated: true, nextOffset: 1000 }),
  );
  // A full terminal page is complete only when no eligible non-slot event follows its last ID.
  const truncated = isTerminalPage ? fit.cut || terminalMore : accepting.length >= pageLimit || fit.cut;
  const slotEventIncluded = fit.items.some((option) => option.id === ev.id);
  if (offset === 0 && !slotEventIncluded) {
    // Do not silently omit the fixed slot event when the byte budget cuts before its ordered position.
    throw new Error("slotted_entry_slot_event_not_returned");
  }
  const keptAccepting = fit.items.length - (slotEventIncluded ? 1 : 0);
  // A fixed slot event can fit while no accepting option fits. Returning the
  // same cursor would make the client loop forever, so fail closed.
  if (truncated && keptAccepting === 0) throw new Error("slotted_entry_no_progress");
  const next = offset + keptAccepting;
  const body: SlottedEntryResponse = {
    ...rest,
    eventOptions: fit.items,
    truncated,
    nextOffset: truncated && next < MAX_SLOTTED_EVENTS ? next : null,
  };
  assertResponseBytes(body);
  return c.json(body);
});
