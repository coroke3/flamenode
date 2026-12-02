import { normalizeXId } from "../xid/format.ts";
import type { MemberInput, ParsedMemberChapter } from "./memberInputs.ts";

export interface MemberSubmissionBaseline {
  members: MemberInput[];
  chaptersByIndex: Map<number, ParsedMemberChapter[]>;
}

/** Compare member identity/profile fields only; chapters have their own permission gate. */
function memberListComparableSnapshot(members: MemberInput[]): string {
  return JSON.stringify(
    members.map((member) => ({
      name: member.name.trim(),
      x_user_id: normalizeXId(member.x_user_id),
      role: member.role.trim(),
      comment: member.comment.trim(),
    })),
  );
}

function memberComparableSnapshot(members: MemberInput[]): string {
  return JSON.stringify(
    members.map((member) => ({
      name: member.name.trim(),
      x_user_id: normalizeXId(member.x_user_id),
      role: member.role.trim(),
      comment: member.comment.trim(),
      chapters: (member.chapters ?? []).map((chapter) => ({
        time: chapter.time.trim(),
        label: chapter.label.trim(),
        note: chapter.note.trim(),
      })),
    })),
  );
}

function chaptersByIndexSnapshot(chaptersByIndex: Map<number, ParsedMemberChapter[]>): string {
  const rows: Array<{ index: number; chapters: ParsedMemberChapter[] }> = [];
  for (const [index, chapters] of chaptersByIndex.entries()) {
    rows.push({ index, chapters });
  }
  rows.sort((left, right) => left.index - right.index);
  return JSON.stringify(
    rows.map((row) => ({
      index: row.index,
      chapters: row.chapters.map((chapter) => ({
        time_seconds: chapter.time_seconds,
        label: chapter.label,
        note: chapter.note,
        order_index: chapter.order_index,
      })),
    })),
  );
}

/** Canonical member-index maps are order-independent. Compare their
 * existing scalar rows directly rather than sorting and serializing two
 * complete snapshots. Preserve the historical JSON comparison for legacy
 * noncanonical keys or scalar values (including nonfinite numbers). */
function chapterMapsChanged(
  left: Map<number, ParsedMemberChapter[]>,
  right: Map<number, ParsedMemberChapter[]>,
): boolean {
  const fallback = () => chaptersByIndexSnapshot(left) !== chaptersByIndexSnapshot(right);
  for (const index of left.keys()) {
    if (!Number.isSafeInteger(index) || index < 0) return fallback();
  }
  for (const index of right.keys()) {
    if (!Number.isSafeInteger(index) || index < 0) return fallback();
  }
  if (left.size !== right.size) return true;
  for (const [index, leftChapters] of left) {
    if (!right.has(index)) return true;
    const rightChapters = right.get(index);
    if (!Array.isArray(leftChapters) || !Array.isArray(rightChapters)) return fallback();
    if (leftChapters.length !== rightChapters.length) return true;
    for (let i = 0; i < leftChapters.length; i++) {
      const a = leftChapters[i];
      const b = rightChapters[i];
      if (!a || !b ||
          !Number.isFinite(a.time_seconds) || !Number.isFinite(b.time_seconds) ||
          !Number.isFinite(a.order_index) || !Number.isFinite(b.order_index) ||
          typeof a.label !== "string" || typeof b.label !== "string" ||
          typeof a.note !== "string" || typeof b.note !== "string") return fallback();
      if (a.time_seconds !== b.time_seconds || a.order_index !== b.order_index ||
          a.label !== b.label || a.note !== b.note) return true;
    }
  }
  return false;
}

export function memberListPayloadChanged(
  baseline: MemberSubmissionBaseline,
  submitted: MemberSubmissionBaseline,
): boolean {
  return (
    memberListComparableSnapshot(baseline.members) !==
    memberListComparableSnapshot(submitted.members)
  );
}

export function memberSubmissionPayloadChanged(
  baseline: MemberSubmissionBaseline,
  submitted: MemberSubmissionBaseline,
): boolean {
  return (
    memberComparableSnapshot(baseline.members) !==
      memberComparableSnapshot(submitted.members) ||
    chapterMapsChanged(baseline.chaptersByIndex, submitted.chaptersByIndex)
  );
}

export function memberChaptersPayloadChanged(
  baseline: MemberSubmissionBaseline,
  submitted: MemberSubmissionBaseline,
): boolean {
  return chapterMapsChanged(baseline.chaptersByIndex, submitted.chaptersByIndex);
}
