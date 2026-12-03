import type { EventSlotsViewModel } from "@flamenode/ui";

type ViewerStatusBoardSlot = {
  id: string;
  is_owned_by_viewer?: boolean;
  viewer_relation?: "active" | "unassigned" | "account_other" | "none";
  display_name?: string | null;
  reserved_x_id?: string | null;
  profile_x_user_id?: string | null;
  group_key?: string | null;
};

/**
 * Merge the CURRENT RH-014 revealable identity into the public slot board.
 * The overlay is private to the authenticated account: active/unassigned rows
 * are owned; account_other can reveal the same-account alternate-X identity but
 * never receives ownership or a private group key. Unknown/contradictory
 * relations fail closed. A stale RH-020 public generation cannot accept RH-014.
 */
export function mergeSlotStatusBoardViewer(
  board: NonNullable<EventSlotsViewModel["statusBoard"]> | undefined,
  slots: readonly ViewerStatusBoardSlot[],
  canManageOwnSlots: boolean,
  stalePublicNotice: boolean,
): NonNullable<EventSlotsViewModel["statusBoard"]> | undefined {
  if (!board || !canManageOwnSlots || stalePublicNotice) return board;
  const revealable = new Map(
    slots.filter((slot) => {
      const relation = slot.viewer_relation;
      const relationAllowsOwnership = relation === "active" || relation === "unassigned";
      return (relationAllowsOwnership || relation === "account_other") &&
        slot.is_owned_by_viewer === relationAllowsOwnership;
    }).map((slot) => [slot.id, slot]),
  );
  if (revealable.size === 0) return board;
  let changed = false;
  const nextSlots = board.slots.map((slot) => {
    const privateSlot = revealable.get(slot.id);
    if (!privateSlot || (slot.status !== "reserved" && slot.status !== "submitted")) return slot;
    const ownedByViewer = privateSlot.is_owned_by_viewer === true;
    changed = true;
    return {
      ...slot,
      displayName: privateSlot.display_name ?? slot.displayName,
      // CURRENT mergeViewerSlots preserves independently public identity
      // when an admitted private field is null. Never synthesize one.
      reservedXId: privateSlot.reserved_x_id ?? slot.reservedXId ?? null,
      profileXUserId: privateSlot.profile_x_user_id ?? slot.profileXUserId ?? null,
      // CURRENT public_name grouping is already authoritative in the base.
      groupKey: slot.groupKey ?? (ownedByViewer ? privateSlot.group_key ?? null : null),
      ownedByViewer,
    };
  });
  return changed ? { ...board, slots: nextSlots } : board;
}
