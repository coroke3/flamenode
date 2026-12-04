/**
 * MIG-0656 U03a: read-only / UNMOUNTED SA-056/057 submitted-slot selection.
 *
 * CURRENT: src/lib/actions/slot-admin-danger.ts. SA-056 force-releases
 * submitted rows to available, clearing owner and video; SA-057 removes the
 * video but retains the reservation. Neither deletes the video record.
 *
 * This is ONLY a post-authorization snapshot validator. A future handler MUST
 * use Origin-first session + TOS/writeGuard + CostGuard + event.slots permission
 * BEFORE interpreting existence, then atomically recheck raw group membership,
 * slot snapshots, video snapshot and ALL submitted video references in the
 * SAME D1 mutateWithAudit batch. Never use this read-time detach decision
 * without same-batch reference-count and CAS assertions.
 */
import { MAX_SLOTS_PER_VIDEO } from "@flamenode/domain/slots/limits";
import { resolveSlotReservationSubject } from "@flamenode/domain/slots/reservationGroups";
import { isCompleteSlotAuditRow, type SlotLabelWriteRow } from "./slotWriteScopedRead.ts";
import type { SubmittedVideoAuditBefore } from "./slotSubmittedVideoAudit.ts";

export type SubmittedDangerKind = "force-release" | "keep-reservation";
export type SubmittedVideoBefore = {
  id: string;
  scheduling_type: string | null;
  updated_at: number;
};
export type SubmittedDangerSelection =
  | {
      ok: true;
      rows: SlotLabelWriteRow[];
      groupId: string | null;
      videoId: string | null;
      videoBefore: SubmittedVideoBefore | null;
      /** Validated complete videos before-image, required for strict video audits. */
      videoAuditBefore?: SubmittedVideoAuditBefore | null;
      shouldDetachVideoSchedulingAtRead: boolean;
      /** Fully validated read-time submitted references; MUST be CAS checked inside batch. */
      submittedVideoRefIds: string[];
    }
  | { ok: false; message: string };

const CHANGED = "提出グループの状態が変わりました。画面を更新して再試行してください。";
const MIXED = "提出グループの予約情報または作品が一致しないため中止しました。";
const FORCE_MIXED = "対象グループに状態・予約者・作品の異なる枠が混在しています。";
const FORCE_ANCHOR_CHANGED = "指定した枠の状態が変わりました。再試行してください。";
const FORCE_MISSING_VIDEO = "提出済み枠に紐づく作品が見つからないため、安全のため解放を中止しました。";
const FORCE_REF_LIMIT = "作品に紐づく提出済み枠数が上限を超えているため、安全のため解放を中止しました。";

function completeRow(row: unknown, eventId: string): row is SlotLabelWriteRow {
  return isCompleteSlotAuditRow(row) && row.id === row.id.trim() &&
    row.id.length > 0 && row.event_id === eventId;
}

type SubmittedDangerGroupInput = {
  kind: SubmittedDangerKind;
  eventId: string;
  slotId: string;
  anchor: SlotLabelWriteRow | null;
  /** Up to 21 rows with the anchor's exact RAW group key, including sentinel. */
  groupedRows: readonly SlotLabelWriteRow[];
};
type SubmittedDangerVideoInput = {
  /** Not looked up when anchor.video_id is blank for SA-056. */
  videoBefore: SubmittedVideoBefore | null;
  videoAuditBefore?: SubmittedVideoAuditBefore | null;
  /** Up to 21 rows with matching video_id and status submitted. */
  submittedVideoRefs: readonly { id: string }[];
};
export type SubmittedDangerGroupSelection =
  | { ok: true; kind: SubmittedDangerKind; rows: SlotLabelWriteRow[]; groupId: string | null; videoId: string | null }
  | { ok: false; message: string };

export function selectSubmittedDangerGroup(input: SubmittedDangerGroupInput): SubmittedDangerGroupSelection {
  const { kind, eventId, slotId, anchor } = input;
  if ((kind !== "force-release" && kind !== "keep-reservation") ||
      typeof eventId !== "string" || !eventId.trim() ||
      eventId !== eventId.trim() || typeof slotId !== "string" ||
      !slotId.trim() || slotId !== slotId.trim()) {
    return { ok: false, message: CHANGED };
  }
  if (!anchor) return { ok: false, message: "対象の枠が見つかりません。" };
  if (!completeRow(anchor, eventId) || anchor.id !== slotId) {
    return { ok: false, message: CHANGED };
  }
  if (anchor.status !== "submitted") return { ok: false, message: kind === "force-release"
    ? "提出済みの枠だけ強制解放できます。" : "提出済みの枠だけを操作できます。" };

  const rawGroup = anchor.reservation_group_id;
  // CURRENT uses JS trim() to classify a group, then exact stored equality
  // to select its members. SQLite trim() is NOT Unicode-equivalent.
  const groupId = rawGroup?.trim() || null;
  const rows = groupId ? [...input.groupedRows] : [anchor];
  if (rows.length < 1 || rows.length > MAX_SLOTS_PER_VIDEO) {
    return { ok: false, message: kind === "force-release"
      ? `一度に強制解放できる枠は ${MAX_SLOTS_PER_VIDEO} 件までです。` : CHANGED };
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (!completeRow(row, eventId) || seen.has(row.id) ||
        (groupId !== null && row.reservation_group_id !== rawGroup)) {
      return { ok: false, message: CHANGED };
    }
    seen.add(row.id);
  }
  const matchedAnchor = rows.find(row => row.id === slotId);
  if (!matchedAnchor) return { ok: false, message: kind === "force-release" ? FORCE_ANCHOR_CHANGED : CHANGED };
  // Separate structural failure from valid rows with mixed reservation state.
  if (rows.some(row => row.status !== "submitted" ||
      row.reserved_by_user_id !== anchor.reserved_by_user_id ||
      row.x_user_id !== anchor.x_user_id || row.video_id !== anchor.video_id)) {
    return { ok: false, message: kind === "force-release" ? FORCE_MIXED : MIXED };
  }
  // Retain TARGET's stricter snapshot/display-name checks.
  if (rows.some(row => row.reserved_x_id_snapshot !== anchor.reserved_x_id_snapshot ||
      row.display_name !== anchor.display_name)) {
    return { ok: false, message: MIXED };
  }
  // The two reads must agree on every canonical audit column, even if
  // a legacy writer changed a label or timestamp without bumping version.
  // Both rows have already passed the exact fourteen-column validator.
  if (Object.keys(anchor).some(key =>
    matchedAnchor[key as keyof SlotLabelWriteRow] !== anchor[key as keyof SlotLabelWriteRow])) {
    return { ok: false, message: CHANGED };
  }

  if (kind === "keep-reservation") {
    // Reuse CURRENT SA-057's strict reservation subject validator.
    const resolved = resolveSlotReservationSubject(
      rows.map(row => ({ ...row, status: "submitted" as const })),
    );
    if (!resolved.ok || resolved.subject.reservedByUserId !==
        anchor.reserved_by_user_id?.trim()) {
      return { ok: false, message: "提出グループの予約情報が不整合なため中止しました。" };
    }
  }

  const videoId = anchor.video_id?.trim() || null;
  if (!videoId && kind === "keep-reservation") {
    return { ok: false, message: "提出済み枠に紐づく作品が見つかりません。" };
  }
  return { ok: true, kind, rows, groupId, videoId };
}

/** Complete an admitted group using the video/reference receipt. The
 * mutation builder still verifies all group/video facts in the same batch. */
export function completeSubmittedDangerSelection(
  group: Extract<SubmittedDangerGroupSelection, { ok: true }>,
  input: SubmittedDangerVideoInput,
): SubmittedDangerSelection {
  const { kind, rows, groupId, videoId } = group;
  if (!videoId) {
    return {
      ok: true, rows, groupId, videoId: null,
      videoBefore: null, videoAuditBefore: null,
      shouldDetachVideoSchedulingAtRead: false,
      submittedVideoRefIds: [],
    };
  }
  const video = input.videoBefore;
  if (!video || video.id !== videoId ||
      !Number.isSafeInteger(video.updated_at)) {
    return { ok: false, message: kind === "force-release" && !video ? FORCE_MISSING_VIDEO
      : "提出済み枠に紐づく作品が見つからないため中止しました。" };
  }

  const refs = input.submittedVideoRefs;
  if (Array.isArray(refs) && refs.length > MAX_SLOTS_PER_VIDEO) {
    return { ok: false, message: kind === "force-release" ? FORCE_REF_LIMIT
      : "作品を参照する提出済み枠が上限を超えているため中止しました。" };
  }
  const invalidRefs = "作品を参照する提出済み枠が上限を超えているため中止しました。";
  if (!Array.isArray(refs)) return { ok: false, message: invalidRefs };
  const refIds = new Set<string>();
  const submittedVideoRefIds: string[] = [];
  // Each index must carry an explicit receipt. Validate and collect once,
  // retaining the original reference order for the later atomic assertion.
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index];
    if (!Object.prototype.hasOwnProperty.call(refs, index) ||
        !ref || typeof ref.id !== "string" || !ref.id.trim() || refIds.has(ref.id)) {
      return { ok: false, message: invalidRefs };
    }
    refIds.add(ref.id);
    submittedVideoRefIds.push(ref.id);
  }
  // Data corruption or an incomplete read should never falsely make the
  // video eligible for manual scheduling. A CAS assertion is still required.
  if (rows.some(row => !refIds.has(row.id))) {
    return { ok: false, message: "作品の提出枠参照が不整合なため中止しました。" };
  }
  const selectedIds = new Set(rows.map(row => row.id));
  return {
    ok: true, rows, groupId, videoId, videoBefore: video,
    videoAuditBefore: input.videoAuditBefore ?? null,
    submittedVideoRefIds,
    shouldDetachVideoSchedulingAtRead:
      video.scheduling_type === "slotted" &&
      submittedVideoRefIds.every(id => selectedIds.has(id)),
  };
}

/** Compatibility entry point for existing pure callers. */
export function selectSubmittedDangerSnapshot(
  input: SubmittedDangerGroupInput & SubmittedDangerVideoInput,
): SubmittedDangerSelection {
  const group = selectSubmittedDangerGroup(input);
  return group.ok ? completeSubmittedDangerSelection(group, input) : group;
}
