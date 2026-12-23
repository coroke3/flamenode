/** MIG-0656 U02c: common bound per-event + linked-approved-staff + complete slot snapshot SELECT.
 * Used by unmounted SA-062 / SA-064 write candidates only. The parent router
 * MUST enforce Origin, session/TOS write guard and DB adapter before mounting.
 */
import { resolveStaffPermissionKeys, type StaffPermissionRow } from "./access.ts";
import type { MiddlewareHandler } from "hono";
import { SlotNoBodySchema } from "@flamenode/contracts";
import { sql, type SQL } from "@flamenode/server-core/sql";
import type { AppEnv } from "../../env.ts";
import { BODY_TOO_LARGE_MESSAGE, readAdminJsonBody } from "../admin/body.ts";
import { SLOT_CHUNK_COST_GUARD_SELECT } from "./slotChunkCostGuard.ts";

/** A URL-targeted slot operation accepts zero bytes or a strict empty JSON object. */
export const requireEmptySlotBody: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  const body = await readAdminJsonBody(c.req.raw, { allowEmpty: true }).catch(() => null);
  if (body === null) return c.json({ ok: false, message: "リクエストの読み取りに失敗しました。" }, 503);
  if (body.kind === "too_large") return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
  if (body.kind !== "ok" || !SlotNoBodySchema.safeParse(body.value).success) {
    return c.json({ ok: false, message: "入力エラー" }, 400);
  }
  await next();
};

const SLOT_COLUMNS = [
  "id", "event_id", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "status",
  "updated_at", "version",
] as const;

export type SlotLabelWriteRow = {
  id: string;
  event_id: string;
  reserved_by_user_id: string | null;
  x_user_id: string | null;
  reserved_x_id_snapshot: string | null;
  display_name: string | null;
  slot_label: string | null;
  start_time: number | null;
  // SQLite's DEFAULT 0 does not imply NOT NULL on legacy rows.
  sort_order: number | null;
  reservation_group_id: string | null;
  video_id: string | null;
  status: string;
  updated_at: number;
  version: number;
};

/**
 * 1 D1 pre-read: event exists, approved linked staff grants (101 sentinel),
 * 4 slot-row sentinel and full audit snapshots. Together with writeGuard's
 * actor identity and CostGuard settings this fits the three-read S3 ceiling.
 */
export const SLOT_BATCH_WRITE_SNAPSHOT_SQL = `
  SELECT
    (SELECT id FROM events WHERE id = ? LIMIT 1) AS exists_id,
    (SELECT json_group_array(json_object(
      'permission_preset', staff.permission_preset,
      'custom_permission_keys_json', staff.custom_permission_keys_json
    )) FROM (
      SELECT es.permission_preset, es.custom_permission_keys_json
      FROM event_staff es
      INNER JOIN x_user_account_links l ON l.x_user_id = es.x_user_id
      INNER JOIN x_users x ON x.id = l.x_user_id
      WHERE es.event_id = ? AND l.auth_user_id = ?
        AND x.approval_status = 'approved'
      ORDER BY es.x_user_id ASC
      LIMIT 101
    ) staff) AS staff_json,
    (SELECT json_group_array(json_object(
      ${SLOT_COLUMNS.map((name) => "'" + name + "', s.\"" + name + "\"").join(",\n      ")}
    )) FROM (
      SELECT s.* FROM slots s
      WHERE s.event_id = ? AND s.id IN
        (SELECT value FROM json_each(?))
      LIMIT 4
    ) s) AS slots_json,
    ${SLOT_CHUNK_COST_GUARD_SELECT}
`;

/** JSON1 can decode an unpaired UTF-16 surrogate into malformed UTF-8
 * TEXT. Never use such a receipt as a strict audit before-image or CAS
 * witness. Valid pairs, NULs, legacy whitespace and U+FFFD stay unchanged.
 */
export function isLosslessAuditText(value: unknown): value is string {
  return typeof value === "string" &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

/** The SELECT projects all fourteen audit columns, not just the CAS fields.
 * Missing/extra fields or non-round-trippable integers must never be audited
 * as if they were a complete before-image. Preserve raw nullable text and
 * legacy status strings; operation-specific eligibility is checked separately.
 */
export function isCompleteSlotAuditRow(item: unknown): item is SlotLabelWriteRow {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const row = item as Record<string, unknown>;
  if (Object.keys(row).length !== SLOT_COLUMNS.length ||
      !SLOT_COLUMNS.every(key => Object.prototype.hasOwnProperty.call(row, key))) return false;
  const nullableText = [
    "reserved_by_user_id", "x_user_id", "reserved_x_id_snapshot",
    "display_name", "slot_label", "reservation_group_id", "video_id",
  ];
  return isLosslessAuditText(row.id) && row.id.length > 0 &&
    isLosslessAuditText(row.event_id) && row.event_id.length > 0 &&
    isLosslessAuditText(row.status) &&
    nullableText.every(key => row[key] === null || isLosslessAuditText(row[key])) &&
    (row.start_time === null || Number.isSafeInteger(row.start_time)) &&
    (row.sort_order === null || Number.isSafeInteger(row.sort_order)) &&
    Number.isSafeInteger(row.updated_at) &&
    Number.isSafeInteger(row.version) && (row.version as number) >= 0;
}

export function parseSlotRows(value: string | null): SlotLabelWriteRow[] {
  if (value !== null && typeof value !== "string") throw new Error("slot_label_invalid_snapshot");
  const parsed: unknown = JSON.parse(value ?? "[]");
  if (!Array.isArray(parsed) || parsed.length > 3 || parsed.some(item => !isCompleteSlotAuditRow(item))) {
    throw new Error("slot_label_invalid_snapshot");
  }
  return parsed as SlotLabelWriteRow[];
}

export function canUpdateEventLabels(
  role: string | null | undefined,
  rawGrants: string | null,
): boolean {
  // CURRENT's admin snapshot short-circuits staff enumeration. A privileged
  // admin must not be denied by the 101-row staff sentinel.
  if (role === "admin") return true;
  const parsed: unknown = JSON.parse(rawGrants ?? "[]");
  if (!Array.isArray(parsed) || parsed.length > 100) {
    throw new Error("slot_label_staff_rows_truncated");
  }
  return parsed.some((item) => item && typeof item === "object" &&
    resolveStaffPermissionKeys(item as StaffPermissionRow).has("event.slots"));
}


/**
 * MIG-0656 U03r: lock down the scoped authorization snapshot in the SAME
 * D1 atomic batch as the slot mutation. A permission preset downgrade, linked
 * X-account approval loss or event deletion after the earlier Hono pre-read
 * must fail closed BEFORE any slot/strict-audit/Queue statement executes.
 * It also verifies the actor's persisted user role, non-banned state, and
 * initial TOS acceptance AND CURRENT-equivalent latest-published-major
 * terms acceptance via user mirror or user_tos_consents. Session expiry
 * and token invalidation remain independent parent Auth.js concerns.
 *
 * This checks the *exact* effective approved-staff row JSON from the SELECT
 * (including the 101-row sentinel) rather than reimplementing custom/alias
 * permission evaluation in SQL. SQLite IS is NULL-safe.
 * This duplicates only the current major-terms acceptance predicate of
 * middleware/writeOrigin.ts loadTosState; changes there require parity review.
 * The request's session and CostGuard gates remain the parent's responsibility.
 */
export function buildSlotChunkScopeAssertion(input: {
  eventId: string; actorUserId: string; actorRole: string; staffJson: string | null;
}): SQL {
  const { eventId, actorUserId, actorRole, staffJson } = input;
  if (!eventId || !actorUserId ||
      (actorRole !== "admin" && actorRole !== "user" && actorRole !== "moderator") ||
      typeof staffJson !== "string") {
    throw new Error("slot_chunk_invalid_scope_assertion");
  }
  return sql`
    SELECT CASE WHEN
      EXISTS(SELECT 1 FROM events WHERE id = ${eventId})
      AND EXISTS(
        SELECT 1 FROM "user" u WHERE u.id = ${actorUserId}
          AND u.role IS ${actorRole}
          AND u.is_banned IS 0 AND u.is_tos_accepted IS 1
          -- CURRENT writeGuard: a newly published major TOS requires a
          -- matching/newer accepted mirror or explicit consent. It must
          -- remain accepted at D1 batch time, not only at HTTP guard time.
          AND (
            NOT EXISTS (
              SELECT 1 FROM terms_versions
              WHERE severity = 'major' AND published_at IS NOT NULL
            )
            OR EXISTS (
              SELECT 1 FROM terms_versions latest
              WHERE latest.id = (
                SELECT id FROM terms_versions
                WHERE severity = 'major' AND published_at IS NOT NULL
                ORDER BY published_at DESC, updated_at DESC LIMIT 1
              )
              AND (
                EXISTS (
                  SELECT 1 FROM terms_versions accepted
                  WHERE accepted.id = u.accepted_terms_version_id
                    AND accepted.published_at IS NOT NULL
                    AND (
                      accepted.id = latest.id
                      OR accepted.published_at > latest.published_at
                    )
                )
                OR EXISTS (
                  SELECT 1 FROM user_tos_consents consent
                  JOIN terms_versions accepted ON accepted.id = consent.terms_version_id
                  WHERE consent.user_id = u.id
                    AND accepted.published_at IS NOT NULL
                    AND (
                      accepted.id = latest.id
                      OR accepted.published_at > latest.published_at
                    )
                )
              )
            )
          )
      )
      AND (
        SELECT json_group_array(json_object(
          'permission_preset', staff.permission_preset,
          'custom_permission_keys_json', staff.custom_permission_keys_json
        )) FROM (
          SELECT es.permission_preset, es.custom_permission_keys_json
          FROM event_staff es
          JOIN x_user_account_links l ON l.x_user_id = es.x_user_id
          JOIN x_users x ON x.id = l.x_user_id
          WHERE es.event_id = ${eventId} AND l.auth_user_id = ${actorUserId}
            AND x.approval_status = 'approved'
          ORDER BY es.x_user_id ASC
          LIMIT 101
        ) staff
      ) IS ${staffJson}
      THEN 1 ELSE json_extract('slot-chunk-scope-changed', '$') END
  `;
}

/**
 * MIG-0656 U04c: reject Auth.js session invalidation/expiry BETWEEN the
 * original parent middleware read and the atomic D1 slot/audit/Queue batch.
 * This assertion is part of the existing batch; it is not an extra preread.
 * Only a bound token is used; never write a session token to logs or audit.
 */
export function buildSlotChunkSessionAssertion(actorUserId: string, sessionToken: string | null): SQL {
  if (!actorUserId || typeof sessionToken !== "string" ||
      sessionToken.length === 0 || sessionToken.length > 4096) {
    throw new Error("slot_chunk_invalid_session_assertion");
  }
  return sql`
    SELECT CASE WHEN EXISTS (
      SELECT 1 FROM "session" s
      WHERE s."sessionToken" = ${sessionToken}
        AND s."userId" = ${actorUserId}
        AND typeof(s."expires") = 'integer'
        AND s."expires" <= 9007199254740991 -- Number.MAX_SAFE_INTEGER
        -- Avoid Julian-day floating subtraction and truncation at the strict
        -- millisecond boundary. Both clock reads share SQLite's statement time.
        AND s."expires" > (CAST(strftime('%s', 'now') AS INTEGER) * 1000
          + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER))
    ) THEN 1 ELSE json_extract('slot-chunk-session-revoked', '$') END
  `;
}
