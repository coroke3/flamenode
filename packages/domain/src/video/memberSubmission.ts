import {
  normalizeMemberChapters,
  parseVideoMemberInputs,
  type MemberInput,
  type ParsedMemberChapter,
} from "./memberInputs.ts";

/** Pure SA-086/088/089 form validation reused in CURRENT and Hono. */
export interface ValidatedMemberSubmission {
  members: MemberInput[];
  chaptersByIndex: Map<number, ParsedMemberChapter[]>;
}

export function validateVideoMemberSubmission(
  formData: FormData,
  isCollab: boolean,
): { ok: true; value: ValidatedMemberSubmission } | { ok: false; message: string } {
  // Read only matching values. Iterating every multipart entry can allocate
  // repeatedly for unrelated fields; the existing duplicate policy is unchanged.
  const values = isCollab ? formData.getAll("members_json") : [];
  if (values.length > 1) {
    return { ok: false, message: "合作メンバーの入力が不正です。" };
  }
  const parsed = parseVideoMemberInputs(values[0] ?? null, isCollab);
  if (!parsed.ok) return parsed;

  const chaptersByIndex = new Map<number, ParsedMemberChapter[]>();
  for (let i = 0; i < parsed.members.length; i++) {
    const normalized = normalizeMemberChapters(parsed.members[i], i);
    if (!normalized.ok) return normalized;
    chaptersByIndex.set(i, normalized.chapters);
  }
  return { ok: true, value: { members: parsed.members, chaptersByIndex } };
}

