/**
 * Admin Audit Restore Precheck, Snapshot Integrity, and Foreign-Key Readiness Guard
 * (SA-011, D-17-9)
 *
 * Pure zero-dependency TypeScript (ES2022 / NodeNext / Cloudflare Workers free-tier safe).
 * No node:* imports, no runtime eval/RegExp backtracking, bounded allocations.
 */

export const DEFAULT_RESTORABLE_ACTIONS: readonly string[] = Object.freeze([
  'UPDATE',
  'DELETE',
  'SOFT_DELETE',
  'ARCHIVE',
  'UNARCHIVE',
  'BULK_UPDATE',
  'ROLE_CHANGE',
  'CONFIG_UPDATE',
]);

export const DEFAULT_SUPPORTED_SCHEMA_VERSIONS: readonly number[] = Object.freeze([1, 2]);

export const DEFAULT_RETENTION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const DEFAULT_MAX_PATCH_KEYS = 200;
export const DEFAULT_MAX_SNAPSHOT_BYTES = 65_536; // 64 KiB
export const MAX_TRAVERSAL_DEPTH = 16;

export const DEFAULT_IGNORED_DRIFT_FIELDS: readonly string[] = Object.freeze([
  'updatedAt',
  'updated_at',
  'version',
  'etag',
  'lastModifiedAt',
]);

export const DEFAULT_PROTECTED_FIELDS: readonly string[] = Object.freeze([
  'id',
  'createdAt',
  'created_at',
  'tenantId',
  'tenant_id',
]);

export type AuditSnapshot = Record<string, unknown>;

export interface ForeignKeyRef {
  field: string;
  targetType: string;
  targetId: string;
  required?: boolean;
}

export interface ForeignKeyStatus {
  exists: boolean;
  active?: boolean;
  deleted?: boolean;
  reason?: string;
}

export type ForeignKeyLookupMap = Readonly<Record<string, ForeignKeyStatus>>;

export interface AuditLogEntry {
  id: string;
  entityType: string;
  entityId: string;
  action: string;
  actorId?: string | null;
  createdAtMs: number;
  schemaVersion: number;
  beforeSnapshot: AuditSnapshot | null | undefined;
  afterSnapshot?: AuditSnapshot | null;
  restoredByAuditId?: string | null;
  restoredAtMs?: number | null;
  parentRefs?: readonly ForeignKeyRef[];
  metadata?: Record<string, unknown>;
}

export type PrecheckFailureCode =
  | 'INVALID_ENTRY'
  | 'INVALID_NOW_MS'
  | 'INVALID_TIMESTAMP'
  | 'ACTION_NOT_RESTORABLE'
  | 'MISSING_BEFORE_SNAPSHOT'
  | 'CORRUPT_BEFORE_SNAPSHOT'
  | 'CORRUPT_AFTER_SNAPSHOT'
  | 'CORRUPT_LIVE_ROW'
  | 'SNAPSHOT_TOO_LARGE'
  | 'INCOMPATIBLE_SCHEMA_VERSION'
  | 'RETENTION_EXPIRED'
  | 'ALREADY_RESTORED'
  | 'CONCURRENCY_DRIFT'
  | 'MISSING_AFTER_SNAPSHOT'
  | 'MISSING_PARENT_FK'
  | 'INACTIVE_PARENT_FK'
  | 'PATCH_LIMIT_EXCEEDED'
  | 'NO_CHANGES_NEEDED';

export interface PrecheckIssue {
  code: PrecheckFailureCode;
  message: string;
  field?: string;
  details?: Record<string, unknown>;
}

export interface DriftFieldDiff {
  field: string;
  expectedValue: unknown;
  actualValue: unknown;
}

export interface DriftReport {
  hasDrift: boolean;
  requiresForceOverwrite: boolean;
  forceOverwriteApplied: boolean;
  diffs: readonly DriftFieldDiff[];
  checkedFields: number;
  comparedAgainst: 'afterSnapshot' | 'skipped_no_live_row' | 'skipped_missing_after_snapshot';
}

export interface ForeignKeyCheckResult {
  field: string;
  targetType: string;
  targetId: string;
  required: boolean;
  ready: boolean;
  status: 'ok' | 'missing' | 'inactive' | 'deleted' | 'optional_missing';
  reason?: string;
}

export interface RestorePatch {
  operation: 'recreate' | 'update' | 'noop';
  fields: Record<string, unknown>;
  changedKeys: readonly string[];
  omittedProtectedKeys: readonly string[];
  keyCount: number;
  truncated: boolean;
}

export interface CompensatingAuditMetadata {
  id: string | null;
  action: 'AUDIT_RESTORE';
  entityType: string;
  entityId: string;
  sourceAuditId: string;
  sourceAction: string;
  sourceSchemaVersion: number;
  actorId: string | null;
  reason: string | null;
  recordedAtMs: number;
  forceOverwrite: boolean;
  driftDetected: boolean;
  driftFields: readonly string[];
  operation: 'recreate' | 'update' | 'noop';
  patchedKeys: readonly string[];
  beforeSnapshotHash: string;
  liveSnapshotHash: string | null;
}

export interface RestorePrecheckOptions {
  nowMs: number;
  liveRow: AuditSnapshot | null | undefined;
  forceOverwrite?: boolean;
  restorableActions?: readonly string[];
  supportedSchemaVersions?: readonly number[];
  retentionTtlMs?: number;
  maxPatchKeys?: number;
  maxSnapshotBytes?: number;
  ignoredDriftFields?: readonly string[];
  protectedFields?: readonly string[];
  foreignKeys?: readonly ForeignKeyRef[];
  fkStatuses?: ForeignKeyLookupMap;
  restoreActorId?: string | null;
  restoreReason?: string | null;
  compensatingAuditId?: string | null;
  requireAfterSnapshotForLiveRow?: boolean;
}

export interface RestorePrecheckResult {
  ok: boolean;
  eligible: boolean;
  requiresForceOverwrite: boolean;
  issues: readonly PrecheckIssue[];
  warnings: readonly PrecheckIssue[];
  drift: DriftReport;
  foreignKeys: readonly ForeignKeyCheckResult[];
  patch: RestorePatch | null;
  compensatingAudit: CompensatingAuditMetadata | null;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function normalizeAction(action: string): string {
  return action.trim().toUpperCase();
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function buildForeignKeyKey(targetType: string, targetId: string): string {
  return `${targetType}:${targetId}`;
}

/**
 * Deterministic, cycle-safe, bounded-depth canonical JSON serializer.
 * Returns null if value contains unsupported/corrupt structures (cycles, functions,
 * symbols, bigints, non-finite numbers, or depth > MAX_TRAVERSAL_DEPTH).
 */
export function canonicalJsonStringify(value: unknown): string | null {
  const seen = new WeakSet<object>();

  const serialize = (val: unknown, depth: number): string | null => {
    if (depth > MAX_TRAVERSAL_DEPTH) {
      return null;
    }
    if (val === null) {
      return 'null';
    }
    const t = typeof val;
    if (t === 'boolean') {
      return val ? 'true' : 'false';
    }
    if (t === 'number') {
      if (!Number.isFinite(val as number)) {
        return null;
      }
      return JSON.stringify(val);
    }
    if (t === 'string') {
      return JSON.stringify(val);
    }
    if (t === 'undefined') {
      return 'null';
    }
    if (t === 'function' || t === 'symbol' || t === 'bigint') {
      return null;
    }
    if (Array.isArray(val)) {
      if (seen.has(val)) {
        return null;
      }
      seen.add(val);
      const parts: string[] = [];
      for (let i = 0; i < val.length; i += 1) {
        const serialized = serialize(val[i], depth + 1);
        if (serialized === null) {
          seen.delete(val);
          return null;
        }
        parts.push(serialized);
      }
      seen.delete(val);
      return `[${parts.join(',')}]`;
    }
    if (isPlainObject(val)) {
      if (seen.has(val)) {
        return null;
      }
      seen.add(val);
      const keys = Object.keys(val).sort();
      const parts: string[] = [];
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const propVal = val[key];
        if (typeof propVal === 'undefined') {
          continue;
        }
        const serialized = serialize(propVal, depth + 1);
        if (serialized === null) {
          seen.delete(val);
          return null;
        }
        parts.push(`${JSON.stringify(key)}:${serialized}`);
      }
      seen.delete(val);
      return `{${parts.join(',')}}`;
    }
    return null;
  };

  return serialize(value, 0);
}

/**
 * Pure UTF-8 byte length calculation (no Buffer or TextEncoder dependency).
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function estimateSnapshotBytes(snapshot: unknown): number | null {
  const canonical = canonicalJsonStringify(snapshot);
  if (canonical === null) {
    return null;
  }
  return utf8ByteLength(canonical);
}

/**
 * Deterministic 32-bit FNV-1a hex fingerprint of a snapshot's canonical JSON.
 * Suitable for lightweight audit correlation without crypto dependencies.
 */
export function computeSnapshotFingerprint(snapshot: AuditSnapshot | null | undefined): string {
  const canonical = snapshot == null ? 'null' : canonicalJsonStringify(snapshot);
  if (canonical === null) {
    return 'invalid';
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function deepEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (depth > MAX_TRAVERSAL_DEPTH) {
    return false;
  }
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i], depth + 1)) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
    const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (let i = 0; i < keysA.length; i += 1) {
      const k = keysA[i];
      if (!Object.prototype.hasOwnProperty.call(b, k)) {
        return false;
      }
      if (!deepEqual(a[k], b[k], depth + 1)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function checkRestorableEligibility(
  entry: AuditLogEntry,
  options: Pick<
    RestorePrecheckOptions,
    'nowMs' | 'restorableActions' | 'supportedSchemaVersions' | 'retentionTtlMs' | 'maxSnapshotBytes'
  >,
): readonly PrecheckIssue[] {
  const issues: PrecheckIssue[] = [];

  if (!isPlainObject(entry)) {
    return [
      {
        code: 'INVALID_ENTRY',
        message: 'Audit log entry must be a plain object.',
      },
    ];
  }

  if (
    !isNonEmptyString(entry.id) ||
    !isNonEmptyString(entry.entityType) ||
    !isNonEmptyString(entry.entityId) ||
    !isNonEmptyString(entry.action)
  ) {
    issues.push({
      code: 'INVALID_ENTRY',
      message: 'Audit log entry must contain non-empty id, entityType, entityId, and action.',
    });
    return issues;
  }

  if (typeof options.nowMs !== 'number' || !Number.isFinite(options.nowMs)) {
    issues.push({
      code: 'INVALID_NOW_MS',
      message: 'Reference timestamp nowMs must be a finite number.',
      details: { nowMs: options.nowMs },
    });
  }

  if (typeof entry.createdAtMs !== 'number' || !Number.isFinite(entry.createdAtMs)) {
    issues.push({
      code: 'INVALID_TIMESTAMP',
      message: 'Audit entry createdAtMs must be a finite number.',
      field: 'createdAtMs',
      details: { createdAtMs: entry.createdAtMs },
    });
  }

  // Already-restored idempotency check
  if (isNonEmptyString(entry.restoredByAuditId) || (typeof entry.restoredAtMs === 'number' && Number.isFinite(entry.restoredAtMs))) {
    issues.push({
      code: 'ALREADY_RESTORED',
      message: 'Audit log entry has already been restored.',
      details: {
        restoredByAuditId: entry.restoredByAuditId ?? null,
        restoredAtMs: entry.restoredAtMs ?? null,
      },
    });
  }

  // Action allowlist check
  const allowedActions = (options.restorableActions ?? DEFAULT_RESTORABLE_ACTIONS).map(normalizeAction);
  const normalizedAction = normalizeAction(entry.action);
  if (!allowedActions.includes(normalizedAction)) {
    issues.push({
      code: 'ACTION_NOT_RESTORABLE',
      message: `Action "${normalizedAction}" is not in the restorable allowlist.`,
      field: 'action',
      details: { action: normalizedAction, allowedActions },
    });
  }

  // Schema version compatibility check
  const supportedVersions = options.supportedSchemaVersions ?? DEFAULT_SUPPORTED_SCHEMA_VERSIONS;
  if (
    typeof entry.schemaVersion !== 'number' ||
    !Number.isInteger(entry.schemaVersion) ||
    !supportedVersions.includes(entry.schemaVersion)
  ) {
    issues.push({
      code: 'INCOMPATIBLE_SCHEMA_VERSION',
      message: `Schema version ${String(entry.schemaVersion)} is not supported.`,
      field: 'schemaVersion',
      details: { schemaVersion: entry.schemaVersion, supportedVersions },
    });
  }

  // Retention window TTL check
  const ttlMs = options.retentionTtlMs ?? DEFAULT_RETENTION_TTL_MS;
  if (
    typeof options.nowMs === 'number' &&
    Number.isFinite(options.nowMs) &&
    typeof entry.createdAtMs === 'number' &&
    Number.isFinite(entry.createdAtMs)
  ) {
    if (entry.createdAtMs > options.nowMs) {
      issues.push({
        code: 'INVALID_TIMESTAMP',
        message: 'Audit entry createdAtMs is in the future relative to nowMs.',
        field: 'createdAtMs',
        details: { createdAtMs: entry.createdAtMs, nowMs: options.nowMs },
      });
    } else if (ttlMs >= 0 && options.nowMs - entry.createdAtMs > ttlMs) {
      issues.push({
        code: 'RETENTION_EXPIRED',
        message: 'Audit entry exceeds the restore retention window TTL.',
        field: 'createdAtMs',
        details: {
          ageMs: options.nowMs - entry.createdAtMs,
          retentionTtlMs: ttlMs,
        },
      });
    }
  }

  // Before-snapshot existence & integrity check
  const maxBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  if (entry.beforeSnapshot === null || entry.beforeSnapshot === undefined) {
    issues.push({
      code: 'MISSING_BEFORE_SNAPSHOT',
      message: 'Audit entry is missing beforeSnapshot and cannot be restored.',
      field: 'beforeSnapshot',
    });
  } else if (!isPlainObject(entry.beforeSnapshot)) {
    issues.push({
      code: 'CORRUPT_BEFORE_SNAPSHOT',
      message: 'beforeSnapshot must be a plain JSON-serializable object.',
      field: 'beforeSnapshot',
    });
  } else if (Object.keys(entry.beforeSnapshot).length === 0) {
    issues.push({
      code: 'MISSING_BEFORE_SNAPSHOT',
      message: 'beforeSnapshot is empty and cannot be restored.',
      field: 'beforeSnapshot',
    });
  } else {
    const byteSize = estimateSnapshotBytes(entry.beforeSnapshot);
    if (byteSize === null) {
      issues.push({
        code: 'CORRUPT_BEFORE_SNAPSHOT',
        message: 'beforeSnapshot contains non-serializable values, cycles, or excessive depth.',
        field: 'beforeSnapshot',
      });
    } else if (byteSize > maxBytes) {
      issues.push({
        code: 'SNAPSHOT_TOO_LARGE',
        message: `beforeSnapshot exceeds maximum allowed size (${byteSize} > ${maxBytes} bytes).`,
        field: 'beforeSnapshot',
        details: { byteSize, maxSnapshotBytes: maxBytes },
      });
    }
  }

  // Validate afterSnapshot if provided
  if (entry.afterSnapshot !== null && entry.afterSnapshot !== undefined) {
    if (!isPlainObject(entry.afterSnapshot)) {
      issues.push({
        code: 'CORRUPT_AFTER_SNAPSHOT',
        message: 'afterSnapshot must be a plain JSON-serializable object when present.',
        field: 'afterSnapshot',
      });
    } else {
      const afterBytes = estimateSnapshotBytes(entry.afterSnapshot);
      if (afterBytes === null) {
        issues.push({
          code: 'CORRUPT_AFTER_SNAPSHOT',
          message: 'afterSnapshot contains non-serializable values, cycles, or excessive depth.',
          field: 'afterSnapshot',
        });
      } else if (afterBytes > maxBytes) {
        issues.push({
          code: 'SNAPSHOT_TOO_LARGE',
          message: `afterSnapshot exceeds maximum allowed size (${afterBytes} > ${maxBytes} bytes).`,
          field: 'afterSnapshot',
          details: { byteSize: afterBytes, maxSnapshotBytes: maxBytes },
        });
      }
    }
  }

  return issues;
}

export function detectConcurrencyDrift(
  afterSnapshot: AuditSnapshot | null | undefined,
  liveRow: AuditSnapshot | null | undefined,
  options: {
    ignoredDriftFields?: readonly string[];
    forceOverwrite?: boolean;
    requireAfterSnapshotForLiveRow?: boolean;
  } = {},
): { drift: DriftReport; issues: readonly PrecheckIssue[]; warnings: readonly PrecheckIssue[] } {
  const issues: PrecheckIssue[] = [];
  const warnings: PrecheckIssue[] = [];
  const forceOverwrite = options.forceOverwrite === true;
  const requireAfter = options.requireAfterSnapshotForLiveRow !== false;

  if (liveRow === null || liveRow === undefined) {
    return {
      drift: {
        hasDrift: false,
        requiresForceOverwrite: false,
        forceOverwriteApplied: false,
        diffs: [],
        checkedFields: 0,
        comparedAgainst: 'skipped_no_live_row',
      },
      issues,
      warnings,
    };
  }

  if (!isPlainObject(liveRow) || estimateSnapshotBytes(liveRow) === null) {
    issues.push({
      code: 'CORRUPT_LIVE_ROW',
      message: 'liveRow must be a plain JSON-serializable object when present.',
      field: 'liveRow',
    });
    return {
      drift: {
        hasDrift: false,
        requiresForceOverwrite: false,
        forceOverwriteApplied: false,
        diffs: [],
        checkedFields: 0,
        comparedAgainst: 'skipped_no_live_row',
      },
      issues,
      warnings,
    };
  }

  if (afterSnapshot === null || afterSnapshot === undefined) {
    if (requireAfter && !forceOverwrite) {
      issues.push({
        code: 'MISSING_AFTER_SNAPSHOT',
        message: 'afterSnapshot is required to verify optimistic concurrency against an existing live row unless forceOverwrite is true.',
        field: 'afterSnapshot',
      });
    } else if (requireAfter && forceOverwrite) {
      warnings.push({
        code: 'MISSING_AFTER_SNAPSHOT',
        message: 'Proceeding without afterSnapshot because forceOverwrite is enabled.',
        field: 'afterSnapshot',
      });
    }
    return {
      drift: {
        hasDrift: false,
        requiresForceOverwrite: requireAfter,
        forceOverwriteApplied: requireAfter && forceOverwrite,
        diffs: [],
        checkedFields: 0,
        comparedAgainst: 'skipped_missing_after_snapshot',
      },
      issues,
      warnings,
    };
  }

  if (!isPlainObject(afterSnapshot)) {
    return {
      drift: {
        hasDrift: false,
        requiresForceOverwrite: false,
        forceOverwriteApplied: false,
        diffs: [],
        checkedFields: 0,
        comparedAgainst: 'skipped_missing_after_snapshot',
      },
      issues,
      warnings,
    };
  }

  const ignoredSet = new Set(options.ignoredDriftFields ?? DEFAULT_IGNORED_DRIFT_FIELDS);
  const allKeys = Array.from(
    new Set([...Object.keys(afterSnapshot), ...Object.keys(liveRow)]),
  ).sort();

  const diffs: DriftFieldDiff[] = [];
  let checkedFields = 0;

  for (let i = 0; i < allKeys.length; i += 1) {
    const key = allKeys[i];
    if (ignoredSet.has(key)) {
      continue;
    }
    checkedFields += 1;
    const expectedValue = afterSnapshot[key];
    const actualValue = liveRow[key];
    if (!deepEqual(expectedValue, actualValue)) {
      diffs.push({
        field: key,
        expectedValue,
        actualValue,
      });
    }
  }

  const hasDrift = diffs.length > 0;
  if (hasDrift) {
    const diffFields = diffs.map((d) => d.field);
    if (!forceOverwrite) {
      issues.push({
        code: 'CONCURRENCY_DRIFT',
        message: `Live row has drifted from audit afterSnapshot on field(s): ${diffFields.join(', ')}. Set forceOverwrite=true to proceed.`,
        details: { driftFields: diffFields, diffCount: diffs.length },
      });
    } else {
      warnings.push({
        code: 'CONCURRENCY_DRIFT',
        message: `Overwriting drifted field(s) because forceOverwrite=true: ${diffFields.join(', ')}.`,
        details: { driftFields: diffFields, diffCount: diffs.length },
      });
    }
  }

  return {
    drift: {
      hasDrift,
      requiresForceOverwrite: hasDrift,
      forceOverwriteApplied: hasDrift && forceOverwrite,
      diffs,
      checkedFields,
      comparedAgainst: 'afterSnapshot',
    },
    issues,
    warnings,
  };
}

export function checkForeignKeyReadiness(
  refs: readonly ForeignKeyRef[],
  fkStatuses: ForeignKeyLookupMap | undefined,
): {
  results: readonly ForeignKeyCheckResult[];
  issues: readonly PrecheckIssue[];
  warnings: readonly PrecheckIssue[];
} {
  const results: ForeignKeyCheckResult[] = [];
  const issues: PrecheckIssue[] = [];
  const warnings: PrecheckIssue[] = [];
  const statuses = fkStatuses ?? {};

  for (let i = 0; i < refs.length; i += 1) {
    const ref = refs[i];
    const required = ref.required !== false;
    const key = buildForeignKeyKey(ref.targetType, ref.targetId);
    const status = Object.prototype.hasOwnProperty.call(statuses, key) ? statuses[key] : undefined;

    if (!status || !status.exists) {
      if (required) {
        results.push({
          field: ref.field,
          targetType: ref.targetType,
          targetId: ref.targetId,
          required: true,
          ready: false,
          status: 'missing',
          reason: status?.reason ?? 'Referenced parent record does not exist.',
        });
        issues.push({
          code: 'MISSING_PARENT_FK',
          message: `Required parent ${ref.targetType} (${ref.targetId}) for field "${ref.field}" does not exist.`,
          field: ref.field,
          details: { targetType: ref.targetType, targetId: ref.targetId },
        });
      } else {
        results.push({
          field: ref.field,
          targetType: ref.targetType,
          targetId: ref.targetId,
          required: false,
          ready: true,
          status: 'optional_missing',
          reason: status?.reason ?? 'Optional parent record is missing.',
        });
        warnings.push({
          code: 'MISSING_PARENT_FK',
          message: `Optional parent ${ref.targetType} (${ref.targetId}) for field "${ref.field}" is missing.`,
          field: ref.field,
          details: { targetType: ref.targetType, targetId: ref.targetId },
        });
      }
      continue;
    }

    if (status.deleted === true) {
      results.push({
        field: ref.field,
        targetType: ref.targetType,
        targetId: ref.targetId,
        required,
        ready: !required,
        status: 'deleted',
        reason: status.reason ?? 'Referenced parent record is deleted.',
      });
      const issue: PrecheckIssue = {
        code: 'MISSING_PARENT_FK',
        message: `Parent ${ref.targetType} (${ref.targetId}) for field "${ref.field}" is deleted.`,
        field: ref.field,
        details: { targetType: ref.targetType, targetId: ref.targetId, deleted: true },
      };
      if (required) {
        issues.push(issue);
      } else {
        warnings.push(issue);
      }
      continue;
    }

    if (status.active === false) {
      results.push({
        field: ref.field,
        targetType: ref.targetType,
        targetId: ref.targetId,
        required,
        ready: !required,
        status: 'inactive',
        reason: status.reason ?? 'Referenced parent record is inactive.',
      });
      const issue: PrecheckIssue = {
        code: 'INACTIVE_PARENT_FK',
        message: `Parent ${ref.targetType} (${ref.targetId}) for field "${ref.field}" is inactive.`,
        field: ref.field,
        details: { targetType: ref.targetType, targetId: ref.targetId, active: false },
      };
      if (required) {
        issues.push(issue);
      } else {
        warnings.push(issue);
      }
      continue;
    }

    results.push({
      field: ref.field,
      targetType: ref.targetType,
      targetId: ref.targetId,
      required,
      ready: true,
      status: 'ok',
    });
  }

  return { results, issues, warnings };
}

export function computeRestorePatch(
  beforeSnapshot: AuditSnapshot,
  liveRow: AuditSnapshot | null | undefined,
  options: {
    maxPatchKeys?: number;
    protectedFields?: readonly string[];
  } = {},
): { patch: RestorePatch; issues: readonly PrecheckIssue[] } {
  const issues: PrecheckIssue[] = [];
  const maxPatchKeys = options.maxPatchKeys ?? DEFAULT_MAX_PATCH_KEYS;
  const protectedSet = new Set(options.protectedFields ?? DEFAULT_PROTECTED_FIELDS);
  const isRecreate = liveRow === null || liveRow === undefined;

  const keys = Object.keys(beforeSnapshot).sort();
  const fields: Record<string, unknown> = {};
  const changedKeys: string[] = [];
  const omittedProtectedKeys: string[] = [];

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const targetValue = beforeSnapshot[key];
    if (isRecreate) {
      fields[key] = targetValue;
      changedKeys.push(key);
    } else {
      if (protectedSet.has(key)) {
        if (!deepEqual(targetValue, liveRow[key])) {
          omittedProtectedKeys.push(key);
        }
        continue;
      }
      if (!deepEqual(targetValue, liveRow[key])) {
        fields[key] = targetValue;
        changedKeys.push(key);
      }
    }
  }

  const truncated = changedKeys.length > maxPatchKeys;
  if (truncated) {
    issues.push({
      code: 'PATCH_LIMIT_EXCEEDED',
      message: `Restore patch requires ${changedKeys.length} keys, exceeding maximum of ${maxPatchKeys}.`,
      details: { requiredKeys: changedKeys.length, maxPatchKeys },
    });
  }

  const boundedChangedKeys = truncated ? changedKeys.slice(0, maxPatchKeys) : changedKeys;
  const boundedFields: Record<string, unknown> = {};
  for (let i = 0; i < boundedChangedKeys.length; i += 1) {
    const k = boundedChangedKeys[i];
    boundedFields[k] = fields[k];
  }

  const operation: 'recreate' | 'update' | 'noop' = isRecreate
    ? 'recreate'
    : changedKeys.length === 0
      ? 'noop'
      : 'update';

  return {
    patch: {
      operation,
      fields: boundedFields,
      changedKeys: boundedChangedKeys,
      omittedProtectedKeys,
      keyCount: boundedChangedKeys.length,
      truncated,
    },
    issues,
  };
}

export function evaluateAuditRestorePrecheck(
  entry: AuditLogEntry,
  options: RestorePrecheckOptions,
): RestorePrecheckResult {
  const eligibilityIssues = checkRestorableEligibility(entry, options);
  const issues: PrecheckIssue[] = [...eligibilityIssues];
  const warnings: PrecheckIssue[] = [];

  const eligible = eligibilityIssues.length === 0;

  // Drift detection
  const driftResult = detectConcurrencyDrift(
    entry?.afterSnapshot,
    options?.liveRow,
    {
      ignoredDriftFields: options.ignoredDriftFields,
      forceOverwrite: options.forceOverwrite,
      requireAfterSnapshotForLiveRow: options.requireAfterSnapshotForLiveRow,
    },
  );
  issues.push(...driftResult.issues);
  warnings.push(...driftResult.warnings);

  // Merge foreign key references from entry and options
  const combinedRefs: ForeignKeyRef[] = [];
  if (Array.isArray(entry?.parentRefs)) {
    for (let i = 0; i < entry.parentRefs.length; i += 1) {
      combinedRefs.push(entry.parentRefs[i]);
    }
  }
  if (Array.isArray(options.foreignKeys)) {
    for (let i = 0; i < options.foreignKeys.length; i += 1) {
      combinedRefs.push(options.foreignKeys[i]);
    }
  }

  const fkCheck = checkForeignKeyReadiness(combinedRefs, options.fkStatuses);
  issues.push(...fkCheck.issues);
  warnings.push(...fkCheck.warnings);

  // Compute patch only if beforeSnapshot is valid and non-empty
  let patch: RestorePatch | null = null;
  let compensatingAudit: CompensatingAuditMetadata | null = null;
  const hasValidBefore =
    isPlainObject(entry?.beforeSnapshot) &&
    Object.keys(entry.beforeSnapshot).length > 0 &&
    estimateSnapshotBytes(entry.beforeSnapshot) !== null;

  const hasValidLive =
    options.liveRow === null ||
    options.liveRow === undefined ||
    (isPlainObject(options.liveRow) && estimateSnapshotBytes(options.liveRow) !== null);

  if (eligible && hasValidBefore && hasValidLive) {
    const patchResult = computeRestorePatch(entry.beforeSnapshot!, options.liveRow, {
      maxPatchKeys: options.maxPatchKeys,
      protectedFields: options.protectedFields,
    });
    patch = patchResult.patch;
    issues.push(...patchResult.issues);

    if (patch.operation === 'noop') {
      warnings.push({
        code: 'NO_CHANGES_NEEDED',
        message: 'Live row already matches restorable fields in beforeSnapshot.',
      });
    }

    compensatingAudit = {
      id: options.compensatingAuditId ?? null,
      action: 'AUDIT_RESTORE',
      entityType: entry.entityType,
      entityId: entry.entityId,
      sourceAuditId: entry.id,
      sourceAction: normalizeAction(entry.action),
      sourceSchemaVersion: entry.schemaVersion,
      actorId: options.restoreActorId ?? null,
      reason: options.restoreReason ?? null,
      recordedAtMs: options.nowMs,
      forceOverwrite: options.forceOverwrite === true,
      driftDetected: driftResult.drift.hasDrift,
      driftFields: driftResult.drift.diffs.map((d) => d.field),
      operation: patch.operation,
      patchedKeys: patch.changedKeys,
      beforeSnapshotHash: computeSnapshotFingerprint(entry.beforeSnapshot),
      liveSnapshotHash: options.liveRow ? computeSnapshotFingerprint(options.liveRow) : null,
    };
  }

  return {
    ok: issues.length === 0,
    eligible,
    requiresForceOverwrite: driftResult.drift.requiresForceOverwrite,
    issues,
    warnings,
    drift: driftResult.drift,
    foreignKeys: fkCheck.results,
    patch,
    compensatingAudit,
  };
}
