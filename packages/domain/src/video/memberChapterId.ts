export function extractVideoMemberIdFromChapterId(
  chapterId: string,
): string | null {
  const id = chapterId.trim();
  if (!id) return null;

  const memberIndex = id.indexOf(":member:");
  const legacyIndex = id.indexOf(":legacy:");

  const indexes = [memberIndex, legacyIndex].filter((index) => index > 0);

  if (indexes.length === 0) {
    return null;
  }

  const markerIndex = Math.min(...indexes);
  const memberId = id.slice(0, markerIndex).trim();

  return memberId || null;
}
