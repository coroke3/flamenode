/**
 * Bounded dry-run diff guard for the admin audit restore API (SA-011, D-17-9).
 *
 * Pure, deterministic, zero-external-dependency TypeScript module.
 * - Compares a current live record against a target audit snapshot in
 *   deterministic binary (UTF-16 code unit) key order.
 * - Detects added, removed, and modified fields without mutating inputs.
 * - Fails closed on non-plain objects, circular references, non-JSON scalar
 *   values, excessive depth/node counts, and prototype pollution keys.
 * - Enforces schema version compatibility, protected/sensitive field blocking,
 *   changed-field count caps, and serialized UTF-8 diff byte caps.
 * - Classifies restore risk as 'none' | 'low' | 'medium' | 'high' | 'blocked'.
 * - Returns deeply frozen outputs.
 */

export const PROTOTYPE_POLLUTION_KEYS: readonly string[] = Object.freeze([
  "__proto__",
  "constructor",
  "prototype",
]);

export const DEFAULT_PROTECTED_FIELDS: readonly string[] = Object.freeze([
  "__proto__",
  "apiKey",
  "constructor",
  "createdAt",
  "id",
  "passwordHash",
  "prototype",
  "sessionToken",
]);

export const DEFAULT_MAX_CHANGED_FIELDS = 50;
export const DEFAULT_MAX_DIFF_BYTES = 65_536;
export const DEFAULT_MAX_DEPTH = 16;
export const DEFAULT_MAX_NODES = 5_000;
export const DEFAULT_SCHEMA_VERSION_FIELD = "schemaVersion";
export const DEFAULT_MEDIUM_RISK_THRESHOLD = 3;
export const DEFAULT_HIGH_RISK_THRESHOLD = 10;

export type AuditRestoreRiskLevel =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "blocked";

export type AuditRestoreDiffOp = "added" | "removed" | "modified";

export type AuditRestoreDryrunErrorCode =
  | "INVALID_INPUT"
  | "PROTOTYPE_POLLUTION_KEY"
  | "CIRCULAR_REFERENCE"
  | "MAX_DEPTH_EXCEEDED"
  | "MAX_NODES_EXCEEDED"
  | "SCHEMA_VERSION_MISMATCH"
  | "PROTECTED_FIELD_MUTATION"
  | "MAX_CHANGED_FIELDS_EXCEEDED"
  | "MAX_DIFF_BYTES_EXCEEDED"
  | "DIFF_BLOCKED";

export interface AuditRestoreFieldChange {
  readonly path: string;
  readonly op: AuditRestoreDiffOp;
  readonly before: unknown;
  readonly after: unknown;
  readonly protected: boolean;
  readonly pollutionKey: boolean;
}

export interface AuditRestoreDryrunOptions {
  readonly protectedFields?: readonly string[];
  readonly additionalProtectedFields?: readonly string[];
  readonly maxChangedFields?: number;
  readonly maxDiffBytes?: number;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly schemaVersionField?: string;
  readonly requireSchemaVersionMatch?: boolean;
  readonly mediumRiskThreshold?: number;
  readonly highRiskThreshold?: number;
  readonly highRiskFields?: readonly string[];
}

export interface AuditRestoreDryrunDiffResult {
  readonly ok: boolean;
  readonly risk: AuditRestoreRiskLevel;
  readonly hasChanges: boolean;
  readonly totalChangedFields: number;
  readonly addedCount: number;
  readonly removedCount: number;
  readonly modifiedCount: number;
  readonly serializedDiffBytes: number;
  readonly schemaVersionCurrent: string | number | null;
  readonly schemaVersionTarget: string | number | null;
  readonly schemaVersionMatched: boolean;
  readonly changes: readonly AuditRestoreFieldChange[];
  readonly protectedFieldsTouched: readonly string[];
  readonly blockedReasons: readonly AuditRestoreDryrunErrorCode[];
  readonly canonicalDiffJson: string;
}

export interface AuditRestoreDryrunEvaluation {
  readonly ok: boolean;
  readonly canRestore: boolean;
  readonly blocked: boolean;
  readonly risk: AuditRestoreRiskLevel;
  readonly reasonCodes: readonly AuditRestoreDryrunErrorCode[];
  readonly summary: string;
  readonly diff: AuditRestoreDryrunDiffResult;
}

export class AuditRestoreDryrunDiffError extends Error {
  readonly code: AuditRestoreDryrunErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: AuditRestoreDryrunErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AuditRestoreDryrunDiffError";
    this.code = code;
    this.details = details ? deepFreeze(cloneJsonSafe(details)) : undefined;
    Object.freeze(this);
  }
}

const POLLUTION_KEY_SET: ReadonlySet<string> = new Set(PROTOTYPE_POLLUTION_KEYS);

function compareBinary(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function utf8ByteLength(str: string): number {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPositiveInt(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isFinite(value) ||
    value < 1
  ) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      `Option "${name}" must be a positive finite integer.`,
      { option: name },
    );
  }
  return value;
}

function assertNonNegativeInt(value: unknown, name: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      `Option "${name}" must be a non-negative finite integer.`,
      { option: name },
    );
  }
  return value;
}

function escapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

function joinPath(parent: string, key: string): string {
  const escaped = escapeJsonPointerSegment(key);
  return parent === "" ? escaped : `${parent}.${escaped}`;
}

function joinArrayPath(parent: string, index: number): string {
  return `${parent}[${index}]`;
}

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const obj = value as object;
  if (seen.has(obj)) {
    return value;
  }
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      deepFreeze(obj[i], seen);
    }
  } else {
    const keys = Object.getOwnPropertyNames(obj);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      const descriptor = Object.getOwnPropertyDescriptor(obj, k);
      if (descriptor && "value" in descriptor) {
        deepFreeze(descriptor.value, seen);
      }
    }
  }
  return Object.freeze(value);
}

function cloneJsonSafe<T>(value: T): T {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonSafe(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).sort(compareBinary);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (POLLUTION_KEY_SET.has(k)) {
      continue;
    }
    out[k] = cloneJsonSafe((value as Record<string, unknown>)[k]);
  }
  return out as T;
}

interface ValidationState {
  nodes: number;
  readonly maxDepth: number;
  readonly maxNodes: number;
}

function validateAndNormalize(
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
  state: ValidationState,
  path: string,
): unknown {
  state.nodes += 1;
  if (state.nodes > state.maxNodes) {
    throw new AuditRestoreDryrunDiffError(
      "MAX_NODES_EXCEEDED",
      `Input exceeds maximum node count (${state.maxNodes}).`,
      { maxNodes: state.maxNodes, path },
    );
  }
  if (depth > state.maxDepth) {
    throw new AuditRestoreDryrunDiffError(
      "MAX_DEPTH_EXCEEDED",
      `Input exceeds maximum nesting depth (${state.maxDepth}).`,
      { maxDepth: state.maxDepth, path },
    );
  }

  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return value;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new AuditRestoreDryrunDiffError(
        "INVALID_INPUT",
        `Non-finite number at "${path || "<root>"}".`,
        { path },
      );
    }
    return Object.is(value, -0) ? 0 : value;
  }

  if (typeof value === "undefined") {
    return undefined;
  }

  if (typeof value !== "object") {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      `Unsupported value type "${typeof value}" at "${path || "<root>"}".`,
      { path, valueType: typeof value },
    );
  }

  const obj = value as object;
  if (ancestors.has(obj)) {
    throw new AuditRestoreDryrunDiffError(
      "CIRCULAR_REFERENCE",
      `Circular reference detected at "${path || "<root>"}".`,
      { path },
    );
  }

  if (Array.isArray(value)) {
    ancestors.add(obj);
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const elem = validateAndNormalize(
        value[i],
        depth + 1,
        ancestors,
        state,
        joinArrayPath(path, i),
      );
      if (elem === undefined) {
        throw new AuditRestoreDryrunDiffError(
          "INVALID_INPUT",
          `Undefined array element at "${joinArrayPath(path, i)}".`,
          { path: joinArrayPath(path, i) },
        );
      }
      out[i] = elem;
    }
    ancestors.delete(obj);
    return out;
  }

  if (!isPlainObject(value)) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      `Non-plain object detected at "${path || "<root>"}".`,
      { path },
    );
  }

  ancestors.add(obj);
  const rawKeys = Object.getOwnPropertyNames(value);
  for (let i = 0; i < rawKeys.length; i += 1) {
    const k = rawKeys[i];
    if (POLLUTION_KEY_SET.has(k)) {
      throw new AuditRestoreDryrunDiffError(
        "PROTOTYPE_POLLUTION_KEY",
        `Forbidden prototype pollution key "${k}" at "${joinPath(path, k)}".`,
        { key: k, path: joinPath(path, k) },
      );
    }
  }

  const keys = Object.keys(value).sort(compareBinary);
  const normalized: Record<string, unknown> = Object.create(null);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const childPath = joinPath(path, k);
    const childVal = validateAndNormalize(
      value[k],
      depth + 1,
      ancestors,
      state,
      childPath,
    );
    if (childVal !== undefined) {
      normalized[k] = childVal;
    }
  }
  ancestors.delete(obj);
  return normalized;
}

function normalizeToPlainObject(value: unknown): unknown {
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeToPlainObject(item));
  }
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).sort(compareBinary);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (!POLLUTION_KEY_SET.has(k)) {
      out[k] = normalizeToPlainObject((value as Record<string, unknown>)[k]);
    }
  }
  return out;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (
    typeof a !== typeof b ||
    typeof a !== "object" ||
    a === null ||
    b === null
  ) {
    return false;
  }
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) {
    return false;
  }
  if (aIsArray && bIsArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).sort(compareBinary);
  const bKeys = Object.keys(bObj).sort(compareBinary);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i]) return false;
    if (!deepEqual(aObj[aKeys[i]], bObj[bKeys[i]])) return false;
  }
  return true;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      parts[i] = canonicalStringify(value[i]);
    }
    return `[${parts.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort(compareBinary);
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (obj[k] !== undefined) {
      parts.push(`${JSON.stringify(k)}:${canonicalStringify(obj[k])}`);
    }
  }
  return `{${parts.join(",")}}`;
}

function buildProtectedSet(options: AuditRestoreDryrunOptions): Set<string> {
  const base = options.protectedFields ?? DEFAULT_PROTECTED_FIELDS;
  const set = new Set<string>(PROTOTYPE_POLLUTION_KEYS);
  for (let i = 0; i < base.length; i += 1) {
    set.add(base[i]);
  }
  if (options.additionalProtectedFields) {
    for (let i = 0; i < options.additionalProtectedFields.length; i += 1) {
      set.add(options.additionalProtectedFields[i]);
    }
  }
  return set;
}

function isProtectedPath(
  path: string,
  topLevelKey: string,
  protectedSet: ReadonlySet<string>,
): boolean {
  return protectedSet.has(path) || protectedSet.has(topLevelKey);
}

function isSchemaVersionScalar(value: unknown): value is string | number {
  return (
    (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function extractSchemaVersion(
  record: Record<string, unknown>,
  field: string,
): string | number | null {
  if (!Object.prototype.hasOwnProperty.call(record, field)) {
    return null;
  }
  const val = record[field];
  return isSchemaVersionScalar(val) ? val : null;
}

function collectDiffs(
  current: Record<string, unknown>,
  target: Record<string, unknown>,
  protectedSet: ReadonlySet<string>,
  prefix: string,
  topLevelKey: string | null,
  changes: AuditRestoreFieldChange[],
): void {
  const keySet = new Set<string>();
  const currentKeys = Object.keys(current);
  const targetKeys = Object.keys(target);
  for (let i = 0; i < currentKeys.length; i += 1) keySet.add(currentKeys[i]);
  for (let i = 0; i < targetKeys.length; i += 1) keySet.add(targetKeys[i]);

  const sortedKeys = Array.from(keySet).sort(compareBinary);

  for (let i = 0; i < sortedKeys.length; i += 1) {
    const key = sortedKeys[i];
    const path = joinPath(prefix, key);
    const rootKey = topLevelKey ?? key;
    const inCurrent = Object.prototype.hasOwnProperty.call(current, key);
    const inTarget = Object.prototype.hasOwnProperty.call(target, key);
    const isProtected = isProtectedPath(path, rootKey, protectedSet);
    const pollutionKey = POLLUTION_KEY_SET.has(key);

    if (!inCurrent && inTarget) {
      changes.push(
        Object.freeze({
          path,
          op: "added" as const,
          before: undefined,
          after: normalizeToPlainObject(target[key]),
          protected: isProtected,
          pollutionKey,
        }),
      );
      continue;
    }

    if (inCurrent && !inTarget) {
      changes.push(
        Object.freeze({
          path,
          op: "removed" as const,
          before: normalizeToPlainObject(current[key]),
          after: undefined,
          protected: isProtected,
          pollutionKey,
        }),
      );
      continue;
    }

    const beforeVal = current[key];
    const afterVal = target[key];

    if (deepEqual(beforeVal, afterVal)) {
      continue;
    }

    if (isPlainObject(beforeVal) && isPlainObject(afterVal)) {
      collectDiffs(beforeVal, afterVal, protectedSet, path, rootKey, changes);
      continue;
    }

    changes.push(
      Object.freeze({
        path,
        op: "modified" as const,
        before: normalizeToPlainObject(beforeVal),
        after: normalizeToPlainObject(afterVal),
        protected: isProtected,
        pollutionKey,
      }),
    );
  }
}

export function computeAuditRestoreDryrunDiff(
  currentRecord: unknown,
  targetSnapshot: unknown,
  options: AuditRestoreDryrunOptions = {},
): AuditRestoreDryrunDiffResult {
  if (!isPlainObject(options)) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      "Options must be a plain object.",
    );
  }

  const maxChangedFields = assertNonNegativeInt(
    options.maxChangedFields ?? DEFAULT_MAX_CHANGED_FIELDS,
    "maxChangedFields",
  );
  const maxDiffBytes = assertPositiveInt(
    options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES,
    "maxDiffBytes",
  );
  const maxDepth = assertPositiveInt(
    options.maxDepth ?? DEFAULT_MAX_DEPTH,
    "maxDepth",
  );
  const maxNodes = assertPositiveInt(
    options.maxNodes ?? DEFAULT_MAX_NODES,
    "maxNodes",
  );
  const mediumRiskThreshold = assertPositiveInt(
    options.mediumRiskThreshold ?? DEFAULT_MEDIUM_RISK_THRESHOLD,
    "mediumRiskThreshold",
  );
  const highRiskThreshold = assertPositiveInt(
    options.highRiskThreshold ?? DEFAULT_HIGH_RISK_THRESHOLD,
    "highRiskThreshold",
  );
  if (highRiskThreshold < mediumRiskThreshold) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      'Option "highRiskThreshold" must be >= "mediumRiskThreshold".',
      { mediumRiskThreshold, highRiskThreshold },
    );
  }

  const schemaVersionField =
    options.schemaVersionField ?? DEFAULT_SCHEMA_VERSION_FIELD;
  if (typeof schemaVersionField !== "string" || schemaVersionField.length === 0) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      'Option "schemaVersionField" must be a non-empty string.',
    );
  }
  const requireSchemaVersionMatch = options.requireSchemaVersionMatch ?? true;

  if (!isPlainObject(currentRecord)) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      "currentRecord must be a plain object.",
      { side: "currentRecord" },
    );
  }
  if (!isPlainObject(targetSnapshot)) {
    throw new AuditRestoreDryrunDiffError(
      "INVALID_INPUT",
      "targetSnapshot must be a plain object.",
      { side: "targetSnapshot" },
    );
  }

  const currentNormalized = validateAndNormalize(
    currentRecord,
    0,
    new WeakSet<object>(),
    { nodes: 0, maxDepth, maxNodes },
    "",
  ) as Record<string, unknown>;

  const targetNormalized = validateAndNormalize(
    targetSnapshot,
    0,
    new WeakSet<object>(),
    { nodes: 0, maxDepth, maxNodes },
    "",
  ) as Record<string, unknown>;

  const schemaVersionCurrent = extractSchemaVersion(
    currentNormalized,
    schemaVersionField,
  );
  const schemaVersionTarget = extractSchemaVersion(
    targetNormalized,
    schemaVersionField,
  );
  const schemaVersionMatched =
    schemaVersionCurrent === schemaVersionTarget;

  const protectedSet = buildProtectedSet(options);
  const changes: AuditRestoreFieldChange[] = [];
  collectDiffs(
    currentNormalized,
    targetNormalized,
    protectedSet,
    "",
    null,
    changes,
  );

  let addedCount = 0;
  let removedCount = 0;
  let modifiedCount = 0;
  const protectedTouchedSet = new Set<string>();

  for (let i = 0; i < changes.length; i += 1) {
    const ch = changes[i];
    if (ch.op === "added") addedCount += 1;
    else if (ch.op === "removed") removedCount += 1;
    else modifiedCount += 1;

    if (ch.protected) {
      protectedTouchedSet.add(ch.path);
    }
  }

  const protectedFieldsTouched = Array.from(protectedTouchedSet).sort(
    compareBinary,
  );

  const canonicalDiffJson = canonicalStringify(changes);
  const serializedDiffBytes = utf8ByteLength(canonicalDiffJson);

  const blockedReasons: AuditRestoreDryrunErrorCode[] = [];
  if (requireSchemaVersionMatch && !schemaVersionMatched) {
    blockedReasons.push("SCHEMA_VERSION_MISMATCH");
  }
  if (protectedFieldsTouched.length > 0) {
    blockedReasons.push("PROTECTED_FIELD_MUTATION");
  }
  if (changes.length > maxChangedFields) {
    blockedReasons.push("MAX_CHANGED_FIELDS_EXCEEDED");
  }
  if (serializedDiffBytes > maxDiffBytes) {
    blockedReasons.push("MAX_DIFF_BYTES_EXCEEDED");
  }

  const highRiskFieldSet = new Set<string>((options as AuditRestoreDryrunOptions).highRiskFields ?? []);
  const touchesHighRiskField = changes.some(
    (ch) =>
      highRiskFieldSet.has(ch.path) ||
      highRiskFieldSet.has(ch.path.split(".")[0]),
  );

  let risk: AuditRestoreRiskLevel;
  if (blockedReasons.length > 0) {
    risk = "blocked";
  } else if (changes.length === 0) {
    risk = "none";
  } else if (
    changes.length >= highRiskThreshold ||
    removedCount >= highRiskThreshold ||
    touchesHighRiskField
  ) {
    risk = "high";
  } else if (changes.length >= mediumRiskThreshold) {
    risk = "medium";
  } else {
    risk = "low";
  }

  const result: AuditRestoreDryrunDiffResult = {
    ok: blockedReasons.length === 0,
    risk,
    hasChanges: changes.length > 0,
    totalChangedFields: changes.length,
    addedCount,
    removedCount,
    modifiedCount,
    serializedDiffBytes,
    schemaVersionCurrent,
    schemaVersionTarget,
    schemaVersionMatched,
    changes,
    protectedFieldsTouched,
    blockedReasons,
    canonicalDiffJson,
  };

  return deepFreeze(result);
}

export function evaluateAuditRestoreDryrun(
  currentRecord: unknown,
  targetSnapshot: unknown,
  options: AuditRestoreDryrunOptions = {},
): AuditRestoreDryrunEvaluation {
  const diff = computeAuditRestoreDryrunDiff(
    currentRecord,
    targetSnapshot,
    options,
  );
  const blocked = diff.risk === "blocked";
  const canRestore = diff.ok && !blocked;

  let summary: string;
  if (blocked) {
    summary = `Restore blocked (${diff.blockedReasons.join(", ")})`;
  } else if (!diff.hasChanges) {
    summary = "No changes detected; restore is a no-op";
  } else {
    summary = `Restore dry-run ${diff.risk} risk: ${diff.totalChangedFields} field(s) changed (${diff.serializedDiffBytes} bytes)`;
  }

  return deepFreeze({
    ok: diff.ok,
    canRestore,
    blocked,
    risk: diff.risk,
    reasonCodes: diff.blockedReasons,
    summary,
    diff,
  });
}

export function assertAuditRestoreDryrunSafe(
  currentRecord: unknown,
  targetSnapshot: unknown,
  options: AuditRestoreDryrunOptions = {},
): AuditRestoreDryrunDiffResult {
  const diff = computeAuditRestoreDryrunDiff(
    currentRecord,
    targetSnapshot,
    options,
  );
  if (!diff.ok || diff.risk === "blocked") {
    const primaryCode = diff.blockedReasons[0] ?? "DIFF_BLOCKED";
    throw new AuditRestoreDryrunDiffError(
      primaryCode,
      `Audit restore dry-run blocked: ${diff.blockedReasons.join(", ")}`,
      {
        risk: diff.risk,
        blockedReasons: [...diff.blockedReasons],
        protectedFieldsTouched: [...diff.protectedFieldsTouched],
        totalChangedFields: diff.totalChangedFields,
        serializedDiffBytes: diff.serializedDiffBytes,
        schemaVersionCurrent: diff.schemaVersionCurrent,
        schemaVersionTarget: diff.schemaVersionTarget,
      },
    );
  }
  return diff;
}
