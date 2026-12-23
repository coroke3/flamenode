import { and, asc, eq, getTableColumns, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { eventStaff, notificationOutbox, slots, users, xIdentityRequests, xUserAccountLinks, xUserAliases, xUsers } from "@flamenode/db/schema";
import { EVENT_STAFF_PRESETS } from "@flamenode/domain/auth/permissions/presets";
import { resolveStaffPermissionKeys } from "@flamenode/domain/auth/permissions/resolver";
import type { SessionUserLike } from "@flamenode/domain/video";
import { resolveXIdLinkRequestAuthorization, type XAuthorizationEvidence } from "../auth/ownership.ts";
import {
  buildXIdentityDecisionFields,
  decideCanonicalXUserResolution,
  isRetryableXIdMutationError,
  normalizeXId,
  processedXIdRequestMessage,
  validateXIdentityRequestShape,
} from "@flamenode/domain/xid";
import { canAutoBindUnassignedReservation } from "@flamenode/domain/slots/reservationBind";
import type { ServerCoreDb } from "../db.ts";
import { formatOpsActorSection, overlayNotificationActorActiveX, type NotificationActor } from "../notifications/actor.ts";
import { escapeDiscordMention, type DiscordBlock } from "../notifications/discordText.ts";
import { assertValidWebhookPayload, sanitizeDiscordThreadName } from "../notifications/xidRequestChannel.ts";
import { assertCondition, mutateWithAudit, planAtomicAuditMutationBudget, type AtomicAuditMutationInput } from "../audit/mutate.ts";
import {
  readCanonicalPreloadedActorJson,
  readCanonicalPreloadedAuditSettings,
  snapshotPreloadedAuditContext,
} from "../audit/logger.ts";
import { D1_MAX_BATCH_QUERIES, D1_MAX_BIND_PARAMETERS, D1_RESERVED_CALLER_QUERIES, planD1AuditMutationBudget } from "../audit/mutateBudget.ts";
import { buildStaticRebuildQueueBatch, STATIC_REBUILD_BULK_UPSERT_ROWS } from "../staticRebuild/enqueue.ts";
import type { EnqueueStaticRebuildInput } from "../staticRebuild/types.ts";
import type { QueueWakeHostLoader } from "../ports.ts";
import { expectedRowCondition } from "../audit/expectedRowCondition.ts";
import { isApprovedLinkedXUser } from "../auth/approvedX.ts";
import { resolveCanonicalXUserResolutions } from "./requestIdentity.ts";

/** Recheck the exact pending request used to prepare a decision and its audit. */
export function pendingXIdRequestSnapshotCondition(request: typeof xIdentityRequests.$inferSelect) {
  return and(
    eq(xIdentityRequests.id, request.id),
    eq(xIdentityRequests.status, "pending"),
    // A pending row can still change, including through FK SET NULL.
    expectedRowCondition({ expectedCurrent: request }),
  )!;
}

/**
 * SA-091 rejection: pending-status and full before-image CAS with strict
 * atomic audit input. Hosts authorize and read the request first, then build the optional
 * outbox statements. This planner performs no reads, writes, or Queue wakes.
 * Audit attribution is explicit: never infer a selected X from actorUserId
 * or replace null. The CURRENT and TARGET hosts own their attribution policy.
 */
export function planXIdLinkRejection(
  db: ServerCoreDb,
  input: {
    request: typeof xIdentityRequests.$inferSelect;
    actorUserId: string;
    actorXUserId: string | null;
    reason: string;
    now: number;
    notificationStatements: readonly BatchItem<"sqlite">[];
  },
): AtomicAuditMutationInput {
  const { request, actorUserId, actorXUserId, reason, now, notificationStatements } = input;
  if (request.status !== "pending" || request.request_type === "merge" || request.request_type === "revert_merge") {
    throw new Error("Invalid link-request rejection plan");
  }
  const decisionReason = reason || "X ID申請を却下";
  const decisionFields = buildXIdentityDecisionFields({
    decidedByAuthUserId: actorUserId,
    decisionReason,
    decidedAt: now,
  });
  const update = {
    status: "rejected" as const,
    updated_at: now,
    ...decisionFields,
  };
  return {
    mutationStatements: [
      db.update(xIdentityRequests).set(update).where(
        pendingXIdRequestSnapshotCondition(request),
      ),
      ...notificationStatements,
    ],
    expectedMutationChanges: [1, ...notificationStatements.map(() => null)],
    audits: [{
      table_name: "x_identity_requests",
      target_id: request.id,
      operation: "UPDATE",
      before: { ...request },
      after: { ...request, ...update },
      actor_user_id: actorUserId,
      actor_x_user_id: actorXUserId,
      reason: decisionReason,
      context: "x-identity-request",
      retention_class: "long_audit",
    }],
  };
}

/**
 * SA-090 alias approval: assemble the CURRENT conditional insert and its
 * audit entry. Host authorization, canonical/linked identity reads and the
 * surrounding pending-request CAS remain in the host transaction.
 * A zero-row insert must abort the atomic batch; this helper never executes it.
 */
export function planXIdAliasApproval(
  db: ServerCoreDb,
  input: {
    targetXUserId: string;
    submittedXUserId: string;
    actorUserId: string;
    actorXUserId: string | null;
  },
) {
  const { targetXUserId, submittedXUserId, actorUserId, actorXUserId } = input;
  const alias = { x_user_id: targetXUserId, alias_x_id: submittedXUserId };
  // The host's preceding reads are advisory. This exact conditional INSERT
  // rejects a concurrent canonical/alias collision or loss of target approval.
  return {
    statement: db.run(sql`
      INSERT INTO x_user_aliases (x_user_id, alias_x_id)
      SELECT ${targetXUserId}, ${submittedXUserId}
      WHERE EXISTS (
        SELECT 1 FROM x_users
        WHERE id = ${targetXUserId}
          AND approval_status = 'approved'
      )
      AND NOT EXISTS (
        SELECT 1 FROM x_users
        WHERE lower(trim(ltrim(trim(id), '@'))) = lower(${submittedXUserId})
      )
      AND NOT EXISTS (
        SELECT 1 FROM x_user_aliases
        WHERE lower(trim(ltrim(trim(alias_x_id), '@'))) = lower(${submittedXUserId})
      )
    `),
    expectedChanges: 1 as const,
    audit: {
      table_name: "x_user_aliases",
      target_id: `${targetXUserId}:${submittedXUserId}`,
      operation: "CREATE",
      before: null,
      after: alias,
      actor_user_id: actorUserId,
      actor_x_user_id: actorXUserId,
      reason: "X名義の別名申請を承認",
      context: "x-identity-request",
      retention_class: "long_audit",
    } satisfies AtomicAuditMutationInput["audits"][number],
  };
}

/**
 * SA-090 canonical X user approval: plan a new row or re-approve the
 * exact previously read row. An already approved row needs no mutation.
 * Hosts retain canonical resolution, link/request CAS and batch execution.
 */
export function planXIdCanonicalApproval(
  db: ServerCoreDb,
  input: {
    effectiveXUserId: string;
    xUser: typeof xUsers.$inferSelect | null;
    actorUserId: string;
    actorXUserId: string | null;
  },
): {
  statement: BatchItem<"sqlite">;
  expectedChanges: 1;
  audit: AtomicAuditMutationInput["audits"][number];
} | null {
  const { effectiveXUserId, xUser, actorUserId, actorXUserId } = input;
  if (!xUser) {
    const newXUser = {
      id: effectiveXUserId,
      x_name: `@${effectiveXUserId}`,
      icon_url: null,
      profile_text: null,
      portfolio_contact: null,
      youtube_channel_url: null,
      other_social_links: null,
      creative_start_date: null,
      approval_status: "approved" as const,
    };
    return {
      statement: db.insert(xUsers).values(newXUser),
      expectedChanges: 1,
      audit: {
        table_name: "x_users",
        target_id: effectiveXUserId,
        operation: "CREATE",
        before: null,
        after: newXUser,
        actor_user_id: actorUserId,
        actor_x_user_id: actorXUserId,
        reason: "新規X名義申請を承認",
        context: "x-identity-request",
        retention_class: "long_audit",
      },
    };
  }
  if (xUser.approval_status === "approved") return null;
  return {
    statement: db
      .update(xUsers)
      .set({ approval_status: "approved" })
      .where(expectedRowCondition({ expectedCurrent: xUser })),
    expectedChanges: 1,
    audit: {
      table_name: "x_users",
      target_id: effectiveXUserId,
      operation: "UPDATE",
      before: { ...xUser },
      after: { ...xUser, approval_status: "approved" },
      actor_user_id: actorUserId,
      actor_x_user_id: actorXUserId,
      reason: "既存X名義の連携申請を承認",
      context: "x-identity-request",
      retention_class: "long_audit",
    },
  };
}

/**
 * SA-090 initial Active X selection: preserve the CURRENT full-row CAS and
 * notification actor overlay. A missing user or existing selection is a no-op.
 * The host owns all authorization, account linking and batch execution.
 */
export function planXIdInitialActiveSelection(
  db: ServerCoreDb,
  input: {
    authUser: typeof users.$inferSelect | null;
    effectiveXUserId: string;
    requestedAuthUserId: string;
    xName: string | null;
    actorUserId: string;
    actorXUserId: string | null;
  },
): {
  statement: BatchItem<"sqlite">;
  expectedChanges: 1;
  audit: AtomicAuditMutationInput["audits"][number];
  notificationActiveX: { activeXId: string; activeXName: string | null };
} | null {
  const { authUser, effectiveXUserId, requestedAuthUserId, xName, actorUserId, actorXUserId } = input;
  if (!authUser || authUser.active_x_user_id) return null;
  const afterUser = { ...authUser, active_x_user_id: effectiveXUserId };
  return {
    statement: db
      .update(users)
      .set({ active_x_user_id: effectiveXUserId })
      .where(expectedRowCondition({ expectedCurrent: authUser })),
    expectedChanges: 1,
    audit: {
      table_name: "user",
      target_id: requestedAuthUserId,
      operation: "UPDATE",
      before: { ...authUser },
      after: afterUser,
      actor_user_id: actorUserId,
      actor_x_user_id: actorXUserId,
      reason: "初回連携X名義をアクティブに設定",
      context: "x-identity-request",
      retention_class: "normal",
    },
    notificationActiveX: {
      activeXId: effectiveXUserId,
      activeXName: xName ?? `@${effectiveXUserId}`,
    },
  };
}

/**
 * SA-090 account-link insertion: plan the exact CURRENT owner row and audit.
 * Hosts retain authorization, duplicate-link reads and owner/provenance
 * construction. Never upsert: a concurrent duplicate must fail the batch,
 * not overwrite a manager/owner role or the original request provenance.
 */
export function planXIdAccountLinkInsert(
  db: ServerCoreDb,
  input: {
    link: typeof xUserAccountLinks.$inferSelect & {
      link_role: "owner";
      created_by_request_id: string;
    };
    actorUserId: string;
    actorXUserId: string | null;
  },
): {
  statement: BatchItem<"sqlite">;
  expectedChanges: 1;
  audit: AtomicAuditMutationInput["audits"][number];
} {
  const { link, actorUserId, actorXUserId } = input;
  return {
    statement: db.insert(xUserAccountLinks).values(link),
    expectedChanges: 1,
    audit: {
      table_name: "x_user_account_links",
      target_id: `${link.x_user_id}:${link.auth_user_id}`,
      operation: "CREATE",
      before: null,
      after: link,
      actor_user_id: actorUserId,
      actor_x_user_id: actorXUserId,
      reason: "X名義と認証ユーザーを連携",
      context: "x-identity-request",
      retention_class: "long_audit",
    },
  };
}

/**
 * SA-090 duplicate pending request cancellation: share the exact decision
 * fields and strict audit snapshot. The host retains its sibling selection,
 * full pending-snapshot CAS, expected-one assertion and atomic batch ordering.
 */
export function planXIdSiblingCancellation(input: {
  sibling: typeof xIdentityRequests.$inferSelect;
  actorUserId: string;
  actorXUserId: string | null;
  reason: "同一X IDの重複pending申請を取り消す";
  now: number;
}) {
  const { sibling, actorUserId, actorXUserId, reason, now } = input;
  const update = {
    status: "cancelled" as const,
    updated_at: now,
    ...buildXIdentityDecisionFields({
      decidedByAuthUserId: actorUserId,
      decisionReason: reason,
      decidedAt: now,
    }),
  };
  return {
    update,
    audit: {
      table_name: "x_identity_requests",
      target_id: sibling.id,
      operation: "UPDATE",
      before: { ...sibling },
      after: { ...sibling, ...update },
      actor_user_id: actorUserId,
      actor_x_user_id: actorXUserId,
      reason,
      context: "x-identity-request",
      retention_class: "long_audit",
    } satisfies AtomicAuditMutationInput["audits"][number],
  };
}

/**
 * SA-090 final request approval: share the strict full-row audit snapshot.
 * The host still owns the literal approved/pending-slot update, decision
 * metadata, full pending-snapshot CAS, expected-one assertion and batch ordering.
 */
type ApprovalDecisionUpdate = ReturnType<typeof buildXIdentityDecisionFields> & {
  status: "approved";
  slot_bind_status: "pending";
  slot_bind_updated_at: number;
  updated_at: number;
};

function buildXIdRequestApprovalAudit(input: {
  request: typeof xIdentityRequests.$inferSelect;
  update: ApprovalDecisionUpdate;
  actorUserId: string;
  actorXUserId: string | null;
}): AtomicAuditMutationInput["audits"][number] {
  const { request, update, actorUserId, actorXUserId } = input;
  return {
    table_name: "x_identity_requests",
    target_id: request.id,
    operation: "UPDATE",
    before: { ...request },
    after: { ...request, ...update },
    actor_user_id: actorUserId,
    actor_x_user_id: actorXUserId,
    reason: "X ID申請を承認",
    context: "x-identity-request",
    retention_class: "long_audit",
  };
}

/** SA-090 approval decision: shared pending-snapshot CAS and exact audit plan.
 * Hosts keep request reads, permission checks, notification/static rebuild ports,
 * slot orchestration, atomic commit and post-commit effects. */
export function planXIdLinkRequestApprovalDecision(
  db: ServerCoreDb,
  input: {
    request: typeof xIdentityRequests.$inferSelect;
    actorUserId: string;
    actorXUserId: string | null;
    update: ApprovalDecisionUpdate;
  },
) {
  const { request, actorUserId, actorXUserId, update } = input;
  if (request.status !== "pending" || request.request_type === "merge" || request.request_type === "revert_merge") {
    throw new Error("Invalid link-request approval plan");
  }
  // Both hosts supply the complete decision update. Reject a mismatched
  // decision/audit actor or slot-bind receipt before building any SQL.
  if (
    update.status !== "approved" ||
    update.slot_bind_status !== "pending" ||
    update.decided_by_auth_user_id !== actorUserId ||
    update.decision_reason !== "X ID申請を承認" ||
    update.decided_at !== update.updated_at ||
    update.slot_bind_updated_at !== update.updated_at
  ) {
    throw new Error("Invalid link-request approval update");
  }
  return {
    statement: db.update(xIdentityRequests).set(update).where(pendingXIdRequestSnapshotCondition(request)),
    expectedChanges: 1 as const,
    update,
    audit: buildXIdRequestApprovalAudit({ request, update, actorUserId, actorXUserId }),
  };
}



type XIdLinkApprovalRequestRow = typeof xIdentityRequests.$inferSelect;
type XIdLinkApprovalRequestType = Exclude<XIdLinkApprovalRequestRow["request_type"], "merge" | "revert_merge">;

type XIdLinkApprovalDmInput = {
  recipientUserId: string;
  type: "x_id_approved" | "x_id_alias_approved";
  template: { xUserId: string; requestId: string };
  dedupeKey: string;
};

type XIdLinkApprovalChannelInput = {
  target: "account";
  threadXId: string;
  actorUserId: string;
  template: {
    requestId: string;
    requestType: XIdLinkApprovalRequestType;
    requestedXId: string | null;
    sourceXUserId: string | null;
    targetXUserId: string | null;
    requester: NotificationActor | null;
    operator: NotificationActor | null;
    approvedAt: number;
  };
  dedupeKey: string;
};

type XIdLinkApprovalChannelPort = {
  resolveActor: (authUserId: string) => Promise<NotificationActor | null>;
  overlayRequester?: (actor: NotificationActor | null) => NotificationActor | null;
  build: (input: XIdLinkApprovalChannelInput) => Promise<ReviewNotificationStatement | null>;
};

export type XIdLinkApprovalPreparation =
  | { ok: false; message: string }
  | {
      ok: true;
      mutation: AtomicAuditMutationInput;
      submittedXUserId: string;
      bindTargetXUserId: string | null;
      notificationXUserId: string | null;
      requesterPostApprovalActiveX: { activeXId: string; activeXName: string | null } | null;
    };

// These failures invalidate the decision itself. Unlike the ordinary changes()
// CAS ("malformed JSON"), they must not trigger a retry against a new target.
// SQLite evaluates CASE lazily and abs(INT64_MIN) raises integer overflow.
function assertReviewEvidence(db: ServerCoreDb, condition: SQL) {
  return db.run(sql`SELECT CASE WHEN (${condition}) THEN 1 ELSE abs(-9223372036854775808) END`);
}

const reviewPresets = EVENT_STAFF_PRESETS.filter(permission_preset =>
  resolveStaffPermissionKeys({ permission_preset }).has("xid.link_requests"));

/** Recheck the actual grant, independently of the selected X and audit snapshot. */
export function planXIdReviewAuthorityAssertion(
  db: ServerCoreDb, userId: string, grantingX: string | null,
) {
  const grant = grantingX === null ? sql`u.role = 'admin'` : sql`EXISTS (
    SELECT 1 FROM ${xUserAccountLinks} l
    JOIN ${xUsers} x ON x.id = l.x_user_id AND x.approval_status = 'approved'
    JOIN ${eventStaff} s ON s.x_user_id = l.x_user_id
    WHERE l.auth_user_id = u.id AND l.x_user_id = ${grantingX}
      AND (s.permission_preset IN (${sql.join(reviewPresets.map(preset => sql`${preset}`), sql`, `)})
        OR (s.permission_preset = 'custom' AND CASE
          WHEN json_valid(s.custom_permission_keys_json)
          THEN json_type(s.custom_permission_keys_json) = 'array' AND EXISTS (
            SELECT 1 FROM json_each(s.custom_permission_keys_json)
            WHERE type = 'text' AND value = 'xid.link_requests'
          )
          ELSE 0 END))
  )`;
  return assertReviewEvidence(db, sql`EXISTS (
    SELECT 1 FROM ${users} u WHERE u.id = ${userId} AND u.is_banned = 0 AND ${grant}
  )`);
}

/**
 * Recheck the resolver's normalized namespace inside the write transaction.
 * A rejected direct row may coexist with a merged alias. A live competing
 * direct row, a different alias destination or a second canonical row may not.
 */
export function planXIdResolutionAssertion(
  db: ServerCoreDb,
  input: {
    submitted: string;
    target: string;
    viaAlias: boolean;
    existing: boolean;
    approved: boolean;
    retainedLinkUserId: string | null;
  },
) {
  const { submitted, target, viaAlias, existing, approved, retainedLinkUserId } = input;
  const aliasCondition = viaAlias
    ? sql`COUNT(*) > 0 AND COUNT(*) = SUM(CASE WHEN lower(trim(ltrim(trim(a.x_user_id), '@'))) = ${target}
        THEN 1 ELSE 0 END)`
    : sql`COUNT(*) = 0`;
  const conditions = [
    sql`(SELECT ${aliasCondition} FROM ${xUserAliases} a
      WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) = ${submitted})`,
    sql`(SELECT COUNT(*) = ${existing ? 1 : 0} FROM ${xUsers} x
      WHERE lower(trim(ltrim(trim(x.id), '@'))) = ${target})`,
  ];
  if (submitted !== target) {
    conditions.push(sql`(SELECT COUNT(*) <= 1 AND COUNT(CASE WHEN x.approval_status IS NOT 'rejected'
      THEN 1 END) = 0 FROM ${xUsers} x
      WHERE lower(trim(ltrim(trim(x.id), '@'))) = ${submitted})`);
  }
  if (approved) {
    conditions.push(sql`EXISTS (SELECT 1 FROM ${xUsers}
      WHERE ${xUsers.id} = ${target} AND ${xUsers.approval_status} = 'approved')`);
  }
  if (retainedLinkUserId !== null) {
    conditions.push(sql`EXISTS (SELECT 1 FROM ${xUserAccountLinks}
      WHERE ${xUserAccountLinks.auth_user_id} = ${retainedLinkUserId}
        AND ${xUserAccountLinks.x_user_id} = ${target})`);
  }
  return assertReviewEvidence(db, and(...conditions)!);
}

async function resolveApprovedCanonicalXUserId(
  db: ServerCoreDb,
  candidateXUserId: string | null | undefined,
): Promise<string | null> {
  const normalized = normalizeXId(candidateXUserId);
  if (!normalized) return null;
  const resolution = (await resolveCanonicalXUserResolutions(db, [normalized])).get(normalized);
  const canonicalXUserId = resolution?.value ?? null;
  if (!canonicalXUserId) return null;
  const row = (
    await db.select({ approval_status: xUsers.approval_status })
      .from(xUsers).where(eq(xUsers.id, canonicalXUserId)).limit(1)
  )[0];
  return row?.approval_status === "approved" ? canonicalXUserId : null;
}

/**
 * SA-090 U05x-B: prepare CURRENT's complete identity-decision batch.
 * Reads and canonical resolution remain server-core-owned; host ports supply
 * only the exact DM/channel outbox builders. Reservation binding is a later
 * unit and is deliberately not performed by this preparation function.
 */
export async function prepareXIdLinkApprovalMutation(
  db: ServerCoreDb,
  input: {
    request: XIdLinkApprovalRequestRow;
    actorUserId: string;
    actorXUserId: string | null;
    now: number;
    buildDm: (input: XIdLinkApprovalDmInput) => Promise<ReviewNotificationStatement | null>;
    loadChannel: () => Promise<XIdLinkApprovalChannelPort>;
    snapshot?: XIdLinkApprovalSnapshotData;
    callerQueryCount?: number;
  },
): Promise<XIdLinkApprovalPreparation> {
  const { request, actorUserId, actorXUserId, now } = input;
  if (request.status !== "pending" || request.request_type === "merge" || request.request_type === "revert_merge") {
    throw new Error("Invalid link-request approval preparation");
  }
  const shapeError = validateXIdentityRequestShape({
    requestType: request.request_type,
    requestedXId: request.requested_x_id,
    sourceXUserId: request.source_x_user_id,
    targetXUserId: request.target_x_user_id,
    parentRequestId: request.parent_request_id,
    restoreSnapshotJson: request.restore_snapshot_json,
    revertDeadlineAt: request.revert_deadline_at,
  });
  if (shapeError) return { ok: false, message: shapeError };

  const requestedAuthUserId = request.requested_by_auth_user_id;
  const submittedXUserId = normalizeXId(request.requested_x_id);
  if (!submittedXUserId) {
    return { ok: false, message: request.request_type === "alias"
      ? "別名申請のX IDまたは追加先が不足しています。"
      : "申請 X ID がありません。" };
  }

  const statements: BatchItem<"sqlite">[] = [];
  const preMutationAssertions: BatchItem<"sqlite">[] = [];
  const expected: Array<number | null> = [];
  const audits: AtomicAuditMutationInput["audits"][number][] = [];
  let notificationXUserId: string | null = null;
  let bindTargetXUserId: string | null = null;
  let publicVisibilityChanged = false;
  let requesterPostApprovalActiveX: { activeXId: string; activeXName: string | null } | null = null;
  const { snapshot } = input;
  const resolveSnapshotCanonical = (candidate: string | null | undefined) => {
    const normalized = normalizeXId(candidate);
    if (!normalized || !snapshot) return null;
    return decideCanonicalXUserResolution({
      candidate: normalized,
      aliases: snapshot.aliases.filter((row) => row.lookup_id === normalized),
      directRows: snapshot.directRows.filter((row) => row.lookup_id === normalized),
    });
  };

  if (request.request_type === "alias") {
    let targetXUserId: string | null;
    if (snapshot) {
      const targetCanonical = resolveSnapshotCanonical(request.target_x_user_id)?.value ?? null;
      const targetRow = targetCanonical ? snapshot.xUsersById.get(targetCanonical) : undefined;
      targetXUserId = targetCanonical && targetRow?.approval_status === "approved" ? targetCanonical : null;
    } else {
      targetXUserId = await resolveApprovedCanonicalXUserId(db, request.target_x_user_id);
    }
    if (!targetXUserId) {
      return { ok: false, message: "別名申請のX IDまたは追加先が不足しています。" };
    }
    bindTargetXUserId = targetXUserId;
    const isLinked = snapshot
      ? (() => {
          const link = snapshot.accountLinksByXId.get(targetXUserId);
          const xRow = snapshot.xUsersById.get(targetXUserId);
          return Boolean(link && link.auth_user_id === requestedAuthUserId && xRow?.approval_status === "approved");
        })()
      : await isApprovedLinkedXUser(db, requestedAuthUserId, targetXUserId);
    if (!isLinked) {
      return { ok: false, message: "申請者は追加先 X ID に紐づいていません。" };
    }
    const existingResolution = snapshot
      ? resolveSnapshotCanonical(submittedXUserId)
      : (await resolveCanonicalXUserResolutions(db, [submittedXUserId])).get(submittedXUserId);
    if (existingResolution?.reason !== "not_found") {
      const existingCanonical = existingResolution?.value;
      return {
        ok: false,
        message: existingCanonical
          ? "@" + submittedXUserId + " はすでに @" + existingCanonical + " として登録されています。"
          : "@" + submittedXUserId + " の既存aliasまたは正本が不整合のため、別名を安全に追加できません。",
      };
    }
    const submittedTarget = normalizeXId(request.target_x_user_id);
    preMutationAssertions.push(planXIdResolutionAssertion(db, {
      submitted: submittedTarget, target: targetXUserId,
      viaAlias: submittedTarget !== targetXUserId, existing: true, approved: true,
      retainedLinkUserId: requestedAuthUserId,
    }));
    const aliasPlan = planXIdAliasApproval(db, {
      targetXUserId,
      submittedXUserId,
      actorUserId,
      actorXUserId,
    });
    statements.push(aliasPlan.statement);
    expected.push(aliasPlan.expectedChanges);
    audits.push(aliasPlan.audit);
    notificationXUserId = targetXUserId;
  } else {
    const resolution = snapshot
      ? resolveSnapshotCanonical(submittedXUserId)
      : (await resolveCanonicalXUserResolutions(db, [submittedXUserId])).get(submittedXUserId);
    if (
      resolution?.reason === "invalid_alias_target" ||
      resolution?.reason === "ambiguous_alias" ||
      resolution?.reason === "canonical_alias_collision"
    ) {
      return { ok: false, message: "申請 X ID のaliasまたは正本が不整合のため、安全に承認できません。" };
    }
    const canonicalXUserId = resolution?.value ?? null;
    const effectiveXUserId = canonicalXUserId ?? submittedXUserId;
    bindTargetXUserId = effectiveXUserId;
    const xUser = snapshot
      ? (snapshot.xUsersById.get(effectiveXUserId) ?? null)
      : ((await db.select().from(xUsers).where(eq(xUsers.id, effectiveXUserId)).limit(1))[0] ?? null);

    if (request.request_type === "existing_link" && !xUser) {
      return { ok: false, message: "既存連携申請の X ID が見つからないか、統合済みで無効です。" };
    }
    const duplicateLink = snapshot
      ? (() => {
          const link = snapshot.accountLinksByXId.get(effectiveXUserId);
          return link && link.auth_user_id === requestedAuthUserId ? link : undefined;
        })()
      : (await db.select().from(xUserAccountLinks).where(and(
          eq(xUserAccountLinks.x_user_id, effectiveXUserId),
          eq(xUserAccountLinks.auth_user_id, requestedAuthUserId),
        )!).limit(1))[0];
    preMutationAssertions.push(planXIdResolutionAssertion(db, {
      submitted: submittedXUserId, target: effectiveXUserId,
      viaAlias: resolution?.reason === "resolved_alias", existing: xUser !== null,
      approved: xUser?.approval_status === "approved",
      retainedLinkUserId: duplicateLink ? requestedAuthUserId : null,
    }));
    const xUserPlan = planXIdCanonicalApproval(db, {
      effectiveXUserId,
      xUser,
      actorUserId,
      actorXUserId,
    });
    if (xUserPlan) {
      statements.push(xUserPlan.statement);
      expected.push(xUserPlan.expectedChanges);
      publicVisibilityChanged = true;
      audits.push(xUserPlan.audit);
    }

    if (!duplicateLink) {
      const linkPlan = planXIdAccountLinkInsert(db, {
        link: {
          x_user_id: effectiveXUserId,
          auth_user_id: requestedAuthUserId,
          link_role: "owner",
          created_by_request_id: request.id,
          created_at: now,
          updated_at: now,
        },
        actorUserId,
        actorXUserId,
      });
      statements.push(linkPlan.statement);
      expected.push(linkPlan.expectedChanges);
      audits.push(linkPlan.audit);
    }

    const authUser = snapshot
      ? (snapshot.requesterUser ?? undefined)
      : (await db.select().from(users).where(eq(users.id, requestedAuthUserId)).limit(1))[0];
    const activeXPlan = planXIdInitialActiveSelection(db, {
      authUser: authUser ?? null,
      effectiveXUserId,
      requestedAuthUserId,
      xName: xUser?.x_name ?? null,
      actorUserId,
      actorXUserId,
    });
    if (activeXPlan) {
      requesterPostApprovalActiveX = activeXPlan.notificationActiveX;
      statements.push(activeXPlan.statement);
      expected.push(activeXPlan.expectedChanges);
      audits.push(activeXPlan.audit);
    }
    notificationXUserId = effectiveXUserId;

    const siblingPendings = snapshot
      ? snapshot.siblingPendings
      : await db.select().from(xIdentityRequests).where(and(
          eq(xIdentityRequests.requested_by_auth_user_id, requestedAuthUserId),
          eq(xIdentityRequests.requested_x_id, submittedXUserId),
          eq(xIdentityRequests.status, "pending"),
          ne(xIdentityRequests.id, request.id),
          inArray(xIdentityRequests.request_type, ["new_link", "existing_link"]),
        )!);
    for (const sibling of siblingPendings) {
      const cancellation = planXIdSiblingCancellation({
        sibling,
        actorUserId,
        actorXUserId,
        reason: "同一X IDの重複pending申請を取り消す",
        now,
      });
      statements.push(db.update(xIdentityRequests).set(cancellation.update)
        .where(pendingXIdRequestSnapshotCondition(sibling)));
      expected.push(1);
      audits.push(cancellation.audit);
    }
  }

  const approvalUpdate = {
    status: "approved" as const,
    slot_bind_status: "pending" as const,
    slot_bind_updated_at: now,
    updated_at: now,
    ...buildXIdentityDecisionFields({
      decidedByAuthUserId: actorUserId,
      decisionReason: "X ID申請を承認",
      decidedAt: now,
    }),
  };
  const approvalPlan = planXIdLinkRequestApprovalDecision(db, {
    request,
    actorUserId,
    actorXUserId,
    update: approvalUpdate,
  });
  statements.push(approvalPlan.statement);
  expected.push(approvalPlan.expectedChanges);
  audits.push(approvalPlan.audit);

  const requestType = request.request_type;
  const approvedDmXUserId = requestType === "alias" ? submittedXUserId : (notificationXUserId ?? submittedXUserId);
  const approveXIdLabel = submittedXUserId ?? request.requested_x_id ?? request.source_x_user_id ?? "不明";
  const { notification, channelNotification } = await prepareXIdReviewNotifications({
    requesterUserId: requestedAuthUserId,
    operatorUserId: actorUserId,
    buildDm: () => input.buildDm({
      recipientUserId: requestedAuthUserId,
      type: requestType === "alias" ? "x_id_alias_approved" : "x_id_approved",
      template: { xUserId: approvedDmXUserId, requestId: request.id },
      dedupeKey: "xid_approved:" + request.id,
    }),
    loadChannel: async () => {
      const channel = await input.loadChannel();
      return {
        resolveActor: channel.resolveActor,
        overlayRequester: (requester) => overlayNotificationActorActiveX(
          channel.overlayRequester ? channel.overlayRequester(requester) : requester,
          requesterPostApprovalActiveX,
        ),
        build: (requester, operator) => channel.build({
          target: "account",
          threadXId: approveXIdLabel,
          actorUserId,
          template: {
            requestId: request.id,
            requestType,
            requestedXId: request.requested_x_id,
            sourceXUserId: request.source_x_user_id,
            targetXUserId: request.target_x_user_id,
            requester,
            operator,
            approvedAt: now,
          },
          dedupeKey: "xid_approve_webhook:" + request.id,
        }),
      };
    },
  });

  if (notification) {
    statements.push(notification.statement);
    expected.push(null);
  }
  if (channelNotification) {
    statements.push(channelNotification.statement);
    expected.push(null);
  }

  let staticRebuildQueued = false;
  if (publicVisibilityChanged && notificationXUserId) {
    const queue = await buildStaticRebuildQueueBatch(db, [
      {
        targetType: "user",
        targetId: notificationXUserId,
        reason: "x_id_approved",
        requestedByUserId: actorUserId,
        priority: "normal",
      },
      {
        targetType: "users_index",
        targetId: "global",
        reason: "x_id_approved",
        requestedByUserId: actorUserId,
        priority: "low",
      },
    ]);
    statements.push(...queue.statements);
    expected.push(...queue.expectedChanges);
    staticRebuildQueued = queue.statements.length > 0;
  }
  if (notificationXUserId || bindTargetXUserId) {
    const suggestionsQueue = await buildStaticRebuildQueueBatch(db, [
      {
        targetType: "member_suggestions",
        targetId: "global",
        reason: "x_id_approved",
        priority: "low",
      },
    ]);
    statements.push(...suggestionsQueue.statements);
    expected.push(...suggestionsQueue.expectedChanges);
    staticRebuildQueued ||= suggestionsQueue.statements.length > 0;
  }

  return {
    ok: true,
    submittedXUserId,
    bindTargetXUserId,
    notificationXUserId,
    requesterPostApprovalActiveX,
    mutation: {
      ...(preMutationAssertions.length > 0 ? { preMutationAssertions } : {}),
      mutationStatements: statements,
      expectedMutationChanges: expected,
      audits,
      ...(input.callerQueryCount !== undefined ? { callerQueryCount: input.callerQueryCount } : {}),
      notificationWakeSource: notification || channelNotification ? "admin" : undefined,
      staticRebuildWakeSource: staticRebuildQueued ? "admin" : undefined,
    },
  };
}


export type XIdLinkApprovalExecutionOutcome = {
  status: 200 | 404 | 409 | 503;
  body: { ok: boolean; message: string };
};

type XIdLinkApprovalDecisionInput = {
  requestId: string;
  actorUserId: string;
  actorXUserId: string | null;
  preloaded?: AtomicAuditMutationInput["preloaded"];
  loadRequest?: (requestId: string) => Promise<XIdLinkApprovalRequestRow | null>;
  consumeApprovalSnapshot?: (requestId: string) => XIdLinkApprovalSnapshotData;
  callerQueryCount?: number;
  buildDm: Parameters<typeof prepareXIdLinkApprovalMutation>[1]["buildDm"];
  loadChannel: Parameters<typeof prepareXIdLinkApprovalMutation>[1]["loadChannel"];
  loadWakeHost: QueueWakeHostLoader;
  now?: () => number;
};

export type XIdLinkApprovalExecutionInput = XIdLinkApprovalDecisionInput & {
  /**
   * Host-owned CURRENT slot-binding flow. A null preparation means this is a
   * retry of an already-approved request; the host resolves its canonical bind
   * target from the fresh request row, just as CURRENT does.
   */
  bindSlots: (
    db: ServerCoreDb,
    input: {
      request: XIdLinkApprovalRequestRow;
      prepared: Extract<XIdLinkApprovalPreparation, { ok: true }> | null;
      actorUserId: string;
      actorXUserId: string | null;
      now: number;
    },
  ) => Promise<void>;
};

/** A LIMIT 1 query has three distinct outcomes: missing, exact row, or
 * invalid receipt. A different ID or contradictory cardinality cannot
 * authorize preparation, slot binding, or a terminal decision response. */
function scopedXIdReviewReceipt<T extends { id: string }>(
  rows: readonly T[],
  requestId: string,
): T | null | undefined {
  if (!Array.isArray(rows) || rows.length > 1) return undefined;
  if (rows.length === 0) return null;
  const slot = Object.getOwnPropertyDescriptor(rows, "0");
  const row = slot && "value" in slot ? slot.value : undefined;
  if (typeof row !== "object" || row === null || Array.isArray(row)) return undefined;
  const id = Object.getOwnPropertyDescriptor(row, "id");
  return id && "value" in id && id.value === requestId ? row as T : undefined;
}

function hasValidXIdReviewStatus(row: object): boolean {
  const field = Object.getOwnPropertyDescriptor(row, "status");
  if (!field || !("value" in field)) return false;
  const value = field.value;
  return value === "pending" || value === "approved" || value === "rejected" ||
    value === "done" || value === "cancelled";
}

// Only approved receipts use slot_bind_status to distinguish a completed
// decision from pending reservation recovery. Never treat a corrupt marker
// as complete merely because it is not exactly "pending".
function hasValidXIdApprovalStatus(row: object): boolean {
  if (!hasValidXIdReviewStatus(row)) return false;
  const status = Object.getOwnPropertyDescriptor(row, "status")!.value;
  if (status !== "approved") return true;
  const marker = Object.getOwnPropertyDescriptor(row, "slot_bind_status");
  return !!marker && "value" in marker &&
    (marker.value === "pending" || marker.value === "complete");
}

/**
 * SA-090 confirms the identity decision, audit, notification outbox and static
 * rebuild in one batch. The decision-only host leaves the durable slot marker
 * pending and reconciles ambiguous dispatch without repeating the write.
 * A host supplying the legacy inline binder retains its bounded retry path.
 */
export async function executeXIdLinkApproval(
  db: ServerCoreDb,
  input: XIdLinkApprovalExecutionInput | (XIdLinkApprovalDecisionInput & { slotBinding: "deferred" }),
): Promise<XIdLinkApprovalExecutionOutcome> {
  const missing = (): XIdLinkApprovalExecutionOutcome => ({
    status: 404,
    body: { ok: false, message: "申請が見つかりません。" },
  });
  const unavailable = (): XIdLinkApprovalExecutionOutcome => ({
    status: 503,
    body: { ok: false, message: "時間をおいて再試行してください。" },
  });
  const bindPending = (): XIdLinkApprovalExecutionOutcome => ({
    status: 503,
    body: { ok: false, message: "承認は完了しましたが、予約枠の反映は再試行待ちです。" },
  });
  const scheduled = (): XIdLinkApprovalExecutionOutcome => ({
    status: 200,
    body: { ok: true, message: "承認は完了しました。予約枠の反映は処理待ちです。" },
  });
  const processed = (status: XIdLinkApprovalRequestRow["status"]): XIdLinkApprovalExecutionOutcome => {
    const result = processedXIdRequestMessage(status, "approve");
    return { status: result.ok ? 200 : 409, body: result };
  };

  // The decision-only host leaves approved/pending in D1 for a separate
  // continuation. A failed HTTP invocation must not replay a write batch.
  const bindSlots = "bindSlots" in input ? input.bindSlots : undefined;
  const attempts = bindSlots ? 2 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let phase: "request-read" | "prepare" | "atomic-mutation" | "slot-bind" = "request-read";
    try {
      const request = input.loadRequest
        ? await input.loadRequest(input.requestId)
        : scopedXIdReviewReceipt(
            await db.select().from(xIdentityRequests)
              .where(eq(xIdentityRequests.id, input.requestId)).limit(1),
            input.requestId,
          );
      if (request === null) return missing();
      if (!request || scopedXIdReviewReceipt([request], input.requestId) === undefined || !hasValidXIdApprovalStatus(request)) {
        return unavailable();
      }

      const now = input.now ? input.now() : Math.floor(Date.now() / 1000);
      if (request.status !== "pending") {
        if (request.status === "approved" && request.slot_bind_status === "pending") {
          if (!bindSlots) return scheduled();
          phase = "slot-bind";
          await bindSlots(db, {
            request,
            prepared: null,
            actorUserId: input.actorUserId,
            actorXUserId: input.actorXUserId,
            now,
          });
          return {
            status: 200,
            body: { ok: true, message: "承認済み申請の予約枠反映を再試行しました。" },
          };
        }
        return processed(request.status);
      }
      if (request.request_type === "merge" || request.request_type === "revert_merge") {
        return {
          status: 409,
          body: { ok: false, message: "統合・差し戻し申請は X ID 統合管理で処理してください。" },
        };
      }

      phase = "prepare";
      const prepared = await prepareXIdLinkApprovalMutation(db, {
        request,
        actorUserId: input.actorUserId,
        actorXUserId: input.actorXUserId,
        now,
        buildDm: input.buildDm,
        loadChannel: input.loadChannel,
        snapshot: input.consumeApprovalSnapshot ? input.consumeApprovalSnapshot(request.id) : undefined,
        callerQueryCount: input.callerQueryCount,
      });
      if (!prepared.ok) {
        return { status: 409, body: { ok: false, message: prepared.message } };
      }

      phase = "atomic-mutation";
      await mutateWithAudit(db, {
        ...prepared.mutation,
        actorXValidation: "batch",
        preMutationAssertions: [
          planXIdReviewAuthorityAssertion(db, input.actorUserId, input.actorXUserId),
          ...(prepared.mutation.preMutationAssertions ?? []),
        ],
        preloaded: input.preloaded,
      }, input.loadWakeHost);

      if (!bindSlots) return scheduled();
      phase = "slot-bind";
      await bindSlots(db, {
        request,
        prepared,
        actorUserId: input.actorUserId,
        actorXUserId: input.actorXUserId,
        now,
      });
      return {
        status: 200,
        body: {
          ok: true,
          message: request.request_type === "alias" ? "別名を承認しました。" : "連携を承認しました。",
        },
      };
    } catch (error) {
      // A provider can supply arbitrary Error.name values. Log only our
      // fixed phase marker, never exception fields or request identifiers.
      try {
        console.error("[xid-review] approval execution failed", phase);
      } catch {
        // Logging is optional and cannot change the controlled response.
      }
      if (!bindSlots && phase !== "atomic-mutation") return unavailable();
      let current:
        | Pick<XIdLinkApprovalRequestRow, "status" | "slot_bind_status">
        | null
        | undefined;
      try {
        current = scopedXIdReviewReceipt(
          await db.select({
            id: xIdentityRequests.id,
            status: xIdentityRequests.status,
            slot_bind_status: xIdentityRequests.slot_bind_status,
          }).from(xIdentityRequests)
            .where(eq(xIdentityRequests.id, input.requestId)).limit(1),
          input.requestId,
        );
        // An inconsistent returned row is not the same as a failed SELECT.
        // Do not derive a terminal result or retry from unrelated evidence.
        if (current === undefined || (current !== null && !hasValidXIdApprovalStatus(current))) {
          return unavailable();
        }
      } catch {
        current = undefined;
      }
      if (current === null) return missing();
      if (current?.status === "approved" && current.slot_bind_status === "pending") {
        if (!bindSlots) return scheduled();
        if (attempt === 0) continue;
        return bindPending();
      }
      if (current && current.status !== "pending") return processed(current.status);
      if (bindSlots && attempt === 0 && isRetryableXIdMutationError(error)) continue;
      return unavailable();
    }
  }
  return unavailable();
}


type ReviewNotificationStatement = Readonly<{ statement: BatchItem<"sqlite"> }>;

type ReviewNotificationChannel = {
  resolveActor: (authUserId: string) => Promise<NotificationActor | null>;
  overlayRequester?: (actor: NotificationActor | null) => NotificationActor | null;
  build: (
    requester: NotificationActor | null,
    operator: NotificationActor | null,
  ) => Promise<ReviewNotificationStatement | null>;
};

/**
 * SA-090/091: prepare the DM before loading the ops-channel host, then read
 * requester and operator in CURRENT order. Hosts retain their lazy template
 * imports, exact payload/dedupe policy and atomic batch/wake ownership.
 * Never await a raw Drizzle statement: builders return an envelope.
 */
export async function prepareXIdReviewNotifications(input: {
  requesterUserId: string;
  operatorUserId: string;
  buildDm: () => Promise<ReviewNotificationStatement | null>;
  loadChannel: () => Promise<ReviewNotificationChannel>;
}): Promise<{
  notification: ReviewNotificationStatement | null;
  channelNotification: ReviewNotificationStatement | null;
}> {
  const notification = await input.buildDm();
  const channel = await input.loadChannel();
  const requester = await channel.resolveActor(input.requesterUserId);
  const projectedRequester = channel.overlayRequester
    ? channel.overlayRequester(requester)
    : requester;
  const operator = await channel.resolveActor(input.operatorUserId);
  const channelNotification = await channel.build(projectedRequester, operator);
  return { notification, channelNotification };
}

type RejectionRequest = typeof xIdentityRequests.$inferSelect;
type RejectionDmInput = {
  recipientUserId: string;
  type: "x_id_rejected";
  template: { requestedXId: string; requestId: string; reason: string | null };
  dedupeKey: string;
};
type RejectionChannelInput = {
  target: "account";
  threadXId: string;
  actorUserId: string;
  template: {
    requestId: string;
    requestType: Exclude<RejectionRequest["request_type"], "merge" | "revert_merge">;
    requestedXId: string | null;
    sourceXUserId: string | null;
    targetXUserId: string | null;
    requester: NotificationActor | null;
    operator: NotificationActor | null;
    reason: string | null;
    rejectedAt: number;
  };
  dedupeKey: string;
};

/**
 * SA-091: prepare the complete decision/audit/outbox batch for either host.
 * Call only after host authorization, request lookup and pending/type checks.
 * The shared service owns the CURRENT notification arguments and dedupe keys;
 * hosts retain lazy template rendering, transport, and the atomic commit/wake.
 * This service never executes SQL or wakes a Queue.
 */
export async function prepareXIdLinkRejectionMutation(
  db: ServerCoreDb,
  input: {
    request: RejectionRequest;
    actorUserId: string;
    actorXUserId: string | null;
    reason: string;
    now: number;
    buildDm: (input: RejectionDmInput) => Promise<ReviewNotificationStatement | null>;
    loadChannel: () => Promise<{
      resolveActor: ReviewNotificationChannel["resolveActor"];
      build: (input: RejectionChannelInput) => Promise<ReviewNotificationStatement | null>;
    }>;
  },
): Promise<AtomicAuditMutationInput> {
  const { request, actorUserId, actorXUserId, reason, now } = input;
  const requestType = request.request_type;
  if (request.status !== "pending" || requestType === "merge" || requestType === "revert_merge") {
    throw new Error("Invalid link-request rejection plan");
  }
  const xidLabel = request.requested_x_id ?? request.source_x_user_id ?? "不明";
  const { notification, channelNotification } = await prepareXIdReviewNotifications({
    requesterUserId: request.requested_by_auth_user_id,
    operatorUserId: actorUserId,
    buildDm: () => input.buildDm({
      recipientUserId: request.requested_by_auth_user_id,
      type: "x_id_rejected",
      template: { requestedXId: xidLabel, requestId: request.id, reason: reason || null },
      dedupeKey: `xid_rejected:${request.id}`,
    }),
    loadChannel: async () => {
      const channel = await input.loadChannel();
      return {
        resolveActor: channel.resolveActor,
        build: (requester, operator) => channel.build({
          target: "account",
          threadXId: xidLabel,
          actorUserId,
          template: {
            requestId: request.id,
            requestType,
            requestedXId: request.requested_x_id,
            sourceXUserId: request.source_x_user_id,
            targetXUserId: request.target_x_user_id,
            requester,
            operator,
            reason: reason || null,
            rejectedAt: now,
          },
          dedupeKey: `xid_reject_webhook:${request.id}`,
        }),
      };
    },
  });
  const notificationStatements: BatchItem<"sqlite">[] = [];
  if (notification) notificationStatements.push(notification.statement);
  if (channelNotification) notificationStatements.push(channelNotification.statement);
  return {
    ...planXIdLinkRejection(db, {
      request, actorUserId, actorXUserId, reason, now, notificationStatements,
    }),
    notificationWakeSource: notification || channelNotification ? "admin" : undefined,
  };
}


type RejectionNotificationOrigin = {
  siteUrl: string | null | undefined;
  allowLocalPreview?: boolean;
};

function isForbiddenLocalHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "0.0.0.0" ||
    normalized === "[::]" ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  ) {
    return true;
  }
  const mapped = normalized.match(/^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return ((hi >> 8) & 0xff) === 127 || (hi === 0 && lo === 0);
  }
  return false;
}

/** Fixed CURRENT notification destinations; never derive origin from the request. */
function rejectionNotificationUrl(path: "/dashboard/settings" | "/admin/x-link-requests", config: RejectionNotificationOrigin): string {
  const raw = config.siteUrl?.trim();
  if (!raw) throw new Error("NEXT_PUBLIC_SITE_URL_MISSING");
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN"); }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password ||
    (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash
  ) throw new Error("NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN");
  if (!config.allowLocalPreview && isForbiddenLocalHostname(url.hostname)) {
    throw new Error("NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN");
  }
  return new URL(path, url.origin).href;
}

function rejectionNotificationBlocks(blocks: DiscordBlock[]): string {
  const sections: string[] = [];
  for (const block of blocks) {
    const lines = block.lines.filter((line): line is string => typeof line === "string" && line.trim().length > 0);
    if (block.heading) sections.push(block.heading);
    if (lines.length) sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

function rejectionXLabel(value: string | null | undefined): string {
  return value ? escapeDiscordMention(`@${value}`) : "（指定なし）";
}

function rejectionDmPayload(args: RejectionDmInput["template"], origin: RejectionNotificationOrigin) {
  const url = rejectionNotificationUrl("/dashboard/settings", origin);
  const content = rejectionNotificationBlocks([
    { heading: "【FlameNode】X ID 連携申請が却下されました", lines: [
      `申請いただいた X ID ${rejectionXLabel(args.requestedXId)} の連携は承認されませんでした。`,
      "内容を修正して再申請するか、別の X ID で申請し直してください。",
    ] },
    { heading: "■ 却下理由", lines: [
      args.reason?.trim() || "理由の詳細は運営側で確認中です。不明な点は運営 Discord までお問い合わせください。",
    ] },
    { heading: "■ 次に行うこと", lines: [
      "X ID 設定画面から申請内容を確認し、必要に応じて再申請してください。",
      `X ID 設定を開く\n${url}`,
    ] },
    { heading: "■ 参考", lines: [`申請 ID: ${args.requestId}`] },
  ]);
  return { content, url };
}

function rejectionChannelPayload(args: RejectionChannelInput["template"], origin: RejectionNotificationOrigin) {
  const labels = { new_link: "新規 X ID 連携", existing_link: "既存 X ID 連携", alias: "X ID 別名追加" };
  const url = "/admin/x-link-requests";
  const at = new Date(args.rejectedAt * 1000).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const content = rejectionNotificationBlocks([
    { heading: "【運営通知】X ID 申請を却下しました", lines: [] },
    formatOpsActorSection(args.requester, "■ 申請者"),
    formatOpsActorSection(args.operator, "■ 処理者"),
    { heading: "■ 申請", lines: [
      `申請種別: ${labels[args.requestType]}`,
      `申請 X ID: ${rejectionXLabel(args.requestedXId)}`,
      args.sourceXUserId ? `統合元 X ID: ${rejectionXLabel(args.sourceXUserId)}` : null,
      args.targetXUserId ? `統合先 X ID: ${rejectionXLabel(args.targetXUserId)}` : null,
      `申請 ID: ${escapeDiscordMention(args.requestId)}`,
      `処理時刻（日本時間）: ${at}`,
    ] },
    { heading: "■ 結果", lines: ["却下"] },
    { heading: "■ 却下理由", lines: [args.reason?.trim() ? escapeDiscordMention(args.reason.trim()) : "理由の入力なし"] },
    { heading: "■ 確認", lines: [`X ID 申請管理を開く\n${rejectionNotificationUrl(url, origin)}`] },
  ]);
  return { content, allowed_mentions: { parse: [] }, url };
}

function rejectionThreadName(xid: string, actor: NotificationActor | null): string {
  const id = actor?.activeXId?.trim();
  const label = id ? `@${id}` : actor?.activeXName?.trim() || actor?.discordName?.trim() || actor?.userId || "不明";
  return `[X ID却下] @${xid} / ${label}`;
}

type RejectionNotificationActorRow = NotificationActor & {
  enabled: number | null;
  activeDedupe: number;
};

function rejectionOutboxStatement(db: ServerCoreDb, input: {
  recipientUserId: string | null;
  type: "x_id_rejected" | "x_id_approved" | "x_id_alias_approved" | "discord_webhook";
  payloadJson: string;
  deliveryRoute: "dm" | "channel";
  dedupeKey: string | null;
}): ReviewNotificationStatement {
  const row: typeof notificationOutbox.$inferSelect = {
    id: crypto.randomUUID(), recipient_user_id: input.recipientUserId, type: input.type,
    payload_json: input.payloadJson, delivery_route: input.deliveryRoute, correlation_id: null,
    status: "pending", attempt_count: 0, processing_started_at: null,
    lease_token: null, lease_expires_at: null, next_attempt_at: null,
    last_error: null, processed_at: null, event_id: null, dedupe_key: input.dedupeKey,
    created_at: Math.floor(Date.now() / 1000),
  };
  return { statement: db.insert(notificationOutbox).values(row).onConflictDoNothing() };
}

/**
 * SA-091 candidate: one bounded read per notification preparation attempt.
 * Re-read recipients, preferences, actor labels and active dedupe together on
 * every new buildDm call; the channel consumes only that attempt's snapshot.
 * Match CURRENT exact actor lookup and trimmed enqueue recipient lookup, which
 * are distinct operations. No stale memoization across attempts or requests.
 * Neither a suppressed DM nor an existing channel dedupe suppresses the
 * forced channel statement. The existing partial unique index still arbitrates
 * concurrent dedupe inserts. This is not yet the entire endpoint S3 budget.
 */
export function createXIdLinkRejectionNotificationPorts(
  db: ServerCoreDb,
  origin: RejectionNotificationOrigin,
  actorUserId: string,
): Pick<RejectionPreparation, "buildDm" | "loadChannel"> {
  return createRejectionNotificationPorts(db, origin, actorUserId, (input, dedupeKey, candidate) =>
    loadRejectionNotificationActorRows(db, actorUserId, input, dedupeKey, candidate));
}

function loadRejectionNotificationActorRows(
  db: ServerCoreDb,
  actorUserId: string,
  input: Pick<RejectionDmInput, "recipientUserId">,
  dedupeKey: string | null,
  candidate: string,
) {
  const ids = [...new Set([input.recipientUserId, candidate, actorUserId, actorUserId.trim()].filter(Boolean))];
  return db.select({
    userId: users.id,
    discordId: users.discord_id,
    discordName: users.name,
    activeXId: users.active_x_user_id,
    activeXName: xUsers.x_name,
    enabled: users.is_notification_enabled,
    activeDedupe: sql<number>`EXISTS (
        SELECT 1 FROM ${notificationOutbox}
        WHERE ${notificationOutbox.dedupe_key} = ${dedupeKey}
        AND ${notificationOutbox.status} IN ('pending', 'processing', 'sent')
      )`,
  }).from(users).leftJoin(xUsers, eq(xUsers.id, users.active_x_user_id))
    .where(inArray(users.id, ids)).limit(ids.length);
}

function createRejectionNotificationPorts(
  db: ServerCoreDb,
  origin: RejectionNotificationOrigin,
  actorUserId: string,
  loadActorRows: (
    input: RejectionDmInput, dedupeKey: string | null, candidate: string,
  ) => Promise<readonly RejectionNotificationActorRow[]>,
): Pick<RejectionPreparation, "buildDm" | "loadChannel"> {
  let snapshot: ReadonlyMap<string, RejectionNotificationActorRow> | null = null;
  return {
    buildDm: async (input) => {
      snapshot = null;
      const payload = rejectionDmPayload(input.template, origin);
      const payloadJson = JSON.stringify(payload);
      if (new TextEncoder().encode(payloadJson).byteLength > 8 * 1024) {
        throw new Error("通知 payload が不正です: payload が 8192 バイトを超えています");
      }
      if (payload.content.length > 2000) {
        throw new Error("通知 payload が不正です: payload.content は 2000 文字以内にしてください");
      }
      const dedupeKey = input.dedupeKey.trim() || null;
      const candidate = input.recipientUserId.trim();
      const rows = await loadActorRows(input, dedupeKey, candidate);
      snapshot = new Map(rows.map((row) => [row.userId, row]));
      const recipient = snapshot.get(candidate);
      if (!recipient || recipient.enabled === 0 || recipient.activeDedupe === 1) return null;
      return rejectionOutboxStatement(db, {
        recipientUserId: recipient.userId, type: input.type, payloadJson,
        deliveryRoute: "dm", dedupeKey,
      });
    },
    loadChannel: async () => {
      if (!snapshot) throw new Error("X ID rejection notification snapshot unavailable");
      const rows = snapshot;
      const actor = (userId: string): NotificationActor | null => {
        const row = rows.get(userId);
        return row ? {
          userId: row.userId, discordId: row.discordId, discordName: row.discordName,
          activeXId: row.activeXId, activeXName: row.activeXName,
        } : null;
      };
      return {
        resolveActor: async (userId) => actor(userId),
        build: async (input) => {
          if (input.actorUserId !== actorUserId) throw new Error("X ID rejection notification actor mismatch");
          const payload = {
            ...rejectionChannelPayload(input.template, origin),
            webhook_target: input.target,
            thread_name: sanitizeDiscordThreadName(
              rejectionThreadName(input.threadXId, input.template.requester), `[通知] ${input.target}`,
            ),
          };
          assertValidWebhookPayload("discord_webhook", payload);
          return rejectionOutboxStatement(db, {
            recipientUserId: rows.get(actorUserId.trim())?.userId ?? null,
            type: "discord_webhook", payloadJson: JSON.stringify(payload),
            deliveryRoute: "channel", dedupeKey: input.dedupeKey.trim() || null,
          });
        },
      };
    },
  };
}


/** SA-090 candidate-only approval notifications; no production route registration. */
function approvalLinkDmPayload(args: XIdLinkApprovalDmInput["template"], origin: RejectionNotificationOrigin) {
  const xLabel = escapeDiscordMention(`@${args.xUserId}`);
  const settingsUrl = `X ID 設定を開く\n${rejectionNotificationUrl("/dashboard/settings", origin)}`;
  const content = rejectionNotificationBlocks([
    {
      heading: "【FlameNode】X ID 連携が承認されました",
      lines: [
        `申請いただいた X ID ${xLabel} の連携が承認されました。`,
        "この X ID 名義で作品投稿やイベント参加ができるようになります。",
      ],
    },
    {
      heading: "■ 次に行うこと",
      lines: [
        "ダッシュボードでアクティブな X ID を確認し、必要なら切り替えてください。",
        settingsUrl,
      ],
    },
    {
      heading: "■ 参考",
      lines: [`申請 ID: ${args.requestId}`],
    },
  ]);
  return { content, url: rejectionNotificationUrl("/dashboard/settings", origin) };
}

function approvalAliasDmPayload(args: XIdLinkApprovalDmInput["template"], origin: RejectionNotificationOrigin) {
  const xLabel = escapeDiscordMention(`@${args.xUserId}`);
  const settingsUrl = `X ID 設定を開く\n${rejectionNotificationUrl("/dashboard/settings", origin)}`;
  const content = rejectionNotificationBlocks([
    {
      heading: "【FlameNode】X ID 別名が承認されました",
      lines: [
        `追加申請いただいた X ID ${xLabel} が別名として承認されました。`,
        "投稿時にアクティブ X ID として選択できるようになります。",
      ],
    },
    {
      heading: "■ 次に行うこと",
      lines: [
        "ダッシュボードの X ID 設定から、使用する名義を選び直してください。",
        settingsUrl,
      ],
    },
    {
      heading: "■ 参考",
      lines: [`申請 ID: ${args.requestId}`],
    },
  ]);
  return { content, url: rejectionNotificationUrl("/dashboard/settings", origin) };
}

function approvalChannelPayload(args: XIdLinkApprovalChannelInput["template"], origin: RejectionNotificationOrigin) {
  const content = rejectionNotificationBlocks([
    {
      heading: "【運営通知】X ID 申請を承認しました",
      lines: [],
    },
    formatOpsActorSection(args.requester, "■ 申請者"),
    formatOpsActorSection(args.operator, "■ 処理者"),
    {
      heading: "■ 処理内容",
      lines: [
        "申請種別: " + ({ new_link: "新規 X ID 連携", existing_link: "既存 X ID 連携", alias: "X ID 別名追加" })[args.requestType],
        "申請 X ID: " + rejectionXLabel(args.requestedXId),
        args.sourceXUserId ? "統合元 X ID: " + rejectionXLabel(args.sourceXUserId) : null,
        args.targetXUserId ? "統合先 X ID: " + rejectionXLabel(args.targetXUserId) : null,
        `結果: 承認`,
        `申請 ID: ${escapeDiscordMention(args.requestId)}`,
        `処理時刻（日本時間）: ${new Date(args.approvedAt * 1000).toLocaleString("ja-JP", {
          timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric",
          hour: "2-digit", minute: "2-digit", hour12: false,
        })}`,
      ],
    },
    {
      heading: "■ 確認",
      lines: [`X ID 申請管理を開く\n${rejectionNotificationUrl("/admin/x-link-requests", origin)}`],
    },
  ]);
  return { content, allowed_mentions: { parse: [] }, url: "/admin/x-link-requests" };
}

function approvalThreadName(xid: string, actor: NotificationActor | null) {
  const id = actor?.activeXId?.trim();
  const label = id ? `@${id}` : actor?.activeXName?.trim() || actor?.discordName?.trim() || actor?.userId || "不明";
  return `[X ID承認] @${xid} / ${label}`;
}

/** Fresh actor/dedupe snapshot per attempt; writes stay deferred. */
export function createXIdLinkApprovalNotificationPorts(
  db: ServerCoreDb,
  origin: RejectionNotificationOrigin,
  actorUserId: string,
): Pick<XIdLinkApprovalExecutionInput, "buildDm" | "loadChannel"> {
  let snapshot: ReadonlyMap<string, RejectionNotificationActorRow> | null = null;
  return {
    buildDm: async (input) => {
      snapshot = null;
      const payload = input.type === "x_id_alias_approved"
        ? approvalAliasDmPayload(input.template, origin)
        : approvalLinkDmPayload(input.template, origin);
      const payloadJson = JSON.stringify(payload);
      if (new TextEncoder().encode(payloadJson).byteLength > 8 * 1024) {
        throw new Error("通知 payload が不正です: payload が 8192 バイトを超えています");
      }
      if (payload.content.length > 2000) {
        throw new Error("通知 payload が不正です: payload.content は 2000 文字以内にしてください");
      }
      const dedupeKey = input.dedupeKey.trim() || null;
      const candidate = input.recipientUserId.trim();
      const rows = await loadRejectionNotificationActorRows(db, actorUserId, input, dedupeKey, candidate);
      snapshot = new Map(rows.map((row) => [row.userId, row]));
      const recipient = snapshot.get(candidate);
      if (!recipient || recipient.enabled === 0 || recipient.activeDedupe === 1) return null;
      return rejectionOutboxStatement(db, {
        recipientUserId: recipient.userId, type: input.type, payloadJson, deliveryRoute: "dm", dedupeKey,
      });
    },
    loadChannel: async () => {
      if (!snapshot) throw new Error("X ID approval notification snapshot unavailable");
      const rows = snapshot;
      return {
        resolveActor: async (userId) => {
          const row = rows.get(userId);
          return row ? {
            userId: row.userId, discordId: row.discordId, discordName: row.discordName,
            activeXId: row.activeXId, activeXName: row.activeXName,
          } : null;
        },
        build: async (input) => {
          if (input.actorUserId !== actorUserId) throw new Error("X ID approval notification actor mismatch");
          const payload = {
            ...approvalChannelPayload(input.template, origin),
            webhook_target: input.target,
            thread_name: sanitizeDiscordThreadName(
              approvalThreadName(input.threadXId, input.template.requester), `[通知] ${input.target}`,
            ),
          };
          assertValidWebhookPayload("discord_webhook", payload);
          return rejectionOutboxStatement(db, {
            recipientUserId: rows.get(actorUserId.trim())?.userId ?? null,
            type: "discord_webhook", payloadJson: JSON.stringify(payload),
            deliveryRoute: "channel", dedupeKey: input.dedupeKey.trim() || null,
          });
        },
      };
    },
  };
}

/** Explicit ECMAScript trim set, not SQLite's default ASCII-space-only trim. */
const REJECTION_TRIM_CHARS = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";


/**
 * Candidate-only staff authority fast path. Bounds are eligibility checks,
 * never authorization limits. Any nonordinary storage or overflow delegates
 * to the canonical decoded membership and permission resolver. The fallback
 * does not meet S3 and must be resolved before mount.
 */
const MAX_XID_REVIEW_AUTHORIZATION_ROWS = 128;
const MAX_XID_REVIEW_PERMISSION_BYTES = 8192;

export const MAX_XID_REVIEW_AUTHORIZATION_RECEIPT_BYTES = 64 * 1024;

type XIdReviewAuthorityRow = {
  x_user_id: string;
  permission_preset: string | null;
  custom_permission_keys_json: string | null;
  oversized: number;
};

/** Return exactly one nullable payload. NULL is fallback, [] is an empty safe set. */
export function createXIdLinkReviewAuthorityQuery(db: ServerCoreDb, userId: string) {
  // SQL trim is not equivalent to trimming a provider-decoded TEXT value.
  // Bound raw actor links before approval filtering and raw staff rows before
  // DISTINCT. An overflow (including repeated permissions or pending links)
  // selects the full canonical fallback, never a truncated permission set.
  // Gate all raw linked IDs and project only safe short IDs before materializing.
  // Legacy values (including valid whitespace IDs) are not denied.
  // Reject BLOB/unsafe text before invoking SQLite JSON constructors.
  const customTextOk = sql`typeof(s.custom_permission_keys_json)='text'
    AND length(CAST(s.custom_permission_keys_json AS BLOB)) <= ${MAX_XID_REVIEW_PERMISSION_BYTES}
    AND length(CAST(s.custom_permission_keys_json AS BLOB))=length(s.custom_permission_keys_json)
    AND instr(CAST(s.custom_permission_keys_json AS BLOB),X'00')=0
    AND s.custom_permission_keys_json NOT GLOB '*[^ -~]*'`;
  return db.select({ payload: sql<string | null>`payload` }).from(sql`(
    WITH raw_links AS MATERIALIZED (
      SELECT CASE WHEN typeof(l.x_user_id)='text'
        AND length(CAST(l.x_user_id AS BLOB)) BETWEEN 1 AND 15
        THEN CASE WHEN length(CAST(l.x_user_id AS BLOB))=length(l.x_user_id)
          AND instr(CAST(l.x_user_id AS BLOB),X'00')=0
          AND l.x_user_id NOT GLOB '*[^a-zA-Z0-9_]*'
          THEN l.x_user_id ELSE NULL END ELSE NULL END AS id
      FROM ${xUserAccountLinks} AS l
      WHERE l.auth_user_id=${userId}
      LIMIT ${MAX_XID_REVIEW_AUTHORIZATION_ROWS + 1}
    ), link_gate AS MATERIALIZED (
      SELECT COUNT(*) <= ${MAX_XID_REVIEW_AUTHORIZATION_ROWS}
        AND COUNT(id)=COUNT(*) AS ok FROM raw_links
    ), linked AS MATERIALIZED (
      SELECT l.id FROM link_gate g CROSS JOIN raw_links l CROSS JOIN ${xUsers} AS x
      WHERE g.ok=1 AND x.id=l.id AND x.approval_status='approved'
    ), raw_staff AS MATERIALIZED (
      SELECT s.x_user_id AS x_user_id,
        CASE WHEN typeof(s.permission_preset)='text'
          AND length(CAST(s.permission_preset AS BLOB))<=32
          AND length(CAST(s.permission_preset AS BLOB))=length(s.permission_preset)
          AND instr(CAST(s.permission_preset AS BLOB),X'00')=0
          AND s.permission_preset NOT GLOB '*[^a-z_]*'
          THEN s.permission_preset ELSE NULL END AS permission_preset,
        CASE WHEN s.permission_preset='custom' COLLATE BINARY AND ${customTextOk}
          THEN s.custom_permission_keys_json ELSE NULL END AS custom_permission_keys_json,
        CASE WHEN s.permission_preset='custom' COLLATE BINARY AND s.custom_permission_keys_json IS NOT NULL
          THEN length(CAST(s.custom_permission_keys_json AS BLOB)) ELSE 0 END AS custom_bytes,
        CASE WHEN s.permission_preset='custom' COLLATE BINARY AND s.custom_permission_keys_json IS NOT NULL
          AND NOT (${customTextOk}) THEN 1 ELSE 0 END AS oversized
      FROM link_gate g CROSS JOIN linked l CROSS JOIN ${eventStaff} AS s
      WHERE g.ok=1 AND s.x_user_id=l.id COLLATE BINARY
      LIMIT ${MAX_XID_REVIEW_AUTHORIZATION_ROWS + 1}
    ), staff_rows AS MATERIALIZED (
      SELECT DISTINCT x_user_id, permission_preset, custom_permission_keys_json, custom_bytes, oversized
      FROM raw_staff
    ), staff_gate AS MATERIALIZED (
      SELECT (SELECT COUNT(*) FROM raw_staff) <= ${MAX_XID_REVIEW_AUTHORIZATION_ROWS} AND COALESCE(MIN(CASE
        WHEN permission_preset IS NOT NULL AND oversized=0 THEN 1 ELSE 0 END),1)=1
        AND COALESCE(SUM(custom_bytes),0) <= ${MAX_XID_REVIEW_PERMISSION_BYTES} AS ok
      FROM staff_rows
    ), authority_payload AS MATERIALIZED (
      SELECT CASE WHEN l.ok=1 AND s.ok=1 THEN (
        SELECT json_group_array(json_object(
          'x_user_id', x_user_id, 'permission_preset', permission_preset,
          'custom_permission_keys_json', custom_permission_keys_json, 'oversized', 0
        )) FROM staff_rows
      ) ELSE NULL END AS payload FROM link_gate l CROSS JOIN staff_gate s
    )
    SELECT CASE WHEN length(CAST(payload AS BLOB)) <= ${MAX_XID_REVIEW_AUTHORIZATION_RECEIPT_BYTES}
      THEN payload ELSE NULL END AS payload FROM authority_payload
  ) AS review_authority_receipt`);
}

function resolveXIdReviewAuthorityRows(
  user: SessionUserLike,
  rows: readonly XIdReviewAuthorityRow[],
): XAuthorizationEvidence | null {
  if (user.role === "admin") return { allowed: true, actorXUserId: null };
  if (rows.length > MAX_XID_REVIEW_AUTHORIZATION_ROWS || rows.some((row) => row.oversized === 1)) {
    return null;
  }
  // Same domain resolver and selected-X precedence as CURRENT. The complete
  // DISTINCT projection retains all different permission rows for each X.
  const ids = Array.from(new Set(rows
    .filter((row) => resolveStaffPermissionKeys(row).has("xid.link_requests"))
    .map((row) => row.x_user_id.trim()).filter(Boolean)))
    .sort((left, right) => left.localeCompare(right));
  const preferred = user.active_x_user_id?.trim() || null;
  const actorXUserId = preferred && ids.includes(preferred) ? preferred : ids[0] ?? null;
  return { allowed: actorXUserId !== null, actorXUserId };
}

/**
 * A null SQL receipt is an explicit overflow signal, never authority denial
 * or authorization. All malformed receipts fail closed at the host boundary.
 */
export function resolveXIdLinkReviewAuthorityReceipt(
  user: SessionUserLike, receipt: string | null,
): XAuthorizationEvidence | null {
  if (user.role === "admin") return { allowed: true, actorXUserId: null };
  if (receipt === null) return null;
  if (typeof receipt !== "string" || receipt.length > MAX_XID_REVIEW_AUTHORIZATION_RECEIPT_BYTES ||
      new TextEncoder().encode(receipt).byteLength > MAX_XID_REVIEW_AUTHORIZATION_RECEIPT_BYTES) {
    throw new Error("Invalid X ID review authority receipt");
  }
  const rows: unknown = JSON.parse(receipt);
  if (!Array.isArray(rows) || rows.length > MAX_XID_REVIEW_AUTHORIZATION_ROWS + 1 ||
      !rows.every((row) => row && typeof row === "object" &&
        typeof row.x_user_id === "string" &&
        (row.permission_preset === null || typeof row.permission_preset === "string") &&
        (row.custom_permission_keys_json === null || typeof row.custom_permission_keys_json === "string") &&
        (row.oversized === 0 || row.oversized === 1))) {
    throw new Error("Invalid X ID review authority receipt");
  }
  // Preserve explicit overflow fallback (including older receipt sentinels).
  if (rows.length > MAX_XID_REVIEW_AUTHORIZATION_ROWS || rows.some((row) => row.oversized === 1)) return null;
  // Only admit a complete receipt that could have passed the SQL fast-path
  // gates. In particular never trim a malformed receipt into a valid actor ID.
  let customBytes = 0;
  for (const row of rows) {
    if (row.x_user_id.length < 1 || row.x_user_id.length > 15 ||
        /[^a-zA-Z0-9_]/.test(row.x_user_id) ||
        row.permission_preset === null || row.permission_preset.length > 32 ||
        /[^a-z_]/.test(row.permission_preset)) {
      throw new Error("Invalid X ID review authority receipt");
    }
    const custom = row.custom_permission_keys_json;
    if (custom !== null) {
      if (row.permission_preset !== "custom" ||
          custom.length > MAX_XID_REVIEW_PERMISSION_BYTES ||
          /[^ -~]/.test(custom)) {
        throw new Error("Invalid X ID review authority receipt");
      }
      // Printable ASCII: character count equals UTF-8 byte count.
      customBytes += custom.length;
      if (customBytes > MAX_XID_REVIEW_PERMISSION_BYTES) {
        throw new Error("Invalid X ID review authority receipt");
      }
    }
  }
  return resolveXIdReviewAuthorityRows(user, rows);
}

export async function resolveXIdLinkRequestAuthorizationCandidate(
  db: ServerCoreDb,
  user: SessionUserLike,
): Promise<XAuthorizationEvidence> {
  if (user.role === "admin") return { allowed: true, actorXUserId: null };
  const rows = await createXIdLinkReviewAuthorityQuery(db, user.id);
  if (rows.length !== 1) throw new Error("Invalid X ID review authority row count");
  return resolveXIdLinkReviewAuthorityReceipt(user, rows[0].payload) ??
    resolveXIdLinkRequestAuthorization(db, user);
}

// Restrict only the fused-read optimization, not accepted legacy ID values.
function notificationLookupKeyIsSafe(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128 &&
    !/[^ -~]/.test(value);
}

function rawNotificationLookupKeyIsSafe(
  column: typeof xIdentityRequests.id | typeof xIdentityRequests.requested_by_auth_user_id,
) {
  return sql<number>`CASE
    WHEN typeof(${column}) <> 'text' THEN 0
    WHEN length(CAST(${column} AS BLOB)) NOT BETWEEN 1 AND 128 THEN 0
    WHEN length(${column}) <> length(CAST(${column} AS BLOB))
      OR ${column} GLOB '*[^ -~]*' THEN 0
    ELSE 1 END`;
}

/**
 * Candidate combined decision/notification read. The indexed request row is
 * the driver; at most four exact/trimmed user IDs may join it. Missing actors
 * must never turn a present request into a missing one. Terminal/merge rows
 * do not join notification actors. The complete typed request is preserved for
 * the full before-image CAS and audit, not reconstructed from selected fields.
 * Each fresh attempt invalidates the previous receipt; the notification
 * builder may consume a matching receipt exactly once. No permission or
 * strict actor-X check is replaced by this notification data. Nonordinary raw
 * lookup keys keep the complete request but delegate notification reads to the
 * existing decoded-key port. That fallback adds a read; its S3 disposition
 * remains a separate mount gate.
 */
export function createXIdLinkRejectionSnapshotPorts(
  db: ServerCoreDb,
  origin: RejectionNotificationOrigin,
  actorUserId: string,
): Pick<RejectionExecution, "loadRequest" | "buildDm" | "loadChannel"> & {
  loadRequest: (requestId: string) => Promise<RejectionRequest | null>;
} {
  const actorLookupSafe = notificationLookupKeyIsSafe(actorUserId);
  const rawLookupSafe = sql<number>`CASE
    WHEN ${rawNotificationLookupKeyIsSafe(xIdentityRequests.id)} = 1
      AND ${rawNotificationLookupKeyIsSafe(xIdentityRequests.requested_by_auth_user_id)} = 1
    THEN 1 ELSE 0 END`;
  let pending: {
    request: RejectionRequest;
    actors: RejectionNotificationActorRow[];
    canFuseLookup: boolean;
  } | null = null;
  let channelReady = false;
  const ports = createRejectionNotificationPorts(db, origin, actorUserId, async (input, dedupeKey, candidate) => {
    const current = pending;
    pending = null;
    if (
      !current || current.request.id !== input.template.requestId ||
      current.request.requested_by_auth_user_id !== input.recipientUserId ||
      (current.request.requested_x_id ?? current.request.source_x_user_id ?? "不明") !== input.template.requestedXId ||
      dedupeKey !== (`xid_rejected:${current.request.id}`.trim() || null)
    ) throw new Error("X ID rejection attempt receipt mismatch");
    return current.canFuseLookup ? current.actors :
      loadRejectionNotificationActorRows(db, actorUserId, input, dedupeKey, candidate);
  });
  return {
    buildDm: async (input) => {
      channelReady = false;
      try {
        const result = await ports.buildDm(input);
        channelReady = true;
        return result;
      } finally {
        pending = null;
      }
    },
    loadChannel: async () => {
      if (!channelReady) throw new Error("X ID rejection notification snapshot unavailable");
      return ports.loadChannel();
    },
    loadRequest: async (requestId) => {
      pending = null;
      channelReady = false;
      const rows = await db.select({
        request: getTableColumns(xIdentityRequests),
        rawLookupSafe,
        actorId: users.id,
        discordId: users.discord_id,
        discordName: users.name,
        activeXId: users.active_x_user_id,
        activeXName: xUsers.x_name,
        enabled: users.is_notification_enabled,
        activeDedupe: sql<number>`EXISTS (
          SELECT 1 FROM ${notificationOutbox}
          WHERE ${notificationOutbox.dedupe_key} =
            trim('xid_rejected:' || ${xIdentityRequests.id}, ${REJECTION_TRIM_CHARS})
          AND ${notificationOutbox.status} IN ('pending', 'processing', 'sent')
        )`,
      }).from(xIdentityRequests)
        .leftJoin(users, and(
          eq(xIdentityRequests.status, "pending"),
          sql`${xIdentityRequests.request_type} NOT IN ('merge', 'revert_merge')`,
          // Avoid joining raw aliases that may decode to a different bound key.
          sql`${rawLookupSafe} = 1 AND ${actorLookupSafe ? 1 : 0} = 1`,
          sql`${users.id} <> '' AND ${users.id} IN (
            ${xIdentityRequests.requested_by_auth_user_id},
            trim(${xIdentityRequests.requested_by_auth_user_id}, ${REJECTION_TRIM_CHARS}),
            ${actorUserId}, ${actorUserId.trim()}
          )`,
        )!)
        .leftJoin(xUsers, eq(xUsers.id, users.active_x_user_id))
        .where(eq(xIdentityRequests.id, requestId)).limit(4);
      const request = rows[0]?.request;
      if (!request) return null;
      if (request.status === "pending" && request.request_type !== "merge" && request.request_type !== "revert_merge") {
        pending = {
          request,
          canFuseLookup: actorLookupSafe && rows.every(row => row.rawLookupSafe === 1) &&
            notificationLookupKeyIsSafe(request.id) &&
            notificationLookupKeyIsSafe(request.requested_by_auth_user_id),
          actors: rows.flatMap((row) => row.actorId === null ? [] : [{
            userId: row.actorId, discordId: row.discordId, discordName: row.discordName,
            activeXId: row.activeXId, activeXName: row.activeXName,
            enabled: row.enabled, activeDedupe: row.activeDedupe,
          }]),
        };
      }
      return request;
    },
  };
}

const XID_APPROVAL_SNAPSHOT_WIRE_BYTES = 58 * 1024;
const MAX_APPROVAL_RES_ROWS = 32;
const MAX_APPROVAL_X_USER_ROWS = 16;
const MAX_APPROVAL_SIBLING_PENDINGS = 16;

type ApprovalSnapshotStatus =
  | "ok"
  | "terminal"
  | "unsafe_key"
  | "row_overflow"
  | "raw_overflow"
  | "wire_overflow";

export type XIdLinkApprovalSnapshotData = {
  requestId: string;
  aliases: Array<{
    alias_x_id: string;
    target_x_user_id: string | null;
    target_approval_status: string | null;
    lookup_id: string;
  }>;
  directRows: Array<{
    id: string;
    approval_status: string | null;
    lookup_id: string;
  }>;
  xUsersById: ReadonlyMap<string, typeof xUsers.$inferSelect>;
  accountLinksByXId: ReadonlyMap<string, typeof xUserAccountLinks.$inferSelect>;
  requesterUser: typeof users.$inferSelect | null;
  siblingPendings: (typeof xIdentityRequests.$inferSelect)[];
};

function rawApprovalColumnByteCostSql(tableAlias: string, cols: readonly string[], cap: number): string {
  return cols.map((col) => {
    const q = `${tableAlias}."${col.replaceAll('"', '""')}"`;
    const raw = `length(CAST(${q} AS BLOB))`;
    return `CASE typeof(${q}) WHEN 'null' THEN 4 WHEN 'text' THEN CASE WHEN ${raw} > ${cap} THEN ${cap + 1} WHEN instr(CAST(${q} AS BLOB), X'00') > 0 THEN ${cap + 1} ELSE ${raw} END WHEN 'integer' THEN CASE WHEN ${q} BETWEEN -9007199254740991 AND 9007199254740991 THEN 32 ELSE ${cap + 1} END WHEN 'real' THEN CASE WHEN ${q} BETWEEN -9007199254740991 AND 9007199254740991 AND ${q} = CAST(${q} AS INTEGER) THEN 32 ELSE ${cap + 1} END ELSE ${cap + 1} END`;
  }).join(" + ");
}

function quotedApprovalColumnByteCostSql(tableAlias: string, cols: readonly string[], cap: number): string {
  return cols.map((col) => {
    const q = `${tableAlias}."${col.replaceAll('"', '""')}"`;
    return `CASE typeof(${q}) WHEN 'null' THEN 4 WHEN 'text' THEN length(CAST(json_quote(${q}) AS BLOB)) WHEN 'integer' THEN 32 WHEN 'real' THEN 32 ELSE ${cap + 1} END`;
  }).join(" + ");
}

function approvalAsciiKeySafeSql(expr: string, allowNull: boolean): string {
  const check = `(typeof(${expr}) = 'text' AND length(CAST(${expr} AS BLOB)) BETWEEN 1 AND 128 AND length(${expr}) = length(CAST(${expr} AS BLOB)) AND instr(CAST(${expr} AS BLOB), X'00') = 0 AND ${expr} NOT GLOB '*[^ -~]*')`;
  return allowNull ? `(${expr} IS NULL OR ${check})` : check;
}

function hydrateRequesterUserFromSnapshot(raw: unknown): typeof users.$inferSelect | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid approval requester user snapshot");
  }
  const obj = raw as Record<string, unknown>;
  const rawEv = obj.emailVerified;
  if (rawEv !== null && (typeof rawEv !== "number" || !Number.isSafeInteger(rawEv))) {
    throw new Error("Invalid emailVerified in approval snapshot");
  }
  return {
    id: obj.id as string,
    name: obj.name as string | null,
    email: obj.email as string | null,
    emailVerified: rawEv === null ? null : new Date(rawEv),
    image: obj.image as string | null,
    discord_id: obj.discord_id as string | null,
    role: obj.role as typeof users.$inferSelect["role"],
    can_create_events: obj.can_create_events as number,
    is_tos_accepted: obj.is_tos_accepted as number | null,
    accepted_terms_version_id: obj.accepted_terms_version_id as string | null,
    terms_reaccept_required: obj.terms_reaccept_required as number | null,
    is_banned: obj.is_banned as number | null,
    is_notification_enabled: obj.is_notification_enabled as number | null,
    active_x_user_id: obj.active_x_user_id as string | null,
    onboarding_completed_at: obj.onboarding_completed_at as number | null,
    last_guild_check: obj.last_guild_check as number | null,
    created_at: obj.created_at as number,
  };
}

/**
 * Single-CTE bounded approval snapshot (#716 2-pass raw + outer json_quote 58 KiB bound).
 * Fuses request row, canonical/alias resolution, x_users, x_user_account_links,
 * requester user row (with emailVerified Date re-hydration), bounded sibling pending
 * requests, and notification actor/dedupe rows into 1 D1 SELECT.
 */
export function createXIdLinkApprovalSnapshotPorts(
  db: ServerCoreDb,
  origin: RejectionNotificationOrigin,
  actorUserId: string,
): Pick<XIdLinkApprovalDecisionInput, "buildDm" | "loadChannel"> & {
  loadRequest: (requestId: string) => Promise<XIdLinkApprovalRequestRow | null>;
  consumeApprovalSnapshot: (requestId: string) => XIdLinkApprovalSnapshotData;
  clearPending: () => void;
} {
  const cap = XID_APPROVAL_SNAPSHOT_WIRE_BYTES;
  const actorLookupSafe = notificationLookupKeyIsSafe(actorUserId);
  const reqCols = [
    "id", "request_type", "requested_by_auth_user_id", "requested_x_id",
    "source_x_user_id", "target_x_user_id", "parent_request_id",
    "restore_snapshot_json", "revert_deadline_at", "status", "decision_reason",
    "decided_by_auth_user_id", "decided_at", "slot_bind_status",
    "slot_bind_attempt_count", "slot_bind_updated_at", "requested_at", "updated_at",
  ] as const;
  const xUserCols = [
    "id", "x_name", "icon_url", "profile_text", "portfolio_contact",
    "youtube_channel_url", "other_social_links", "creative_start_date", "approval_status",
  ] as const;
  const linkCols = [
    "x_user_id", "auth_user_id", "link_role", "created_by_request_id", "created_at", "updated_at",
  ] as const;
  const userCols = [
    "id", "name", "email", "emailVerified", "image", "discord_id", "role",
    "can_create_events", "is_tos_accepted", "accepted_terms_version_id",
    "terms_reaccept_required", "is_banned", "is_notification_enabled",
    "active_x_user_id", "onboarding_completed_at", "last_guild_check", "created_at",
  ] as const;
  const jsonObj = (alias: string, cols: readonly string[]) =>
    `json_object(${cols.map((c) => `'${c}', ${alias}."${c}"`).join(", ")})`;

  let pendingApproval: XIdLinkApprovalSnapshotData | null = null;
  let pendingNotif: { requestId: string; recipientUserId: string; actors: RejectionNotificationActorRow[] } | null = null;
  let channelSnapshot: ReadonlyMap<string, RejectionNotificationActorRow> | null = null;

  const clearPending = () => {
    pendingApproval = null;
    pendingNotif = null;
    channelSnapshot = null;
  };

  return {
    clearPending,
    consumeApprovalSnapshot: (requestId) => {
      const current = pendingApproval;
      pendingApproval = null;
      if (!current || current.requestId !== requestId) {
        throw new Error("X ID approval snapshot receipt mismatch");
      }
      return current;
    },
    loadRequest: async (requestId) => {
      clearPending();
      const rawCostReq = rawApprovalColumnByteCostSql("req", reqCols, cap);
      const quotedCostReq = quotedApprovalColumnByteCostSql("req", reqCols, cap);
      const rawCostAliases = rawApprovalColumnByteCostSql("res_aliases", ["alias_x_id", "target_x_user_id", "target_approval_status", "lookup_id"], cap);
      const rawCostDirect = rawApprovalColumnByteCostSql("res_direct", ["id", "approval_status", "lookup_id"], cap);
      const rawCostXUsers = rawApprovalColumnByteCostSql("x_user_rows", xUserCols, cap);
      const rawCostLinks = rawApprovalColumnByteCostSql("account_links", linkCols, cap);
      const rawCostUser = rawApprovalColumnByteCostSql("requester_user", userCols, cap);
      const rawCostSiblings = rawApprovalColumnByteCostSql("siblings", reqCols, cap);
      const rawCostNotif = rawApprovalColumnByteCostSql("notif_actors", ["userId", "discordId", "discordName", "activeXId", "activeXName", "enabled", "activeDedupe"], cap);

      const reqProjection = reqCols.map((c) =>
        `CASE WHEN w.status IN ('ok', 'terminal') AND req._req_raw_ok = 1 THEN req."${c}" ELSE NULL END AS "${c}"`,
      ).join(", ");

      const boundedSql = sql`(
        WITH
        req AS MATERIALIZED (
          SELECT
            r.*,
            CASE WHEN r.status = 'pending' AND r.request_type IN ('new_link', 'existing_link', 'alias') THEN 1 ELSE 0 END AS _approvable,
            lower(trim(ltrim(trim(r.requested_x_id), '@'))) AS _norm_req_x,
            lower(trim(ltrim(trim(r.target_x_user_id), '@'))) AS _norm_target_x,
            CASE WHEN ${sql.raw(approvalAsciiKeySafeSql('r."id"', false))}
              AND ${sql.raw(approvalAsciiKeySafeSql('r."requested_by_auth_user_id"', false))}
              AND ${sql.raw(approvalAsciiKeySafeSql('r."requested_x_id"', true))}
              AND ${sql.raw(approvalAsciiKeySafeSql('r."target_x_user_id"', true))}
              AND ${actorLookupSafe ? 1 : 0} = 1
            THEN 1 ELSE 0 END AS _keys_safe,
            CASE WHEN (${sql.raw(rawApprovalColumnByteCostSql("r", reqCols, cap))}) + 1024 <= ${sql.raw(String(cap))}
            THEN 1 ELSE 0 END AS _req_raw_ok
          FROM ${xIdentityRequests} AS r
          WHERE r.id = ${requestId}
          LIMIT 1
        ),
        candidates(norm_id) AS MATERIALIZED (
          SELECT _norm_req_x FROM req WHERE _approvable = 1 AND _keys_safe = 1 AND _req_raw_ok = 1 AND _norm_req_x <> ''
          UNION
          SELECT _norm_target_x FROM req WHERE _approvable = 1 AND _keys_safe = 1 AND _req_raw_ok = 1 AND request_type = 'alias' AND _norm_target_x <> ''
        ),
        res_aliases AS MATERIALIZED (
          SELECT
            a.alias_x_id AS alias_x_id,
            t.id AS target_x_user_id,
            t.approval_status AS target_approval_status,
            lower(trim(ltrim(trim(a.alias_x_id), '@'))) AS lookup_id
          FROM ${xUserAliases} AS a
          LEFT JOIN ${xUsers} AS t
            ON lower(trim(ltrim(trim(t.id), '@'))) = lower(trim(ltrim(trim(a.x_user_id), '@')))
          WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) IN (SELECT norm_id FROM candidates)
          LIMIT ${MAX_APPROVAL_RES_ROWS + 1}
        ),
        res_direct AS MATERIALIZED (
          SELECT
            u.id AS id,
            u.approval_status AS approval_status,
            lower(trim(ltrim(trim(u.id), '@'))) AS lookup_id
          FROM ${xUsers} AS u
          WHERE lower(trim(ltrim(trim(u.id), '@'))) IN (SELECT norm_id FROM candidates)
          LIMIT ${MAX_APPROVAL_RES_ROWS + 1}
        ),
        resolved_x_ids(x_id) AS MATERIALIZED (
          SELECT norm_id FROM candidates
          UNION
          SELECT target_x_user_id FROM res_aliases WHERE target_x_user_id IS NOT NULL
          UNION
          SELECT id FROM res_direct
        ),
        x_user_rows AS MATERIALIZED (
          SELECT x.* FROM ${xUsers} AS x
          WHERE x.id IN (SELECT x_id FROM resolved_x_ids)
          LIMIT ${MAX_APPROVAL_X_USER_ROWS + 1}
        ),
        account_links AS MATERIALIZED (
          SELECT l.* FROM ${xUserAccountLinks} AS l
          CROSS JOIN req
          WHERE req._approvable = 1 AND req._keys_safe = 1 AND req._req_raw_ok = 1
            AND l.auth_user_id = req.requested_by_auth_user_id
            AND l.x_user_id IN (SELECT x_id FROM resolved_x_ids)
          LIMIT ${MAX_APPROVAL_X_USER_ROWS + 1}
        ),
        requester_user AS MATERIALIZED (
          SELECT u.* FROM ${users} AS u
          CROSS JOIN req
          WHERE req._approvable = 1 AND req._keys_safe = 1 AND req._req_raw_ok = 1
            AND req.request_type IN ('new_link', 'existing_link')
            AND u.id = req.requested_by_auth_user_id
          LIMIT 1
        ),
        siblings AS MATERIALIZED (
          SELECT s.* FROM ${xIdentityRequests} AS s
          CROSS JOIN req
          WHERE req._approvable = 1 AND req._keys_safe = 1 AND req._req_raw_ok = 1
            AND req.request_type IN ('new_link', 'existing_link')
            AND s.requested_by_auth_user_id = req.requested_by_auth_user_id
            AND s.requested_x_id = req._norm_req_x
            AND s.status = 'pending'
            AND s.id <> req.id
            AND s.request_type IN ('new_link', 'existing_link')
          LIMIT ${MAX_APPROVAL_SIBLING_PENDINGS + 1}
        ),
        notif_actors AS MATERIALIZED (
          SELECT
            u.id AS userId,
            u.discord_id AS discordId,
            u.name AS discordName,
            u.active_x_user_id AS activeXId,
            ax.x_name AS activeXName,
            u.is_notification_enabled AS enabled,
            EXISTS (
              SELECT 1 FROM ${notificationOutbox} AS o
              WHERE o.dedupe_key = trim('xid_approved:' || req.id, ${REJECTION_TRIM_CHARS})
                AND o.status IN ('pending', 'processing', 'sent')
            ) AS activeDedupe
          FROM req
          INNER JOIN ${users} AS u
            ON req._approvable = 1 AND req._keys_safe = 1 AND req._req_raw_ok = 1
            AND u.id <> ''
            AND u.id IN (
              req.requested_by_auth_user_id,
              trim(req.requested_by_auth_user_id, ${REJECTION_TRIM_CHARS}),
              ${actorUserId},
              ${actorUserId.trim()}
            )
          LEFT JOIN ${xUsers} AS ax ON ax.id = u.active_x_user_id
          LIMIT 4
        ),
        raw_gate AS MATERIALIZED (
          SELECT
            CASE
              WHEN req._req_raw_ok = 0 THEN 'raw_overflow'
              WHEN req._approvable = 0 THEN 'terminal'
              WHEN req._keys_safe = 0 THEN 'unsafe_key'
              WHEN (SELECT COUNT(*) FROM res_aliases) > ${MAX_APPROVAL_RES_ROWS}
                OR (SELECT COUNT(*) FROM res_direct) > ${MAX_APPROVAL_RES_ROWS}
                OR (SELECT COUNT(*) FROM x_user_rows) > ${MAX_APPROVAL_X_USER_ROWS}
                OR (SELECT COUNT(*) FROM account_links) > ${MAX_APPROVAL_X_USER_ROWS}
                OR (SELECT COUNT(*) FROM siblings) > ${MAX_APPROVAL_SIBLING_PENDINGS}
                THEN 'row_overflow'
              WHEN (
                1024
                + (${sql.raw(rawCostReq)})
                + COALESCE((SELECT SUM(128 + ${sql.raw(rawCostAliases)}) FROM res_aliases), 0)
                + COALESCE((SELECT SUM(96 + ${sql.raw(rawCostDirect)}) FROM res_direct), 0)
                + COALESCE((SELECT SUM(256 + ${sql.raw(rawCostXUsers)}) FROM x_user_rows), 0)
                + COALESCE((SELECT SUM(192 + ${sql.raw(rawCostLinks)}) FROM account_links), 0)
                + COALESCE((SELECT SUM(512 + ${sql.raw(rawCostUser)}) FROM requester_user), 0)
                + COALESCE((SELECT SUM(512 + ${sql.raw(rawCostSiblings)}) FROM siblings), 0)
                + COALESCE((SELECT SUM(192 + ${sql.raw(rawCostNotif)}) FROM notif_actors), 0)
              ) > ${sql.raw(String(cap))} THEN 'raw_overflow'
              ELSE 'ok'
            END AS status
          FROM req
        ),
        payloads AS MATERIALIZED (
          SELECT
            g.status AS raw_status,
            CASE WHEN g.status = 'ok' THEN (SELECT json_group_array(json_object('alias_x_id', alias_x_id, 'target_x_user_id', target_x_user_id, 'target_approval_status', target_approval_status, 'lookup_id', lookup_id)) FROM res_aliases) END AS res_aliases_json,
            CASE WHEN g.status = 'ok' THEN (SELECT json_group_array(json_object('id', id, 'approval_status', approval_status, 'lookup_id', lookup_id)) FROM res_direct) END AS res_direct_json,
            CASE WHEN g.status = 'ok' THEN (SELECT json_group_array(${sql.raw(jsonObj("x_user_rows", xUserCols))}) FROM x_user_rows) END AS x_users_json,
            CASE WHEN g.status = 'ok' THEN (SELECT json_group_array(${sql.raw(jsonObj("account_links", linkCols))}) FROM account_links) END AS account_links_json,
            CASE WHEN g.status = 'ok' THEN (SELECT ${sql.raw(jsonObj("requester_user", userCols))} FROM requester_user) END AS requester_user_json,
            CASE WHEN g.status = 'ok' THEN (SELECT json_group_array(${sql.raw(jsonObj("siblings", reqCols))}) FROM siblings) END AS siblings_json,
            CASE WHEN g.status = 'ok' THEN (SELECT json_group_array(json_object('userId', userId, 'discordId', discordId, 'discordName', discordName, 'activeXId', activeXId, 'activeXName', activeXName, 'enabled', enabled, 'activeDedupe', activeDedupe)) FROM notif_actors) END AS notif_actors_json
          FROM raw_gate AS g
        ),
        wire_gate AS MATERIALIZED (
          SELECT
            CASE
              WHEN p.raw_status = 'terminal' THEN CASE
                WHEN (1024 + ${sql.raw(quotedCostReq)}) > ${sql.raw(String(cap))} THEN 'wire_overflow'
                ELSE 'terminal' END
              WHEN p.raw_status <> 'ok' THEN p.raw_status
              WHEN (
                1024
                + (${sql.raw(quotedCostReq)})
                + COALESCE(length(CAST(json_quote(p.res_aliases_json) AS BLOB)), 4)
                + COALESCE(length(CAST(json_quote(p.res_direct_json) AS BLOB)), 4)
                + COALESCE(length(CAST(json_quote(p.x_users_json) AS BLOB)), 4)
                + COALESCE(length(CAST(json_quote(p.account_links_json) AS BLOB)), 4)
                + COALESCE(length(CAST(json_quote(p.requester_user_json) AS BLOB)), 4)
                + COALESCE(length(CAST(json_quote(p.siblings_json) AS BLOB)), 4)
                + COALESCE(length(CAST(json_quote(p.notif_actors_json) AS BLOB)), 4)
              ) > ${sql.raw(String(cap))} THEN 'wire_overflow'
              ELSE 'ok'
            END AS status
          FROM payloads AS p
          CROSS JOIN req
        )
        SELECT
          w.status AS _snapshot_status,
          ${sql.raw(reqProjection)},
          CASE WHEN w.status = 'ok' THEN p.res_aliases_json ELSE NULL END AS _res_aliases_json,
          CASE WHEN w.status = 'ok' THEN p.res_direct_json ELSE NULL END AS _res_direct_json,
          CASE WHEN w.status = 'ok' THEN p.x_users_json ELSE NULL END AS _x_users_json,
          CASE WHEN w.status = 'ok' THEN p.account_links_json ELSE NULL END AS _account_links_json,
          CASE WHEN w.status = 'ok' THEN p.requester_user_json ELSE NULL END AS _requester_user_json,
          CASE WHEN w.status = 'ok' THEN p.siblings_json ELSE NULL END AS _siblings_json,
          CASE WHEN w.status = 'ok' THEN p.notif_actors_json ELSE NULL END AS _notif_actors_json
        FROM req
        CROSS JOIN payloads AS p
        CROSS JOIN wire_gate AS w
      ) AS bounded_approval_snapshot`;

      const selectFields = {
        _snapshot_status: sql<ApprovalSnapshotStatus>`bounded_approval_snapshot._snapshot_status`,
        _res_aliases_json: sql<string | null>`bounded_approval_snapshot._res_aliases_json`,
        _res_direct_json: sql<string | null>`bounded_approval_snapshot._res_direct_json`,
        _x_users_json: sql<string | null>`bounded_approval_snapshot._x_users_json`,
        _account_links_json: sql<string | null>`bounded_approval_snapshot._account_links_json`,
        _requester_user_json: sql<string | null>`bounded_approval_snapshot._requester_user_json`,
        _siblings_json: sql<string | null>`bounded_approval_snapshot._siblings_json`,
        _notif_actors_json: sql<string | null>`bounded_approval_snapshot._notif_actors_json`,
        ...Object.fromEntries(reqCols.map((c) => [c, sql.raw(`bounded_approval_snapshot."${c}"`)])),
      };

      const rows = await db.select(selectFields).from(boundedSql);
      if (rows.length === 0) return null;
      if (rows.length !== 1) throw new Error("Invalid approval snapshot row count");
      const row = rows[0]!;
      const status = row._snapshot_status;
      if (status !== "ok" && status !== "terminal") {
        throw new Error(`X ID approval snapshot rejected: ${status}`);
      }
      const request = Object.fromEntries(
        reqCols.map((c) => [c, (row as Record<string, unknown>)[c]]),
      ) as XIdLinkApprovalRequestRow;
      if (request.id !== requestId) throw new Error("Invalid approval snapshot request id");

      if (status === "ok") {
        const aliases = JSON.parse(row._res_aliases_json ?? "[]");
        const directRows = JSON.parse(row._res_direct_json ?? "[]");
        const xUserList = JSON.parse(row._x_users_json ?? "[]") as (typeof xUsers.$inferSelect)[];
        const linkList = JSON.parse(row._account_links_json ?? "[]") as (typeof xUserAccountLinks.$inferSelect)[];
        const requesterUser = hydrateRequesterUserFromSnapshot(
          row._requester_user_json === null ? null : JSON.parse(row._requester_user_json),
        );
        const siblingPendings = JSON.parse(row._siblings_json ?? "[]") as (typeof xIdentityRequests.$inferSelect)[];
        const notifActors = JSON.parse(row._notif_actors_json ?? "[]") as RejectionNotificationActorRow[];

        pendingApproval = {
          requestId: request.id,
          aliases,
          directRows,
          xUsersById: new Map(xUserList.map((u) => [u.id, u])),
          accountLinksByXId: new Map(linkList.map((l) => [l.x_user_id, l])),
          requesterUser,
          siblingPendings,
        };
        pendingNotif = {
          requestId: request.id,
          recipientUserId: request.requested_by_auth_user_id,
          actors: notifActors,
        };
      }
      return request;
    },
    buildDm: async (input) => {
      channelSnapshot = null;
      const current = pendingNotif;
      pendingNotif = null;
      if (!current || current.requestId !== input.template.requestId ||
          current.recipientUserId !== input.recipientUserId ||
          (input.dedupeKey.trim() || null) !== (`xid_approved:${current.requestId}`.trim() || null)) {
        throw new Error("X ID approval notification snapshot mismatch");
      }
      const payload = input.type === "x_id_alias_approved"
        ? approvalAliasDmPayload(input.template, origin)
        : approvalLinkDmPayload(input.template, origin);
      const payloadJson = JSON.stringify(payload);
      if (new TextEncoder().encode(payloadJson).byteLength > 8 * 1024) {
        throw new Error("通知 payload が不正です: payload が 8192 バイトを超えています");
      }
      if (payload.content.length > 2000) {
        throw new Error("通知 payload が不正です: payload.content は 2000 文字以内にしてください");
      }
      channelSnapshot = new Map(current.actors.map((r) => [r.userId, r]));
      const recipient = channelSnapshot.get(input.recipientUserId.trim());
      if (!recipient || recipient.enabled === 0 || recipient.activeDedupe === 1) return null;
      return rejectionOutboxStatement(db, {
        recipientUserId: recipient.userId, type: input.type, payloadJson,
        deliveryRoute: "dm", dedupeKey: input.dedupeKey.trim() || null,
      });
    },
    loadChannel: async () => {
      if (!channelSnapshot) throw new Error("X ID approval notification snapshot unavailable");
      const rows = channelSnapshot;
      return {
        resolveActor: async (userId) => {
          const r = rows.get(userId);
          return r ? {
            userId: r.userId, discordId: r.discordId, discordName: r.discordName,
            activeXId: r.activeXId, activeXName: r.activeXName,
          } : null;
        },
        build: async (input) => {
          if (input.actorUserId !== actorUserId) throw new Error("X ID approval notification actor mismatch");
          const payload = {
            ...approvalChannelPayload(input.template, origin),
            webhook_target: input.target,
            thread_name: sanitizeDiscordThreadName(
              approvalThreadName(input.threadXId, input.template.requester), `[通知] ${input.target}`,
            ),
          };
          assertValidWebhookPayload("discord_webhook", payload);
          return rejectionOutboxStatement(db, {
            recipientUserId: rows.get(actorUserId.trim())?.userId ?? null,
            type: "discord_webhook", payloadJson: JSON.stringify(payload),
            deliveryRoute: "channel", dedupeKey: input.dedupeKey.trim() || null,
          });
        },
      };
    },
  };
}

export type XIdLinkRejectionOutcome = {
  status: 200 | 404 | 409 | 503;
  body: { ok: boolean; message: string };
};

type RejectionPreparation = Parameters<typeof prepareXIdLinkRejectionMutation>[1];
type RejectionExecution = Pick<RejectionPreparation, "actorUserId" | "actorXUserId" | "reason" | "buildDm" | "loadChannel"> & {
  requestId: string;
  /** Optional combined read owned by the per-request host ports. */
  loadRequest?: (requestId: string) => Promise<RejectionRequest | null>;
  preloaded?: AtomicAuditMutationInput["preloaded"];
  callerQueryCount?: number;
  loadWakeHost: QueueWakeHostLoader;
  /** HTTP hosts must pass 1 (no write replay); legacy CURRENT callers default to 2. */
  maxAttempts?: 1 | 2;
  now?: () => number;
};

function rejectedOutcome(status: XIdLinkRejectionOutcome["status"], message: string): XIdLinkRejectionOutcome {
  return { status, body: { ok: status === 200, message } };
}

function alreadyProcessedRejection(status: RejectionRequest["status"]): XIdLinkRejectionOutcome {
  const result = processedXIdRequestMessage(status, "reject");
  return { status: result.ok ? 200 : 409, body: result };
}

/**
 * SA-091 execution candidate, after the host's write/review authorization and
 * canonical input parsing. The caller must provide trusted actor evidence,
 * deferred outbox builders and its own post-commit wake host.
 * CURRENT's two-attempt decision/reconciliation order is preserved: a fresh
 * full row is selected on every attempt, the failed batch is reconciled before
 * retrying, and a terminal receipt is never used to run a second mutation.
 * No Next revalidation or HTTP route registration belongs here.
 */
export async function executeXIdLinkRejection(
  db: ServerCoreDb,
  input: RejectionExecution,
): Promise<XIdLinkRejectionOutcome> {
  const { requestId, actorUserId, actorXUserId, reason } = input;
  const missing = () => rejectedOutcome(404, "申請が見つかりません。");
  const unavailable = () => rejectedOutcome(503, "更新が競合したか、監査記録に失敗しました。再読み込みしてお試しください。");

  const maxAttempts = input.maxAttempts ?? 2;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let phase: "request-read" | "prepare" | "atomic-mutation" = "request-read";
    try {
      const request = input.loadRequest
        ? await input.loadRequest(requestId)
        : scopedXIdReviewReceipt(
          await db.select().from(xIdentityRequests).where(eq(xIdentityRequests.id, requestId)).limit(1),
          requestId,
        );
      if (request === null) return missing();
      if (!request || scopedXIdReviewReceipt([request], requestId) === undefined ||
          !hasValidXIdReviewStatus(request)) return unavailable();
      if (request.status !== "pending") return alreadyProcessedRejection(request.status);
      if (request.request_type === "merge" || request.request_type === "revert_merge") {
        return rejectedOutcome(409, "統合・差し戻し申請は X ID 統合管理で処理してください。");
      }
      const now = input.now ? input.now() : Math.floor(Date.now() / 1000);
      phase = "prepare";
      const mutation = await prepareXIdLinkRejectionMutation(db, {
        request, actorUserId, actorXUserId, reason, now,
        buildDm: input.buildDm, loadChannel: input.loadChannel,
      });
      phase = "atomic-mutation";
      await mutateWithAudit(db, {
        ...mutation,
        actorXValidation: "batch",
        preMutationAssertions: [
          planXIdReviewAuthorityAssertion(db, actorUserId, actorXUserId),
          ...(mutation.preMutationAssertions ?? []),
        ],
        preloaded: input.preloaded,
        ...(input.callerQueryCount === undefined ? {} : { callerQueryCount: input.callerQueryCount }),
      }, input.loadWakeHost);
      return rejectedOutcome(200, "却下しました。");
    } catch (error) {
      if (maxAttempts === 1 && phase !== "atomic-mutation") {
        try { console.error("[xid-review] rejection execution failed", phase); } catch {}
        return unavailable();
      }
      try {
        const current = scopedXIdReviewReceipt(
          await db.select({ id: xIdentityRequests.id, status: xIdentityRequests.status }).from(xIdentityRequests)
            .where(eq(xIdentityRequests.id, requestId)).limit(1),
          requestId,
        );
        if (current === undefined) return unavailable();
        if (current === null) return missing();
        if (!hasValidXIdReviewStatus(current)) return unavailable();
        if (current.status !== "pending") return alreadyProcessedRejection(current.status);
      } catch {
        // The next attempt still performs a fresh full-row lookup. Never use
        // an old plan or infer that a failed response means a failed commit.
        try { console.error("[xid-review] rejection reconciliation failed"); } catch {
          // Diagnostics cannot replace a controlled result.
        }
      }
      if (attempt + 1 < maxAttempts && isRetryableXIdMutationError(error)) continue;
      try { console.error("[xid-review] rejection mutation failed"); } catch {
        // Never expose a provider exception, even via diagnostic failure.
      }
      return unavailable();
    }
  }
  return unavailable();
}

/** SA-090 slot-bind start marker: preserve CURRENT's attempt/timestamp CAS and
 * complete audit snapshots. Authorization, pre-read, atomic commit and recovery
 * remain with the host. Do not consume the next binder's token or touch slots. */
export function planXIdSlotBindAttempt(
  db: ServerCoreDb,
  input: {
    current: typeof xIdentityRequests.$inferSelect;
    actorUserId: string;
    actorXUserId: string | null;
    now: number;
  },
): AtomicAuditMutationInput {
  const { current, actorUserId, actorXUserId, now } = input;
  if (current.status !== "approved" || current.slot_bind_status !== "pending") {
    throw new Error("Invalid slot-bind attempt plan");
  }
  const slotBindVersionCondition =
    current.slot_bind_updated_at === null
      ? isNull(xIdentityRequests.slot_bind_updated_at)
      : eq(xIdentityRequests.slot_bind_updated_at, current.slot_bind_updated_at);
  const after = {
    ...current,
    slot_bind_attempt_count: current.slot_bind_attempt_count + 1,
    slot_bind_updated_at: now,
  };
  return {
    mutationStatements: [
      db
        .update(xIdentityRequests)
        .set({
          slot_bind_attempt_count: sql`${xIdentityRequests.slot_bind_attempt_count} + 1`,
          slot_bind_updated_at: now,
        })
        .where(
          and(
            eq(xIdentityRequests.id, current.id),
            eq(xIdentityRequests.status, "approved"),
            eq(xIdentityRequests.slot_bind_status, "pending"),
            eq(
              xIdentityRequests.slot_bind_attempt_count,
              current.slot_bind_attempt_count,
            ),
            slotBindVersionCondition,
          )!,
        ),
    ],
    expectedMutationChanges: [1],
    audits: [
      {
        table_name: "x_identity_requests",
        target_id: current.id,
        operation: "UPDATE",
        before: { ...current },
        after,
        actor_user_id: actorUserId,
        actor_x_user_id: actorXUserId,
        reason: "承認済みX IDの予約枠bindを開始",
        context: "x-identity-request:slot-bind",
        retention_class: "normal",
      },
    ],
  };
}

/** SA-090 slot-bind completion: the CAS must use the calling binder's token,
 * not a fresh token from the pre-read. The host retains its idempotent complete
 * and missing/non-approved early returns and commits this plan atomically. */
export function planXIdSlotBindComplete(
  db: ServerCoreDb,
  input: {
    current: typeof xIdentityRequests.$inferSelect;
    expectedSlotBindUpdatedAt: number | null;
    expectedSlotBindAttemptCount: number;
    actorUserId: string;
    actorXUserId: string | null;
    update: { slot_bind_status: "complete"; slot_bind_updated_at: number };
  },
): AtomicAuditMutationInput {
  const { current, expectedSlotBindUpdatedAt, expectedSlotBindAttemptCount, actorUserId, actorXUserId, update } = input;
  if (current.status !== "approved" || current.slot_bind_status !== "pending") {
    throw new Error("Invalid slot-bind completion plan");
  }
  const slotBindVersionCondition =
    expectedSlotBindUpdatedAt === null
      ? isNull(xIdentityRequests.slot_bind_updated_at)
      : eq(xIdentityRequests.slot_bind_updated_at, expectedSlotBindUpdatedAt);
  const after = { ...current, ...update };
  return {
    mutationStatements: [
      db
        .update(xIdentityRequests)
        .set(update)
        .where(
          and(
            eq(xIdentityRequests.id, current.id),
            eq(xIdentityRequests.status, "approved"),
            eq(xIdentityRequests.slot_bind_status, "pending"),
            eq(
              xIdentityRequests.slot_bind_attempt_count,
              expectedSlotBindAttemptCount,
            ),
            slotBindVersionCondition,
          )!,
        ),
    ],
    expectedMutationChanges: [1],
    audits: [
      {
        table_name: "x_identity_requests",
        target_id: current.id,
        operation: "UPDATE",
        before: { ...current },
        after,
        actor_user_id: actorUserId,
        actor_x_user_id: actorXUserId,
        reason: "承認済みX IDの予約枠bindを完了",
        context: "x-identity-request:slot-bind",
        retention_class: "normal",
      },
    ],
  };
}

export type XIdSlotBindCasToken = {
  updatedAt: number | null;
  attemptCount: number;
};

export type XIdSlotBindMutationExecutor = (
  mutation: AtomicAuditMutationInput,
) => Promise<unknown>;

/**
 * Shared SA-090 attempt orchestration. The host supplies its CURRENT audit
 * executor so Next retains its lazy Queue-wake context; the core owns the
 * request read, attempt CAS plan and complete audit snapshot.
 */
export async function beginXIdSlotBindAttempt(
  db: ServerCoreDb,
  input: {
    requestId: string;
    actorUserId: string;
    actorXUserId: string | null;
    now: number;
  },
  executeMutation: XIdSlotBindMutationExecutor,
): Promise<XIdSlotBindCasToken | null> {
  const current = (
    await db.select().from(xIdentityRequests)
      .where(eq(xIdentityRequests.id, input.requestId)).limit(1)
  )[0];
  if (!current || current.status !== "approved" || current.slot_bind_status !== "pending") {
    return null;
  }
  await executeMutation(planXIdSlotBindAttempt(db, {
    current,
    actorUserId: input.actorUserId,
    actorXUserId: input.actorXUserId,
    now: input.now,
  }));
  return {
    updatedAt: input.now,
    attemptCount: current.slot_bind_attempt_count + 1,
  };
}

/**
 * Shared SA-090 completion orchestration. When supplied, expectedToken is the
 * exact token earned by this binder; it is never refreshed from a newer read.
 * Without a token (no work was needed), the current row supplies the CAS token.
 */
export async function completeXIdSlotBind(
  db: ServerCoreDb,
  input: {
    requestId: string;
    expectedToken?: XIdSlotBindCasToken;
    actorUserId: string;
    actorXUserId: string | null;
    now?: number;
  },
  executeMutation: XIdSlotBindMutationExecutor,
): Promise<boolean> {
  const current = (
    await db.select().from(xIdentityRequests)
      .where(eq(xIdentityRequests.id, input.requestId)).limit(1)
  )[0];
  if (!current) return false;
  if (current.slot_bind_status === "complete") return true;
  if (current.status !== "approved" || current.slot_bind_status !== "pending") {
    return false;
  }
  const expectedToken = input.expectedToken ?? {
    updatedAt: current.slot_bind_updated_at,
    attemptCount: current.slot_bind_attempt_count,
  };
  await executeMutation(planXIdSlotBindComplete(db, {
    current,
    expectedSlotBindUpdatedAt: expectedToken.updatedAt,
    expectedSlotBindAttemptCount: expectedToken.attemptCount,
    actorUserId: input.actorUserId,
    actorXUserId: input.actorXUserId,
    update: {
      slot_bind_status: "complete",
      slot_bind_updated_at: input.now ?? Math.floor(Date.now() / 1000),
    },
  }));
  return true;
}

/** CURRENT page cap: the caller owns the separate per-request page/batch budget. */
/** Staged SA-090 authority preparation. An overflow receipt is never
 * authority to bind or complete a marker. No CURRENT change. */
export const XID_SLOT_BIND_AUTHORITY_MAX_ROWS = 80;
const SLOT_BIND_AUTHORITY_REQUEST_TYPES = ["new_link", "existing_link", "alias"] as const;
type XIdSlotBindAuthority =
  | { kind: "ready"; submittedXUserId: string; bindTargetXUserId: string; allowNullSnapshot: boolean }
  | { kind: "no_target" }
  | { kind: "deferred"; reason: "stale_request" | "authority_overflow" | "resolution_overflow" | "read_failed" };

/** Staged authority receipt fence. Compare multisets, not distinct sets:
 * a duplicate added/removed after the read must also invalidate a receipt.
 * The actual side repeats the exact capped SELECT used by the domain policy.
 * The expected JSON is a single bound parameter; both sides use SQLite's
 * json_array to avoid depending on JavaScript JSON escaping or row order.
 */
function planXIdSlotBindAuthorityReceiptAssertion(
  db: ServerCoreDb,
  query: SQL,
  expectedJson: string,
  projection: "authority" | "resolution",
): BatchItem<"sqlite"> {
  const actualRow = projection === "authority"
    ? sql`json_array(kind, identity_id)`
    : sql`json_array(kind, identity_id, target_id, approval_status, lookup_id)`;
  const expectedRow = projection === "authority"
    ? sql`json_array(json_extract(value, '$[0]'), json_extract(value, '$[1]'))`
    : sql`json_array(json_extract(value, '$[0]'), json_extract(value, '$[1]'),
        json_extract(value, '$[2]'), json_extract(value, '$[3]'),
        json_extract(value, '$[4]'))`;
  // The admitted read can become stale before the batch. Bound the raw
  // transaction-time receipt before JSON escaping/grouping; row LIMIT
  // alone does not bound bytes. A lazy CASE must reject, never compare a
  // truncated or masked vector as if it were authoritative. The same
  // complete multiset (including duplicate counts) is still required.
  const columns = projection === "authority"
    ? ["kind", "identity_id"]
    : ["kind", "identity_id", "target_id", "approval_status", "lookup_id"];
  const rawBytes = sql.raw(columns.map(name =>
    "COALESCE(length(CAST(" + name + " AS BLOB)), 0)").join(" + "));
  const cap = sql.raw(String(XID_SLOT_BIND_AUTHORITY_MAX_ROWS));
  const bytes = sql.raw(String(XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES));
  return db.run(assertCondition(sql`
    (
      WITH current_rows AS MATERIALIZED (${query}),
      raw_size AS MATERIALIZED (
        SELECT COUNT(*) AS n, COALESCE(SUM(${rawBytes}), 0) AS raw_bytes
        FROM current_rows
      )
      SELECT CASE WHEN n > ${cap} OR raw_bytes > ${bytes} THEN 0 ELSE
        NOT EXISTS (
          WITH actual_counts AS (
            SELECT ${actualRow} COLLATE BINARY AS row_key, count(*) AS n
            FROM current_rows GROUP BY row_key
          ), expected_counts AS (
            SELECT ${expectedRow} COLLATE BINARY AS row_key, count(*) AS n
            FROM json_each(${expectedJson}) GROUP BY row_key
          ), missing AS (
            SELECT row_key, n FROM expected_counts
            EXCEPT SELECT row_key, n FROM actual_counts
          ), extra AS (
            SELECT row_key, n FROM actual_counts
            EXCEPT SELECT row_key, n FROM expected_counts
          )
          SELECT 1 FROM missing UNION ALL SELECT 1 FROM extra
        )
      END FROM raw_size
    )
  `));
}

type XIdSlotBindAuthorityRequest = Pick<XIdLinkApprovalRequestRow, "status" | "slot_bind_status" |
  "request_type" | "requested_x_id" | "target_x_user_id" | "requested_by_auth_user_id">;
type XIdSlotBindReadyAuthority = Extract<XIdSlotBindAuthority, { kind: "ready" }>;

// Conservative staged envelope; not a provider CPU or query scan bound.
const XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES = 64 * 1024;

// Serialize only an admitted scalar receipt; a code-unit lower bound avoids
// allocating an arbitrarily large escaped JSON string. Charge both fences
// against the same byte budget, including array punctuation and escaping.
function encodeXIdSlotBindFenceReceipt(
  rows: readonly (readonly (string | null)[])[],
  maxBytes: number,
): { kind: "ready"; json: string; bytes: number } |
   { kind: "deferred"; reason: "read_failed" | "authority_overflow" } {
  let rawUnits = 0;
  for (const row of rows) {
    for (const value of row) {
      if (typeof value !== "string") continue;
      if (value.includes("\u0000")) return { kind: "deferred", reason: "read_failed" };
      rawUnits += value.length;
      if (rawUnits > maxBytes) return { kind: "deferred", reason: "authority_overflow" };
    }
  }
  const json = JSON.stringify(rows);
  if (json.length > maxBytes) return { kind: "deferred", reason: "authority_overflow" };
  const bytes = new TextEncoder().encode(json).byteLength;
  return bytes <= maxBytes
    ? { kind: "ready", json, bytes }
    : { kind: "deferred", reason: "authority_overflow" };
}

/** Bound the staged receipt before D1 transports it. Keep the original
 * SELECT for CURRENT and for the transaction-time multiset fence.
 * Count first, then measure raw bytes, then escaped tuple bytes; never
 * JSON-encode an already oversized row set. An explicit sentinel is not
 * empty authority. All limits/column names are internal constants.
 */
function boundedXIdSlotBindFenceQuery(
  query: SQL,
  projection: "authority" | "resolution",
  maxBytes: number,
): SQL {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      maxBytes > XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES) {
    throw new Error("invalid_slot_bind_fence_budget");
  }
  const columns = projection === "authority"
    ? ["kind", "identity_id"]
    : ["kind", "identity_id", "target_id", "approval_status", "lookup_id"];
  const names = columns.join(", ");
  const raw = columns.map(name =>
    `COALESCE(length(CAST(${name} AS BLOB)), 0)`).join(" + ");
  const cap = sql.raw(String(XID_SLOT_BIND_AUTHORITY_MAX_ROWS));
  const bytes = sql.raw(String(maxBytes));
  const nulls = columns.slice(1).map(name => "NULL AS " + name).join(", ");
  return sql`
    WITH receipt_rows AS MATERIALIZED (${query}),
    raw_size AS MATERIALIZED (
      SELECT COUNT(*) AS n, COALESCE(SUM(${sql.raw(raw)}), 0) AS raw_bytes
      FROM receipt_rows
    ), admission AS MATERIALIZED (
      SELECT CASE
        WHEN n > ${cap} THEN 'row_overflow'
        WHEN raw_bytes > ${bytes} THEN 'byte_overflow'
        WHEN (SELECT CASE WHEN COUNT(*) = 0 THEN 2 ELSE
          SUM(length(CAST(json_array(${sql.raw(names)}) AS BLOB))) + COUNT(*) + 1 END
          FROM receipt_rows) > ${bytes} THEN 'byte_overflow'
        ELSE NULL END AS refusal
      FROM raw_size
    )
    SELECT ${sql.raw(names)} FROM receipt_rows CROSS JOIN admission WHERE refusal IS NULL
    UNION ALL
    SELECT refusal AS kind, ${sql.raw(nulls)} FROM admission WHERE refusal IS NOT NULL
  `;
}

/** Existing read-only result shape remains unchanged. */
export function prepareXIdSlotBindAuthority(
  db: ServerCoreDb,
  request: XIdSlotBindAuthorityRequest,
): Promise<XIdSlotBindAuthority> {
  return readXIdSlotBindAuthority(db, request);
}

/** Staged ready receipt plus the two exact multiset fences. The caller MUST
 * run both preMutationAssertions in the same atomic D1 batch as the separate
 * exact request/target marker fence, full-slot CAS, audit and rebuild queue.
 * Count all three assertions in the explicit query budget. A ready receipt
 * is not permission to write or complete a marker. Actor authorization,
 * request marker, exact approved target and executor/recovery stay separate.
 */
export async function prepareXIdSlotBindAuthorityWithAssertions(
  db: ServerCoreDb,
  request: XIdSlotBindAuthorityRequest,
): Promise<Exclude<XIdSlotBindAuthority, { kind: "ready" }> | {
  kind: "ready";
  authority: XIdSlotBindReadyAuthority;
  preMutationAssertions: readonly BatchItem<"sqlite">[];
}> {
  let assertions: readonly BatchItem<"sqlite">[] | undefined;
  const authority = await readXIdSlotBindAuthority(db, request, value => { assertions = value; });
  if (authority.kind !== "ready") return authority;
  if (!assertions) return { kind: "deferred", reason: "read_failed" };
  return { kind: "ready", authority, preMutationAssertions: assertions };
}

/**
 * Read-only candidate for an already authorized, freshly read approved
 * request. Bounds the two authority lists and both canonical result sets;
 * checks an exact approved target row separately, like CURRENT. Overflow
 * and provider failure are deferred, never equivalent to no target.
 * Neither ready nor no_target proves transaction-time identity/marker
 * freshness. The future execution host must enforce those gates.
 * At most three D1 read statements here, NOT whole-request S3 acceptance.
 */
/** Capture the exact bounded Drizzle result vector without invoking an
 * adapter-supplied iterator, getter or inherited index. SQL LIMIT is not
 * a substitute for receipt admission at the staged host boundary.
 */
function captureXIdSlotBindReceiptRows<T>(receipt: unknown, maxRows: number): T[] | null | "overflow" {
  if (!Array.isArray(receipt)) return null;
  // Capture the own length data slot once, just like the element slots.
  // Keep the ordinary overflow outcome distinct from malformed receipts.
  const lengthField = Object.getOwnPropertyDescriptor(receipt, "length");
  const length = lengthField && Object.hasOwn(lengthField, "value") ? lengthField.value : undefined;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) return null;
  if (length > maxRows) return "overflow";
  const rows: T[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(receipt, String(i));
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return null;
    rows.push(descriptor.value as T);
  }
  return rows;
}

/** Project only own data fields from the bounded D1 receipt. The vector
 * guard rejects inherited/accessor indices; row fields need the same rule
 * before normalization, authority decisions or construction of CAS fences.
 */
function captureXIdSlotBindReceiptFields<const K extends readonly string[]>(
  row: unknown, keys: K,
): Record<K[number], unknown> {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("invalid_slot_bind_receipt_row");
  }
  return Object.fromEntries(keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(row, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new Error("invalid_slot_bind_receipt_field");
    }
    return [key, descriptor.value];
  })) as Record<K[number], unknown>;
}

async function readXIdSlotBindAuthority(
  db: ServerCoreDb,
  request: XIdSlotBindAuthorityRequest,
  captureAssertions?: (assertions: readonly BatchItem<"sqlite">[]) => void,
): Promise<XIdSlotBindAuthority> {
  if (request.status !== "approved" || request.slot_bind_status !== "pending" ||
      typeof request.requested_by_auth_user_id !== "string" || !request.requested_by_auth_user_id ||
      (request.requested_x_id !== null && typeof request.requested_x_id !== "string") ||
      (request.target_x_user_id !== null && typeof request.target_x_user_id !== "string")) {
    return { kind: "deferred", reason: "stale_request" };
  }
  const submittedXUserId = normalizeXId(request.requested_x_id);
  if (!submittedXUserId ||
      !(SLOT_BIND_AUTHORITY_REQUEST_TYPES as readonly string[]).includes(request.request_type)) {
    return { kind: "no_target" };
  }
  // CURRENT's single-target facade normalizes once before passing the
  // candidate to the bulk resolver, which normalizes again and keys its
  // map by that second value. A legacy "@ name" lookup can miss its map
  // key; another authority list must never silently repair that miss.
  const targetLookup = normalizeXId(request.request_type === "alias"
    ? request.target_x_user_id : submittedXUserId);
  const targetKey = normalizeXId(targetLookup);
  if (!targetLookup || targetLookup !== targetKey) return { kind: "no_target" };

  const cap = XID_SLOT_BIND_AUTHORITY_MAX_ROWS;
  try {
    // Keep the two original cap+1 subqueries in one statement. UNION ALL
    // preserves duplicate observations: deduplication could hide overflow.
    const authorityQuery = sql`
      SELECT 'approved' AS kind, identity_id FROM (
        SELECT u.id AS identity_id FROM x_user_account_links AS l
        INNER JOIN x_users AS u ON u.id = l.x_user_id
        WHERE l.auth_user_id = ${request.requested_by_auth_user_id}
          AND u.approval_status = 'approved' LIMIT ${cap + 1}
      )
      UNION ALL
      SELECT 'pending', identity_id FROM (
        SELECT requested_x_id AS identity_id FROM x_identity_requests
        WHERE requested_by_auth_user_id = ${request.requested_by_auth_user_id}
          AND status = 'pending'
          AND request_type IN (${sql.join(SLOT_BIND_AUTHORITY_REQUEST_TYPES.map(type => sql`${type}`), sql`, `)})
          AND requested_x_id IS NOT NULL LIMIT ${cap + 1}
      )
    `;
    const authorityRows = await db.select({
      kind: sql<string>`"receipt"."kind"`,
      identity_id: sql<string | null>`"receipt"."identity_id"`,
    }).from(sql`(${captureAssertions ? boundedXIdSlotBindFenceQuery(authorityQuery, "authority",
      XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES) : authorityQuery}) AS "receipt"`);
    const capturedAuthority = captureXIdSlotBindReceiptRows<(typeof authorityRows)[number]>(authorityRows, cap);
    if (capturedAuthority === "overflow") {
      return { kind: "deferred", reason: "authority_overflow" };
    }
    if (!capturedAuthority) throw new Error("invalid_slot_bind_authority_receipt");
    const approved: string[] = [];
    const pending: string[] = [];
    const authorityReceipt: [string, string][] = [];
    for (const row of capturedAuthority) {
      // Both SQL branches select non-NULL TEXT identity fields. Never
      // coerce a malformed receipt or silently drop it as empty authority.
      const { kind, identity_id: rawIdentity } = captureXIdSlotBindReceiptFields(
        row, ["kind", "identity_id"],
      );
      if (captureAssertions && capturedAuthority.length === 1 && rawIdentity === null &&
          (kind === "row_overflow" || kind === "byte_overflow")) {
        return { kind: "deferred", reason: "authority_overflow" };
      }
      if ((kind !== "approved" && kind !== "pending") || typeof rawIdentity !== "string") {
        throw new Error("invalid_slot_bind_authority_receipt");
      }
      // Use one captured scalar pair for both domain decisions and the fence.
      authorityReceipt.push([kind, rawIdentity]);
    }
    // Staged callers must be able to fence this receipt. Reject oversized
    // or undecodable authority before binding its normalized IDs into the
    // resolution query. Read-only CURRENT-compatible callers keep their path.
    const authorityFence = captureAssertions
      ? encodeXIdSlotBindFenceReceipt(authorityReceipt, XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES)
      : null;
    if (authorityFence?.kind === "deferred") return authorityFence;
    // Do not normalize oversized legacy identities before the staged fence
    // byte admission. The read-only path still normalizes every captured pair.
    for (const [kind, rawIdentity] of authorityReceipt) {
      const identity = normalizeXId(rawIdentity);
      if (identity) (kind === "approved" ? approved : pending).push(identity);
    }
    // CURRENT canonicalizes approved and pending lists independently.
    // Keep their once-normalized lookup keys (for fallback) separate from
    // the resolver's twice-normalized SQL/map keys.
    const approvedKeys = new Set(approved.map(normalizeXId).filter(Boolean));
    const pendingKeys = new Set(pending.map(normalizeXId).filter(Boolean));
    const targetKeys = new Set([targetKey]);
    const candidates = [...new Set([targetKey, ...approvedKeys, ...pendingKeys])];
    const candidateKeys = new Set(candidates);
    if (candidates.length > cap) return { kind: "deferred", reason: "authority_overflow" };
    // Bind the candidate list once and reuse it for both capped branches.
    // With 80 candidates, this statement has at most 82 parameters.
    // Keep the original SQLite normalization, LEFT JOIN and collision policy.
    const resolutionQuery = sql`
      WITH candidates(id) AS (VALUES ${sql.join(candidates.map(candidate => sql`(${candidate})`), sql`, `)})
      SELECT 'alias' AS kind, identity_id, target_id, approval_status, lookup_id FROM (
        SELECT a.alias_x_id AS identity_id, u.id AS target_id, u.approval_status AS approval_status,
          lower(trim(ltrim(trim(a.alias_x_id), '@'))) AS lookup_id
        FROM x_user_aliases AS a
        LEFT JOIN x_users AS u
          ON lower(trim(ltrim(trim(u.id), '@'))) = lower(trim(ltrim(trim(a.x_user_id), '@')))
        WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) IN (SELECT id FROM candidates)
        LIMIT ${cap + 1}
      )
      UNION ALL
      SELECT 'direct', identity_id, NULL, approval_status, lookup_id FROM (
        SELECT id AS identity_id, approval_status,
          lower(trim(ltrim(trim(id), '@'))) AS lookup_id FROM x_users
        WHERE lower(trim(ltrim(trim(id), '@'))) IN (SELECT id FROM candidates)
        LIMIT ${cap + 1}
      )
    `;
    const resolutionRows = await db.select({
      kind: sql<string>`"receipt"."kind"`,
      identity_id: sql<string | null>`"receipt"."identity_id"`,
      target_id: sql<string | null>`"receipt"."target_id"`,
      approval_status: sql<string | null>`"receipt"."approval_status"`,
      lookup_id: sql<string>`"receipt"."lookup_id"`,
    }).from(sql`(${authorityFence?.kind === "ready"
      ? boundedXIdSlotBindFenceQuery(resolutionQuery, "resolution",
        XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES - authorityFence.bytes)
      : resolutionQuery}) AS "receipt"`);
    const capturedResolution = captureXIdSlotBindReceiptRows<(typeof resolutionRows)[number]>(resolutionRows, cap);
    if (capturedResolution === "overflow") {
      return { kind: "deferred", reason: "resolution_overflow" };
    }
    if (!capturedResolution) throw new Error("invalid_slot_bind_resolution_receipt");
    const aliasRows: Array<{ alias_x_id: string; target_x_user_id: string | null;
      target_approval_status: string | null; lookup_id: string }> = [];
    const directRows: Array<{ id: string; approval_status: string; lookup_id: string }> = [];
    const resolutionReceipt: [string, string, string | null, string | null, string][] = [];
    for (const row of capturedResolution) {
      const { kind, identity_id, target_id, approval_status, lookup_id } = captureXIdSlotBindReceiptFields(
        row, ["kind", "identity_id", "target_id", "approval_status", "lookup_id"],
      );
      if (captureAssertions && capturedResolution.length === 1 && identity_id === null &&
          target_id === null && approval_status === null && lookup_id === null &&
          (kind === "row_overflow" || kind === "byte_overflow")) {
        return { kind: "deferred", reason: kind === "row_overflow" ? "resolution_overflow" : "authority_overflow" };
      }
      if (typeof lookup_id !== "string" || !candidateKeys.has(lookup_id)) {
        throw new Error("invalid_slot_bind_resolution_lookup");
      }
      if (kind === "alias" && typeof identity_id === "string" &&
          ((target_id === null && approval_status === null) ||
            (typeof target_id === "string" && typeof approval_status === "string"))) {
        // A legitimate LEFT JOIN miss has both target columns NULL. A
        // partially missing or non-text receipt is not evidence of absence.
        resolutionReceipt.push([kind, identity_id, target_id, approval_status, lookup_id]);
        aliasRows.push({ alias_x_id: identity_id, target_x_user_id: target_id,
          target_approval_status: approval_status, lookup_id });
      } else if (kind === "direct" && typeof identity_id === "string" &&
          target_id === null && typeof approval_status === "string") {
        resolutionReceipt.push([kind, identity_id, null, approval_status, lookup_id]);
        directRows.push({ id: identity_id, approval_status, lookup_id });
      } else {
        throw new Error("invalid_slot_bind_resolution_receipt");
      }
    }
    // Reserve the already charged authority JSON and stop before the exact
    // target read if the resolution receipt cannot fit the remaining fence.
    const resolutionFence = authorityFence
      ? encodeXIdSlotBindFenceReceipt(resolutionReceipt,
          XID_SLOT_BIND_AUTHORITY_FENCE_MAX_BYTES - authorityFence.bytes)
      : null;
    if (resolutionFence?.kind === "deferred") return resolutionFence;
    // Group only the validated receipt rows, retaining every duplicate and
    // their encounter order. The domain policy still decides collisions and
    // invalid targets; this request-local index does not deduplicate rows.
    const group = <T>(rows: readonly T[], identity: (row: T) => string | null): Map<string, T[]> => {
      const byIdentity = new Map<string, T[]>();
      for (const row of rows) {
        const id = normalizeXId(identity(row));
        const existing = byIdentity.get(id);
        if (existing) existing.push(row);
        else byIdentity.set(id, [row]);
      }
      return byIdentity;
    };
    const aliasesByIdentity = group(aliasRows, row => row.alias_x_id);
    const directByIdentity = group(directRows, row => row.id);
    // The combined query is a transport optimization only. Recreate
    // CURRENT's separate resolver maps using SQL's actual lookup key,
    // not a JS approximation (SQLite and JS trim/lower can disagree).
    // The domain helper normalizes the map key once more when matching.
    const resolveGroup = (keys: ReadonlySet<string>): Map<string, string | null> => {
      const resolved = new Map<string, string | null>();
      for (const key of keys) {
        const id = normalizeXId(key);
        const value = decideCanonicalXUserResolution({
          candidate: key,
          aliases: (aliasesByIdentity.get(id) ?? []).filter(row => keys.has(row.lookup_id)),
          directRows: (directByIdentity.get(id) ?? []).filter(row => keys.has(row.lookup_id)),
        }).value;
        resolved.set(key, value);
      }
      return resolved;
    };
    const bindTargetXUserId = resolveGroup(targetKeys).get(targetLookup) ?? null;
    if (!bindTargetXUserId) return { kind: "no_target" };
    const targets = await db.select({ id: xUsers.id, approval_status: xUsers.approval_status })
      .from(xUsers).where(eq(xUsers.id, bindTargetXUserId)).limit(1);
    const capturedTargets = captureXIdSlotBindReceiptRows<(typeof targets)[number]>(targets, 1);
    if (!capturedTargets || capturedTargets === "overflow") throw new Error("invalid_slot_bind_target_receipt");
    if (capturedTargets.length === 0) return { kind: "no_target" };
    const { id: targetId, approval_status: targetApproval } = captureXIdSlotBindReceiptFields(
      capturedTargets[0], ["id", "approval_status"],
    );
    if (targetId !== bindTargetXUserId || typeof targetApproval !== "string") {
      throw new Error("invalid_slot_bind_target_receipt");
    }
    if (targetApproval !== "approved") return { kind: "no_target" };
    if (captureAssertions) {
      if (!authorityFence || !resolutionFence) return { kind: "deferred", reason: "read_failed" };
      captureAssertions([
        planXIdSlotBindAuthorityReceiptAssertion(db, authorityQuery, authorityFence.json, "authority"),
        planXIdSlotBindAuthorityReceiptAssertion(db, resolutionQuery, resolutionFence.json, "resolution"),
      ]);
    }
    // CURRENT keeps unresolved submitted identities as distinct authority.
    // In particular, lookup the original once-normalized value, not its
    // further-normalized SQL/map key. Preserve CURRENT's fallback.
    const approvedResolution = resolveGroup(approvedKeys);
    const pendingResolution = resolveGroup(pendingKeys);
    return {
      kind: "ready", submittedXUserId, bindTargetXUserId,
      allowNullSnapshot: canAutoBindUnassignedReservation({
        bindTargetXId: bindTargetXUserId,
        approvedXIds: approved.map(id => approvedResolution.get(id) ?? id),
        pendingXIds: pending.map(id => pendingResolution.get(id) ?? id),
      }),
    };
  } catch {
    return { kind: "deferred", reason: "read_failed" };
  }
}

export const XID_SLOT_BIND_PAGE_SIZE = 30;

/**
 * SA-090: one bounded, read-only candidate query, reusable by CURRENT and
 * the staged host. The caller must first resolve the approved canonical
 * target and determine whether NULL-snapshot auto-binding is authorized.
 * This preserves the existing SQLite normalization (including legacy
 * spacing behavior); it does not grant permission or authorize a write.
 * Keep the full row projection for the subsequent audited CAS plan.
 */
type XIdSlotBindCandidateScope = {
  requestedAuthUserId: string;
  submittedXUserId: string;
  allowNullSnapshot: boolean;
};

function xIdSlotBindCandidateCondition(args: XIdSlotBindCandidateScope): SQL {
  // Migration 0053 preserves legacy raw snapshots.  New reservations store
  // normalized IDs, but old rows may still contain casing, @ prefixes, or
  // surrounding whitespace.  Match by the same identity key as normalizeXId
  // so an approved reservation is not stranded during bind/recovery.
  const normalizedSnapshotCondition = sql`
    lower(trim(ltrim(${slots.reserved_x_id_snapshot}, '@'))) = ${args.submittedXUserId}
  `;
  const snapshotCondition = args.allowNullSnapshot
    ? or(
        isNull(slots.reserved_x_id_snapshot),
        normalizedSnapshotCondition,
      )!
    : normalizedSnapshotCondition;
  return and(
    eq(slots.reserved_by_user_id, args.requestedAuthUserId),
    eq(slots.status, "reserved"),
    isNull(slots.x_user_id),
    snapshotCondition,
  )!;
}

export function buildXIdSlotBindCandidateQuery(
  db: ServerCoreDb,
  args: XIdSlotBindCandidateScope,
) {
  return db
    .select()
    .from(slots)
    .where(xIdSlotBindCandidateCondition(args))
    .orderBy(
      asc(slots.event_id),
      asc(slots.start_time),
      asc(slots.sort_order),
      asc(slots.id),
    )
    .limit(XID_SLOT_BIND_PAGE_SIZE);
}

/**
 * Staged page only: bound the entire returned D1 row vector, before the
 * adapter materializes or JS consumes it. Keep CURRENT's exact candidate
 * SELECT, order and limit; do not filter a malformed selected row or
 * accidentally turn an over-budget page into an authoritative empty page.
 */
const XID_SLOT_BIND_PAGE_WIRE_BYTES = XID_APPROVAL_SNAPSHOT_WIRE_BYTES;
function buildStagedXIdSlotBindCandidateQuery(
  db: ServerCoreDb,
  args: XIdSlotBindCandidateScope,
) {
  // Schema-owned identifiers only; no request values in raw SQL.
  const columns = Object.entries(getTableColumns(slots)).map(([key, column]) =>
    [key, '"' + column.name.replaceAll('"', '""') + '"'] as const);
  const cap = XID_SLOT_BIND_PAGE_WIRE_BYTES;
  const cost = (escaped: boolean) => "512 + " + columns.map(([, name]) => {
    // Only the raw pass needs to check NUL. Skip that scan when the
    // individual cell already exceeds the entire page budget. The escaped
    // pass runs only after the complete raw page has been admitted.
    const rawBytes = `length(CAST(${name} AS BLOB))`;
    const text = escaped
      ? `length(CAST(json_quote(${name}) AS BLOB))`
      : `CASE WHEN ${rawBytes} > ${cap} THEN ${cap + 1}
          WHEN instr(CAST(${name} AS BLOB), X'00') > 0 THEN ${cap + 1}
          ELSE ${rawBytes} END`;
    // Reserve key/array/envelope overhead per row, 32 bytes for numeric
    // values, and reject storage classes that cannot be scalar JSON.
    return `CASE typeof(${name}) WHEN 'null' THEN 4 WHEN 'text' THEN ${text}
      WHEN 'integer' THEN 32
      WHEN 'real' THEN CASE WHEN ${name} BETWEEN -9007199254740991 AND 9007199254740991
        AND ${name} = CAST(${name} AS INTEGER) THEN 32 ELSE ${cap + 1} END
      ELSE ${cap + 1} END`;
  }).join(" + ");
  const projection = columns.map(([, name]) =>
    `CASE WHEN size.bytes <= ${cap} THEN page.${name} ELSE NULL END AS ${name}`).join(", ");
  // Raw byte admission happens before json_quote, so giant legacy TEXT
  // never enters JSON1 escaping. The second estimate accounts for escape
  // expansion; a nonempty rejected page still carries invalid null IDs.
  // The CTE already supplies parentheses. Embed the query's SQL fragment,
  // rather than a SELECT builder (SQLWrapper may add its own parentheses).
  const pageSql = buildXIdSlotBindCandidateQuery(db, args).getSQL();
  const bounded = sql`(
    WITH page AS MATERIALIZED (${pageSql}),
      raw_size AS MATERIALIZED (
        SELECT COALESCE(SUM(${sql.raw(cost(false))}), 0) AS bytes FROM page
      ),
      size AS MATERIALIZED (
        SELECT CASE WHEN raw_size.bytes > ${sql.raw(String(cap))} THEN ${sql.raw(String(cap + 1))}
          ELSE (SELECT COALESCE(SUM(${sql.raw(cost(true))}), 0) FROM page) END AS bytes
        FROM raw_size
      )
    SELECT ${sql.raw(projection)} FROM page CROSS JOIN size
  ) AS bounded_slot_page`;
  const fields = Object.fromEntries(columns.map(([key, name]) =>
    [key, sql.raw(`bounded_slot_page.${name}`)])) as {
      [K in keyof typeof slots.$inferSelect]: SQL<(typeof slots.$inferSelect)[K]>;
    };
  return db.select(fields).from(bounded).orderBy(sql.raw(
    'bounded_slot_page."event_id", bounded_slot_page."start_time", bounded_slot_page."sort_order", bounded_slot_page."id"',
  ));
}

/**
 * U05x-C: group reserved slot rows by event and retain the CURRENT atomic
 * per-event chunk limit. The caller supplies the existing slot-row bound so
 * this shared helper does not create a second source of truth.
 */
export function groupXIdSlotBindChunks<T extends { event_id: string }>(
  rows: readonly T[],
  maxRowsPerChunk: number,
): T[][] {
  if (!Number.isSafeInteger(maxRowsPerChunk) || maxRowsPerChunk < 1) {
    throw new Error("Invalid X ID slot-bind chunk size");
  }
  // Keep the CURRENT first-seen event order and in-event row order while
  // constructing final chunks directly, rather than copying each row from
  // a full intermediate event array into a second array.
  const byEvent = new Map<string, T[][]>();
  for (const row of rows) {
    const eventId = row.event_id;
    let eventChunks = byEvent.get(eventId);
    if (!eventChunks) {
      eventChunks = [];
      byEvent.set(eventId, eventChunks);
    }
    const tail = eventChunks[eventChunks.length - 1];
    if (!tail || tail.length >= maxRowsPerChunk) eventChunks.push([row]);
    else tail.push(row);
  }
  const chunks: T[][] = [];
  for (const eventChunks of byEvent.values()) {
    for (const chunk of eventChunks) chunks.push(chunk);
  }
  return chunks;
}

/**
 * U05x-C: accept only the prefix whose complete mutateWithAudit batch fits
 * D1's 50-query ceiling. The candidate chunk is part of the batch being
 * evaluated: it adds both a mutation statement and its changes assertion.
 * Omitting it can accept a page whose real batch is two queries over budget.
 */
export function planXIdSlotBindBatchBudget<T extends { event_id: string }>(
  chunks: readonly (readonly T[])[],
  options: {
    actorXValidationQueryCount: 0 | 1;
    callerQueryCount?: number;
    preMutationAssertionCount?: number;
    preloadedSettings?: boolean;
    preloadedActorCount?: number;
  },
): { chunks: T[][]; deferred: number } {
  const accepted: T[][] = [];
  // The candidate loop stops at the first over-budget chunk. Consequently
  // this union can be extended in place; it never needs rollback or a scan
  // of the already admitted prefix.
  const eventIds = new Set<string>();
  let acceptedSlotCount = 0;
  const totalSlotCount = chunks.reduce((sum, rows) => sum + rows.length, 0);

  for (const chunk of chunks) {
    if (chunk.length === 0) {
      throw new Error("Invalid empty X ID slot-bind chunk");
    }
    const candidate = [...chunk];
    const slotCount = acceptedSlotCount + chunk.length;
    for (const row of candidate) eventIds.add(row.event_id);
    // buildStaticRebuildQueueBatch emits one JSON UPSERT per 100 targets
    // AND one public_build_state generation UPDATE for every non-empty batch.
    const queueStatementCount = eventIds.size > 0
      ? Math.ceil(eventIds.size / STATIC_REBUILD_BULK_UPSERT_ROWS) + 1
      : 0;
    // Each queue statement has its own changes() assertion in mutateWithAudit.
    // The audit planner also needs the strict actor-X validation query when
    // the authorizing operator's X identity is present.
    const mutationStatementCount = accepted.length + 1 + queueStatementCount;
    const budget = planD1AuditMutationBudget({
      mutationStatementCount,
      mutationAssertionCount: mutationStatementCount,
      preMutationAssertionCount: options.preMutationAssertionCount,
      auditEntryCount: slotCount,
      postAuditStatementCount: 0,
      distinctActorCount: 1,
      actorXValidationQueryCount: options.actorXValidationQueryCount,
      preloadedSettings: options.preloadedSettings ?? false,
      preloadedActorCount: options.preloadedActorCount ?? 0,
      callerQueryCount: options.callerQueryCount ?? D1_RESERVED_CALLER_QUERIES,
    });
    if (!budget.withinLimit || budget.totalQueryCount > D1_MAX_BATCH_QUERIES) {
      break;
    }
    accepted.push(candidate);
    acceptedSlotCount = slotCount;
  }

  return {
    chunks: accepted,
    deferred: totalSlotCount - acceptedSlotCount,
  };
}


// Use the same captured full scalar projection for admission, SQL CAS and audit.
// Do not read inherited/accessor fields or retain extra provider properties.
function snapshotXIdSlotBindRows(
  rows: readonly (typeof slots.$inferSelect)[],
  requestedAuthUserId: string,
  authority: Extract<XIdSlotBindAuthority, { kind: "ready" }>,
): (typeof slots.$inferSelect)[] | null {
  const ids = new Set<string>();
  const snapshots: (typeof slots.$inferSelect)[] = [];
  const columns = Object.keys(getTableColumns(slots));
  const nullableText = (value: unknown) => value === null || typeof value === "string";
  const nullableInteger = (value: unknown) => value === null || Number.isSafeInteger(value);
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const row = Object.fromEntries(columns.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
      if (!descriptor || !("value" in descriptor)) throw new Error("Invalid slot snapshot field");
      return [key, descriptor.value];
    })) as typeof slots.$inferSelect;
    // Reject lossy TEXT in every slot cell, not only the normalized identity.
    // SQLite bind conversion can replacement-encode lone UTF-16 surrogates;
    // embedded NUL can be truncated by a provider. Neither is a valid
    // exact before-image for the staged CAS and audit.
    if (!Object.values(row).every(value => value === null ||
        (typeof value === "string" && !/[\u0000\uD800-\uDFFF]/u.test(value)) ||
        Number.isSafeInteger(value))) return null;
    if (!row || typeof row.id !== "string" || !row.id || ids.has(row.id) ||
        typeof row.event_id !== "string" || !row.event_id ||
        row.reserved_by_user_id !== requestedAuthUserId ||
        row.status !== "reserved" || row.x_user_id !== null ||
        !Number.isSafeInteger(row.version) || row.version < 0 || row.version >= Number.MAX_SAFE_INTEGER ||
        !Number.isSafeInteger(row.updated_at) ||
        ![row.display_name, row.slot_label, row.reservation_group_id, row.video_id].every(nullableText) ||
        ![row.start_time, row.sort_order].every(nullableInteger)) {
      return null;
    }
    const snapshot = row.reserved_x_id_snapshot;
    if (snapshot === null) {
      if (!authority.allowNullSnapshot) return null;
    } else {
      // SQLite lower(trim(ltrim(snapshot,'@'))) uses ASCII folding and
      // U+0020 trim, not JavaScript normalizeXId. Keep legacy raw data;
      // defer embedded NUL receipts rather than guess provider decoding.
      if (typeof snapshot !== "string" || snapshot.includes("\u0000")) {
        return null;
      }
      const key = snapshot.replace(/^@+/, "").replace(/^ +/, "").replace(/ +$(?![\s\S])/, "")
        .replace(/[A-Z]/g, char => char.toLowerCase());
      if (key !== authority.submittedXUserId) return null;
    }
    ids.add(row.id);
    snapshots.push(row);
  }
  return snapshots;
}

/** Staged, read-only page admission. A valid empty page is not authority to
 * complete the request marker; a planned prefix is not permission to write.
 * The future execution host must recheck full authority, marker and row CAS
 * within its atomic mutation, and supply its actual invocation query budget.
 */
export async function prepareXIdSlotBindCandidatePage(
  db: ServerCoreDb,
  input: {
    requestedAuthUserId: string;
    authority: Extract<XIdSlotBindAuthority, { kind: "ready" }>;
    maxRowsPerChunk: number;
    actorXValidationQueryCount: 0 | 1;
    callerQueryCountBeforePage: number;
    preMutationAssertionCount: number;
    preloadedSettings?: boolean;
    preloadedActorCount?: number;
  },
): Promise<
  | { kind: "empty" }
  | { kind: "planned"; chunks: (typeof slots.$inferSelect)[][]; deferred: number }
  | { kind: "deferred"; reason: "invalid_input" | "invalid_receipt" | "read_failed" | "budget" }
> {
  const { authority } = input;
  // callerQueryCountBeforePage includes all consumed and reserved non-batch
  // queries except this single candidate SELECT. Do not use the legacy
  // caller reserve as a measurement for this new staged host.
  if (authority?.kind !== "ready" || typeof input.requestedAuthUserId !== "string" ||
      !input.requestedAuthUserId || typeof authority.submittedXUserId !== "string" ||
      !authority.submittedXUserId || typeof authority.bindTargetXUserId !== "string" ||
      !authority.bindTargetXUserId || typeof authority.allowNullSnapshot !== "boolean" ||
      !Number.isSafeInteger(input.maxRowsPerChunk) || input.maxRowsPerChunk < 1 ||
      input.maxRowsPerChunk > 3 ||
      (input.actorXValidationQueryCount !== 0 && input.actorXValidationQueryCount !== 1) ||
      !Number.isSafeInteger(input.callerQueryCountBeforePage) || input.callerQueryCountBeforePage < 0 ||
      !Number.isSafeInteger(input.preMutationAssertionCount) || input.preMutationAssertionCount < 0) {
    return { kind: "deferred", reason: "invalid_input" };
  }
  if (input.callerQueryCountBeforePage >= D1_MAX_BATCH_QUERIES) {
    return { kind: "deferred", reason: "budget" };
  }
  let rows: (typeof slots.$inferSelect)[];
  try {
    rows = await buildStagedXIdSlotBindCandidateQuery(db, {
      requestedAuthUserId: input.requestedAuthUserId,
      submittedXUserId: authority.submittedXUserId,
      allowNullSnapshot: authority.allowNullSnapshot,
    });
  } catch {
    return { kind: "deferred", reason: "read_failed" };
  }
  try {
    const capturedRows = captureXIdSlotBindReceiptRows<(typeof slots.$inferSelect)>(rows, XID_SLOT_BIND_PAGE_SIZE);
    if (!capturedRows || capturedRows === "overflow") return { kind: "deferred", reason: "invalid_receipt" };
    const snapshots = snapshotXIdSlotBindRows(capturedRows, input.requestedAuthUserId, authority);
    if (!snapshots) return { kind: "deferred", reason: "invalid_receipt" };
    if (capturedRows.length === 0) return { kind: "empty" };
    const { chunks, deferred } = planXIdSlotBindBatchBudget(
      groupXIdSlotBindChunks(snapshots, input.maxRowsPerChunk),
      {
        actorXValidationQueryCount: input.actorXValidationQueryCount,
        callerQueryCount: input.callerQueryCountBeforePage + 1,
        preMutationAssertionCount: input.preMutationAssertionCount,
        preloadedSettings: input.preloadedSettings,
        preloadedActorCount: input.preloadedActorCount,
      },
    );
    return chunks.length === 0 ? { kind: "deferred", reason: "budget" }
      : { kind: "planned", chunks, deferred };
  } catch {
    return { kind: "deferred", reason: "invalid_receipt" };
  }
}

/** Staged SA-090 page fence. Supply the exact request snapshot and the
 * token earned by this binder after beginning the attempt. This statement
 * must be executed as a preMutationAssertion in the SAME atomic D1 batch as
 * the slot updates, audit, and rebuild queue; preparing it performs no I/O.
 * It checks marker/request identity fields and the approved target, NOT
 * canonical/alias or account-link authority, NULL-snapshot authority, slot
 * row freshness, or marker completion. Those remain separate required gates.
 */
export function planXIdSlotBindPageMarkerAssertion(
  db: ServerCoreDb,
  input: {
    request: Pick<XIdLinkApprovalRequestRow, "id" | "request_type" | "status" |
      "requested_by_auth_user_id" | "requested_x_id" | "target_x_user_id" |
      "slot_bind_status" | "slot_bind_attempt_count" | "slot_bind_updated_at" | "updated_at">;
    expectedToken: XIdSlotBindCasToken;
    authority: Extract<XIdSlotBindAuthority, { kind: "ready" }>;
  },
): BatchItem<"sqlite"> {
  const { request, expectedToken, authority } = input;
  if (!request || !expectedToken || authority?.kind !== "ready" ||
      request.status !== "approved" || request.slot_bind_status !== "pending" ||
      !(SLOT_BIND_AUTHORITY_REQUEST_TYPES as readonly string[]).includes(request.request_type) ||
      typeof request.id !== "string" || !request.id ||
      typeof request.requested_by_auth_user_id !== "string" || !request.requested_by_auth_user_id ||
      typeof request.requested_x_id !== "string" ||
      (request.target_x_user_id !== null && typeof request.target_x_user_id !== "string") ||
      (request.request_type === "alias" && !request.target_x_user_id) ||
      typeof authority.submittedXUserId !== "string" || !authority.submittedXUserId ||
      normalizeXId(request.requested_x_id) !== authority.submittedXUserId ||
      typeof authority.bindTargetXUserId !== "string" || !authority.bindTargetXUserId ||
      typeof authority.allowNullSnapshot !== "boolean" ||
      !Number.isSafeInteger(expectedToken.attemptCount) || expectedToken.attemptCount < 1 ||
      typeof expectedToken.updatedAt !== "number" || !Number.isSafeInteger(expectedToken.updatedAt) ||
      expectedToken.updatedAt < 0 || request.slot_bind_attempt_count !== expectedToken.attemptCount ||
      request.slot_bind_updated_at !== expectedToken.updatedAt ||
      !Number.isSafeInteger(request.updated_at)) {
    throw new Error("Invalid X ID slot-bind page marker");
  }
  const marker = and(
    eq(xIdentityRequests.id, request.id),
    eq(xIdentityRequests.request_type, request.request_type),
    eq(xIdentityRequests.status, "approved"),
    eq(xIdentityRequests.slot_bind_status, "pending"),
    eq(xIdentityRequests.requested_by_auth_user_id, request.requested_by_auth_user_id),
    eq(xIdentityRequests.requested_x_id, request.requested_x_id),
    sql`${xIdentityRequests.target_x_user_id} IS ${request.target_x_user_id}`,
    eq(xIdentityRequests.slot_bind_attempt_count, expectedToken.attemptCount),
    eq(xIdentityRequests.slot_bind_updated_at, expectedToken.updatedAt),
    eq(xIdentityRequests.updated_at, request.updated_at),
  )!;
  const target = and(
    eq(xUsers.id, authority.bindTargetXUserId),
    eq(xUsers.approval_status, "approved"),
  )!;
  return db.run(assertCondition(sql`
    EXISTS (SELECT 1 FROM ${xIdentityRequests} WHERE ${marker})
    AND EXISTS (SELECT 1 FROM ${xUsers} WHERE ${target})
  `));
}

/**
 * U05x-C2b: prepare one accepted slot-bind page in shared server-core.
 * Keep the CURRENT per-event versioned predicate supplied by the host, but
 * centralize the exact UPDATE, complete audit before/after snapshots and
 * mutation-derived event rebuild targets. Queue SQL and mutateWithAudit/wake
 * execution remain host-owned and must be committed in the same D1 batch.
 */
type XIdSlotBindVersionedRow = Pick<
  typeof slots.$inferSelect,
  "id" | "version" | "updated_at" | "reserved_x_id_snapshot"
>;

export type XIdSlotBindPagePlan = {
  mutationStatements: BatchItem<"sqlite">[];
  expectedMutationChanges: number[];
  audits: AtomicAuditMutationInput["audits"];
  eventIds: string[];
  rebuildTargets: EnqueueStaticRebuildInput[];
};

export function planXIdSlotBindPage(
  db: ServerCoreDb,
  input: {
    chunks: readonly (readonly (typeof slots.$inferSelect)[])[];
    bindTargetXUserId: string;
    actorUserId: string;
    actorXUserId: string | null;
    now: number;
    versionedWhere: (
      eventId: string,
      rows: readonly XIdSlotBindVersionedRow[],
      status: "reserved",
    ) => SQL;
  },
): XIdSlotBindPagePlan {
  const mutationStatements: BatchItem<"sqlite">[] = [];
  const expectedMutationChanges: number[] = [];
  const audits: AtomicAuditMutationInput["audits"][number][] = [];
  const eventIds = new Set<string>();

  for (const chunk of input.chunks) {
    if (chunk.length === 0) {
      throw new Error("Invalid empty X ID slot-bind page chunk");
    }
    const eventId = chunk[0]!.event_id;
    if (chunk.some((row) => row.event_id !== eventId)) {
      throw new Error("Invalid mixed-event X ID slot-bind chunk");
    }
    mutationStatements.push(
      db.update(slots).set({
        x_user_id: input.bindTargetXUserId,
        updated_at: input.now,
        version: sql`${slots.version} + 1`,
      }).where(input.versionedWhere(eventId, chunk, "reserved")),
    );
    expectedMutationChanges.push(chunk.length);
    for (const before of chunk) {
      audits.push({
        table_name: "slots",
        target_id: before.id,
        operation: "UPDATE",
        before: { ...before },
        after: {
          ...before,
          x_user_id: input.bindTargetXUserId,
          updated_at: input.now,
          version: before.version + 1,
        },
        actor_user_id: input.actorUserId,
        actor_x_user_id: input.actorXUserId,
        reason: "slot bind on X approve",
        context: "x-identity-request",
        retention_class: "normal",
      });
    }
    eventIds.add(eventId);
  }

  const orderedEventIds = [...eventIds];
  return {
    mutationStatements,
    expectedMutationChanges,
    audits,
    eventIds: orderedEventIds,
    rebuildTargets: orderedEventIds.map((eventId) => ({
      targetType: "event_slots",
      targetId: eventId,
      reason: "x_id_approved_slot_bind",
      priority: "high",
      requestedByUserId: input.actorUserId,
    })),
  };
}

/**
 * Staged SA-090 full-snapshot page CAS. The current three-row event chunk
 * bound is retained here until a measured new bound is accepted. With the
 * current 14-column slot schema, each UPDATE has at most 42 WHERE binds
 * plus two SET binds, without any extra read or assertion statement.
 * The existing per-statement expected changes MUST be checked atomically.
 * Marker and full canonical/account-link/NULL authority remain separate
 * preMutationAssertions; this planner does not execute a mutation.
 */
// Staged only: a strict audit before-image must match storage class and
// TEXT bytes, not a value coerced by SQLite column affinity or collation.
function stagedXIdSlotBindRowCas(current: typeof slots.$inferSelect): SQL {
  const predicates = Object.entries(getTableColumns(slots)).map(([key, column]) => {
    const value = current[key as keyof typeof slots.$inferSelect];
    if (value === null) return sql`${column} IS NULL`;
    if (key === "id") return sql`typeof(${column}) = 'text' AND ${column} COLLATE BINARY = ${value}`;
    if (column.dataType === "string") {
      return sql`typeof(${column}) = 'text' AND CAST(${column} AS BLOB) = CAST(${value} AS BLOB)`;
    }
    return sql`typeof(${column}) = 'integer' AND ${column} IS ${value}`;
  });
  return sql.join(predicates, sql` AND `);
}

export function planXIdSlotBindSnapshotPage(
  db: ServerCoreDb,
  input: {
    chunks: readonly (readonly (typeof slots.$inferSelect)[])[];
    requestedAuthUserId: string;
    authority: Extract<XIdSlotBindAuthority, { kind: "ready" }>;
    actorUserId: string;
    actorXUserId: string | null;
    now: number;
  },
): XIdSlotBindPagePlan {
  const { authority } = input;
  if (authority?.kind !== "ready" || typeof authority.submittedXUserId !== "string" ||
      !authority.submittedXUserId || typeof authority.bindTargetXUserId !== "string" ||
      !authority.bindTargetXUserId || typeof authority.allowNullSnapshot !== "boolean" ||
      typeof input.requestedAuthUserId !== "string" || !input.requestedAuthUserId ||
      typeof input.actorUserId !== "string" || !input.actorUserId ||
      (input.actorXUserId !== null && typeof input.actorXUserId !== "string") ||
      !Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("Invalid X ID slot-bind snapshot page");
  }
  const capturedChunks = captureXIdSlotBindReceiptRows<readonly (typeof slots.$inferSelect)[]>(
    input.chunks, XID_SLOT_BIND_PAGE_SIZE,
  );
  if (!capturedChunks || capturedChunks === "overflow" || capturedChunks.length === 0) {
    throw new Error("Invalid X ID slot-bind snapshot page");
  }
  // No silent truncation or partial audit if the caller supplies an invalid
  // page. Check the schema-derived conservative bind bound before building.
  const columnCount = Object.keys(getTableColumns(slots)).length;
  // Capture a dense vector of own data-valued entries, just as the row
  // snapshot captures own scalar fields. Array.flat skips holes (and can
  // invoke accessors); a short flattened vector would silently change the
  // chunk boundaries, expected changes and audit count. Never reread caller
  // chunks after admission or invoke their map/flat/iterator methods.
  const rawRows: (typeof slots.$inferSelect)[] = [];
  const chunkSizes: number[] = [];
  for (const chunk of capturedChunks) {
    const capturedRows = captureXIdSlotBindReceiptRows<(typeof slots.$inferSelect)>(chunk, 3);
    if (!capturedRows || capturedRows === "overflow" || capturedRows.length === 0 ||
        capturedRows.length * columnCount + 2 > D1_MAX_BIND_PARAMETERS ||
        rawRows.length + capturedRows.length > XID_SLOT_BIND_PAGE_SIZE) {
      throw new Error("Invalid X ID slot-bind snapshot page");
    }
    for (const row of capturedRows) rawRows.push(row);
    chunkSizes.push(capturedRows.length);
  }
  const rows = snapshotXIdSlotBindRows(rawRows, input.requestedAuthUserId, authority);
  if (!rows) throw new Error("Invalid X ID slot-bind snapshot page");
  let offset = 0;
  const chunks = chunkSizes.map(size => {
    const copied = rows.slice(offset, offset + size);
    offset += size;
    if (copied.some(row => row.event_id !== copied[0]!.event_id)) {
      throw new Error("Invalid X ID slot-bind snapshot page");
    }
    return copied;
  });
  const snapshotsById = new Map(rows.map(row => [row.id, row]));
  return planXIdSlotBindPage(db, {
    chunks,
    bindTargetXUserId: authority.bindTargetXUserId,
    actorUserId: input.actorUserId,
    actorXUserId: input.actorXUserId,
    now: input.now,
    versionedWhere: (_eventId, chunk) => or(...chunk.map(row =>
      stagedXIdSlotBindRowCas(snapshotsById.get(row.id)!),
    ))!,
  });
}

export type XIdSlotBindAtomicPageInput = {
  // Trusted, already-authorized host snapshot AFTER acquiring the exact token.
  request: Parameters<typeof planXIdSlotBindPageMarkerAssertion>[1]["request"];
  expectedToken: XIdSlotBindCasToken;
  actorUserId: string;
  actorXUserId: string | null;
  now: number;
  // All consumed and reserved non-page queries in this invocation, including
  // the host's authorization, attempt marker, and any reserved recovery.
  // This unit conservatively adds its three authority reads and page SELECT.
  callerQueryCountBeforeAuthority: number;
  preloaded?: AtomicAuditMutationInput["preloaded"];
};
type XIdSlotBindAtomicPageDeferred = {
  kind: "deferred";
  reason: "invalid_input" | "budget" | "stale_request" | "authority_overflow" |
    "resolution_overflow" | "read_failed" | "invalid_receipt" | "invalid_plan";
};
type XIdSlotBindAtomicPagePreparation =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "empty" | "no_target" }
  | { kind: "prepared"; mutation: AtomicAuditMutationInput; eventIds: string[]; deferred: number };

const XID_SLOT_BIND_AUTHORITY_READS = 3;
const XID_SLOT_BIND_ATOMIC_PAGE_READS = XID_SLOT_BIND_AUTHORITY_READS + 1;
const XID_SLOT_BIND_MAX_ROWS_PER_CHUNK = 3;
const XID_SLOT_BIND_PAGE_ASSERTIONS = 3;

function preloadedSlotBindCredits(
  preloaded: AtomicAuditMutationInput["preloaded"],
  actorUserId: string,
) {
  const stable = snapshotPreloadedAuditContext(preloaded, [actorUserId]);
  return {
    preloaded: stable,
    preloadedSettings: readCanonicalPreloadedAuditSettings(stable) !== null,
    preloadedActorCount: readCanonicalPreloadedActorJson(stable, actorUserId) !== null ? 1 : 0,
  };
}

function planXIdSlotBindPageAdmission(
  callerQueryCountBeforeAuthority: number,
  actorXValidationQueryCount: 0 | 1,
  credits: { preloadedSettings?: boolean; preloadedActorCount?: number } = {},
) {
  // One full slot chunk, one queue UPSERT and one generation UPDATE, each
  // with a changes assertion. Reserve the chunk's audit before seeing rows.
  return planD1AuditMutationBudget({
    mutationStatementCount: 3, mutationAssertionCount: 3,
    preMutationAssertionCount: XID_SLOT_BIND_PAGE_ASSERTIONS,
    auditEntryCount: XID_SLOT_BIND_MAX_ROWS_PER_CHUNK, distinctActorCount: 1,
    actorXValidationQueryCount,
    preloadedSettings: credits.preloadedSettings ?? false,
    preloadedActorCount: credits.preloadedActorCount ?? 0,
    callerQueryCount: callerQueryCountBeforeAuthority + XID_SLOT_BIND_ATOMIC_PAGE_READS,
  });
}

function planXIdSlotBindCompletionAdmission(
  callerQueryCountBeforeRead: number,
  actorXValidationQueryCount: 0 | 1,
  credits: { preloadedSettings?: boolean; preloadedActorCount?: number } = {},
) {
  return planD1AuditMutationBudget({
    mutationStatementCount: 1, mutationAssertionCount: 1,
    preMutationAssertionCount: 4, auditEntryCount: 1, distinctActorCount: 1,
    actorXValidationQueryCount,
    preloadedSettings: credits.preloadedSettings ?? false,
    preloadedActorCount: credits.preloadedActorCount ?? 0,
    callerQueryCount: callerQueryCountBeforeRead + XID_SLOT_BIND_AUTHORITY_READS + 2,
  });
}

/**
 * Staged, one-page atomic assembly. Derive all assertions, rows and queue
 * targets here from one captured request/token; never accept a caller's
 * ready/planned receipt or caller-supplied mutation statements.
 * The trusted host still owns actor authorization, attempt acquisition,
 * request-wide budget accounting and recovery/completion. No route mounted.
 */
export async function prepareXIdSlotBindAtomicPage(
  db: ServerCoreDb,
  input: XIdSlotBindAtomicPageInput,
): Promise<XIdSlotBindAtomicPagePreparation> {
  const request = { ...input.request };
  const expectedToken = { ...input.expectedToken };
  const { actorUserId, actorXUserId, now, callerQueryCountBeforeAuthority } = input;
  if (typeof request.id !== "string" || !request.id ||
      request.status !== "approved" || request.slot_bind_status !== "pending" ||
      typeof actorUserId !== "string" || !actorUserId.trim() ||
      (actorXUserId !== null && (typeof actorXUserId !== "string" || !actorXUserId.trim())) ||
      !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(callerQueryCountBeforeAuthority) || callerQueryCountBeforeAuthority < 0 ||
      !Number.isSafeInteger(expectedToken.attemptCount) || expectedToken.attemptCount < 1 ||
      typeof expectedToken.updatedAt !== "number" || !Number.isSafeInteger(expectedToken.updatedAt) ||
      expectedToken.updatedAt < 0 || request.slot_bind_attempt_count !== expectedToken.attemptCount ||
      request.slot_bind_updated_at !== expectedToken.updatedAt) {
    return { kind: "deferred", reason: "invalid_input" };
  }
  const actorXValidationQueryCount = actorXUserId === null ? 0 : 1;
  const credits = preloadedSlotBindCredits(input.preloaded, actorUserId);
  const pageAdmission = planXIdSlotBindPageAdmission(
    callerQueryCountBeforeAuthority, actorXValidationQueryCount, credits,
  );
  if (!pageAdmission.withinLimit) return { kind: "deferred", reason: "budget" };

  try {
    const ready = await prepareXIdSlotBindAuthorityWithAssertions(db, request);
    if (ready.kind !== "ready") return ready;
    if (ready.preMutationAssertions.length !== 2) {
      return { kind: "deferred", reason: "invalid_plan" };
    }
    const marker = planXIdSlotBindPageMarkerAssertion(db, {
      request, expectedToken, authority: ready.authority,
    });
    const page = await prepareXIdSlotBindCandidatePage(db, {
      requestedAuthUserId: request.requested_by_auth_user_id,
      authority: ready.authority,
      maxRowsPerChunk: XID_SLOT_BIND_MAX_ROWS_PER_CHUNK,
      actorXValidationQueryCount,
      callerQueryCountBeforePage: callerQueryCountBeforeAuthority + XID_SLOT_BIND_AUTHORITY_READS,
      preMutationAssertionCount: XID_SLOT_BIND_PAGE_ASSERTIONS,
      preloadedSettings: credits.preloadedSettings,
      preloadedActorCount: credits.preloadedActorCount,
    });
    if (page.kind !== "planned") return page;
    const plan = planXIdSlotBindSnapshotPage(db, {
      chunks: page.chunks, requestedAuthUserId: request.requested_by_auth_user_id,
      authority: ready.authority, actorUserId, actorXUserId, now,
    });
    const queue = await buildStaticRebuildQueueBatch(db, plan.rebuildTargets);
    // The current <=30 event page needs exactly one bulk UPSERT and the
    // singleton generation UPDATE. Do not silently accept lost invalidation.
    if (plan.eventIds.length === 0 || queue.acceptedTargetCount !== plan.eventIds.length ||
        queue.statements.length !== 2 || queue.expectedChanges.length !== 2 ||
        queue.expectedChanges[0] !== plan.eventIds.length || queue.expectedChanges[1] !== 1) {
      return { kind: "deferred", reason: "invalid_plan" };
    }
    const mutation: AtomicAuditMutationInput = {
      preMutationAssertions: [marker, ...ready.preMutationAssertions],
      mutationStatements: [...plan.mutationStatements, ...queue.statements],
      expectedMutationChanges: [...plan.expectedMutationChanges, ...queue.expectedChanges],
      audits: plan.audits,
      callerQueryCount: pageAdmission.callerQueryCount,
      ...(credits.preloaded ? { preloaded: credits.preloaded } : {}),
      staticRebuildWakeSource: "admin",
    };
    // Check the actual assembled statement/audit count as well as admission.
    // mutateWithAudit independently enforces the bind and query ceilings.
    if (!planAtomicAuditMutationBudget(mutation).withinLimit) {
      return { kind: "deferred", reason: "budget" };
    }
    return { kind: "prepared", mutation, eventIds: plan.eventIds, deferred: page.deferred };
  } catch {
    return { kind: "deferred", reason: "invalid_plan" };
  }
}

export type XIdSlotBindAtomicPageOutcome =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "empty" | "no_target" }
  | { kind: "committed"; eventIds: string[]; deferred: number }
  | { kind: "outcome_unknown" };

/**
 * Staged one-page executor for an authorized host. All three authority
 * fences, full-row CAS, strict audits and queue invalidations run in the
 * existing atomic batch. A lost acknowledgement is deliberately not
 * retried here: the host must reconcile fresh durable state before replay.
 * Empty/no_target/committed are NOT authorization to complete the marker.
 */
export async function executeXIdSlotBindAtomicPage(
  db: ServerCoreDb,
  input: XIdSlotBindAtomicPageInput & {
    loadWakeHost: QueueWakeHostLoader;
    wakeSentKinds?: AtomicAuditMutationInput["wakeSentKinds"];
  },
): Promise<XIdSlotBindAtomicPageOutcome> {
  const { loadWakeHost, wakeSentKinds } = input;
  if (typeof loadWakeHost !== "function") return { kind: "deferred", reason: "invalid_input" };
  const prepared = await prepareXIdSlotBindAtomicPage(db, input);
  if (prepared.kind !== "prepared") return prepared;
  try {
    await mutateWithAudit(db, { ...prepared.mutation, wakeSentKinds }, loadWakeHost);
  } catch {
    // Conservative even for a failure before D1 dispatch: never infer a
    // rollback from a provider exception or immediately repeat this plan.
    return { kind: "outcome_unknown" };
  }
  return { kind: "committed", eventIds: prepared.eventIds, deferred: prepared.deferred };
}

export type XIdSlotBindGuardedCompletionInput = {
  requestId: string;
  // The exact token earned by this authorized binder. Never refresh it
  // from a later request read after another binder has taken ownership.
  expectedToken: XIdSlotBindCasToken;
  actorUserId: string;
  actorXUserId: string | null;
  now: number;
  // All consumed and reserved queries outside this unit. This unit reserves
  // the fresh full request read, three authority reads and one absence probe.
  callerQueryCountBeforeRead: number;
  preloaded?: AtomicAuditMutationInput["preloaded"];
};

type XIdSlotBindCompletionPreparation =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "remaining" | "no_target" }
  | { kind: "prepared"; mutation: AtomicAuditMutationInput };

/** Copy only the complete current schema projection, not extra provider
 * properties or inherited/accessor fields, for the CAS and audit image.
 */
// Staged attempt/completion only. The full before-image is required for
// audit and CAS; never truncate text or turn an over-budget row into absence.
// Reuse the page wire ceiling, reserving extra overhead for the request keys.
function buildBoundedXIdSlotBindRequestQuery(db: ServerCoreDb, requestId: string) {
  const columns = Object.entries(getTableColumns(xIdentityRequests)).map(([key, column]) =>
    [key, '"' + column.name.replaceAll('"', '""') + '"'] as const);
  const cap = XID_SLOT_BIND_PAGE_WIRE_BYTES;
  const cost = (escaped: boolean) => "1024 + " + columns.map(([, name]) => {
    const text = escaped
      ? `length(CAST(json_quote(${name}) AS BLOB))`
      : `CASE WHEN instr(CAST(${name} AS BLOB), x'00') > 0 THEN ${cap + 1}
          ELSE length(CAST(${name} AS BLOB)) END`;
    return `CASE typeof(${name}) WHEN 'null' THEN 4 WHEN 'text' THEN ${text}
      WHEN 'integer' THEN CASE WHEN ${name} BETWEEN -9007199254740991 AND 9007199254740991 THEN 32 ELSE ${cap + 1} END
      WHEN 'real' THEN CASE WHEN ${name} BETWEEN -9007199254740991 AND 9007199254740991
        AND ${name} = CAST(${name} AS INTEGER) THEN 32 ELSE ${cap + 1} END
      ELSE ${cap + 1} END`;
  }).join(" + ");
  const requestSql = db.select().from(xIdentityRequests)
    .where(eq(xIdentityRequests.id, requestId)).limit(1).getSQL();
  const projection = columns.map(([, name]) =>
    `CASE WHEN size.bytes <= ${cap} THEN request_row.${name} ELSE NULL END AS ${name}`).join(", ");
  const bounded = sql`(
    WITH request_row AS MATERIALIZED (${requestSql}),
      raw_size AS MATERIALIZED (
        SELECT COALESCE(SUM(${sql.raw(cost(false))}), 0) AS bytes FROM request_row
      ),
      size AS MATERIALIZED (
        SELECT CASE WHEN raw_size.bytes > ${sql.raw(String(cap))} THEN ${sql.raw(String(cap + 1))}
          ELSE (SELECT COALESCE(SUM(${sql.raw(cost(true))}), 0) FROM request_row) END AS bytes
        FROM raw_size
      )
    SELECT ${sql.raw(projection)} FROM request_row CROSS JOIN size
  ) AS bounded_slot_bind_request`;
  const fields = Object.fromEntries(columns.map(([key, name]) =>
    [key, sql.raw(`bounded_slot_bind_request.${name}`)])) as {
      [K in keyof typeof xIdentityRequests.$inferSelect]: SQL<(typeof xIdentityRequests.$inferSelect)[K]>;
    };
  return db.select(fields).from(bounded);
}

function snapshotXIdSlotBindCompletionRequest(
  candidate: XIdLinkApprovalRequestRow,
): XIdLinkApprovalRequestRow | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const entries: [string, unknown][] = [];
  for (const [key, column] of Object.entries(getTableColumns(xIdentityRequests))) {
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    if (!descriptor || !("value" in descriptor)) throw new Error("invalid_request_snapshot");
    const value = descriptor.value;
    if (value === null) {
      if (column.notNull) return null;
    } else if (column.dataType === "string") {
      // Lone UTF-16 surrogates can bind as U+FFFD. Embedded NULs
      // may be truncated by a provider; neither is a lossless audit cell.
      if (typeof value !== "string" || /[\u0000\uD800-\uDFFF]/u.test(value)) return null;
    } else if (column.dataType !== "number" || !Number.isSafeInteger(value)) {
      return null;
    }
    entries.push([key, value]);
  }
  const row = Object.fromEntries(entries) as XIdLinkApprovalRequestRow;
  if (typeof row.id !== "string" || !row.id ||
      typeof row.requested_by_auth_user_id !== "string" || !row.requested_by_auth_user_id ||
      typeof row.request_type !== "string" || typeof row.status !== "string" ||
      typeof row.slot_bind_status !== "string" ||
      !Number.isSafeInteger(row.slot_bind_attempt_count) || row.slot_bind_attempt_count < 0 ||
      !Number.isSafeInteger(row.requested_at) || !Number.isSafeInteger(row.updated_at)) {
    return null;
  }
  return row;
}

/** Staged attempt/completion only: compare canonical storage classes and
 * exact TEXT bytes, not affinity-coerced scalar equality. Preserve the
 * indexed primary-key condition and one bind per non-null column.
 */
function stagedXIdSlotBindRequestCas(current: XIdLinkApprovalRequestRow): SQL {
  const predicates = Object.entries(getTableColumns(xIdentityRequests)).map(([key, column]) => {
    const value = current[key as keyof XIdLinkApprovalRequestRow];
    if (value === null) return sql`${column} IS NULL`;
    if (key === "id") return sql`typeof(${column}) = 'text' AND ${column} COLLATE BINARY = ${value}`;
    if (column.dataType === "string") {
      return sql`typeof(${column}) = 'text' AND CAST(${column} AS BLOB) = CAST(${value} AS BLOB)`;
    }
    return sql`typeof(${column}) = 'integer' AND ${column} IS ${value}`;
  });
  return sql.join(predicates, sql` AND `);
}

/**
 * Staged completion for an already authorized host. A previously empty
 * page, lost acknowledgement, or no_target result never completes a marker.
 * Re-read the exact request/token and authority, probe for one eligible
 * slot, then repeat absence and all authority checks inside the same D1
 * batch as the full-request CAS and strict completion audit.
 */
export async function prepareXIdSlotBindGuardedCompletion(
  db: ServerCoreDb,
  input: XIdSlotBindGuardedCompletionInput,
): Promise<XIdSlotBindCompletionPreparation> {
  const { requestId, actorUserId, actorXUserId, now, callerQueryCountBeforeRead } = input;
  const token = { ...input.expectedToken };
  if (typeof requestId !== "string" || !requestId ||
      typeof actorUserId !== "string" || !actorUserId.trim() ||
      (actorXUserId !== null && (typeof actorXUserId !== "string" || !actorXUserId.trim())) ||
      !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(token.attemptCount) || token.attemptCount < 1 ||
      typeof token.updatedAt !== "number" || !Number.isSafeInteger(token.updatedAt) || token.updatedAt < 0 ||
      !Number.isSafeInteger(callerQueryCountBeforeRead) || callerQueryCountBeforeRead < 0) {
    return { kind: "deferred", reason: "invalid_input" };
  }
  const credits = preloadedSlotBindCredits(input.preloaded, actorUserId);
  const completionAdmission = planXIdSlotBindCompletionAdmission(
    callerQueryCountBeforeRead, actorXUserId === null ? 0 : 1, credits,
  );
  if (!completionAdmission.withinLimit) return { kind: "deferred", reason: "budget" };

  let current: XIdLinkApprovalRequestRow | null;
  try {
    const rows = await buildBoundedXIdSlotBindRequestQuery(db, requestId);
    const captured = captureXIdSlotBindReceiptRows<XIdLinkApprovalRequestRow>(rows, 1);
    if (!captured || captured === "overflow") return { kind: "deferred", reason: "invalid_receipt" };
    if (captured.length === 0) return { kind: "deferred", reason: "stale_request" };
    current = snapshotXIdSlotBindCompletionRequest(captured[0]!);
    if (!current || current.id !== requestId) return { kind: "deferred", reason: "invalid_receipt" };
  } catch {
    return { kind: "deferred", reason: "read_failed" };
  }
  if (current.status !== "approved" || current.slot_bind_status !== "pending" ||
      current.slot_bind_attempt_count !== token.attemptCount ||
      current.slot_bind_updated_at !== token.updatedAt) {
    return { kind: "deferred", reason: "stale_request" };
  }

  try {
    const ready = await prepareXIdSlotBindAuthorityWithAssertions(db, current);
    if (ready.kind !== "ready") return ready;
    if (ready.preMutationAssertions.length !== 2) return { kind: "deferred", reason: "invalid_plan" };
    const marker = planXIdSlotBindPageMarkerAssertion(db, {
      request: current, expectedToken: token, authority: ready.authority,
    });
    const condition = xIdSlotBindCandidateCondition({
      requestedAuthUserId: current.requested_by_auth_user_id,
      submittedXUserId: ready.authority.submittedXUserId,
      allowNullSnapshot: ready.authority.allowNullSnapshot,
    });
    // Only existence matters here. Do not transfer an unbounded legacy slot
    // ID merely to prevent completion. Preserve an invalid nonempty row as
    // a NULL sentinel, never as a filtered-out (authoritatively empty) row.
    let candidates: { present: number | null }[];
    try {
      candidates = await db.select({ present: sql<number | null>`
        CASE WHEN typeof(${slots.id}) = 'text'
          AND ${slots.id} COLLATE BINARY <> '' THEN 1 ELSE NULL END
      ` }).from(slots).where(condition).limit(1);
    } catch {
      return { kind: "deferred", reason: "read_failed" };
    }
    const capturedCandidates = captureXIdSlotBindReceiptRows<{ present: number | null }>(candidates, 1);
    if (!capturedCandidates || capturedCandidates === "overflow") return { kind: "deferred", reason: "invalid_receipt" };
    if (capturedCandidates.length !== 0) {
      const candidate = capturedCandidates[0];
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        return { kind: "deferred", reason: "invalid_receipt" };
      }
      const present = Object.getOwnPropertyDescriptor(candidate, "present");
      if (!present || !("value" in present) || present.value !== 1) {
        return { kind: "deferred", reason: "invalid_receipt" };
      }
      return { kind: "remaining" };
    }
    const absence = db.run(assertCondition(sql`
      NOT EXISTS (SELECT 1 FROM ${slots} WHERE ${condition})
    `));
    const update = { slot_bind_status: "complete" as const, slot_bind_updated_at: now };
    const plan = planXIdSlotBindComplete(db, {
      current, expectedSlotBindUpdatedAt: token.updatedAt,
      expectedSlotBindAttemptCount: token.attemptCount, actorUserId, actorXUserId, update,
    });
    const mutation: AtomicAuditMutationInput = {
      ...plan,
      // Exact full before-image CAS, including every nullable request field
      // and the original token. No partial or refreshed marker predicate.
      mutationStatements: [
        db.update(xIdentityRequests).set(update).where(stagedXIdSlotBindRequestCas(current)),
      ],
      preMutationAssertions: [marker, ...ready.preMutationAssertions, absence],
      callerQueryCount: completionAdmission.callerQueryCount,
      ...(credits.preloaded ? { preloaded: credits.preloaded } : {}),
    };
    if (!planAtomicAuditMutationBudget(mutation).withinLimit) return { kind: "deferred", reason: "budget" };
    return { kind: "prepared", mutation };
  } catch {
    return { kind: "deferred", reason: "invalid_plan" };
  }
}

export type XIdSlotBindGuardedCompletionOutcome =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "remaining" | "no_target" | "committed" | "outcome_unknown" };

/** No automatic replay, no queue wake and no host authorization shortcut. */
export async function executeXIdSlotBindGuardedCompletion(
  db: ServerCoreDb,
  input: XIdSlotBindGuardedCompletionInput,
): Promise<XIdSlotBindGuardedCompletionOutcome> {
  const prepared = await prepareXIdSlotBindGuardedCompletion(db, input);
  if (prepared.kind !== "prepared") return prepared;
  try {
    await mutateWithAudit(db, prepared.mutation);
  } catch {
    return { kind: "outcome_unknown" };
  }
  return { kind: "committed" };
}

/** Staged start for an already authorized host. The CURRENT marker helpers
 * above remain unchanged until the owner approves the full host cutover.
 */
export type XIdSlotBindGuardedAttemptInput = {
  requestId: string;
  actorUserId: string;
  actorXUserId: string | null;
  now: number;
  // All other consumed/reserved logical queries in the invocation.
  callerQueryCountBeforeRead: number;
  preloaded?: AtomicAuditMutationInput["preloaded"];
};

type XIdSlotBindGuardedAttemptPreparation =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "already_complete" }
  | { kind: "prepared"; mutation: AtomicAuditMutationInput; token: XIdSlotBindCasToken; request: XIdLinkApprovalRequestRow };

/** Read the full request once, reuse the existing strict audit image, and
 * fence every column when acquiring the attempt. The increment is bounded
 * to an exactly representable JS/SQLite integer. No write during planning.
 */
export async function prepareXIdSlotBindGuardedAttempt(
  db: ServerCoreDb,
  input: XIdSlotBindGuardedAttemptInput,
): Promise<XIdSlotBindGuardedAttemptPreparation> {
  const { requestId, actorUserId, actorXUserId, now, callerQueryCountBeforeRead } = input;
  if (typeof requestId !== "string" || !requestId ||
      typeof actorUserId !== "string" || !actorUserId.trim() ||
      (actorXUserId !== null && (typeof actorXUserId !== "string" || !actorXUserId.trim())) ||
      !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(callerQueryCountBeforeRead) || callerQueryCountBeforeRead < 0) {
    return { kind: "deferred", reason: "invalid_input" };
  }
  const callerQueryCount = callerQueryCountBeforeRead + 1;
  const credits = preloadedSlotBindCredits(input.preloaded, actorUserId);
  if (callerQueryCount > D1_MAX_BATCH_QUERIES || !planD1AuditMutationBudget({
    mutationStatementCount: 1, mutationAssertionCount: 1,
    auditEntryCount: 1, distinctActorCount: 1,
    actorXValidationQueryCount: actorXUserId === null ? 0 : 1,
    preloadedSettings: credits.preloadedSettings,
    preloadedActorCount: credits.preloadedActorCount,
    callerQueryCount,
  }).withinLimit) return { kind: "deferred", reason: "budget" };

  let current: XIdLinkApprovalRequestRow | null;
  try {
    const rows = await buildBoundedXIdSlotBindRequestQuery(db, requestId);
    const captured = captureXIdSlotBindReceiptRows<XIdLinkApprovalRequestRow>(rows, 1);
    if (!captured || captured === "overflow") return { kind: "deferred", reason: "invalid_receipt" };
    if (captured.length === 0) return { kind: "deferred", reason: "stale_request" };
    current = snapshotXIdSlotBindCompletionRequest(captured[0]!);
    if (!current || current.id !== requestId) return { kind: "deferred", reason: "invalid_receipt" };
  } catch {
    return { kind: "deferred", reason: "read_failed" };
  }
  if (current.status !== "approved" ||
      !(SLOT_BIND_AUTHORITY_REQUEST_TYPES as readonly string[]).includes(current.request_type)) {
    return { kind: "deferred", reason: "stale_request" };
  }
  if (current.slot_bind_status === "complete") return { kind: "already_complete" };
  if (current.slot_bind_status !== "pending") {
    return { kind: "deferred", reason: "stale_request" };
  }
  if (current.slot_bind_attempt_count >= Number.MAX_SAFE_INTEGER) {
    return { kind: "deferred", reason: "invalid_receipt" };
  }
  try {
    const token = { attemptCount: current.slot_bind_attempt_count + 1, updatedAt: now };
    const update = { slot_bind_attempt_count: token.attemptCount, slot_bind_updated_at: token.updatedAt };
    const plan = planXIdSlotBindAttempt(db, { current, actorUserId, actorXUserId, now });
    const mutation: AtomicAuditMutationInput = {
      ...plan,
      mutationStatements: [db.update(xIdentityRequests).set(update).where(stagedXIdSlotBindRequestCas(current))],
      callerQueryCount,
      ...(credits.preloaded ? { preloaded: credits.preloaded } : {}),
    };
    if (!planAtomicAuditMutationBudget(mutation).withinLimit) return { kind: "deferred", reason: "budget" };
    return { kind: "prepared", mutation, token, request: { ...current, ...update } };
  } catch {
    return { kind: "deferred", reason: "invalid_plan" };
  }
}

export type XIdSlotBindGuardedAttemptOutcome =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "already_complete" }
  | { kind: "committed"; token: XIdSlotBindCasToken }
  | { kind: "outcome_unknown" };

/** Return an earned token only after an acknowledged audited commit. A
 * failed acknowledgement never authorizes replay, a page, or completion.
 * Actor authorization and durable outcome reconciliation remain host-owned.
 */
export async function executeXIdSlotBindGuardedAttempt(
  db: ServerCoreDb,
  input: XIdSlotBindGuardedAttemptInput,
): Promise<XIdSlotBindGuardedAttemptOutcome> {
  const prepared = await prepareXIdSlotBindGuardedAttempt(db, input);
  if (prepared.kind !== "prepared") return prepared;
  try {
    await mutateWithAudit(db, prepared.mutation);
  } catch {
    return { kind: "outcome_unknown" };
  }
  return { kind: "committed", token: prepared.token };
}

export type XIdSlotBindContinuationOutcome =
  | XIdSlotBindAtomicPageDeferred
  | { kind: "complete" | "remaining" | "no_target" }
  | { kind: "progress"; eventIds: string[]; deferred: number }
  | { kind: "outcome_unknown"; stage: "attempt" | "page" | "completion" };

/**
 * One background continuation invocation for a trusted, freshly authorized
 * host. The approved/pending row is the durable work marker. Acquire a new
 * full-row CAS token on each invocation and execute at most one page, or
 * completion when the page is empty. No request-local token survives here.
 * The caller reserves any work it owns outside this function, including
 * authorization. The write request's S3 budget is separate from this
 * background invocation's shared D1 logical-statement ceiling.
 */
export async function executeXIdSlotBindContinuation(
  db: ServerCoreDb,
  input: XIdSlotBindGuardedAttemptInput & {
    loadWakeHost: QueueWakeHostLoader;
    wakeSentKinds?: AtomicAuditMutationInput["wakeSentKinds"];
  },
): Promise<XIdSlotBindContinuationOutcome> {
  if (typeof input.loadWakeHost !== "function") return { kind: "deferred", reason: "invalid_input" };
  const credits = preloadedSlotBindCredits(input.preloaded, input.actorUserId);
  const scopedInput = credits.preloaded ? { ...input, preloaded: credits.preloaded } : input;
  const attempt = await prepareXIdSlotBindGuardedAttempt(db, scopedInput);
  if (attempt.kind === "already_complete") return { kind: "complete" };
  if (attempt.kind !== "prepared") return attempt;
  const callerQueryCountBeforeAuthority = planAtomicAuditMutationBudget(attempt.mutation).totalQueryCount;
  const actorXValidationQueryCount = input.actorXUserId === null ? 0 : 1;
  const pageAdmission = planXIdSlotBindPageAdmission(callerQueryCountBeforeAuthority, actorXValidationQueryCount, credits);
  // Before taking the token, reserve whichever path a fresh page can take:
  // one slot chunk or an empty probe followed by guarded completion.
  const callerQueryCountBeforeCompletion = pageAdmission.callerQueryCount;
  const completionAdmission = planXIdSlotBindCompletionAdmission(
    callerQueryCountBeforeCompletion, actorXValidationQueryCount, credits,
  );
  if (!pageAdmission.withinLimit || !completionAdmission.withinLimit) {
    return { kind: "deferred", reason: "budget" };
  }
  try {
    await mutateWithAudit(db, attempt.mutation);
  } catch {
    return { kind: "outcome_unknown", stage: "attempt" };
  }
  const outcome = await executeXIdSlotBindAtomicPage(db, {
    ...scopedInput,
    request: attempt.request,
    expectedToken: attempt.token,
    callerQueryCountBeforeAuthority,
  });
  if (outcome.kind === "outcome_unknown") return { kind: "outcome_unknown", stage: "page" };
  if (outcome.kind === "committed") {
    return { kind: "progress", eventIds: outcome.eventIds, deferred: outcome.deferred };
  }
  if (outcome.kind !== "empty") return outcome.kind === "deferred" ? outcome : { kind: outcome.kind };

  // An empty receipt cannot complete the marker. The guarded completion
  // re-reads the marker, authority and absence and then checks them in-batch.
  const completion = await executeXIdSlotBindGuardedCompletion(db, {
    ...scopedInput,
    expectedToken: attempt.token,
    callerQueryCountBeforeRead: callerQueryCountBeforeCompletion,
  });
  if (completion.kind === "outcome_unknown") return { kind: "outcome_unknown", stage: "completion" };
  if (completion.kind === "committed") return { kind: "complete" };
  return completion.kind === "deferred" ? completion : { kind: completion.kind };
}
