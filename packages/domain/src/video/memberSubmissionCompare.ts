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

/** Fast path for unchanged, ordinary scalar member payloads. A mismatch or
 * noncanonical row uses the historical snapshots, preserving their behavior
 * on legacy values and keeping member-list and raw chapter comparisons separate. */
function sameTrimmedString(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && a.trim() === b.trim();
}

function sameMemberPayload(
  left: MemberInput[],
  right: MemberInput[],
  includeChapters: boolean,
): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (!a || !b ||
        !sameTrimmedString(a.name, b.name) ||
        typeof a.x_user_id !== "string" || typeof b.x_user_id !== "string" ||
        normalizeXId(a.x_user_id) !== normalizeXId(b.x_user_id) ||
        !sameTrimmedString(a.role, b.role) ||
        !sameTrimmedString(a.comment, b.comment)) return false;
    if (!includeChapters) continue;
    const ac = a.chapters ?? [];
    const bc = b.chapters ?? [];
    if (!Array.isArray(ac) || !Array.isArray(bc) || ac.length !== bc.length) return false;
    for (let j = 0; j < ac.length; j++) {
      const x = ac[j];
      const y = bc[j];
      if (!x || !y ||
          !sameTrimmedString(x.time, y.time) ||
          !sameTrimmedString(x.label, y.label) ||
          !sameTrimmedString(x.note, y.note)) return false;
    }
  }
  return true;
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
 * noncanonical keys or scalar values (including nonfinite numbers).
 * A mismatch also uses that snapshot: returning immediately could hide a
 * malformed later row that CURRENT would still visit before comparing. */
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
  if (left.size !== right.size) return fallback();
  for (const [index, leftChapters] of left) {
    if (!right.has(index)) return fallback();
    const rightChapters = right.get(index);
    if (!Array.isArray(leftChapters) || !Array.isArray(rightChapters)) return fallback();
    if (leftChapters.length !== rightChapters.length) return fallback();
    for (let i = 0; i < leftChapters.length; i++) {
      const a = leftChapters[i];
      const b = rightChapters[i];
      if (!a || !b ||
          !Number.isFinite(a.time_seconds) || !Number.isFinite(b.time_seconds) ||
          !Number.isFinite(a.order_index) || !Number.isFinite(b.order_index) ||
          typeof a.label !== "string" || typeof b.label !== "string" ||
          typeof a.note !== "string" || typeof b.note !== "string") return fallback();
      if (a.time_seconds !== b.time_seconds || a.order_index !== b.order_index ||
          a.label !== b.label || a.note !== b.note) return fallback();
    }
  }
  return false;
}

export function memberListPayloadChanged(
  baseline: MemberSubmissionBaseline,
  submitted: MemberSubmissionBaseline,
): boolean {
  if (sameMemberPayload(baseline.members, submitted.members, false)) return false;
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
    (!sameMemberPayload(baseline.members, submitted.members, true) &&
      memberComparableSnapshot(baseline.members) !== memberComparableSnapshot(submitted.members)) ||
    chapterMapsChanged(baseline.chaptersByIndex, submitted.chaptersByIndex)
  );
}

export function memberChaptersPayloadChanged(
  baseline: MemberSubmissionBaseline,
  submitted: MemberSubmissionBaseline,
): boolean {
  return chapterMapsChanged(baseline.chaptersByIndex, submitted.chaptersByIndex);
}
