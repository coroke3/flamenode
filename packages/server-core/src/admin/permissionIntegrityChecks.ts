import { sql } from "drizzle-orm";
import type { ServerCoreDb as DB } from "../db.ts";
import {
  DANGEROUS_PERMISSION_KEYS,
  PERMISSION_DEFINITIONS,
  type PermissionKey,
} from "@flamenode/domain/auth/permissions";
import {
  getPresetPermissions,
  type EventStaffPreset,
} from "@flamenode/domain/auth/permissions/presets";
import {
  resolveStaffPermissionKeys,
  safeParseCustomPermissionKeys,
} from "@flamenode/domain/auth/permissions/resolver";
import { makeCheck, type IntegrityCheckResult, type IntegrityIssue } from "./integrityChecks.ts";

const DISPLAY_LIMIT = 50;
const CUSTOM_JSON_MAX_ROWS = 100;
const CUSTOM_JSON_MAX_TRANSFER_BYTES = 48 * 1024;
const CUSTOM_JSON_ROW_ENVELOPE_BYTES = 256;
const CUSTOM_JSON_HEADER_ENVELOPE_BYTES = 1024;

export class IntegrityCheckUnavailableError extends Error {
  constructor() { super("integrity_check_unavailable"); this.name = "IntegrityCheckUnavailableError"; }
}

function decodeCustomTextHex(value: unknown): string {
  if (typeof value !== "string" || value.length > CUSTOM_JSON_MAX_TRANSFER_BYTES ||
      value.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/i.test(value)) throw new IntegrityCheckUnavailableError();
  const bytes = new Uint8Array(value.length / 2);
  // The complete hex alphabet has already been validated above. Decode
  // directly from code units rather than creating and parsing one string
  // per byte. ASCII a-f and A-F share the same low five bits.
  for (let i = 0; i < bytes.length; i += 1) {
    const high = value.charCodeAt(i * 2);
    const low = value.charCodeAt(i * 2 + 1);
    bytes[i] = ((high <= 57 ? high - 48 : (high & 31) + 9) << 4) |
      (low <= 57 ? low - 48 : (low & 31) + 9);
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (decoded.includes("\0")) throw new IntegrityCheckUnavailableError();
    return decoded;
  } catch {
    throw new IntegrityCheckUnavailableError();
  }
}

/** Unmounted U05 successor: stop admission at 101 custom identities, return an explicit header even when empty, and withhold payload on refusal. */
export const STAGED_CUSTOM_PERMISSION_RECEIPT_SQL = `WITH candidates AS MATERIALIZED (
  SELECT rowid AS rid FROM event_staff WHERE permission_preset = 'custom' LIMIT ${CUSTOM_JSON_MAX_ROWS + 1}
), cardinality AS MATERIALIZED (
  SELECT count(*) AS selected_count FROM candidates
), sized AS MATERIALIZED (
  SELECT c.rid,
    COALESCE(length(CAST(s.id AS BLOB)), 0) + COALESCE(length(CAST(s.event_id AS BLOB)), 0) +
    COALESCE(length(CAST(s.x_user_id AS BLOB)), 0) + COALESCE(length(CAST(s.custom_permission_keys_json AS BLOB)), 0) AS raw_bytes,
    CASE WHEN typeof(s.id) = 'text' AND instr(CAST(s.id AS BLOB), X'00') = 0
      AND typeof(s.event_id) = 'text' AND instr(CAST(s.event_id AS BLOB), X'00') = 0
      AND typeof(s.x_user_id) = 'text' AND instr(CAST(s.x_user_id AS BLOB), X'00') = 0
      AND (s.custom_permission_keys_json IS NULL OR
        (typeof(s.custom_permission_keys_json) = 'text' AND instr(CAST(s.custom_permission_keys_json AS BLOB), X'00') = 0))
      THEN 1 ELSE 0 END AS storage_ok
  FROM cardinality n CROSS JOIN candidates c CROSS JOIN event_staff s ON s.rowid = c.rid
  WHERE n.selected_count <= ${CUSTOM_JSON_MAX_ROWS}
), totals AS MATERIALIZED (
  SELECT coalesce(sum(raw_bytes), 0) AS raw_bytes, coalesce(min(storage_ok), 1) AS storage_ok FROM sized
), header AS MATERIALIZED (
  SELECT n.selected_count, min(t.raw_bytes, ${CUSTOM_JSON_MAX_TRANSFER_BYTES + 1}) AS raw_bytes,
    CASE WHEN n.selected_count <= ${CUSTOM_JSON_MAX_ROWS} AND t.storage_ok = 1
      AND ${CUSTOM_JSON_HEADER_ENVELOPE_BYTES} + ${CUSTOM_JSON_ROW_ENVELOPE_BYTES} * n.selected_count + 2 * t.raw_bytes <= ${CUSTOM_JSON_MAX_TRANSFER_BYTES} THEN 1 ELSE 0 END AS complete
  FROM cardinality n CROSS JOIN totals t
)
SELECT 0 AS kind, 0 AS seq, h.selected_count AS total_count, h.raw_bytes AS total_raw_bytes, h.complete,
  NULL AS id_hex, NULL AS event_id_hex, NULL AS x_user_id_hex, NULL AS custom_permission_keys_json_hex FROM header h
UNION ALL
SELECT 1, row_number() OVER (ORDER BY z.rid), NULL, NULL, NULL,
  hex(CAST(s.id AS BLOB)), hex(CAST(s.event_id AS BLOB)), hex(CAST(s.x_user_id AS BLOB)),
  CASE WHEN s.custom_permission_keys_json IS NULL THEN NULL ELSE hex(CAST(s.custom_permission_keys_json AS BLOB)) END
FROM header h CROSS JOIN sized z CROSS JOIN event_staff s ON s.rowid = z.rid
WHERE h.complete = 1
ORDER BY kind, seq`;

/** Staged only: an explicit header distinguishes an empty set from a lost result. */
export type StagedCustomPermissionRow = {
  id: string; event_id: string; x_user_id: string;
  permission_preset: "custom"; custom_permission_keys_json: string | null;
};
export function decodeStagedCustomPermissionReceipt(rawRows: unknown): StagedCustomPermissionRow[] {
  const fail = (): never => { throw new IntegrityCheckUnavailableError(); };
  try {
    const fields = ["kind", "seq", "total_count", "total_raw_bytes", "complete", "id_hex", "event_id_hex", "x_user_id_hex", "custom_permission_keys_json_hex"];
    const read = (row: unknown): unknown[] => {
      if (!row || typeof row !== "object") return fail();
      const positional = Array.isArray(row);
      if (positional && Object.getOwnPropertyDescriptor(row, "length")?.value !== fields.length) return fail();
      return fields.map((name, index) => {
        const value = Object.getOwnPropertyDescriptor(row, positional ? String(index) : name);
        if (!value || !Object.hasOwn(value, "value")) return fail();
        return value.value;
      });
    };
    if (!Array.isArray(rawRows)) return fail();
    // Use one own-data length receipt throughout validation and iteration.
    const length = Object.getOwnPropertyDescriptor(rawRows, "length")?.value;
    if (typeof length !== "number" || !Number.isSafeInteger(length) ||
        length < 1 || length > CUSTOM_JSON_MAX_ROWS + 1) return fail();
    // Do not invoke an accessor installed on the result array itself. Row-field
    // descriptors are checked by read(); the array's row slots need the same
    // own-data-property guarantee before retrieving their values.
    const rowAt = (index: number): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(rawRows, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, "value")) return fail();
      return descriptor.value;
    };
    const [kind, seq, count, rawBytes, complete, ...headerPayload] = read(rowAt(0));
    if (kind !== 0 || seq !== 0 || complete !== 1 ||
        typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > CUSTOM_JSON_MAX_ROWS ||
        typeof rawBytes !== "number" || !Number.isSafeInteger(rawBytes) || rawBytes < 0 ||
        length !== count + 1 || headerPayload.some(value => value !== null) ||
        CUSTOM_JSON_HEADER_ENVELOPE_BYTES + CUSTOM_JSON_ROW_ENVELOPE_BYTES * count + 2 * rawBytes > CUSTOM_JSON_MAX_TRANSFER_BYTES) return fail();
    const result: StagedCustomPermissionRow[] = [];
    const seen = new Set<string>();
    let observed = 0;
    for (let index = 1; index < length; index += 1) {
      const [rowKind, rowSeq, rowCount, rowBytes, rowComplete, id, eventId, xId, json] = read(rowAt(index));
      if (rowKind !== 1 || rowSeq !== index || rowCount !== null || rowBytes !== null || rowComplete !== null ||
          typeof id !== "string" || typeof eventId !== "string" || typeof xId !== "string" ||
          (json !== null && typeof json !== "string")) return fail();
      observed += (id.length + eventId.length + xId.length + (json?.length ?? 0)) / 2;
      if (observed > rawBytes) return fail();
      const decodedId = decodeCustomTextHex(id);
      if (seen.has(decodedId)) return fail();
      seen.add(decodedId);
      result.push({ id: decodedId, event_id: decodeCustomTextHex(eventId), x_user_id: decodeCustomTextHex(xId),
        permission_preset: "custom", custom_permission_keys_json: json === null ? null : decodeCustomTextHex(json) });
    }
    if (observed !== rawBytes) return fail();
    return result;
  } catch {
    return fail();
  }
}

function text(value: unknown): string {
  return value == null ? "" : String(value);
}

function staffHref(eventId: string): string {
  return `/manage/events/${encodeURIComponent(eventId)}/staff`;
}

function finalizeJsCheck(
  id: string,
  title: string,
  severity: IntegrityCheckResult["severity"],
  description: string,
  count: number,
  issues: IntegrityIssue[],
  recommendation: string,
): IntegrityCheckResult | null {
  if (count === 0) return null;
  return {
    id,
    title,
    area: "event_staff",
    severity,
    description,
    count,
    issues,
    moreCount: Math.max(0, count - issues.length),
    recommendation,
  };
}

export async function buildPermissionIntegrityChecks(
  db: DB,
  selectedId?: string,
): Promise<IntegrityCheckResult[]> {
  const ownerResolved = resolveStaffPermissionKeys({
    permission_preset: "owner",
    custom_permission_keys_json: null,
  });
  const ownerMissingPermissions = getPresetPermissions("owner").filter(
    (key) => !ownerResolved.has(key),
  );
  const managerResolved = resolveStaffPermissionKeys({
    permission_preset: "manager",
    custom_permission_keys_json: null,
  });
  const managerDangerousPermissions = DANGEROUS_PERMISSION_KEYS.filter((key) =>
    managerResolved.has(key),
  );

  const [sqlChecks, duplicateX, staffRowsRaw] = await Promise.all([
    Promise.all([
      (!selectedId || selectedId === "staff_missing_subject_ids") ? makeCheck({
        db,
        id: "staff_missing_subject_ids",
        area: "event_staff",
        title: "X ID が空",
        severity: "danger",
        description: "スタッフ行に紐づく X ID がありません。",
        from: sql`event_staff`,
        where: sql`x_user_id IS NULL OR trim(x_user_id) = ''`,
        sampleSelect: {
          id: sql<string>`id`,
          event_id: sql<string>`event_id`,
          display_name: sql<string>`display_name`,
        },
        recommendation: "スタッフ行を削除するか、識別子を設定してください。",
        mapIssue: (row) => ({
          id: text(row.id),
          title: text(row.display_name) || "未設定",
          description: `event:${text(row.event_id)}`,
          adminHref: staffHref(text(row.event_id)),
        }),
      }) : Promise.resolve(null),
      (!selectedId || selectedId === "staff_custom_without_keys") ? makeCheck({
        db,
        id: "staff_custom_without_keys",
        area: "event_staff",
        title: "custom なのに custom_permission_keys_json が空",
        severity: "warning",
        description: "custom プリセットなのに追加キーがありません。",
        from: sql`event_staff`,
        where: sql`permission_preset = 'custom' AND (custom_permission_keys_json IS NULL OR trim(custom_permission_keys_json) = '' OR trim(custom_permission_keys_json) = '[]')`,
        sampleSelect: {
          id: sql<string>`id`,
          event_id: sql<string>`event_id`,
          x_user_id: sql<string>`x_user_id`,
        },
        recommendation: "custom_permission_keys_json を設定するかプリセットを変更してください。",
        mapIssue: (row) => ({
          id: text(row.id),
          title: `@${text(row.x_user_id) || "—"}`,
          description: `event:${text(row.event_id)}`,
          adminHref: staffHref(text(row.event_id)),
        }),
      }) : Promise.resolve(null),
      (!selectedId || selectedId === "staff_non_custom_with_custom_json") ? makeCheck({
        db,
        id: "staff_non_custom_with_custom_json",
        area: "event_staff",
        title: "custom 以外なのに custom_permission_keys_json あり",
        severity: "info",
        description: "プリセットと custom JSON が併存しています。",
        from: sql`event_staff`,
        where: sql`permission_preset <> 'custom' AND custom_permission_keys_json IS NOT NULL AND trim(custom_permission_keys_json) <> '' AND trim(custom_permission_keys_json) <> '[]'`,
        sampleSelect: {
          id: sql<string>`id`,
          event_id: sql<string>`event_id`,
          x_user_id: sql<string>`x_user_id`,
          permission_preset: sql<string>`permission_preset`,
        },
        recommendation: "不要な custom_permission_keys_json を削除してください。",
        mapIssue: (row) => ({
          id: text(row.id),
          title: `@${text(row.x_user_id) || "—"}`,
          description: `${text(row.permission_preset)} / event:${text(row.event_id)}`,
          adminHref: staffHref(text(row.event_id)),
        }),
      }) : Promise.resolve(null),
    ]),
    (!selectedId || selectedId === "staff_duplicate_x_per_event") ? db
      .select({
        event_id: sql<string>`event_id`,
        x_user_id: sql<string>`x_user_id`,
        c: sql<number>`COUNT(*)`,
        total_count: sql<number>`COUNT(*) OVER()`,
      })
      .from(sql`event_staff`)
      .where(sql`x_user_id IS NOT NULL AND trim(x_user_id) <> ''`)
      .groupBy(sql`event_id`, sql`x_user_id`)
      .having(sql`COUNT(*) > 1`)
      .limit(DISPLAY_LIMIT) : Promise.resolve([]),
    // The no-selection compatibility helper retains CURRENT's mixed prefix.
    // The per-ID custom API filters in SQL and returns only a complete bounded
    // ASCII-hex receipt; overflow never becomes a partial clean result.
    (!selectedId) ? db
      .select({
        id: sql<string>`id`,
        event_id: sql<string>`event_id`,
        x_user_id: sql<string>`x_user_id`,
        permission_preset: sql<string>`permission_preset`,
        custom_permission_keys_json: sql<string | null>`CASE WHEN permission_preset = 'custom' THEN custom_permission_keys_json ELSE NULL END`,
      })
      .from(sql`event_staff`)
      .where(sql`permission_preset IN ('owner', 'manager', 'custom')`)
      .limit(500)
      : selectedId === "staff_custom_json_invalid" ? (() => {
        const rowBytes = sql<number>`COALESCE(length(CAST(id AS BLOB)), 0)
          + COALESCE(length(CAST(event_id AS BLOB)), 0)
          + COALESCE(length(CAST(x_user_id AS BLOB)), 0)
          + COALESCE(length(CAST(custom_permission_keys_json AS BLOB)), 0)`;
        const textSafe = sql<number>`CASE WHEN
          typeof(id) = 'text' AND instr(CAST(id AS BLOB), X'00') = 0
          AND typeof(event_id) = 'text' AND instr(CAST(event_id AS BLOB), X'00') = 0
          AND typeof(x_user_id) = 'text' AND instr(CAST(x_user_id AS BLOB), X'00') = 0
          AND (custom_permission_keys_json IS NULL OR
            (typeof(custom_permission_keys_json) = 'text'
              AND instr(CAST(custom_permission_keys_json AS BLOB), X'00') = 0))
          THEN 1 ELSE 0 END`;
        const totalCount = sql<number>`COUNT(*) OVER()`;
        const totalRawBytes = sql<number>`SUM(${rowBytes}) OVER()`;
        // Hex fields are ASCII; reserve their exact 2x raw bytes plus a
        // conservative fixed JSON envelope before transferring any payload.
        const complete = sql<number>`CASE WHEN
          ${totalCount} <= ${CUSTOM_JSON_MAX_ROWS}
          AND (2 * ${totalRawBytes}
            + ${CUSTOM_JSON_ROW_ENVELOPE_BYTES} * ${totalCount}
            + ${CUSTOM_JSON_HEADER_ENVELOPE_BYTES}) <= ${CUSTOM_JSON_MAX_TRANSFER_BYTES}
          AND MIN(${textSafe}) OVER() = 1
          THEN 1 ELSE 0 END`;
        return db.select({
          complete,
          total_count: sql<number>`CASE WHEN ${totalCount} > ${CUSTOM_JSON_MAX_ROWS}
            THEN ${CUSTOM_JSON_MAX_ROWS + 1} ELSE ${totalCount} END`,
          total_raw_bytes: sql<number>`CASE WHEN ${totalRawBytes} > ${CUSTOM_JSON_MAX_TRANSFER_BYTES}
            THEN ${CUSTOM_JSON_MAX_TRANSFER_BYTES + 1} ELSE ${totalRawBytes} END`,
          id_hex: sql<string | null>`CASE WHEN ${complete} = 1 THEN hex(CAST(id AS BLOB)) ELSE NULL END`,
          event_id_hex: sql<string | null>`CASE WHEN ${complete} = 1 THEN hex(CAST(event_id AS BLOB)) ELSE NULL END`,
          x_user_id_hex: sql<string | null>`CASE WHEN ${complete} = 1 THEN hex(CAST(x_user_id AS BLOB)) ELSE NULL END`,
          custom_permission_keys_json_hex: sql<string | null>`CASE WHEN ${complete} = 1
            AND custom_permission_keys_json IS NOT NULL
            THEN hex(CAST(custom_permission_keys_json AS BLOB)) ELSE NULL END`,
        })
          .from(sql`event_staff`)
          .where(sql`permission_preset = 'custom'`)
          .limit(CUSTOM_JSON_MAX_ROWS);
      })() : Promise.resolve([]),
  ]);
  type CustomJsonReceipt = {
    complete: number; total_count: number; total_raw_bytes: number;
    id_hex: string | null; event_id_hex: string | null; x_user_id_hex: string | null;
    custom_permission_keys_json_hex: string | null;
  };
  type StaffDiagnosticRow = {
    id: string; event_id: string; x_user_id: string;
    permission_preset: EventStaffPreset; custom_permission_keys_json: string | null;
  };
  const staffRows: StaffDiagnosticRow[] = selectedId === "staff_custom_json_invalid"
    ? (() => {
      const rows = staffRowsRaw as unknown as CustomJsonReceipt[];
      if (!Array.isArray(rows) || rows.length > CUSTOM_JSON_MAX_ROWS) {
        throw new IntegrityCheckUnavailableError();
      }
      if (rows.length === 0) return [];
      const totalRawBytes = rows[0]?.total_raw_bytes;
      if (typeof totalRawBytes !== "number" || !Number.isSafeInteger(totalRawBytes) ||
          totalRawBytes < 0 || 2 * totalRawBytes + CUSTOM_JSON_ROW_ENVELOPE_BYTES * rows.length +
            CUSTOM_JSON_HEADER_ENVELOPE_BYTES > CUSTOM_JSON_MAX_TRANSFER_BYTES ||
          rows.some((row) => !row || typeof row !== "object" ||
            row.complete !== 1 || row.total_count !== rows.length ||
            row.total_raw_bytes !== totalRawBytes)) {
        throw new IntegrityCheckUnavailableError();
      }
      let observedRawBytes = 0;
      const seenIds = new Set<string>();
      const decoded: StaffDiagnosticRow[] = [];
      for (const row of rows) {
        const { id_hex, event_id_hex, x_user_id_hex, custom_permission_keys_json_hex } = row;
        if (typeof id_hex !== "string" || typeof event_id_hex !== "string" ||
            typeof x_user_id_hex !== "string" ||
            (custom_permission_keys_json_hex !== null && typeof custom_permission_keys_json_hex !== "string")) {
          throw new IntegrityCheckUnavailableError();
        }
        // ASCII hex carries exactly two characters per stored byte. Check
        // cumulative receipt weight before allocating/decoding the next row.
        observedRawBytes += (id_hex.length + event_id_hex.length + x_user_id_hex.length +
          (custom_permission_keys_json_hex?.length ?? 0)) / 2;
        if (observedRawBytes > totalRawBytes) throw new IntegrityCheckUnavailableError();
        const id = decodeCustomTextHex(id_hex);
        if (seenIds.has(id)) throw new IntegrityCheckUnavailableError();
        seenIds.add(id);
        decoded.push({
          id,
          event_id: decodeCustomTextHex(event_id_hex),
          x_user_id: decodeCustomTextHex(x_user_id_hex),
          permission_preset: "custom",
          custom_permission_keys_json: custom_permission_keys_json_hex === null
            ? null : decodeCustomTextHex(custom_permission_keys_json_hex),
        });
      }
      if (observedRawBytes !== totalRawBytes) throw new IntegrityCheckUnavailableError();
      return decoded;
    })()
    : staffRowsRaw as unknown as StaffDiagnosticRow[];

  // Keep the established three-result compatibility Promise.all shape used by the
  // CURRENT optimization contract. Selected preset reads remain one D1 statement.
  const [ownerRows, managerRows] = await Promise.all([
    // Lead-approved U05 exception: preset-only checks need no custom JSON.
    // Count all matching rows in D1 and transfer only 50 stable issue samples.
    selectedId === "staff_owner_missing_permissions" && ownerMissingPermissions.length > 0 ? db
      .select({
        id: sql<string>`id`,
        event_id: sql<string>`event_id`,
        x_user_id: sql<string>`x_user_id`,
        total_count: sql<number>`COUNT(*) OVER()`,
      })
      .from(sql`event_staff`)
      .where(sql`permission_preset = 'owner'`)
      .orderBy(sql`id`)
      .limit(DISPLAY_LIMIT) : Promise.resolve([]),
    selectedId === "staff_manager_has_dangerous_permissions" && managerDangerousPermissions.length > 0 ? db
      .select({
        id: sql<string>`id`,
        event_id: sql<string>`event_id`,
        x_user_id: sql<string>`x_user_id`,
        total_count: sql<number>`COUNT(*) OVER()`,
      })
      .from(sql`event_staff`)
      .where(sql`permission_preset = 'manager'`)
      .orderBy(sql`id`)
      .limit(DISPLAY_LIMIT) : Promise.resolve([]),
  ]);

  const ownerIssues: IntegrityIssue[] = ownerRows.map((row) => ({
    id: text(row.id),
    title: `@${text(row.x_user_id) || "—"}`,
    description: `不足: ${ownerMissingPermissions.join(", ")}`,
    adminHref: staffHref(text(row.event_id)),
  }));
  const managerIssues: IntegrityIssue[] = managerRows.map((row) => ({
    id: text(row.id),
    title: `@${text(row.x_user_id) || "—"}`,
    description: `危険権限: ${managerDangerousPermissions.join(", ")}`,
    adminHref: staffHref(text(row.event_id)),
  }));
  const invalidCustomIssues: IntegrityIssue[] = [];
  // SQL preset checks return a full COUNT(*) OVER() plus at most 50 ordered
  // samples. The full Next compatibility helper below retains CURRENT logic.
  let ownerCount = Number(ownerRows[0]?.total_count ?? 0);
  let managerCount = Number(managerRows[0]?.total_count ?? 0);
  let invalidCustomCount = 0;

  // The per-ID custom set is complete and strictly decoded before the canonical
  // JS parser runs; no mixed-prefix or provider-replacement ambiguity remains.
  const selectedPreset = selectedId === "staff_custom_json_invalid" ? "custom" : null;
  for (const row of staffRows) {
    const preset = text(row.permission_preset) as EventStaffPreset;
    if (selectedPreset !== null && preset !== selectedPreset) continue;
    const customJson = preset === "custom" ? row.custom_permission_keys_json ?? null : null;

    if (preset === "custom" && customJson && customJson.trim() !== "[]") {
      const parsed = safeParseCustomPermissionKeys(customJson, {
        allowAdminOnly: true,
      });
      if (parsed.length === 0 && ++invalidCustomCount <= DISPLAY_LIMIT) {
        const eventId = text(row.event_id);
        invalidCustomIssues.push({
          id: text(row.id),
          title: `@${text(row.x_user_id) || "—"}`,
          description: `JSON 不正 event:${eventId}`,
          adminHref: staffHref(eventId),
        });
      }
      continue;
    }

    if (preset === "owner" && ownerMissingPermissions.length > 0) {
      if (++ownerCount <= DISPLAY_LIMIT) {
        ownerIssues.push({
          id: text(row.id),
          title: `@${text(row.x_user_id) || "—"}`,
          description: `不足: ${ownerMissingPermissions.join(", ")}`,
          adminHref: staffHref(text(row.event_id)),
        });
      }
      continue;
    }

    if (preset === "manager" && managerDangerousPermissions.length > 0 && ++managerCount <= DISPLAY_LIMIT) {
      managerIssues.push({
        id: text(row.id),
        title: `@${text(row.x_user_id) || "—"}`,
        description: `危険権限: ${managerDangerousPermissions.join(", ")}`,
        adminHref: staffHref(text(row.event_id)),
      });
    }
  }

  const duplicateXCount = Number(duplicateX[0]?.total_count ?? 0);
  const jsChecks = [
    finalizeJsCheck(
      "staff_owner_missing_permissions",
      "owner なのに必要権限が不足",
      "danger",
      "owner プリセットに必要な権限キーが解決できません。",
      ownerCount,
      ownerIssues,
      "プリセット定義を確認してください。",
    ),
    finalizeJsCheck(
      "staff_manager_has_dangerous_permissions",
      "manager なのに危険権限あり",
      "warning",
      "manager に危険権限が含まれています。",
      managerCount,
      managerIssues,
      "危険権限を外してください。",
    ),
    finalizeJsCheck(
      "staff_custom_json_invalid",
      "custom JSON がパース不能",
      "warning",
      "custom_permission_keys_json が壊れています。",
      invalidCustomCount,
      invalidCustomIssues,
      "JSON を修正してください。",
    ),
    duplicateXCount > 0
      ? {
          id: "staff_duplicate_x_per_event",
          title: "同一イベント内で X ID が重複",
          area: "event_staff",
          severity: "danger" as const,
          description: "同じイベントに同一 X ID のスタッフ行が複数あります。",
          count: duplicateXCount,
          issues: duplicateX.map((row) => ({
            id: `${text(row.event_id)}:${text(row.x_user_id)}`,
            title: `@${text(row.x_user_id)}`,
            description: `event:${text(row.event_id)} × ${text(row.c)} 件`,
            adminHref: staffHref(text(row.event_id)),
          })),
          moreCount: Math.max(0, duplicateXCount - duplicateX.length),
          recommendation: "重複行を統合または削除してください。",
        }
      : null,
  ].filter((check): check is IntegrityCheckResult => check !== null);

  return [...sqlChecks.filter((check): check is IntegrityCheckResult => check !== null && check.count > 0), ...jsChecks.filter((check) => !selectedId || check.id === selectedId)];
}

export function formatPermissionKeyLabel(key: PermissionKey): string {
  return PERMISSION_DEFINITIONS[key]?.label ?? key;
}
