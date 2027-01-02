import { eq, sql } from "drizzle-orm";
import type { ServerCoreDb } from "../db.ts";
import { auditLogs, users, xUsers, xUserAccountLinks } from "@flamenode/db/schema";
import { generateId } from "../id.ts";
import type {
  AuditOperation,
  RetentionClass,
  RestoreStatus,
  WriteAuditLogInput,
  ActorSnapshot,
  AuditLogSettings,
} from "./types.ts";
import { RestoreStrategy } from "./types.ts";
import {
  sanitizeForAudit,
  computeChangedKeys,
  buildInversePatch,
  calculatePayloadSize,
  BLOCKED_TABLES,
} from "./snapshot.ts";
import { computeExpiresAt, DEFAULT_AUDIT_LOG_SETTINGS } from "./retention.ts";
import { getAuditLogSettings } from "./settings.ts";
import { evaluateRestoreCapability } from "./capability.ts";

export type ActorSnapshotRow = {
  discord_id: string | null;
  discord_name: string | null;
  active_x_user_id: string | null;
  user_image: string | null;
  x_name: string | null;
  x_icon_url: string | null;
};

/** The audit actor snapshot of one `users` (+ active `x_users`) row; a missing user is the empty snapshot. */
export function actorSnapshotFromRow(
  row: ActorSnapshotRow | null | undefined,
): ActorSnapshot {
  if (!row) {
    return {
      discord_id: null,
      discord_name: null,
      x_user_id: null,
      x_name: null,
      icon_url: null,
    };
  }

  return {
    discord_id: row.discord_id ?? null,
    discord_name: row.discord_name ?? null,
    x_user_id: row.active_x_user_id ?? null,
    x_name: row.x_name ?? null,
    icon_url: row.x_icon_url || row.user_image || null,
  };
}

async function buildActorSnapshot(
  db: ServerCoreDb,
  userId: string,
): Promise<ActorSnapshot> {
  const row = await db
    .select({
      discord_id: users.discord_id,
      discord_name: users.name,
      active_x_user_id: users.active_x_user_id,
      user_image: users.image,
      x_name: xUsers.x_name,
      x_icon_url: xUsers.icon_url,
    })
    .from(users)
    .leftJoin(xUsers, eq(xUsers.id, users.active_x_user_id))
    .where(eq(users.id, userId))
    .get();

  return actorSnapshotFromRow(row);
}

export type PreparedAuditLogEntry = {
  id: string;
  table_name: string;
  target_id: string;
  operation: AuditOperation;
  before_json: string | null;
  after_json: string | null;
  changed_keys_json: string | null;
  inverse_patch_json: string | null;
  actor_user_id: string;
  actor_x_user_id: string | null;
  actor_snapshot_json: string | null;
  reason: string | null;
  context: string | null;
  retention_class: RetentionClass;
  restore_strategy: RestoreStrategy;
  restore_status: RestoreStatus;
  restore_unavailable_reason_code: string | null;
  restore_unavailable_message: string | null;
  payload_size_bytes: number;
  expires_at: number | null;
  created_at: number;
};

const EMPTY_ACTOR_JSON = JSON.stringify({
  discord_id: null,
  discord_name: null,
  x_user_id: null,
  x_name: null,
  icon_url: null,
});

export function actorXPairKey(actorUserId: string, actorXUserId: string): string {
  return JSON.stringify([actorUserId, actorXUserId.trim().toLowerCase()]);
}

/**
 * 全auditのactor/X ID連携をJSON1 1 queryで検証する。
 * entryごとのSELECTを避け、mutateWithAuditのD1 query budgetと実消費を一致させる。
 */
async function loadApprovedActorXPairs(
  db: ServerCoreDb,
  inputs: readonly WriteAuditLogInput[],
): Promise<Set<string>> {
  const pairs = Array.from(
    new Map(
      inputs
        .map((input) => ({
          actor_user_id: input.actor_user_id,
          x_user_id: input.actor_x_user_id?.trim().toLowerCase() || "",
        }))
        .filter((pair) => pair.x_user_id)
        .map((pair) => [actorXPairKey(pair.actor_user_id, pair.x_user_id), pair] as const),
    ).values(),
  );
  if (pairs.length === 0) return new Set();

  const payload = JSON.stringify(pairs);
  const rows = await db
    .select({
      auth_user_id: xUserAccountLinks.auth_user_id,
      x_user_id: xUserAccountLinks.x_user_id,
    })
    .from(xUserAccountLinks)
    .innerJoin(xUsers, eq(xUsers.id, xUserAccountLinks.x_user_id))
    .where(sql`
      ${xUsers.approval_status} = 'approved'
      AND EXISTS (
        SELECT 1
        FROM json_each(${payload}) AS requested_pairs
        WHERE CAST(json_extract(requested_pairs.value, '$.actor_user_id') AS TEXT)
                = ${xUserAccountLinks.auth_user_id}
          AND lower(CAST(json_extract(requested_pairs.value, '$.x_user_id') AS TEXT))
                = lower(${xUserAccountLinks.x_user_id})
      )
    `);

  return new Set(
    rows.map((row) => actorXPairKey(row.auth_user_id, row.x_user_id)),
  );
}

function buildPreparedAuditLogEntry(
  input: WriteAuditLogInput,
  settings: typeof DEFAULT_AUDIT_LOG_SETTINGS,
  actorJson: string,
  actorXUserId: string | null,
): PreparedAuditLogEntry | null {
  if (BLOCKED_TABLES.has(input.table_name)) return null;

  const retentionClass: RetentionClass = input.retention_class ?? "normal";
  const restoreStrategy: RestoreStrategy =
    input.restore_strategy ?? RestoreStrategy.none;
  const sanitizedBefore = sanitizeForAudit(
    input.before ?? null,
    Number.MAX_SAFE_INTEGER,
  );
  const sanitizedAfter = sanitizeForAudit(
    input.after ?? null,
    Number.MAX_SAFE_INTEGER,
  );
  const beforeJson = sanitizedBefore ? JSON.stringify(sanitizedBefore) : null;
  const afterJson = sanitizedAfter ? JSON.stringify(sanitizedAfter) : null;
  const payloadSize = calculatePayloadSize(beforeJson, afterJson);
  const payloadExceeded = payloadSize > settings.max_payload_bytes;

  // 大きなsnapshotは最終的にbefore/afterを保存しない。以前はこの判定後も
  // rows配列などをcomputeChangedKeys/buildInversePatchで再JSON.stringifyしており、
  // 100人×多数chapterの保存でWorker CPUを無駄に消費していた。
  const changedKeys = payloadExceeded
    ? []
    : computeChangedKeys(sanitizedBefore, sanitizedAfter);
  const inversePatch = payloadExceeded
    ? null
    : buildInversePatch(sanitizedBefore, sanitizedAfter);
  const changedKeysJson = changedKeys.length > 0 ? JSON.stringify(changedKeys) : null;
  const inversePatchJson = inversePatch ? JSON.stringify(inversePatch) : null;
  const finalBeforeJson = payloadExceeded ? null : beforeJson;
  const finalAfterJson = payloadExceeded ? null : afterJson;
  const capability = evaluateRestoreCapability({
    tableName: input.table_name,
    strategy: restoreStrategy,
    before: payloadExceeded ? null : sanitizedBefore,
    after: payloadExceeded ? null : sanitizedAfter,
    payloadExceeded,
  });
  const now = Math.floor(Date.now() / 1000);

  return {
    id: generateId("audit"),
    table_name: input.table_name,
    target_id: input.target_id,
    operation: input.operation,
    before_json: finalBeforeJson,
    after_json: finalAfterJson,
    changed_keys_json: changedKeysJson,
    inverse_patch_json: inversePatchJson,
    actor_user_id: input.actor_user_id,
    actor_x_user_id: actorXUserId,
    actor_snapshot_json: actorJson,
    reason: input.reason ?? null,
    context: input.context ?? null,
    retention_class: retentionClass,
    restore_strategy: restoreStrategy,
    restore_status: capability.status,
    restore_unavailable_reason_code: capability.restorable
      ? null
      : capability.reasonCode,
    restore_unavailable_message: capability.restorable
      ? null
      : capability.message,
    payload_size_bytes: payloadSize,
    expires_at: computeExpiresAt(now, retentionClass, settings),
    created_at: now,
  };
}

export type PreloadedAuditActor = {
  readonly id: string;
  readonly role: string;
};

/**
 * Values the caller already read in the same request (a guard's single user / system_settings
 * read), so the preparation skips those reads. `actorSnapshotJsonById` holds exactly the JSON
 * `JSON.stringify(actorSnapshotFromRow(row))` builds. Omitted = the reads below run.
 */
export type PreloadedAuditContext = {
  settings?: AuditLogSettings;
  actorSnapshotJsonById?: Readonly<Record<string, string>>;
  /**
   * Exact `actorXPairKey(actorUserId, actorXUserId)` keys already proven
   * linked in `x_user_account_links` with `x_users.approval_status = 'approved'`.
   * Only proven pairs may be included; any unproven pair falls through to
   * `loadApprovedActorXPairs` (fail-closed).
   */
  approvedActorXPairs?: ReadonlySet<string>;
  /**
   * Verified actor identity already read from D1 in the same request by the
   * caller's write guard. Only a plain own-property object whose `id` matches
   * the requested `userId` and whose `role === "admin"` may skip a redundant
   * pre-flight role read; atomic D1 batch assertions still re-verify `role = 'admin'`.
   */
  actor?: PreloadedAuditActor;
};

/**
 * Reuse only the canonical five-field actor snapshot produced by the write guard.
 * The audit budget must apply this same check before crediting a skipped D1 SELECT.
 * A syntactically valid but incomplete/corrupted JSON string is not audit evidence.
 */
export function isValidPreloadedActorSnapshotJson(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const row = parsed as Record<string, unknown>;
    const keys = ["discord_id", "discord_name", "x_user_id", "x_name", "icon_url"] as const;
    const actualKeys = Object.keys(row);
    return actualKeys.length === keys.length &&
      keys.every((key, index) =>
        actualKeys[index] === key &&
        Object.hasOwn(row, key) &&
        (row[key] === null || typeof row[key] === "string")) &&
      // The guard supplies exactly JSON.stringify(actorSnapshotFromRow(row))
      // in this field order. JSON.parse silently drops duplicate keys; raw
      // bytes with aliases, whitespace or changed order are not guard evidence.
      // Reject and charge an authoritative D1 actor SELECT.
      JSON.stringify(row) === value;
  } catch {
    return false;
  }
}

/**
 * A preload may skip the settings SELECT only when it is the complete
 * five-field settings snapshot the write guard supplies. Partial or malformed
 * placeholders must pay for the authoritative D1 read.
 */
function snapshotPreloadedAuditSettings(value: unknown): AuditLogSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const keys = [
    "normal_retention_days",
    "restorable_retention_days",
    "long_audit_retention_days",
    "max_payload_bytes",
    "compact_after_days",
  ] as const;
  try {
    // Inspect descriptors, not property values: a Proxy may return different
    // data from its get trap after the shape check has already succeeded.
    const prototype = Object.getPrototypeOf(row);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Reflect.ownKeys(row).length !== keys.length) return null;
    const descriptors = Object.getOwnPropertyDescriptors(row);
    if (!keys.every((key) => {
      const field = descriptors[key];
      return Boolean(
        field?.enumerable && Object.hasOwn(field, "value") &&
        typeof field.value === "number" &&
        Number.isSafeInteger(field.value) && field.value >= 0
      );
    })) return null;

    // Use only these validated primitive values downstream. Never read
    // caller-controlled properties (or invoke get traps) after validation.
    return {
      normal_retention_days: descriptors.normal_retention_days.value as number,
      restorable_retention_days: descriptors.restorable_retention_days.value as number,
      long_audit_retention_days: descriptors.long_audit_retention_days.value as number,
      max_payload_bytes: descriptors.max_payload_bytes.value as number,
      compact_after_days: descriptors.compact_after_days.value as number,
    };
  } catch {
    // Invalid or exotic preloads must pay for a real settings SELECT.
    return null;
  }
}

export function isValidPreloadedAuditSettings(value: unknown): value is AuditLogSettings {
  return snapshotPreloadedAuditSettings(value) !== null;
}

/**
 * A settings accessor can throw before the shape validator receives a value.
 * The planner and logger must both charge the authoritative D1 SELECT instead
 * of aborting with a caller-controlled exception.
 */
export function readCanonicalPreloadedAuditSettings(
  preloaded: PreloadedAuditContext | undefined,
): AuditLogSettings | null {
  try {
    return snapshotPreloadedAuditSettings(preloaded?.settings);
  } catch {
    return null;
  }
}

function snapshotPreloadedApprovedActorXPairs(
  preloaded: PreloadedAuditContext | undefined,
): ReadonlySet<string> | undefined {
  try {
    const candidate = preloaded?.approvedActorXPairs;
    if (!(candidate instanceof Set)) return undefined;
    const copy = new Set<string>();
    for (const key of Set.prototype.values.call(candidate)) {
      if (typeof key === "string") copy.add(key);
    }
    return copy;
  } catch {
    return undefined;
  }
}

/**
 * Freeze guard-provided audit preloads once per mutation. Both the D1 budget
 * planner and the actual logger must consume identical validated values,
 * even if the caller supplied mutable objects or dynamic Proxy traps.
 */
export function snapshotPreloadedAuditContext(
  preloaded: PreloadedAuditContext | undefined,
  actorUserIds: readonly string[],
): PreloadedAuditContext | undefined {
  if (!preloaded) return undefined;
  const settings = readCanonicalPreloadedAuditSettings(preloaded) ?? undefined;
  const actorSnapshotJsonById: Record<string, string> = Object.create(null);
  for (const actorId of new Set(actorUserIds)) {
    const actorJson = readCanonicalPreloadedActorJson(preloaded, actorId);
    if (actorJson !== null) actorSnapshotJsonById[actorId] = actorJson;
  }
  const approvedActorXPairs = snapshotPreloadedApprovedActorXPairs(preloaded);
  return {
    settings,
    actorSnapshotJsonById,
    ...(approvedActorXPairs !== undefined ? { approvedActorXPairs } : {}),
  };
}

/**
 * Read a canonical actor preload without allowing a throwing accessor/Proxy
 * to abort D1 budget planning or audit preparation before a real actor read.
 */
export function readCanonicalPreloadedActorJson(
  preloaded: PreloadedAuditContext | undefined,
  actorUserId: string,
): string | null {
  try {
    const map = preloaded?.actorSnapshotJsonById;
    if (!map || typeof map !== "object" || Array.isArray(map)) return null;
    const proto = Object.getPrototypeOf(map);
    if (proto !== Object.prototype && proto !== null) return null;
    if (actorUserId in Object.prototype && !Object.prototype.hasOwnProperty.call(map, actorUserId)) {
      return null;
    }
    const candidate = map[actorUserId];
    return isValidPreloadedActorSnapshotJson(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** Prepare audit entries with bounded queries independent of entry count. */
export async function prepareAuditLogEntries(
  db: ServerCoreDb,
  inputs: readonly WriteAuditLogInput[],
  preloaded?: PreloadedAuditContext,
): Promise<(PreparedAuditLogEntry | null)[]> {
  return prepareEntries(db, inputs, preloaded, "read");
}

/**
 * Single-actor atomic writes may move the independent actor-X read into their
 * transaction. Build the condition from the actual normalized audit entries,
 * never from the caller's preload. The caller must assert it before any DML.
 */
export async function prepareSingleActorAuditBatch(
  db: ServerCoreDb,
  inputs: readonly WriteAuditLogInput[],
  preloaded?: PreloadedAuditContext,
) {
  const entries = await prepareEntries(db, inputs, preloaded, "batch");
  const first = entries[0];
  if (!first || entries.some(entry => !entry || entry.actor_user_id !== first.actor_user_id ||
      entry.actor_x_user_id !== first.actor_x_user_id)) {
    throw new Error("Atomic actor validation requires one consistent audit identity");
  }
  const actorXCondition = first.actor_x_user_id === null ? null : sql`EXISTS (
    SELECT 1 FROM ${xUserAccountLinks} AS l
    JOIN ${xUsers} AS x ON x.id = l.x_user_id
    WHERE l.auth_user_id = ${first.actor_user_id}
      AND lower(l.x_user_id) = ${first.actor_x_user_id}
      AND x.approval_status = 'approved'
  )`;
  return { entries, actorXCondition };
}

async function prepareEntries(
  db: ServerCoreDb,
  inputs: readonly WriteAuditLogInput[],
  preloaded: PreloadedAuditContext | undefined,
  validation: "read" | "batch",
): Promise<(PreparedAuditLogEntry | null)[]> {
  const activeInputs = inputs.filter((input) => !BLOCKED_TABLES.has(input.table_name));
  if (activeInputs.length === 0) return inputs.map(() => null);

  const preloadedSettings = readCanonicalPreloadedAuditSettings(preloaded);
  // The planner credits only descriptor-valid preloads, and runtime uses the
  // same detached primitive snapshot rather than the caller's mutable object.
  let settings: AuditLogSettings = preloadedSettings ?? DEFAULT_AUDIT_LOG_SETTINGS;
  if (!preloadedSettings) {
    try {
      settings = await getAuditLogSettings(db);
    } catch (error) {
      if (inputs.some((input) => input.strict)) throw error;
    }
  }

  const actorJsonById = new Map<string, string>();
  const actorUserIds = [
    ...new Set(activeInputs.map((input) => input.actor_user_id)),
  ];
  for (let offset = 0; offset < actorUserIds.length; offset += 4) {
    await Promise.all(
      actorUserIds.slice(offset, offset + 4).map(async (actorUserId) => {
        const known = readCanonicalPreloadedActorJson(preloaded, actorUserId);
        // Budget and runtime both reuse only canonical actor snapshots.
        // Invalid strings, throwing accessors and non-strings pay for D1.
        if (known !== null) {
          actorJsonById.set(actorUserId, known);
          return;
        }
        try {
          actorJsonById.set(
            actorUserId,
            JSON.stringify(await buildActorSnapshot(db, actorUserId)),
          );
        } catch (error) {
          if (
            inputs.some(
              (input) => input.strict && input.actor_user_id === actorUserId,
            )
          ) {
            throw error;
          }
          actorJsonById.set(actorUserId, EMPTY_ACTOR_JSON);
        }
      }),
    );
  }

  const requiredActorXPairKeys = [
    ...new Set(
      activeInputs
        .map((input) => {
          const normalized = input.actor_x_user_id?.trim().toLowerCase() || "";
          return normalized ? actorXPairKey(input.actor_user_id, normalized) : null;
        })
        .filter((key): key is string => key !== null),
    ),
  ];
  const preloadedApprovedPairs = snapshotPreloadedApprovedActorXPairs(preloaded);
  let approvedActorXPairs = new Set<string>();
  if (validation === "read" && requiredActorXPairKeys.length > 0) {
    if (
      preloadedApprovedPairs &&
      requiredActorXPairKeys.every((key) => preloadedApprovedPairs.has(key))
    ) {
      approvedActorXPairs = new Set(requiredActorXPairKeys);
    } else {
      try {
        approvedActorXPairs = await loadApprovedActorXPairs(db, activeInputs);
      } catch (error) {
        if (
          activeInputs.some(
            (input) => Boolean(input.strict && input.actor_x_user_id?.trim()),
          )
        ) {
          throw error;
        }
      }
    }
  }

  const actorXUserIdByInput = new Map<WriteAuditLogInput, string | null>();
  for (const input of activeInputs) {
    const normalized = input.actor_x_user_id?.trim().toLowerCase() || null;
    if (!normalized || validation === "batch") {
      actorXUserIdByInput.set(input, normalized);
      continue;
    }
    const linked = approvedActorXPairs.has(
      actorXPairKey(input.actor_user_id, normalized),
    );
    if (!linked && input.strict) {
      throw new Error("actor_x_user_id is not linked to actor_user_id");
    }
    actorXUserIdByInput.set(input, linked ? normalized : null);
  }

  return inputs.map((input) =>
    buildPreparedAuditLogEntry(
      input,
      settings,
      actorJsonById.get(input.actor_user_id) ?? EMPTY_ACTOR_JSON,
      actorXUserIdByInput.get(input) ?? null,
    ),
  );
}

export async function prepareAuditLogEntry(
  db: ServerCoreDb,
  input: WriteAuditLogInput,
): Promise<PreparedAuditLogEntry | null> {
  return (await prepareAuditLogEntries(db, [input]))[0] ?? null;
}

export async function writeAuditLog(
  db: ServerCoreDb,
  input: WriteAuditLogInput,
): Promise<string | null> {
  try {
    const entry = await prepareAuditLogEntry(db, input);
    if (!entry) return null;
    await db.insert(auditLogs).values(entry);
    return entry.id;
  } catch (err) {
    if (input.strict) throw err;
    return null;
  }
}
