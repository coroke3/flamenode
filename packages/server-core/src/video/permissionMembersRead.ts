import { sql } from "drizzle-orm";
import { videoMembers } from "@flamenode/db/schema";
import { MAX_VIDEO_MEMBERS, MAX_VIDEO_HIDDEN_EDITORS } from "@flamenode/domain/video/atomicLimits";
import { normalizeXId } from "@flamenode/domain/xid";
import { compareSqliteBinaryText, toVideoMemberSnapshotRow } from "./memberSetSnapshot.ts";
import type { ServerCoreDb } from "../db.ts";

type MemberRow = typeof videoMembers.$inferSelect;
type MemberReadReceipt =
  | (MemberRow & { row_kind: 0; hidden_count: null })
  | { row_kind: 1; hidden_count: number | null }
  | { row_kind: 2; id: string; name: string | null; hidden_count: null };

type GrantProfile = { id: string; approval_status: string | null };

export type PermissionMembersRead =
  | { ok: false; message: string }
  | {
      ok: true;
      existingRows: MemberRow[];
      rowsByXid: Map<string, MemberRow[]>;
      currentHiddenEditorCount: number;
      /** Present only when the Hono caller requests the fused profile read. */
      grantProfiles?: GrantProfile[];
    };

/**
 * SA-082..084: bounded snapshot of the selected collaborators and hidden-editor
 * count. The write caller must re-check these reads with the permission-set
 * and hidden-count CAS guards in the SAME atomic D1 mutation batch.
 */
export async function loadPermissionMembersRead(
  db: ServerCoreDb,
  videoId: string,
  xids: readonly string[],
  grantXids?: readonly string[],
): Promise<PermissionMembersRead> {
  const xidsPayload = JSON.stringify(xids);
  const existingRowLimit = MAX_VIDEO_MEMBERS + MAX_VIDEO_HIDDEN_EDITORS + 1;
  // Hono can acquire the grant-profile snapshot in the same D1 statement.
  // Preserve the legacy member-only query, empty-grant path and bounded
  // case-folded selection. LIMIT 0 avoids profile evaluation on overflow.
  const grantProfileLimit = grantXids?.length ? grantXids.length + 1 : 0;
  const grantXidsPayload = JSON.stringify(grantXids ?? []);
  // The staged fused path must only accept identities selected by its
  // actual SQL predicates. SQLite's built-in lower() folds ASCII, not JS
  // Unicode case mappings, trimming or leading @ removal. Capture the sets
  // before the provider await; do not widen a malformed receipt by applying
  // normalizeXId(), which is intentionally used later by the planner.
  const sqliteLower = (value: string) => value.replace(/[A-Z]/g, char => char.toLowerCase());
  const selectedXids = grantXids === undefined ? null : new Set(xids.map(sqliteLower));
  const selectedGrantXids = grantXids === undefined ? null : new Set(grantXids.map(sqliteLower));
  // Tagged UNION reuses id/name for profile ID/status, not member snapshots.
  const profileProjection = grantProfileLimit === 0 ? sql`` : sql`
    UNION ALL
    SELECT 2, id, NULL, NULL, approval_status, NULL, NULL,
           NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM (
      SELECT id, approval_status FROM x_users
      WHERE lower(id) IN (
        SELECT lower(CAST(value AS TEXT)) FROM json_each(${grantXidsPayload})
      )
      LIMIT CASE WHEN (SELECT COUNT(*) FROM selected) >= ${existingRowLimit}
                 THEN 0 ELSE ${grantProfileLimit} END
    )
  `;
  // One D1 read, one SQLite snapshot. Return raw selected columns (not
  // JSON-encoded member TEXT) plus exactly one count receipt even when no
  // member matches. Materialize at most 201 selected rows once; the overflow
  // sentinel preserves the earlier fail-closed path without counting editors.
  const receipts = await db.all<MemberReadReceipt>(sql`
    WITH selected AS MATERIALIZED (
      SELECT id, video_id, x_user_id, name, role, comment,
             order_index, can_edit, is_public_member,
             edit_granted_by_auth_user_id, edit_granted_at, edit_updated_at
      FROM video_members
      WHERE video_id = ${videoId} AND x_user_id IS NOT NULL
        AND lower(x_user_id) IN (
          SELECT lower(CAST(value AS TEXT)) FROM json_each(${xidsPayload})
        )
      LIMIT ${existingRowLimit}
    )
    SELECT 0 AS row_kind, selected.*, NULL AS hidden_count FROM selected
    UNION ALL
    SELECT 1, NULL, NULL, NULL, NULL, NULL, NULL,
           NULL, NULL, NULL, NULL, NULL, NULL,
           CASE WHEN (SELECT COUNT(*) FROM selected) >= ${existingRowLimit} THEN NULL
                ELSE (SELECT COUNT(*) FROM video_members
                      WHERE video_id = ${videoId} AND is_public_member = 0)
           END
  ${profileProjection}
  `);
  const existingRows: MemberRow[] = [];
  const selectedIds = new Set<string>();
  const grantProfiles: GrantProfile[] = [];
  const profileIds = new Set<string>();
  let selectedHiddenEditorCount = 0;
  let currentHiddenEditorCount: number | null | undefined;
  if (!Array.isArray(receipts) || receipts.length > existingRowLimit + 1 + grantProfileLimit) {
    throw new Error("permission_members_read_invalid_receipt");
  }
  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== "object") {
      throw new Error("permission_members_read_invalid_receipt");
    }
    if (receipt.row_kind === 1) {
      if (currentHiddenEditorCount !== undefined ||
          (receipt.hidden_count !== null &&
            (!Number.isSafeInteger(receipt.hidden_count) || receipt.hidden_count < 0))) {
        throw new Error("permission_members_read_invalid_receipt");
      }
      currentHiddenEditorCount = receipt.hidden_count;
    } else if (receipt.row_kind === 2 && receipt.hidden_count === null) {
      if (grantProfiles.length >= grantProfileLimit ||
          typeof receipt.id !== "string" || profileIds.has(receipt.id) ||
          !selectedGrantXids?.has(sqliteLower(receipt.id)) ||
          (receipt.name !== null && typeof receipt.name !== "string")) {
        throw new Error("permission_members_read_invalid_receipt");
      }
      profileIds.add(receipt.id);
      grantProfiles.push({ id: receipt.id, approval_status: receipt.name });
    } else if (receipt.row_kind === 0 && receipt.hidden_count === null) {
      const { row_kind: _, hidden_count: __, ...row } = receipt;
      // Raw D1 receipts must obey the projection's scope, PK uniqueness and
      // scalar schema before any permission plan can consume their before-image.
      if (typeof row.id !== "string" || row.video_id !== videoId ||
          typeof row.x_user_id !== "string" || selectedIds.has(row.id) ||
          (selectedXids !== null && !selectedXids.has(sqliteLower(row.x_user_id))) ||
          typeof row.name !== "string" ||
          [row.role, row.comment, row.edit_granted_by_auth_user_id].some(
            (value) => value !== null && typeof value !== "string",
          ) ||
          ![row.order_index, row.can_edit, row.is_public_member].every(Number.isFinite) ||
          [row.edit_granted_at, row.edit_updated_at].some(
            (value) => value !== null && !Number.isFinite(value),
          )) {
        throw new Error("permission_members_read_invalid_receipt");
      }
      selectedIds.add(row.id);
      if (row.is_public_member === 0) selectedHiddenEditorCount++;
      existingRows.push(toVideoMemberSnapshotRow(row));
    } else {
      throw new Error("permission_members_read_invalid_receipt");
    }
  }
  if (existingRows.length > existingRowLimit || currentHiddenEditorCount === undefined ||
      (currentHiddenEditorCount === null) !== (existingRows.length === existingRowLimit) ||
      (currentHiddenEditorCount === null && grantProfiles.length !== 0) ||
      (currentHiddenEditorCount !== null && currentHiddenEditorCount < selectedHiddenEditorCount)) {
    throw new Error("permission_members_read_invalid_receipt");
  }
  if (currentHiddenEditorCount === null) {
    return {
      ok: false,
      message: "同じ X ID の権限行が多すぎるため、安全に更新できません。重複データを整理してください。",
    };
  }

  const rowsByXid = new Map<string, MemberRow[]>();
  for (const row of existingRows) {
    const key = normalizeXId(row.x_user_id ?? "");
    if (!key) continue;
    const current = rowsByXid.get(key) ?? [];
    current.push(row);
    rowsByXid.set(key, current);
  }
  for (const rows of rowsByXid.values()) {
    rows.sort(
      (left, right) =>
        right.is_public_member - left.is_public_member ||
        right.can_edit - left.can_edit ||
        compareSqliteBinaryText(left.id, right.id),
    );
  }

  return {
    ok: true, existingRows, rowsByXid, currentHiddenEditorCount,
    ...(grantXids === undefined ? {} : { grantProfiles }),
  };
}
