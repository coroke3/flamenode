/** Convert an event's slot-part gap into seconds, preserving CURRENT fallback behavior. */
export function slotPartGapSec(event: {
  readonly slot_part_gap_minutes?: number | null;
}): number {
  const minutes = event?.slot_part_gap_minutes ?? 15;
  if (!Number.isFinite(minutes) || minutes < 0) return 15 * 60;
  const seconds = minutes * 60;
  return Number.isFinite(seconds) ? seconds : 15 * 60;
}
