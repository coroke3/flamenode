/**
 * MIG-0650 U03d-2g: CURRENT SA-085 replacement member row projection.
 *
 * The HTTP host must authenticate/authorize, normalize and fail-close
 * canonical aliases before calling. This builder does not resolve X identities,
 * perform DB I/O, grant any new permission, or write audit/Queue entries.
 *
 * The CURRENT Next callback remains the sole source of member IDs. Build a
 * fresh set so caller snapshots and a second dry-run cannot be mutated.
 */
import type { videoMembers, xUsers } from "@flamenode/db/schema";

type MemberRow = typeof videoMembers.$inferSelect;
type NewXUserRow = typeof xUsers.$inferInsert;

export type ReplacementMemberInput = {
  name: string;
  x_user_id: string;
  role: string;
  comment: string;
};

export function buildVideoMemberReplacementRows(input: {
  videoId: string;
  members: readonly ReplacementMemberInput[];
  existingPublic: readonly MemberRow[];
  permissionCarryByXId: ReadonlyMap<string, MemberRow>;
  existingXIds: ReadonlySet<string>;
  canonicalIdentity: (raw: string | null | undefined) => string;
  normalizeXId: (raw: string | null | undefined) => string;
  generateMemberId: () => string;
}): {
  newXUsers: NewXUserRow[];
  nextMembers: MemberRow[];
} {
  const {
    videoId, members, existingPublic, permissionCarryByXId,
    canonicalIdentity, normalizeXId, generateMemberId,
  } = input;

  // The host supplies normalized, materialized member DTOs and a pure X-ID
  // normalizer. Cache that normalization once and skip the name lookup index
  // when no submitted member can use the name fallback.
  const submittedXIds = members.map((member) => normalizeXId(member.x_user_id) || null);
  const needsNameIndex = submittedXIds.includes(null);
  const existingPublicByXId = new Map<string, MemberRow>();
  const existingPublicByName = new Map<string, MemberRow[]>();
  for (const row of existingPublic) {
    const xId = canonicalIdentity(row.x_user_id);
    if (xId) {
      if (!existingPublicByXId.has(xId)) {
        existingPublicByXId.set(xId, row);
      }
    } else if (needsNameIndex && !row.x_user_id?.trim()) {
      const nameKey = row.name.normalize("NFKC").trim().toLowerCase();
      if (nameKey) {
        const queue = existingPublicByName.get(nameKey);
        if (queue) queue.push(row);
        else existingPublicByName.set(nameKey, [row]);
      }
    }
  }

  const existingXIds = new Set([...input.existingXIds].map((id) => normalizeXId(id)).filter(Boolean));
  const claimedIds = new Set<string>();
  const newXUsers: NewXUserRow[] = [];
  const nextMembers: MemberRow[] = [];
  for (const [index, member] of members.entries()) {
    const xId = submittedXIds[index] ?? null;
    if (xId && !existingXIds.has(xId)) {
      newXUsers.push({
        id: xId,
        x_name: member.name.trim() || `@${xId}`,
        icon_url: null,
        profile_text: null,
        portfolio_contact: null,
        youtube_channel_url: null,
        other_social_links: null,
        creative_start_date: null,
        approval_status: "pending",
      });
      existingXIds.add(xId);
    }

    let previousPublic: MemberRow | undefined;
    if (xId) {
      const candidate = existingPublicByXId.get(xId);
      if (candidate && !claimedIds.has(candidate.id)) {
        previousPublic = candidate;
        claimedIds.add(candidate.id);
      }
    } else {
      const queue = existingPublicByName.get(
        member.name.normalize("NFKC").trim().toLowerCase(),
      );
      while (queue && queue.length > 0) {
        const candidate = queue.shift()!;
        if (!claimedIds.has(candidate.id)) {
          previousPublic = candidate;
          claimedIds.add(candidate.id);
          break;
        }
      }
    }
    const permissionCarry = xId
      ? permissionCarryByXId.get(xId)
      : previousPublic;

    nextMembers.push({
      id: previousPublic?.id ?? generateMemberId(),
      video_id: videoId,
      x_user_id: xId,
      name: member.name.trim() || (xId ? `@${xId}` : ""),
      role: member.role || null,
      comment: member.comment || null,
      order_index: index,
      can_edit: permissionCarry?.can_edit ?? 0,
      is_public_member: 1,
      edit_granted_by_auth_user_id:
        permissionCarry?.edit_granted_by_auth_user_id ?? null,
      edit_granted_at: permissionCarry?.edit_granted_at ?? null,
      edit_updated_at: permissionCarry?.edit_updated_at ?? null,
    });
  }
  return { newXUsers, nextMembers };
}
