import { and, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { ServerCoreDb } from "../db.ts";
import { eventStaff } from "@flamenode/db/schema";
import {
  countOwnerRoleLinksForXUser,
  getApprovedLinkedXUserIds,
  hasOwnerRoleLinkForXUser,
} from "../auth/approvedX.ts";
import { assertCondition, mutateWithAudit } from "../audit/mutate.ts";
import type { PreloadedAuditContext } from "../audit/logger.ts";
import type { WriteAuditLogInput } from "../audit/types.ts";
import { generateId } from "../id.ts";
import {
  assertEventWillRetainOwner as assertOwnerRetained,
  assertOwnershipTransferInput,
  assertSelfChangeConfirmation,
  isActorTargetingSelf,
  isEventOwner,
  LAST_OWNER_ERROR,
  validateEventStaffSubject,
  validateEventStaffUniqueness as validateRowsForUniqueness,
  type EventStaffOwnershipRow,
  type EventStaffPreset,
} from "@flamenode/domain/event";

export {
  isActorTargetingSelf,
  LAST_OWNER_ERROR,
  type EventStaffPreset,
} from "@flamenode/domain/event";

export type EventStaffRow = typeof eventStaff.$inferSelect;

const OPERABLE_OWNER_ERROR =
  "イベント代表者には、承認済みX IDとowner roleのaccount linkが必要です。";

/**
 * Keep provider read failures distinct from trusted domain validation errors.
 * Route adapters may expose allowlisted domain messages, so a raw D1 exception
 * must never cross this boundary with attacker/provider-controlled text.
 */
class EventOwnershipPreparationReadError extends Error {
  constructor(cause: unknown) {
    // CURRENT Next.js 15.5.28 unstable_rethrow walks Error.cause for nested
    // redirect/notFound control-flow errors. Keep the outer message fixed so
    // provider text remains non-domain and is never reflected by adapters.
    super("event ownership preparation read failed", { cause });
    this.name = "EventOwnershipPreparationReadError";
  }
}

async function ownershipPreparationRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    throw new EventOwnershipPreparationReadError(cause);
  }
}

/**
 * 操作可能owner Xの正本条件。
 * 引数は bind 用の文字列 ID、または event_staff.x_user_id など列参照。
 * 列の `.name`（"x_user_id" という文字）を渡してはならない。
 */
export function operableOwnerXSql(xUserId: string | typeof eventStaff.x_user_id): SQL {
  return sql`
    EXISTS (
      SELECT 1
      FROM x_users AS owner_xu
      WHERE owner_xu.id = ${xUserId}
        AND owner_xu.approval_status = 'approved'
        AND EXISTS (
          SELECT 1
          FROM x_user_account_links AS owner_link
          WHERE owner_link.x_user_id = owner_xu.id
            AND owner_link.link_role = 'owner'
        )
    )
  `;
}

export function remainingOperableEventOwnerSql(eventId: string, excludedStaffId: string): SQL {
  return sql`
    EXISTS (
      SELECT 1
      FROM event_staff AS remaining_owner
      INNER JOIN x_users AS remaining_xu
        ON remaining_xu.id = remaining_owner.x_user_id
      WHERE remaining_owner.event_id = ${eventId}
        AND remaining_owner.id <> ${excludedStaffId}
        AND remaining_owner.permission_preset = 'owner'
        AND remaining_xu.approval_status = 'approved'
        AND EXISTS (
          SELECT 1
          FROM x_user_account_links AS remaining_link
          WHERE remaining_link.x_user_id = remaining_owner.x_user_id
            AND remaining_link.link_role = 'owner'
        )
    )
  `;
}

async function assertOperableOwnerX(db: ServerCoreDb, xUserId: string): Promise<void> {
  const count = await ownershipPreparationRead(() => countOwnerRoleLinksForXUser(db, xUserId));
  if (count < 1) throw new Error(OPERABLE_OWNER_ERROR);
}

export type EventStaffWriteValues = {
  x_user_id: string;
  display_name: string;
  permission_preset: EventStaffPreset;
  custom_permission_keys_json: string | null;
  is_public: number;
  public_role_label: string | null;
};

export type EventStaffAtomicExtras = {
  mutationStatements: readonly BatchItem<"sqlite">[];
  expectedMutationChanges: readonly (number | null)[];
  audits: readonly WriteAuditLogInput[];
};

const EMPTY_EVENT_STAFF_ATOMIC_EXTRAS: EventStaffAtomicExtras = {
  mutationStatements: [],
  expectedMutationChanges: [],
  audits: [],
};

function normalizeEventStaffAtomicExtras(
  extras: EventStaffAtomicExtras | undefined,
): EventStaffAtomicExtras {
  const normalized = extras ?? EMPTY_EVENT_STAFF_ATOMIC_EXTRAS;
  if (
    normalized.mutationStatements.length !==
    normalized.expectedMutationChanges.length
  ) {
    throw new Error(
      "イベントスタッフ補助mutationと期待変更件数の数が一致しません。",
    );
  }
  return normalized;
}

export type EventStaffBulkAtomicExtras = EventStaffAtomicExtras;

export type EventStaffReplaceAtomicWork = {
  afterRows: EventStaffRow[];
  mutationStatements: BatchItem<"sqlite">[];
  expectedMutationChanges: Array<number | null>;
  audits: WriteAuditLogInput[];
};

export type EventStaffBulkUpsert = {
  id: string;
  existingId: string | null;
  values: EventStaffWriteValues;
};

export type EventStaffReplacement = {
  id: string;
  values: EventStaffWriteValues;
};

function asOwnershipRow(row: EventStaffRow): EventStaffOwnershipRow {
  return {
    id: row.id,
    event_id: row.event_id,
    x_user_id: row.x_user_id,
    permission_preset: row.permission_preset,
  };
}

function snapshot(row: EventStaffRow): Record<string, unknown> {
  return {
    id: row.id,
    event_id: row.event_id,
    x_user_id: row.x_user_id,
    display_name: row.display_name,
    permission_preset: row.permission_preset,
    custom_permission_keys_json: row.custom_permission_keys_json,
    is_public: row.is_public,
    public_role_label: row.public_role_label,
    approved_by_auth_user_id: row.approved_by_auth_user_id,
    approved_at: row.approved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function getEventOwners(
  db: ServerCoreDb,
  eventId: string,
): Promise<EventStaffRow[]> {
  return ownershipPreparationRead(() => db
    .select()
    .from(eventStaff)
    .where(
      and(
        eq(eventStaff.event_id, eventId),
        eq(eventStaff.permission_preset, "owner"),
        operableOwnerXSql(eventStaff.x_user_id),
      )!,
    ));
}

/** 認証ユーザーに紐づく承認済みX名義を正本リンクから解決する。 */
export async function getApprovedXIdsForUser(
  db: ServerCoreDb,
  authUserId: string,
): Promise<string[]> {
  return ownershipPreparationRead(() => getApprovedLinkedXUserIds(db, authUserId));
}

export async function assertEventWillRetainOwner(args: {
  db: ServerCoreDb;
  target: EventStaffRow;
  nextPreset: EventStaffPreset | null;
}): Promise<void> {
  const owners = await getEventOwners(args.db, args.target.event_id);
  assertOwnerRetained({
    owners: owners.map(asOwnershipRow),
    target: asOwnershipRow(args.target),
    nextPreset: args.nextPreset,
  });
}

export async function validateEventStaffUniqueness(args: {
  db: ServerCoreDb;
  eventId: string;
  candidate: Pick<EventStaffRow, "id" | "x_user_id">;
}): Promise<void> {
  validateEventStaffSubject({ xUserId: args.candidate.x_user_id });
  const rows = await ownershipPreparationRead(() => args.db
    .select()
    .from(eventStaff)
    .where(eq(eventStaff.event_id, args.eventId)));
  validateRowsForUniqueness({
    rows: rows.map(asOwnershipRow),
    candidate: {
      id: args.candidate.id,
      event_id: args.eventId,
      x_user_id: args.candidate.x_user_id,
    },
  });
}

/**
 * One-statement coherent actor admission. Actor link_role is intentionally
 * unrestricted (CURRENT semantics); operability separately requires an
 * approved canonical owner identity and an owner-role anchor.
 *
 * CURRENT compares provider-decoded X IDs exactly. The actual local
 * Workerd/D1 probe retains raw NUL and suffix bytes (unlike node:sqlite's
 * prefix decoder). Never turn a distinct legacy identity into owner authority
 * by stripping a NUL suffix. Keep the canonical owner and its anchor on exact
 * TEXT equality; the separate self-confirmation/final self-link fence remains
 * unchanged. Remote-provider and other malformed identity parity stay gated.
 */
function actorMayAssignOwnerSql(args: {
  eventId: string;
  actorUserId: string;
}): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM event_staff AS actor_owner
    INNER JOIN x_users AS actor_xu
      ON actor_xu.id COLLATE BINARY = actor_owner.x_user_id COLLATE BINARY
    WHERE actor_owner.event_id = ${args.eventId}
      AND actor_owner.permission_preset = 'owner'
      AND typeof(actor_owner.x_user_id) = 'text'
      AND instr(actor_owner.x_user_id, char(0)) = 0
      AND typeof(actor_xu.id) = 'text'
      AND instr(actor_xu.id, char(0)) = 0
      AND actor_xu.approval_status = 'approved'
      AND EXISTS (
        SELECT 1
        FROM x_user_account_links AS operable_owner_link
        WHERE operable_owner_link.x_user_id COLLATE BINARY = actor_xu.id COLLATE BINARY
          AND typeof(operable_owner_link.x_user_id) = 'text'
          AND instr(operable_owner_link.x_user_id, char(0)) = 0
          AND typeof(operable_owner_link.link_role) = 'text'
          AND operable_owner_link.link_role = 'owner'
      )
      AND EXISTS (
        SELECT 1
        FROM x_user_account_links AS actor_link
        INNER JOIN x_users AS linked_actor_xu
          ON linked_actor_xu.id COLLATE BINARY = actor_link.x_user_id COLLATE BINARY
        WHERE actor_link.auth_user_id COLLATE BINARY = ${args.actorUserId} COLLATE BINARY
          AND typeof(actor_link.auth_user_id) = 'text'
          AND instr(actor_link.auth_user_id, char(0)) = 0
          AND typeof(actor_link.x_user_id) = 'text'
          AND typeof(linked_actor_xu.id) = 'text'
          AND linked_actor_xu.approval_status = 'approved'
          AND instr(actor_link.x_user_id, char(0)) = 0
          AND CAST(actor_link.x_user_id AS BLOB) = CAST(actor_owner.x_user_id AS BLOB)
      )
  )`;
}

/**
 * Match CURRENT's exact approved-link membership for the transfer source at
 * the atomic mutation boundary. Workerd D1 returns complete NUL-containing
 * TEXT values; never strip a NUL suffix and turn a distinct legacy identity
 * into self authority. Raw non-round-trippable identities fail closed.
 */
export function actorSourceSelfLinkSql(args: {
  actorUserId: string;
  sourceXUserId: string;
}): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM x_user_account_links AS self_link
    INNER JOIN x_users AS self_xu
      ON typeof(self_xu.id) = 'text'
      AND typeof(self_link.x_user_id) = 'text'
      AND CAST(self_xu.id AS BLOB) = CAST(self_link.x_user_id AS BLOB)
    WHERE typeof(self_link.auth_user_id) = 'text'
      AND CAST(self_link.auth_user_id AS BLOB) = CAST(${args.actorUserId} AS BLOB)
      AND CAST(self_link.x_user_id AS BLOB) = CAST(${args.sourceXUserId} AS BLOB)
      AND self_xu.approval_status = 'approved'
  )`;
}

export async function assertActorMayAssignOwner(args: {
  db: ServerCoreDb;
  eventId: string;
  actorUserId: string;
  isSiteAdmin: boolean;
}): Promise<void> {
  if (args.isSiteAdmin) return;
  const rows = await ownershipPreparationRead(() => args.db
    .select({
      eligible: sql<number>`CASE WHEN ${actorMayAssignOwnerSql(args)} THEN 1 ELSE 0 END`,
    })
    .from(eventStaff)
    .where(eq(eventStaff.event_id, args.eventId))
    .limit(1));
  if (rows[0]?.eligible !== 1) {
    throw new Error("代表権限を付与できるのはイベント代表者または管理者だけです。");
  }
}

export async function assertSelfChangeRequirements(args: {
  db: ServerCoreDb;
  actorUserId: string;
  target: EventStaffRow;
  removesMembership: boolean;
  nextPreset: EventStaffPreset | null;
  confirmText: string | null | undefined;
  reason: string | null | undefined;
}): Promise<void> {
  const linkedXIds = await getApprovedXIdsForUser(args.db, args.actorUserId);
  const selfTarget = isActorTargetingSelf({
    target: asOwnershipRow(args.target),
    linkedXIds,
  });
  const losesMemberPermission =
    isEventOwner(asOwnershipRow(args.target)) && args.nextPreset !== "owner";
  assertSelfChangeConfirmation({
    eventId: args.target.event_id,
    isSelfTarget: selfTarget,
    removesMembership: args.removesMembership,
    losesMemberPermission,
    confirmText: args.confirmText,
    reason: args.reason,
  });
}

export async function createEventStaffWithProtection(args: {
  db: ServerCoreDb;
  id: string;
  eventId: string;
  values: EventStaffWriteValues;
  actorUserId: string;
  reason: string | null;
  context?: string | null;
  now: number;
  atomicExtras?: EventStaffAtomicExtras;
}): Promise<EventStaffRow> {
  await validateEventStaffUniqueness({
    db: args.db,
    eventId: args.eventId,
    candidate: { id: args.id, x_user_id: args.values.x_user_id },
  });
  if (args.values.permission_preset === "owner") {
    await assertOperableOwnerX(args.db, args.values.x_user_id);
  }

  const row: EventStaffRow = {
    id: args.id,
    event_id: args.eventId,
    x_user_id: args.values.x_user_id,
    display_name: args.values.display_name,
    permission_preset: args.values.permission_preset,
    custom_permission_keys_json: args.values.custom_permission_keys_json,
    is_public: args.values.is_public,
    public_role_label: args.values.public_role_label,
    approved_by_auth_user_id: args.actorUserId,
    approved_at: args.now,
    created_at: args.now,
    updated_at: args.now,
  };
  const extras = normalizeEventStaffAtomicExtras(args.atomicExtras);
  const insertOwnerCondition =
    row.permission_preset === "owner"
      ? operableOwnerXSql(row.x_user_id)
      : sql`1 = 1`;

  await mutateWithAudit(args.db, {
    mutationStatements: [
      ...extras.mutationStatements,
      args.db.run(sql`
        INSERT INTO event_staff (
          id, event_id, x_user_id, display_name, permission_preset,
          custom_permission_keys_json, is_public, public_role_label,
          approved_by_auth_user_id, approved_at, created_at, updated_at
        )
        SELECT
          ${row.id}, ${row.event_id}, ${row.x_user_id}, ${row.display_name},
          ${row.permission_preset}, ${row.custom_permission_keys_json},
          ${row.is_public}, ${row.public_role_label},
          ${row.approved_by_auth_user_id}, ${row.approved_at},
          ${row.created_at}, ${row.updated_at}
        WHERE (${insertOwnerCondition})
      `),
    ],
    expectedMutationChanges: [...extras.expectedMutationChanges, 1],
    audits: [
      ...extras.audits,
      {
        table_name: "event_staff",
        target_id: row.id,
        operation: "CREATE",
        before: null,
        after: snapshot(row),
        actor_user_id: args.actorUserId,
        reason: args.reason,
        context: args.context ?? null,
        retention_class: "long_audit",
        restore_strategy: "delete_created",
        strict: true,
      },
    ],
  });
  return row;
}

export async function updateEventStaffWithProtection(args: {
  db: ServerCoreDb;
  existing: EventStaffRow;
  values: EventStaffWriteValues;
  actorUserId: string;
  reason: string | null;
  confirmText: string | null | undefined;
  context?: string | null;
  now: number;
  atomicExtras?: EventStaffAtomicExtras;
}): Promise<EventStaffRow> {
  await validateEventStaffUniqueness({
    db: args.db,
    eventId: args.existing.event_id,
    candidate: { id: args.existing.id, x_user_id: args.values.x_user_id },
  });
  await assertEventWillRetainOwner({
    db: args.db,
    target: args.existing,
    nextPreset: args.values.permission_preset,
  });
  await assertSelfChangeRequirements({
    db: args.db,
    actorUserId: args.actorUserId,
    target: args.existing,
    removesMembership: false,
    nextPreset: args.values.permission_preset,
    confirmText: args.confirmText,
    reason: args.reason,
  });

  const after: EventStaffRow = {
    ...args.existing,
    ...args.values,
    updated_at: args.now,
  };
  const extras = normalizeEventStaffAtomicExtras(args.atomicExtras);
  if (args.values.permission_preset === "owner") {
    await assertOperableOwnerX(args.db, args.values.x_user_id);
  }
  const demotesOwner =
    args.existing.permission_preset === "owner" &&
    args.values.permission_preset !== "owner";
  const ownerCondition = demotesOwner
    ? remainingOperableEventOwnerSql(args.existing.event_id, args.existing.id)
    : sql`1 = 1`;
  const targetOwnerCondition =
    after.permission_preset === "owner"
      ? operableOwnerXSql(after.x_user_id)
      : sql`1 = 1`;

  await mutateWithAudit(args.db, {
    mutationStatements: [
      ...extras.mutationStatements,
      args.db.run(sql`
        UPDATE event_staff
        SET x_user_id = ${after.x_user_id},
            display_name = ${after.display_name},
            permission_preset = ${after.permission_preset},
            custom_permission_keys_json = ${after.custom_permission_keys_json},
            is_public = ${after.is_public},
            public_role_label = ${after.public_role_label},
            updated_at = ${after.updated_at}
        WHERE id = ${args.existing.id}
          AND event_id = ${args.existing.event_id}
          AND updated_at = ${args.existing.updated_at}
          AND (${ownerCondition})
          AND (${targetOwnerCondition})
      `),
    ],
    expectedMutationChanges: [...extras.expectedMutationChanges, 1],
    audits: [
      ...extras.audits,
      {
        table_name: "event_staff",
        target_id: after.id,
        operation: "UPDATE",
        before: snapshot(args.existing),
        after: snapshot(after),
        actor_user_id: args.actorUserId,
        reason: args.reason,
        context: args.context ?? null,
        retention_class: "long_audit",
        restore_strategy: "update_before",
        strict: true,
      },
    ],
  });
  return after;
}

export async function deleteEventStaffWithProtection(args: {
  db: ServerCoreDb;
  existing: EventStaffRow;
  actorUserId: string;
  reason: string | null;
  confirmText: string | null | undefined;
  context?: string | null;
}): Promise<void> {
  await assertEventWillRetainOwner({
    db: args.db,
    target: args.existing,
    nextPreset: null,
  });
  await assertSelfChangeRequirements({
    db: args.db,
    actorUserId: args.actorUserId,
    target: args.existing,
    removesMembership: true,
    nextPreset: null,
    confirmText: args.confirmText,
    reason: args.reason,
  });
  const ownerCondition = args.existing.permission_preset === "owner"
    ? remainingOperableEventOwnerSql(args.existing.event_id, args.existing.id)
    : sql`1 = 1`;

  await mutateWithAudit(args.db, {
    mutationStatements: [args.db.run(sql`
      DELETE FROM event_staff
      WHERE id = ${args.existing.id}
        AND event_id = ${args.existing.event_id}
        AND updated_at = ${args.existing.updated_at}
        AND (${ownerCondition})
    `)],
    expectedMutationChanges: 1,
    audits: [{
      table_name: "event_staff",
      target_id: args.existing.id,
      operation: "DELETE",
      before: snapshot(args.existing),
      after: null,
      actor_user_id: args.actorUserId,
      reason: args.reason,
      context: args.context ?? null,
      retention_class: "long_audit",
      restore_strategy: "recreate_deleted",
      strict: true,
    }],
  });
}

export async function bulkUpsertEventStaffWithProtection(args: {
  db: ServerCoreDb;
  eventId: string;
  actorUserId: string;
  reason: string;
  context?: string | null;
  now: number;
  upserts: readonly EventStaffBulkUpsert[];
  atomicExtras?: EventStaffBulkAtomicExtras;
}): Promise<EventStaffRow[]> {
  if (args.upserts.length === 0) {
    throw new Error("一括スタッフ更新に対象行がありません。");
  }
  const extras = normalizeEventStaffAtomicExtras(args.atomicExtras);
  const existingRows = await ownershipPreparationRead(() => args.db
    .select()
    .from(eventStaff)
    .where(eq(eventStaff.event_id, args.eventId)));
  const existingById = new Map(existingRows.map((row) => [row.id, row]));
  const prospectiveById = new Map(existingRows.map((row) => [row.id, row]));
  const mutatedIds = new Set<string>();
  const afterRows: Array<{ before: EventStaffRow | null; after: EventStaffRow }> = [];

  for (const upsert of args.upserts) {
    if (!upsert.id || mutatedIds.has(upsert.id)) {
      throw new Error("一括スタッフ更新に重複した行があります。");
    }
    mutatedIds.add(upsert.id);
    validateEventStaffSubject({ xUserId: upsert.values.x_user_id });
    const existing = upsert.existingId
      ? existingById.get(upsert.existingId) ?? null
      : null;
    if (upsert.existingId && !existing) {
      throw new Error("更新対象のスタッフが見つからないため、一括更新を中止しました。");
    }
    if (!existing && existingById.has(upsert.id)) {
      throw new Error("新規スタッフ ID が既存行と衝突しています。");
    }
    if (
      existing?.permission_preset === "owner" ||
      upsert.values.permission_preset === "owner"
    ) {
      throw new Error(
        "代表者の追加・変更は一括更新では行えません。専用の代表者移譲操作を使用してください。",
      );
    }
    const after: EventStaffRow = existing
      ? { ...existing, ...upsert.values, updated_at: args.now }
      : {
          id: upsert.id,
          event_id: args.eventId,
          ...upsert.values,
          approved_by_auth_user_id: args.actorUserId,
          approved_at: args.now,
          created_at: args.now,
          updated_at: args.now,
        };
    prospectiveById.set(after.id, after);
    afterRows.push({ before: existing, after });
  }

  const xSubjects = new Map<string, string>();
  let ownerCount = 0;
  for (const row of prospectiveById.values()) {
    if (row.permission_preset === "owner") ownerCount += 1;
    const duplicate = xSubjects.get(row.x_user_id);
    if (duplicate && duplicate !== row.id) {
      throw new Error("同じイベントに同一 X ID のスタッフを重複登録できません。");
    }
    xSubjects.set(row.x_user_id, row.id);
  }
  if (ownerCount < 1) throw new Error(LAST_OWNER_ERROR);

  const linkedXIds = await getApprovedXIdsForUser(args.db, args.actorUserId);
  for (const { after } of afterRows) {
    if (isActorTargetingSelf({ target: asOwnershipRow(after), linkedXIds })) {
      throw new Error(
        "自分自身のスタッフ権限は一括更新できません。個別の確認付き操作を使用してください。",
      );
    }
  }

  const mutationStatements: BatchItem<"sqlite">[] = [
    ...extras.mutationStatements,
    ...afterRows.map(({ before, after }) =>
      before
        ? args.db.run(sql`
            UPDATE event_staff
            SET x_user_id = ${after.x_user_id},
                display_name = ${after.display_name},
                permission_preset = ${after.permission_preset},
                custom_permission_keys_json = ${after.custom_permission_keys_json},
                is_public = ${after.is_public},
                public_role_label = ${after.public_role_label},
                updated_at = ${after.updated_at}
            WHERE id = ${before.id}
              AND event_id = ${args.eventId}
              AND updated_at = ${before.updated_at}
              AND permission_preset <> 'owner'
          `)
        : args.db.run(sql`
            INSERT INTO event_staff (
              id, event_id, x_user_id, display_name, permission_preset,
              custom_permission_keys_json, is_public, public_role_label,
              approved_by_auth_user_id, approved_at, created_at, updated_at
            ) VALUES (
              ${after.id}, ${after.event_id}, ${after.x_user_id},
              ${after.display_name}, ${after.permission_preset},
              ${after.custom_permission_keys_json}, ${after.is_public},
              ${after.public_role_label}, ${after.approved_by_auth_user_id},
              ${after.approved_at}, ${after.created_at}, ${after.updated_at}
            )
          `),
    ),
  ];
  const expectedMutationChanges = [
    ...extras.expectedMutationChanges,
    ...afterRows.map(() => 1),
  ];
  const audits: WriteAuditLogInput[] = [
    ...extras.audits,
    ...afterRows.map<WriteAuditLogInput>(({ before, after }) => ({
      table_name: "event_staff",
      target_id: after.id,
      operation: before ? "UPDATE" : "CREATE",
      before: before ? snapshot(before) : null,
      after: snapshot(after),
      actor_user_id: args.actorUserId,
      reason: args.reason,
      context: args.context ?? null,
      retention_class: "long_audit",
      restore_strategy: before ? "update_before" : "delete_created",
      strict: true,
    })),
  ];

  await mutateWithAudit(args.db, {
    mutationStatements,
    expectedMutationChanges,
    audits,
  });
  return afterRows.map(({ after }) => after);
}

function eventStaffVersionGuard(args: {
  eventId: string;
  rows: readonly EventStaffRow[];
}) {
  const rowPredicates = args.rows.map(
    (row) => sql`
      EXISTS (
        SELECT 1 FROM event_staff
        WHERE id = ${row.id}
          AND event_id = ${args.eventId}
          AND updated_at = ${row.updated_at}
      )
    `,
  );
  const exactSet = args.rows.length === 0
    ? sql`NOT EXISTS (SELECT 1 FROM event_staff WHERE event_id = ${args.eventId})`
    : sql`
        (SELECT COUNT(*) FROM event_staff WHERE event_id = ${args.eventId}) = ${args.rows.length}
        AND ${sql.join(rowPredicates, sql` AND `)}
      `;
  return sql`
    SELECT CASE
      WHEN (${exactSet}) THEN 1
      ELSE json_extract('not-valid-json', '$')
    END
  `;
}

export async function buildReplaceEventStaffWithProtection(args: {
  db: ServerCoreDb;
  eventId: string;
  actorUserId: string;
  reason: string;
  context?: string | null;
  now: number;
  replacements: readonly EventStaffReplacement[];
  confirmText?: string | null;
  atomicExtras?: EventStaffBulkAtomicExtras;
}): Promise<EventStaffReplaceAtomicWork> {
  if (!args.reason.trim()) {
    throw new Error("スタッフ一括置換には理由が必要です。");
  }
  if (args.replacements.length === 0) throw new Error(LAST_OWNER_ERROR);
  const extras = normalizeEventStaffAtomicExtras(args.atomicExtras);
  const beforeRows = await ownershipPreparationRead(() => args.db
    .select()
    .from(eventStaff)
    .where(eq(eventStaff.event_id, args.eventId)));
  const ids = new Set<string>();
  const xSubjects = new Set<string>();
  let ownerCount = 0;
  const afterRows: EventStaffRow[] = [];

  for (const replacement of args.replacements) {
    if (!replacement.id || ids.has(replacement.id)) {
      throw new Error("一括スタッフ置換に重複または空のスタッフ ID があります。");
    }
    ids.add(replacement.id);
    validateEventStaffSubject({ xUserId: replacement.values.x_user_id });
    if (xSubjects.has(replacement.values.x_user_id)) {
      throw new Error("同一イベントに同一 X ID のスタッフを重複登録できません。");
    }
    xSubjects.add(replacement.values.x_user_id);
    if (replacement.values.permission_preset === "owner") ownerCount += 1;
    afterRows.push({
      id: replacement.id,
      event_id: args.eventId,
      ...replacement.values,
      approved_by_auth_user_id: args.actorUserId,
      approved_at: args.now,
      created_at: args.now,
      updated_at: args.now,
    });
  }
  if (ownerCount < 1) throw new Error(LAST_OWNER_ERROR);

  const linkedXIds = await getApprovedXIdsForUser(args.db, args.actorUserId);
  for (const before of beforeRows) {
    if (!isActorTargetingSelf({ target: asOwnershipRow(before), linkedXIds })) continue;
    const next = afterRows.find((after) => after.x_user_id === before.x_user_id);
    assertSelfChangeConfirmation({
      eventId: args.eventId,
      isSelfTarget: true,
      removesMembership: !next,
      losesMemberPermission:
        before.permission_preset === "owner" && next?.permission_preset !== "owner",
      confirmText: args.confirmText,
      reason: args.reason,
    });
  }

  const mutationStatements: BatchItem<"sqlite">[] = [
    ...extras.mutationStatements,
    args.db.run(eventStaffVersionGuard({ eventId: args.eventId, rows: beforeRows })),
    args.db.run(sql`DELETE FROM event_staff WHERE event_id = ${args.eventId}`),
    ...afterRows.map((after) =>
      args.db.run(sql`
        INSERT INTO event_staff (
          id, event_id, x_user_id, display_name, permission_preset,
          custom_permission_keys_json, is_public, public_role_label,
          approved_by_auth_user_id, approved_at, created_at, updated_at
        ) VALUES (
          ${after.id}, ${after.event_id}, ${after.x_user_id},
          ${after.display_name}, ${after.permission_preset},
          ${after.custom_permission_keys_json}, ${after.is_public},
          ${after.public_role_label}, ${after.approved_by_auth_user_id},
          ${after.approved_at}, ${after.created_at}, ${after.updated_at}
        )
      `),
    ),
  ];
  const expectedMutationChanges: Array<number | null> = [
    ...extras.expectedMutationChanges,
    null,
    beforeRows.length,
    ...afterRows.map(() => 1),
  ];
  const audits: WriteAuditLogInput[] = [
    ...extras.audits,
    ...beforeRows.map<WriteAuditLogInput>((before) => ({
      table_name: "event_staff",
      target_id: before.id,
      operation: "DELETE",
      before: snapshot(before),
      after: null,
      actor_user_id: args.actorUserId,
      reason: args.reason,
      context: args.context ?? null,
      retention_class: "long_audit",
      restore_strategy: "recreate_deleted",
      strict: true,
    })),
    ...afterRows.map<WriteAuditLogInput>((after) => ({
      table_name: "event_staff",
      target_id: after.id,
      operation: "CREATE",
      before: null,
      after: snapshot(after),
      actor_user_id: args.actorUserId,
      reason: args.reason,
      context: args.context ?? null,
      retention_class: "long_audit",
      restore_strategy: "delete_created",
      strict: true,
    })),
  ];

  return { afterRows, mutationStatements, expectedMutationChanges, audits };
}

// SEC-933 transfer-only candidate: compare the audited before-image in the
// same atomic batch, before either row is modified. Raw TEXT byte equality
// prevents a decoded or collation-equal value from standing in for a different
// stored snapshot. Non-round-trippable legacy values fail closed.
function transferSnapshotMatches(row: EventStaffRow): SQL {
  const textMatch = (column: SQLWrapper, value: unknown): SQL =>
    value === null ? sql`${column} IS NULL` :
      typeof value === "string"
        ? sql`typeof(${column}) = 'text' AND CAST(${column} AS BLOB) = CAST(${value} AS BLOB)`
        : sql`0 = 1`;
  const integerMatch = (column: SQLWrapper, value: unknown): SQL =>
    value === null ? sql`${column} IS NULL` :
      typeof value === "number" && Number.isSafeInteger(value)
        ? sql`typeof(${column}) = 'integer' AND ${column} IS ${value}`
        : sql`0 = 1`;
  return sql`(${sql.join([
    textMatch(eventStaff.id, row.id),
    textMatch(eventStaff.event_id, row.event_id),
    textMatch(eventStaff.x_user_id, row.x_user_id),
    textMatch(eventStaff.display_name, row.display_name),
    textMatch(eventStaff.permission_preset, row.permission_preset),
    textMatch(eventStaff.custom_permission_keys_json, row.custom_permission_keys_json),
    integerMatch(eventStaff.is_public, row.is_public),
    textMatch(eventStaff.public_role_label, row.public_role_label),
    textMatch(eventStaff.approved_by_auth_user_id, row.approved_by_auth_user_id),
    integerMatch(eventStaff.approved_at, row.approved_at),
    integerMatch(eventStaff.created_at, row.created_at),
    integerMatch(eventStaff.updated_at, row.updated_at),
  ], sql` AND `)})`;
}

export type OwnershipTransferPreparation = {
  eventId: string;
  fromStaffId: string;
  toStaffId: string;
  actorUserId: string;
  isSiteAdmin: boolean;
  actorEligible: boolean;
  from: EventStaffRow | null;
  to: EventStaffRow | null;
};

type OwnershipTransferPreparationQueryRow = {
  kind: "source" | "target" | "flags";
  x_user_id: string | null;
  event_id: string | null;
  id: string | null;
  display_name: string | null;
  permission_preset: string | null;
  custom_permission_keys_json: string | null;
  is_public: number | null;
  public_role_label: string | null;
  approved_by_auth_user_id: string | null;
  approved_at: number | null;
  created_at: number | null;
  updated_at: number | null;
  actor_eligible: number | null;
};

/**
 * One request-local preflight statement returns actor eligibility and the
 * exact source/target before-images. The decoded self-link lookup deliberately
 * follows transfer-input validation; target operability follows self-confirmation.
 * The final audited batch still rechecks every mutable authorization and snapshot.
 */
export async function prepareOwnershipTransfer(args: {
  db: ServerCoreDb;
  eventId: string;
  fromStaffId: string;
  toStaffId: string;
  actorUserId: string;
  isSiteAdmin: boolean;
}): Promise<OwnershipTransferPreparation> {
  const actorEligibilitySql = args.isSiteAdmin
    ? sql.raw("1 = 1")
    : actorMayAssignOwnerSql(args);
  const rows = await ownershipPreparationRead(async () => {
    const result = await args.db.all(sql`
      WITH
        source_row AS (
          SELECT * FROM "event_staff"
          WHERE "event_id" = ${args.eventId}
            AND "id" = ${args.fromStaffId}
          LIMIT 1
        ),
        target_row AS (
          SELECT * FROM "event_staff"
          WHERE "event_id" = ${args.eventId}
            AND "id" = ${args.toStaffId}
          LIMIT 1
        ),
        transfer_flags AS (
          SELECT
            CASE WHEN ${actorEligibilitySql}
              THEN 1 ELSE 0 END AS actor_eligible
        )
      SELECT
        'source' AS kind, "x_user_id", "event_id", "id", "display_name",
        "permission_preset", "custom_permission_keys_json", "is_public",
        "public_role_label", "approved_by_auth_user_id", "approved_at",
        "created_at", "updated_at", NULL AS "actor_eligible"
      FROM source_row
      UNION ALL
      SELECT
        'target' AS kind, "x_user_id", "event_id", "id", "display_name",
        "permission_preset", "custom_permission_keys_json", "is_public",
        "public_role_label", "approved_by_auth_user_id", "approved_at",
        "created_at", "updated_at", NULL AS "actor_eligible"
      FROM target_row
      UNION ALL
      SELECT
        'flags' AS kind, NULL AS "x_user_id", NULL AS "event_id", NULL AS "id",
        NULL AS "display_name", NULL AS "permission_preset",
        NULL AS "custom_permission_keys_json", NULL AS "is_public",
        NULL AS "public_role_label", NULL AS "approved_by_auth_user_id",
        NULL AS "approved_at", NULL AS "created_at", NULL AS "updated_at",
        actor_eligible
      FROM transfer_flags
    `);
    return result as unknown as OwnershipTransferPreparationQueryRow[];
  });

  const toStaffRow = (row: OwnershipTransferPreparationQueryRow): EventStaffRow => ({
    id: row.id as EventStaffRow["id"],
    event_id: row.event_id as EventStaffRow["event_id"],
    x_user_id: row.x_user_id as EventStaffRow["x_user_id"],
    display_name: row.display_name as EventStaffRow["display_name"],
    permission_preset: row.permission_preset as EventStaffRow["permission_preset"],
    custom_permission_keys_json: row.custom_permission_keys_json as EventStaffRow["custom_permission_keys_json"],
    is_public: row.is_public as EventStaffRow["is_public"],
    public_role_label: row.public_role_label as EventStaffRow["public_role_label"],
    approved_by_auth_user_id: row.approved_by_auth_user_id as EventStaffRow["approved_by_auth_user_id"],
    approved_at: row.approved_at as EventStaffRow["approved_at"],
    created_at: row.created_at as EventStaffRow["created_at"],
    updated_at: row.updated_at as EventStaffRow["updated_at"],
  });
  const flags = rows.find((row) => row.kind === "flags");
  if (!flags) throw new Error("ownership_transfer_preparation_missing_flags");
  const source = rows.find((row) => row.kind === "source");
  const target = rows.find((row) => row.kind === "target");
  return {
    eventId: args.eventId,
    fromStaffId: args.fromStaffId,
    toStaffId: args.toStaffId,
    actorUserId: args.actorUserId,
    isSiteAdmin: args.isSiteAdmin,
    actorEligible: flags.actor_eligible === 1,
    from: source ? toStaffRow(source) : null,
    to: target ? toStaffRow(target) : null,
  };
}
export async function transferEventOwnership(args: {
  db: ServerCoreDb;
  eventId: string;
  fromStaffId: string;
  toStaffId: string;
  actorUserId: string;
  isSiteAdmin: boolean;
  reason: string;
  confirmText: string;
  selfConfirmText?: string | null;
  /** Same-request audit receipts; omitted/invalid values retain strict D1 fallback. */
  preloaded?: PreloadedAuditContext;
  /** Same-request result of prepareOwnershipTransfer; never reuse across requests. */
  preparation?: OwnershipTransferPreparation;
  context?: string | null;
  now?: number;
}): Promise<{ transferRunId: string }> {
  let from: EventStaffRow | null;
  let to: EventStaffRow | null;
  if (args.preparation) {
    const prepared = args.preparation;
    if (
      prepared.eventId !== args.eventId ||
      prepared.fromStaffId !== args.fromStaffId ||
      prepared.toStaffId !== args.toStaffId ||
      prepared.actorUserId !== args.actorUserId ||
      prepared.isSiteAdmin !== args.isSiteAdmin
    ) {
      throw new Error("ownership_transfer_preparation_mismatch");
    }
    if (!prepared.actorEligible) {
      throw new Error("代表権限を付与できるのはイベント代表者または管理者だけです。");
    }
    from = prepared.from;
    to = prepared.to;
  } else {
    // Direct core callers retain the strict legacy actor-admission and staff
    // reads. The subsequent self-link and target checks stay after validation.
    await assertActorMayAssignOwner({
      db: args.db, eventId: args.eventId, actorUserId: args.actorUserId,
      isSiteAdmin: args.isSiteAdmin,
    });
    const rows = await ownershipPreparationRead(() => args.db
      .select()
      .from(eventStaff)
      .where(
        and(
          eq(eventStaff.event_id, args.eventId),
          inArray(eventStaff.id, [args.fromStaffId, args.toStaffId]),
        )!,
      ));
    from = rows.find((row) => row.id === args.fromStaffId) ?? null;
    to = rows.find((row) => row.id === args.toStaffId) ?? null;
  }

  // Preserve CURRENT's observable precedence: validate transfer input before
  // resolving decoded self membership, then validate self confirmation before
  // checking target owner operability.
  assertOwnershipTransferInput({
    eventId: args.eventId,
    from: from ? asOwnershipRow(from) : null,
    to: to ? asOwnershipRow(to) : null,
    confirmText: args.confirmText,
    reason: args.reason,
  });

  const linkedXIds = await getApprovedXIdsForUser(args.db, args.actorUserId);
  const actorIsFrom = from
    ? isActorTargetingSelf({ target: asOwnershipRow(from), linkedXIds })
    : false;
  assertSelfChangeConfirmation({
    eventId: args.eventId,
    isSelfTarget: actorIsFrom,
    removesMembership: false,
    losesMemberPermission: actorIsFrom,
    confirmText: actorIsFrom ? args.selfConfirmText : args.confirmText,
    reason: args.reason,
  });

  const now = args.now ?? Math.floor(Date.now() / 1000);
  const transferRunId = generateId("ownership-transfer");
  const afterFrom: EventStaffRow = {
    ...from!,
    permission_preset: "manager",
    custom_permission_keys_json: null,
    updated_at: now,
  };
  const afterTo: EventStaffRow = {
    ...to!,
    permission_preset: "owner",
    custom_permission_keys_json: null,
    updated_at: now,
  };

  // This read follows transfer-input and self-confirmation validation.
  // The final atomic batch independently rechecks target operability.
  const targetOperable = await ownershipPreparationRead(() =>
    hasOwnerRoleLinkForXUser(args.db, afterTo.x_user_id));
  if (!targetOperable) throw new Error(OPERABLE_OWNER_ERROR);
  const context = args.context ?? `ownership-transfer:${transferRunId}`;
  const actorEligibility = args.isSiteAdmin
    ? sql`1 = 1`
    : actorMayAssignOwnerSql(args);

  // The bounded target check already ran after self-confirmation; the
  // final atomic batch independently rechecks target operability.

  try {
    await mutateWithAudit(args.db, {
      preloaded: args.preloaded,
      preMutationAssertions: [args.db.run(assertCondition(sql`
        (SELECT COUNT(*) FROM event_staff
          WHERE event_id = ${args.eventId}
            AND id IN (${args.fromStaffId}, ${args.toStaffId})
            AND (${transferSnapshotMatches(from!)} OR ${transferSnapshotMatches(to!)})) = 2
        -- Match the exact provider-decoded approved-link decision made above.
        -- Workerd preserves embedded NUL bytes; a prefix match would turn a
        -- distinct legacy identity into self authority or deny a valid transfer.
        AND ${actorSourceSelfLinkSql({
          actorUserId: args.actorUserId,
          sourceXUserId: from!.x_user_id,
        })} = ${actorIsFrom ? 1 : 0}
        -- Recheck current actor eligibility in the same atomic batch.
        AND ${actorEligibility}
      `))],
      mutationStatements: [args.db.run(sql`
        UPDATE event_staff
        SET permission_preset = CASE
              WHEN id = ${args.toStaffId} THEN 'owner'
              WHEN id = ${args.fromStaffId} THEN 'manager'
              ELSE permission_preset
            END,
            custom_permission_keys_json = CASE
              WHEN id IN (${args.toStaffId}, ${args.fromStaffId}) THEN NULL
              ELSE custom_permission_keys_json
            END,
            updated_at = ${now}
        WHERE event_id = ${args.eventId}
          AND id IN (${args.fromStaffId}, ${args.toStaffId})
          AND (SELECT permission_preset FROM event_staff WHERE id = ${args.fromStaffId} AND event_id = ${args.eventId}) = 'owner'
          AND (SELECT updated_at FROM event_staff WHERE id = ${args.fromStaffId} AND event_id = ${args.eventId}) = ${from!.updated_at}
          AND (SELECT updated_at FROM event_staff WHERE id = ${args.toStaffId} AND event_id = ${args.eventId}) = ${to!.updated_at}
          AND (SELECT COUNT(*) FROM event_staff WHERE event_id = ${args.eventId} AND id IN (${args.fromStaffId}, ${args.toStaffId})) = 2
          AND ${operableOwnerXSql(afterTo.x_user_id)}
      `)],
      expectedMutationChanges: 2,
      audits: [
        {
          table_name: "event_staff",
          target_id: afterFrom.id,
          operation: "UPDATE",
          before: snapshot(from!),
          after: snapshot(afterFrom),
          actor_user_id: args.actorUserId,
          reason: args.reason,
          context,
          retention_class: "long_audit",
          restore_strategy: "update_before",
          strict: true,
        },
        {
          table_name: "event_staff",
          target_id: afterTo.id,
          operation: "UPDATE",
          before: snapshot(to!),
          after: snapshot(afterTo),
          actor_user_id: args.actorUserId,
          reason: args.reason,
          context,
          retention_class: "long_audit",
          restore_strategy: "update_before",
          strict: true,
        },
      ],
    });
  } catch (cause) {
    // Mutation failures are not trusted domain-input validation errors.
    // Preserve the cause for diagnostics and CURRENT unstable_rethrow.
    throw new Error("event ownership transfer mutation failed", { cause });
  }

  return { transferRunId };
}
