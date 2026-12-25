import { z } from "zod";

/**
 * MIG-0603 U02a — transport inputs for SA-001..003 and SA-040..042.
 *
 * CURRENT reads FormData through String(value ?? "").trim(); the schemas
 * intentionally do NOT reject unknown status values, empty required fields,
 * or a non-"1" toggle. The existing @flamenode/domain/video validators must
 * determine status/required-field errors AFTER the request is normalized.
 * Authorisation, status transitions, and side effects belong to the Hono host.
 */
const formScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]).optional();

export const AdminVideoStatusBodySchema = z.object({
  video_id: formScalar,
  status: formScalar,
  reason: formScalar,
  case_id: formScalar,
  and_next: formScalar,
  force_notify: formScalar,
  void_reason_category: formScalar,
  review_event_id: formScalar,
});

export type AdminVideoStatusBody = z.infer<typeof AdminVideoStatusBodySchema>;

export const ManageVideoStatusBodySchema = z.object({
  event_id: formScalar,
  video_id: formScalar,
  status: formScalar,
  reason: formScalar,
  and_next: formScalar,
});

export type ManageVideoStatusBody = z.infer<typeof ManageVideoStatusBodySchema>;

const text = (value: string | number | boolean | null | undefined): string =>
  String(value ?? "").trim();

// CURRENT reads each FormData flag with === "1", without trimming whitespace.
const flag = (value: string | number | boolean | null | undefined): boolean =>
  String(value ?? "") === "1";

export function normalizeAdminVideoStatusBody(body: AdminVideoStatusBody) {
  const reviewEventId = text(body.review_event_id);
  return {
    videoId: text(body.video_id),
    status: text(body.status),
    reason: text(body.reason),
    caseId: text(body.case_id),
    andNext: flag(body.and_next),
    forceNotify: flag(body.force_notify),
    voidReasonCategory: text(body.void_reason_category),
    // CURRENT silently discards an invalid review filter; it does not deny
    // the status update or allow an oversized filter into the review query.
    adminEventFilter:
      reviewEventId && reviewEventId.length <= 128 ? reviewEventId : undefined,
  };
}

export function normalizeManageVideoStatusBody(body: ManageVideoStatusBody) {
  return {
    eventId: text(body.event_id),
    videoId: text(body.video_id),
    status: text(body.status),
    reason: text(body.reason),
    andNext: flag(body.and_next),
  };
}

/** MIG-0603 U02b: SA-043/044 moderation transport only. CURRENT's shared
 * domain normalizers own enum admission, optional text truncation and dates.
 * Unknown fields (including actor/authority claims) are never passed through.
 */
export const AdminModerationCreateBodySchema = z.object({
  video_id: formScalar,
  case_type: formScalar,
  public_reason: formScalar,
  private_note: formScalar,
  due_at: formScalar,
  related_x_user_id: formScalar,
  video_status: formScalar,
});

export const AdminModerationUpdateBodySchema = z.object({
  // The route's caseId is authoritative; an optional legacy FormData id
  // must agree with that path after CURRENT normalization.
  id: formScalar,
  status: formScalar,
  private_note: formScalar,
  video_status: formScalar,
});
