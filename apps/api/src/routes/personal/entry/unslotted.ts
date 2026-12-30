import { Hono } from "hono";
import type { UnslottedEntryResponse, UnslottedEventOption } from "@flamenode/contracts";
import type { AppEnv } from "../../../env.ts";
import { loadPersonalContext } from "../context.ts";
import { groupCustomQuestions, readCompleteEventQuestionRows, MAX_VIDEO_CUSTOM_QUESTIONS_READ, type CustomQuestionRow } from "./customQuestions.ts";
import {
  approvedXRows,
  channelCandidatesOf,
  iconCandidatesOf,
  initialProfileOf,
  softwareSuggestionsOf,
  unslottedSubmitBlock,
  type ActiveXRow,
} from "./formData.ts";
import {
  armOf,
  armOne,
  assertResponseBytes,
  ENTRY_PAGE_ROWS,
  jsonBytes,
  loadArmRows,
  MAX_RESPONSE_BYTES,
  nextOffsetOf,
  parseOffset,
  takeWithinBytes,
} from "./rows.ts";
import { activeXArm, candidateArms, customQuestionArm, softwareArms } from "./sql.ts";
import { createEntryReadScope, parseEntryReadReceipt } from "./readScope.ts";

// CURRENT: app/(auth)/entry/unslotted/page.tsx. GET only.
// D1 (S2, 3 statements incl. the session lookup): context = 1, then ONE data statement (active X + software +
// candidates + eligible event options (<= ENTRY_PAGE_ROWS per `?offset=` page, cut earlier to keep the response <= 64 KiB;
// `truncated` + `nextOffset`) + their questions).
export const MAX_EVENT_QUERY_LENGTH = 100;

// Keep this boundary in parity with the CURRENT query helper; the API workspace
// cannot depend on src/lib. The mounted parity suite imports the CURRENT helper.
function normalizeUnslottedEventQuery(raw: unknown): string {
  // Next.js searchParams may be string[] when the URL repeats event_q.
  // Ignore ambiguous keys rather than throwing on .trim() or guessing a value.
  if (typeof raw !== "string") return "";
  const clipped = raw.trim().slice(0, MAX_EVENT_QUERY_LENGTH);
  // Prevent a 100 UTF-16-unit truncation from emitting an orphan high surrogate.
  const bounded = /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
  // Replace malformed UTF-16 that was already present in the incoming query.
  // Preserve valid surrogate pairs, including whole emoji at the boundary.
  return bounded.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�");
}

// Explicit compatibility mode for the future entry consumer. Keep the existing
// wider offset API when the scope is absent. Do not treat this as a snapshot
// or authority token across requests.
const CURRENT_UNSLOTTED_PREFIX_ROWS = 120;

function parseUnslottedPage(params: URLSearchParams, defaultOffset: string | undefined) {
  const scopes = params.getAll("event_scope");
  if (scopes.length === 0) {
    return { currentPrefix: false, offset: parseOffset(defaultOffset), limit: ENTRY_PAGE_ROWS };
  }
  if (scopes.length !== 1 || scopes[0] !== "current-prefix") return null;
  const offsets = params.getAll("offset");
  const raw = offsets[0] ?? "0";
  // Scoped continuation accepts one canonical nonnegative safe integer only.
  if (offsets.length > 1 || raw.length > 16 || !/^(0|[1-9][0-9]*)$/.test(raw) ||
    !Number.isSafeInteger(Number(raw))) return null;
  const offset = parseOffset(raw);
  return { currentPrefix: true, offset, limit: Math.min(ENTRY_PAGE_ROWS, Math.max(0, CURRENT_UNSLOTTED_PREFIX_ROWS - offset)) };
}

function unslottedContinuation(page: NonNullable<ReturnType<typeof parseUnslottedPage>>, emitted: number, cut: boolean, hasMore: boolean) {
  const next = page.offset + emitted;
  if (page.currentPrefix && cut && emitted === 0) throw new Error("entry_response_too_large");
  const truncated = page.currentPrefix
    ? next < CURRENT_UNSLOTTED_PREFIX_ROWS && (cut || hasMore)
    : hasMore || cut;
  return { truncated, nextOffset: truncated ? nextOffsetOf(next) : null };
}

interface UnslottedEventRow {
  id: string;
  title: string;
  end_time: number | null;
  parts_json: string | null;
  youtube_description_template: string | null;
  required_video_fields_json: string | null;
}

export const personalEntryUnslottedRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const sessionUser = c.get("user");
  if (!sessionUser) return c.json({ error: "Unauthorized" }, 401);
  const db = c.env.DB;
  const ctx = await loadPersonalContext(db, sessionUser, {});
  if (!ctx) return c.json({ error: "Unauthorized" }, 401);
  const user = ctx.user;
  const activeX = user.active_x_user_id;
  // Preserve repeated keys instead of letting scalar query access pick one.
  const params = new URL(c.req.url).searchParams;
  const eventQueries = params.getAll("event_q");
  const eventQuery = normalizeUnslottedEventQuery(eventQueries.length === 1 ? eventQueries[0] : undefined);
  const page = parseUnslottedPage(params, c.req.query("offset"));
  if (!page) return c.json({ error: "invalid_query" }, 400, { "Cache-Control": "private, no-store" });
  const { offset, limit } = page;
  const requestNow = Math.floor(Date.now() / 1000);
  // Legacy `?offset=N` paging remains HTTP 200 when `event_scope` is absent and no receipt params are sent.
  // Explicit `event_scope=current-prefix` (or any request carrying receipt params) enforces strict receipts.
  const receipt = parseEntryReadReceipt(params, offset, requestNow, {
    requireReceiptOnContinuation: page.currentPrefix,
  });
  if (!receipt) return c.json({ error: "invalid_query" }, 400, { "Cache-Control": "private, no-store" });
  const now = receipt.optionsSnapshotAt;
  // Probe a successor only when another page is permitted. Such a page
  // always has the full ENTRY_PAGE_ROWS limit (including unscoped offset 900).
  const probeMore = limit > 0 && (!page.currentPrefix || offset + limit < CURRENT_UNSLOTTED_PREFIX_ROWS);
  const eligibility = `events.visibility_status = 'public'
             AND (events.allow_unslotted_posts = 1 OR (events.end_time IS NOT NULL AND events.end_time <= p.now))
             AND (p.q = '' OR events.title LIKE p.title_like OR events.id LIKE p.id_like)`;

  const questions = customQuestionArm("ev");
  // unslottedEventEligibilityWhere(now) + the optional title/id LIKE filter (CURRENT does not escape % and _).
  const arms = await loadArmRows(
    db
      .prepare(
        `WITH ax AS (SELECT NULLIF(?, '') AS id),
         p AS (SELECT ? AS now, ? AS q, ? AS title_like, ? AS id_like, ? AS probe_more),
         ev AS MATERIALIZED (
           SELECT events.id AS id, events.title AS title, events.start_time AS start_time, events.end_time AS end_time,
             events.parts_json AS parts_json, events.youtube_description_template AS youtube_description_template,
             events.required_video_fields_json AS required_video_fields_json
           FROM events CROSS JOIN p
           WHERE ${eligibility}
           ORDER BY events.end_time DESC, events.start_time DESC, events.id ASC
           LIMIT ? OFFSET ?
         ),
         last_ev AS (
           SELECT id, end_time, start_time FROM ev
           ORDER BY end_time ASC, start_time ASC, id DESC LIMIT 1
         )
         ${activeXArm()}
         UNION ALL
         SELECT 'ev' AS k, json_object('id', q.id, 'title', q.title, 'end_time', q.end_time, 'parts_json', q.parts_json,
             'youtube_description_template', q.youtube_description_template,
             'required_video_fields_json', q.required_video_fields_json) AS j
           FROM (SELECT id, title, end_time, parts_json, youtube_description_template, required_video_fields_json
                 FROM ev ORDER BY end_time DESC, start_time DESC, id ASC) q
         UNION ALL
         SELECT 'ev_more' AS k, json_object('more', EXISTS (
           -- Same eligibility and inverse-page boundary. SQLite DESC orders
           -- NULL dates last; IS handles equal NULLs without losing tied IDs.
           SELECT 1 FROM p CROSS JOIN last_ev last CROSS JOIN events
           WHERE p.probe_more = 1
             AND (SELECT COUNT(*) FROM ev) = ${ENTRY_PAGE_ROWS}
             AND ${eligibility}
             AND (
               events.end_time < last.end_time OR (events.end_time IS NULL AND last.end_time IS NOT NULL)
               OR (events.end_time IS last.end_time AND (
                 events.start_time < last.start_time OR (events.start_time IS NULL AND last.start_time IS NOT NULL)
               ))
               OR (events.end_time IS last.end_time AND events.start_time IS last.start_time AND events.id > last.id)
             )
           LIMIT 1
         )) AS j
         UNION ALL
         ${questions.sql}
         UNION ALL
         ${softwareArms()}
         UNION ALL
         ${candidateArms()}`,
      )
      .bind(activeX, now, eventQuery, `%${eventQuery}%`, `%${eventQuery}%`, probeMore ? 1 : 0, limit, offset),
  );

  const xRow = armOne<ActiveXRow>(arms, "x");
  const xIdOptions = approvedXRows(ctx.linkedRows).sort((a, b) =>
    a.x_name === b.x_name ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.x_name < b.x_name ? -1 : 1,
  );
  const events = armOf<UnslottedEventRow>(arms, "ev");
  const moreRows = armOf<{ more?: unknown }>(arms, "ev_more");
  const more = moreRows[0]?.more;
  // The same SQL statement only emits a positive successor receipt for a full
  // page when a probe is permitted. Check the raw rows before the byte cut.
  if (moreRows.length !== 1 || (more !== 0 && more !== 1) ||
      events.length > limit || (more === 1 && (!probeMore || events.length !== ENTRY_PAGE_ROWS))) {
    throw new Error("entry_continuation_invalid");
  }
  const hasMore = more === 1;
  const optionIds = events.map(event => event.id);
  const questionsByEvent = groupCustomQuestions(
    readCompleteEventQuestionRows<CustomQuestionRow>(
      armOf(arms, "cq"), optionIds, MAX_VIDEO_CUSTOM_QUESTIONS_READ + 1,
    ),
    optionIds,
  );
  const allOptions: UnslottedEventOption[] = events.map((event) => ({
    id: event.id,
    title: event.title,
    parts_json: event.parts_json ?? null,
    youtube_description_template: event.youtube_description_template ?? null,
    required_video_fields_json: event.required_video_fields_json ?? null,
    custom_questions: questionsByEvent.get(event.id) ?? [],
    status_label: event.end_time != null && event.end_time <= now ? "終了済" : "開催前・開催中の個別許可",
  }));

  const readScope = await createEntryReadScope("unslotted", [
    user.id,
    activeX ?? null,
    eventQuery,
    page.currentPrefix,
    xIdOptions.map(option => [option.id, option.x_name]),
    xRow?.x_name ?? null,
  ], receipt.optionsSnapshotAt);
  if (receipt.expectedReadScope !== null && receipt.expectedReadScope !== readScope) {
    return c.json({ error: "read_scope_changed" }, 409, { "Cache-Control": "private, no-store" });
  }
  const rest = {
    optionsSnapshotAt: receipt.optionsSnapshotAt,
    readScope,
    user,
    activeXId: activeX ?? null,
    submitBlock: unslottedSubmitBlock(activeX, xIdOptions, xRow),
    initialProfile: initialProfileOf(xRow?.x_name ?? user.name, xRow, user),
    xIdOptions,
    softwareSuggestions: softwareSuggestionsOf(arms),
    iconCandidates: activeX ? iconCandidatesOf(arms) : [],
    channelCandidates: activeX ? channelCandidatesOf(arms) : [],
    eventQuery,
  };
  // Options are cut by bytes (after the row page) so the whole response stays <= 64 KiB; nextOffset continues from the cut.
  const fit = takeWithinBytes(
    allOptions,
    MAX_RESPONSE_BYTES - jsonBytes({ ...rest, eventOptions: [], truncated: true, nextOffset: 1000 }),
  );
  const continuation = unslottedContinuation(page, fit.items.length, fit.cut, hasMore);
  const body: UnslottedEntryResponse = {
    ...rest,
    eventOptions: fit.items,
    ...continuation,
  };
  assertResponseBytes(body);
  return c.json(body);
});
