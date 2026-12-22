/** MIG-0657 U01f — shared membership checks for a bounded reservation group.
 * DB load, group ID lookup, sorting, status/CAS, audit and authorization
 * are deliberately outside this pure helper. Preserve CURRENT's error text.
 */
export function assertBoundedSlotGroupIntegrity<
  Row extends {
    id: string;
    event_id: string;
    reserved_by_user_id: string | null;
    reserved_x_id_snapshot: string | null;
  },
>(rows: readonly Row[], anchor: Row, maxRows: number): void {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1) {
    throw new Error("連続枠の完全な状態を確認できませんでした。");
  }
  if (!Array.isArray(rows) || !anchor || typeof anchor !== "object") {
    throw new Error("連続枠の完全な状態を確認できませんでした。");
  }
  const anchorId = anchor.id;
  if (typeof anchorId !== "string" || anchorId.length === 0) {
    throw new Error("連続枠の完全な状態を確認できませんでした。");
  }
  const anchorEventId = anchor.event_id;
  const anchorReservedByUserId = anchor.reserved_by_user_id;
  const anchorReservedXIdSnapshot = anchor.reserved_x_id_snapshot;
  if (rows.length > maxRows) {
    throw new Error(
      `連続枠が上限 ${maxRows} 件を超えています。運営へ連絡してください。`,
    );
  }
  if (rows.length === 0) {
    throw new Error("連続枠の完全な状態を確認できませんでした。");
  }
  const seenIds = new Set<string>();
  let hasAnchor = false;
  let hasMixedState = false;
  for (let index = 0; index < rows.length; index += 1) {
    if (!Object.hasOwn(rows, index)) {
      throw new Error("連続枠の完全な状態を確認できませんでした。");
    }
    const row = rows[index];
    if (!row || typeof row !== "object") {
      throw new Error("連続枠の完全な状態を確認できませんでした。");
    }
    const rowId = row.id;
    if (typeof rowId !== "string" || rowId.length === 0 || seenIds.has(rowId)) {
      throw new Error("連続枠の完全な状態を確認できませんでした。");
    }
    seenIds.add(rowId);
    if (rowId === anchorId) hasAnchor = true;
    if (
      row.event_id !== anchorEventId ||
      row.reserved_by_user_id !== anchorReservedByUserId ||
      row.reserved_x_id_snapshot !== anchorReservedXIdSnapshot
    ) {
      hasMixedState = true;
    }
  }
  if (!hasAnchor) {
    throw new Error("連続枠の完全な状態を確認できませんでした。");
  }
  if (hasMixedState) {
    throw new Error("連続枠に別の利用者または状態が混在しています。");
  }
}
