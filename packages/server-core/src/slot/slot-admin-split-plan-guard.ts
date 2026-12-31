/**
 * Pure, deterministic, zero-dependency guard for slot admin split planning (SA-056..064).
 *
 * Guarantees:
 * - No external imports or side effects
 * - No mutation of caller inputs
 * - Deeply frozen outputs and error payloads
 * - Fail-closed validation on malformed or out-of-bounds inputs
 */

export const SLOT_ADMIN_SPLIT_MIN_PARTS = 2 as const;
export const SLOT_ADMIN_SPLIT_MAX_PARTS = 16 as const;
export const SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH = 120 as const;
export const SLOT_ADMIN_SPLIT_MAX_ID_LENGTH = 128 as const;
export const SLOT_ADMIN_SPLIT_DEFAULT_MAX_EVENT_SLOTS = 200 as const;
export const SLOT_ADMIN_SPLIT_MAX_CAPACITY = 10_000 as const;
export const SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS = 86_400 as const;

export const SLOT_ADMIN_SPLIT_ERROR_CODES = Object.freeze({
  INVALID_INPUT: "INVALID_INPUT",
  INVALID_PARENT_SLOT: "INVALID_PARENT_SLOT",
  PARENT_ARCHIVED: "PARENT_ARCHIVED",
  PARENT_LOCKED: "PARENT_LOCKED",
  PARENT_NOT_SPLITTABLE: "PARENT_NOT_SPLITTABLE",
  INVALID_PART_SPECS: "INVALID_PART_SPECS",
  PART_COUNT_OUT_OF_RANGE: "PART_COUNT_OUT_OF_RANGE",
  INVALID_PART_LABEL: "INVALID_PART_LABEL",
  DUPLICATE_PART_LABEL: "DUPLICATE_PART_LABEL",
  INVALID_PART_KEY: "INVALID_PART_KEY",
  DUPLICATE_PART_KEY: "DUPLICATE_PART_KEY",
  INVALID_PART_CAPACITY: "INVALID_PART_CAPACITY",
  INVALID_PART_DURATION: "INVALID_PART_DURATION",
  CAPACITY_CONSERVATION_MISMATCH: "CAPACITY_CONSERVATION_MISMATCH",
  DURATION_CONSERVATION_MISMATCH: "DURATION_CONSERVATION_MISMATCH",
  INVALID_EVENT_SLOT_LIMIT: "INVALID_EVENT_SLOT_LIMIT",
  EVENT_SLOT_CAP_EXCEEDED: "EVENT_SLOT_CAP_EXCEEDED",
  INVALID_EXISTING_ITEMS: "INVALID_EXISTING_ITEMS",
  DUPLICATE_ITEM_ID: "DUPLICATE_ITEM_ID",
  INVALID_ASSIGNMENTS: "INVALID_ASSIGNMENTS",
  UNKNOWN_ASSIGNMENT_ITEM: "UNKNOWN_ASSIGNMENT_ITEM",
  INACTIVE_ASSIGNMENT_ITEM: "INACTIVE_ASSIGNMENT_ITEM",
  INVALID_ASSIGNMENT_TARGET: "INVALID_ASSIGNMENT_TARGET",
  ORPHANED_ACTIVE_ITEM: "ORPHANED_ACTIVE_ITEM",
  CHILD_CAPACITY_EXCEEDED: "CHILD_CAPACITY_EXCEEDED",
} as const);

export type SlotAdminSplitErrorCode =
  (typeof SLOT_ADMIN_SPLIT_ERROR_CODES)[keyof typeof SLOT_ADMIN_SPLIT_ERROR_CODES];

const INACTIVE_ITEM_STATUSES: ReadonlySet<string> = Object.freeze(
  new Set(["cancelled", "canceled", "withdrawn", "rejected", "deleted", "archived"]),
);

const VALID_ITEM_KINDS: ReadonlySet<string> = Object.freeze(
  new Set(["reservation", "video"]),
);

const FORBIDDEN_KEYS: ReadonlySet<string> = Object.freeze(
  new Set(["__proto__", "constructor", "prototype"]),
);

const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

export interface SlotAdminSplitIssue {
  readonly code: SlotAdminSplitErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface SplitPartSpecInput {
  readonly label: string;
  readonly capacity: number;
  readonly durationSeconds?: number;
  readonly partKey?: string;
  readonly orderIndex?: number;
}

export interface ValidateSplitPartSpecsOptions {
  readonly minParts?: number;
  readonly maxParts?: number;
  readonly maxLabelLength?: number;
  readonly maxIdLength?: number;
  readonly maxCapacity?: number;
  readonly maxDurationSeconds?: number;
  readonly expectedParentCapacity?: number;
  readonly expectedParentDurationSeconds?: number;
  readonly requireDurationSeconds?: boolean;
  readonly baseOrderIndex?: number;
}

export interface NormalizedSplitPartSpec {
  readonly partIndex: number;
  readonly partKey: string;
  readonly label: string;
  readonly capacity: number;
  readonly durationSeconds: number | null;
  readonly orderIndex: number;
}

export interface ValidatedSplitPartSpecsResult {
  readonly partCount: number;
  readonly totalCapacity: number;
  readonly totalDurationSeconds: number | null;
  readonly parts: readonly NormalizedSplitPartSpec[];
}

export interface ParentSlotInput {
  readonly slotId: string;
  readonly eventId: string;
  readonly label?: string;
  readonly capacity: number;
  readonly durationSeconds?: number;
  readonly orderIndex?: number;
  readonly status?: string;
  readonly archived?: boolean;
  readonly locked?: boolean;
  readonly splittable?: boolean;
}

export interface ExistingSlotItemInput {
  readonly id: string;
  readonly kind: "reservation" | "video";
  readonly status?: string;
}

export interface SlotAdminSplitPlanInput {
  readonly parentSlot: ParentSlotInput;
  readonly parts: readonly SplitPartSpecInput[];
  readonly currentEventSlotCount: number;
  readonly maxEventSlots?: number;
  readonly existingItems?: readonly ExistingSlotItemInput[];
  readonly assignments?: Readonly<Record<string, string | number>>;
  readonly requireDurationConservation?: boolean;
  readonly minParts?: number;
  readonly maxParts?: number;
}

export interface SlotAdminSplitChildSpec {
  readonly partIndex: number;
  readonly partKey: string;
  readonly parentSlotId: string;
  readonly eventId: string;
  readonly label: string;
  readonly capacity: number;
  readonly durationSeconds: number | null;
  readonly orderIndex: number;
  readonly assignedItemIds: readonly string[];
  readonly assignedCount: number;
  readonly remainingCapacity: number;
}

export interface SlotAdminSplitReassignment {
  readonly itemId: string;
  readonly kind: "reservation" | "video";
  readonly fromSlotId: string;
  readonly toPartKey: string;
  readonly toPartIndex: number;
  readonly toOrderIndex: number;
}

export interface SlotAdminSplitPlan {
  readonly ok: true;
  readonly parentSlotId: string;
  readonly eventId: string;
  readonly totalParts: number;
  readonly totalCapacity: number;
  readonly totalDurationSeconds: number | null;
  readonly currentEventSlotCount: number;
  readonly resultingEventSlotCount: number;
  readonly maxEventSlots: number;
  readonly activeItemCount: number;
  readonly assignedItemCount: number;
  readonly ignoredInactiveItemIds: readonly string[];
  readonly children: readonly SlotAdminSplitChildSpec[];
  readonly reassignments: readonly SlotAdminSplitReassignment[];
}

export type SlotAdminSplitEvaluation =
  | {
      readonly allowed: true;
      readonly code: "OK";
      readonly message: string;
      readonly issues: readonly [];
      readonly plan: SlotAdminSplitPlan;
    }
  | {
      readonly allowed: false;
      readonly code: SlotAdminSplitErrorCode;
      readonly message: string;
      readonly issues: readonly SlotAdminSplitIssue[];
      readonly plan: null;
    };

function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const obj = value as unknown as object;
  if (seen.has(obj)) {
    return value;
  }
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      deepFreeze(obj[i], seen);
    }
  } else {
    const keys = Reflect.ownKeys(obj);
    for (let i = 0; i < keys.length; i += 1) {
      const prop = (obj as Record<PropertyKey, unknown>)[keys[i]];
      deepFreeze(prop, seen);
    }
  }
  return Object.freeze(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSafeIntegerInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

function normalizeNonEmptyString(
  value: unknown,
  maxLength: number,
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    return null;
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export class SlotAdminSplitPlanError extends Error {
  readonly code: SlotAdminSplitErrorCode;
  readonly issues: readonly SlotAdminSplitIssue[];
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: SlotAdminSplitErrorCode,
    message: string,
    issues: readonly SlotAdminSplitIssue[] = [],
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SlotAdminSplitPlanError";
    this.code = code;
    const normalizedIssues: SlotAdminSplitIssue[] =
      issues.length > 0
        ? issues.map((issue) => ({
            code: issue.code,
            message: issue.message,
            ...(issue.path !== undefined ? { path: issue.path } : {}),
            ...(issue.details !== undefined ? { details: { ...issue.details } } : {}),
          }))
        : [{ code, message, ...(Object.keys(details).length > 0 ? { details: { ...details } } : {}) }];
    this.issues = deepFreeze(normalizedIssues);
    this.details = deepFreeze({ ...details });
  }
}

function fail(
  code: SlotAdminSplitErrorCode,
  message: string,
  path?: string,
  details: Record<string, unknown> = {},
): never {
  throw new SlotAdminSplitPlanError(
    code,
    message,
    [
      {
        code,
        message,
        ...(path !== undefined ? { path } : {}),
        ...(Object.keys(details).length > 0 ? { details } : {}),
      },
    ],
    details,
  );
}

/**
 * Validates and normalizes child split part specifications.
 * Enforces part count bounds, trimmed unique labels/keys, positive integer
 * capacity/duration budgets, and exact conservation against parent totals when provided.
 */
export function validateSplitPartSpecs(
  parts: readonly SplitPartSpecInput[],
  options: ValidateSplitPartSpecsOptions = {},
): ValidatedSplitPartSpecsResult {
  if (!isPlainObject(options)) {
    fail(SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT, "options must be a plain object", "options");
  }

  const typedOptions = options as ValidateSplitPartSpecsOptions;
  const minParts = typedOptions.minParts ?? SLOT_ADMIN_SPLIT_MIN_PARTS;
  const maxParts = typedOptions.maxParts ?? SLOT_ADMIN_SPLIT_MAX_PARTS;
  const maxLabelLength = typedOptions.maxLabelLength ?? SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH;
  const maxIdLength = typedOptions.maxIdLength ?? SLOT_ADMIN_SPLIT_MAX_ID_LENGTH;
  const maxCapacity = typedOptions.maxCapacity ?? SLOT_ADMIN_SPLIT_MAX_CAPACITY;
  const maxDurationSeconds = typedOptions.maxDurationSeconds ?? SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS;
  const baseOrderIndex = typedOptions.baseOrderIndex ?? 0;

  if (
    !isSafeIntegerInRange(minParts, 2, 1000) ||
    !isSafeIntegerInRange(maxParts, minParts, 1000)
  ) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
      "minParts/maxParts bounds are invalid",
      "options",
      { minParts, maxParts },
    );
  }

  if (!isSafeIntegerInRange(baseOrderIndex, 0, Number.MAX_SAFE_INTEGER)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
      "baseOrderIndex must be a non-negative safe integer",
      "options.baseOrderIndex",
      { baseOrderIndex },
    );
  }

  if (options.expectedParentCapacity !== undefined) {
    if (!isSafeIntegerInRange(options.expectedParentCapacity, 1, maxCapacity)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
        "expectedParentCapacity must be a positive safe integer within limits",
        "options.expectedParentCapacity",
        { expectedParentCapacity: options.expectedParentCapacity, maxCapacity },
      );
    }
  }

  if (options.expectedParentDurationSeconds !== undefined) {
    if (!isSafeIntegerInRange(options.expectedParentDurationSeconds, 1, maxDurationSeconds)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
        "expectedParentDurationSeconds must be a positive safe integer within limits",
        "options.expectedParentDurationSeconds",
        { expectedParentDurationSeconds: options.expectedParentDurationSeconds, maxDurationSeconds },
      );
    }
  }

  if (!Array.isArray(parts)) {
    fail(SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS, "parts must be an array", "parts");
  }

  if (parts.length < minParts || parts.length > maxParts) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.PART_COUNT_OUT_OF_RANGE,
      `Split part count ${parts.length} must be between ${minParts} and ${maxParts}`,
      "parts",
      { partCount: parts.length, minParts, maxParts },
    );
  }

  const seenLabels = new Set<string>();
  const seenKeys = new Set<string>();
  const normalized: NormalizedSplitPartSpec[] = [];
  let totalCapacity = 0;
  let durationCount = 0;
  let totalDurationSeconds = 0;
  const requireDuration =
    options.requireDurationSeconds === true || options.expectedParentDurationSeconds !== undefined;

  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i];
    const path = `parts[${i}]`;
    if (!isPlainObject(raw)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS,
        `Part spec at index ${i} must be a plain object`,
        path,
      );
    }

    const label = normalizeNonEmptyString(raw.label, maxLabelLength);
    if (label === null) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_LABEL,
        `Part label at index ${i} must be a non-empty string up to ${maxLabelLength} characters without control characters`,
        `${path}.label`,
        { maxLabelLength },
      );
    }

    const labelKey = label.toLowerCase();
    if (seenLabels.has(labelKey)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.DUPLICATE_PART_LABEL,
        `Duplicate part label "${label}" (case-insensitive)`,
        `${path}.label`,
        { label },
      );
    }
    seenLabels.add(labelKey);

    let partKey: string;
    if (raw.partKey === undefined) {
      partKey = `part-${i + 1}`;
    } else {
      const normalizedKey = normalizeNonEmptyString(raw.partKey, maxIdLength);
      if (normalizedKey === null || FORBIDDEN_KEYS.has(normalizedKey)) {
        fail(
          SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_KEY,
          `Part key at index ${i} must be a valid non-empty string up to ${maxIdLength} characters`,
          `${path}.partKey`,
          { maxIdLength },
        );
      }
      partKey = normalizedKey;
    }

    const keyLower = partKey.toLowerCase();
    if (seenKeys.has(keyLower)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.DUPLICATE_PART_KEY,
        `Duplicate part key "${partKey}" (case-insensitive)`,
        `${path}.partKey`,
        { partKey },
      );
    }
    seenKeys.add(keyLower);

    if (!isSafeIntegerInRange(raw.capacity, 1, maxCapacity)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_CAPACITY,
        `Part capacity at index ${i} must be an integer between 1 and ${maxCapacity}`,
        `${path}.capacity`,
        { capacity: raw.capacity, maxCapacity },
      );
    }
    totalCapacity += raw.capacity;

    let durationSeconds: number | null = null;
    if (raw.durationSeconds !== undefined) {
      if (!isSafeIntegerInRange(raw.durationSeconds, 1, maxDurationSeconds)) {
        fail(
          SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_DURATION,
          `Part durationSeconds at index ${i} must be an integer between 1 and ${maxDurationSeconds}`,
          `${path}.durationSeconds`,
          { durationSeconds: raw.durationSeconds, maxDurationSeconds },
        );
      }
      durationSeconds = raw.durationSeconds;
      totalDurationSeconds += raw.durationSeconds;
      durationCount += 1;
    } else if (requireDuration) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_DURATION,
        `Part durationSeconds at index ${i} is required`,
        `${path}.durationSeconds`,
      );
    }

    let orderIndex = baseOrderIndex + i;
    if (raw.orderIndex !== undefined) {
      if (!isSafeIntegerInRange(raw.orderIndex, 0, Number.MAX_SAFE_INTEGER)) {
        fail(
          SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS,
          `Part orderIndex at index ${i} must be a non-negative safe integer`,
          `${path}.orderIndex`,
          { orderIndex: raw.orderIndex },
        );
      }
      orderIndex = raw.orderIndex;
    }

    normalized.push({
      partIndex: i,
      partKey,
      label,
      capacity: raw.capacity,
      durationSeconds,
      orderIndex,
    });
  }

  if (durationCount > 0 && durationCount !== parts.length) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_DURATION,
      "durationSeconds must either be provided for all parts or omitted for all parts",
      "parts",
      { durationCount, partCount: parts.length },
    );
  }

  if (
    options.expectedParentCapacity !== undefined &&
    totalCapacity !== options.expectedParentCapacity
  ) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.CAPACITY_CONSERVATION_MISMATCH,
      `Sum of child capacities (${totalCapacity}) must equal parent capacity (${options.expectedParentCapacity})`,
      "parts",
      { totalCapacity, expectedParentCapacity: options.expectedParentCapacity },
    );
  }

  if (
    options.expectedParentDurationSeconds !== undefined &&
    totalDurationSeconds !== options.expectedParentDurationSeconds
  ) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.DURATION_CONSERVATION_MISMATCH,
      `Sum of child durations (${totalDurationSeconds}) must equal parent duration (${options.expectedParentDurationSeconds})`,
      "parts",
      {
        totalDurationSeconds,
        expectedParentDurationSeconds: options.expectedParentDurationSeconds,
      },
    );
  }

  return deepFreeze({
    partCount: normalized.length,
    totalCapacity,
    totalDurationSeconds: durationCount === parts.length ? totalDurationSeconds : null,
    parts: normalized,
  });
}

function validateParentSlot(parent: unknown): {
  slotId: string;
  eventId: string;
  capacity: number;
  durationSeconds: number | undefined;
  orderIndex: number;
} {
  if (!isPlainObject(parent)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      "parentSlot must be a plain object",
      "parentSlot",
    );
  }

  const slotId = normalizeNonEmptyString(parent.slotId, SLOT_ADMIN_SPLIT_MAX_ID_LENGTH);
  if (slotId === null || FORBIDDEN_KEYS.has(slotId)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      "parentSlot.slotId must be a valid non-empty string",
      "parentSlot.slotId",
    );
  }

  const eventId = normalizeNonEmptyString(parent.eventId, SLOT_ADMIN_SPLIT_MAX_ID_LENGTH);
  if (eventId === null || FORBIDDEN_KEYS.has(eventId)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      "parentSlot.eventId must be a valid non-empty string",
      "parentSlot.eventId",
    );
  }

  if (parent.archived !== undefined && typeof parent.archived !== "boolean") {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      "parentSlot.archived must be a boolean if provided",
      "parentSlot.archived",
    );
  }

  if (parent.locked !== undefined && typeof parent.locked !== "boolean") {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      "parentSlot.locked must be a boolean if provided",
      "parentSlot.locked",
    );
  }

  if (parent.splittable !== undefined && typeof parent.splittable !== "boolean") {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      "parentSlot.splittable must be a boolean if provided",
      "parentSlot.splittable",
    );
  }

  const statusNormalized =
    typeof parent.status === "string" ? parent.status.trim().toLowerCase() : "";

  if (parent.archived === true || statusNormalized === "archived") {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_ARCHIVED,
      `Parent slot "${slotId}" is archived and cannot be split`,
      "parentSlot",
      { slotId, status: parent.status ?? "archived" },
    );
  }

  if (parent.locked === true || statusNormalized === "locked") {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_LOCKED,
      `Parent slot "${slotId}" is locked and cannot be split`,
      "parentSlot",
      { slotId, status: parent.status ?? "locked" },
    );
  }

  if (parent.splittable === false) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_NOT_SPLITTABLE,
      `Parent slot "${slotId}" is marked non-splittable`,
      "parentSlot.splittable",
      { slotId },
    );
  }

  if (!isSafeIntegerInRange(parent.capacity, 1, SLOT_ADMIN_SPLIT_MAX_CAPACITY)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
      `parentSlot.capacity must be an integer between 1 and ${SLOT_ADMIN_SPLIT_MAX_CAPACITY}`,
      "parentSlot.capacity",
      { capacity: parent.capacity },
    );
  }

  let durationSeconds: number | undefined;
  if (parent.durationSeconds !== undefined) {
    if (!isSafeIntegerInRange(parent.durationSeconds, 1, SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
        `parentSlot.durationSeconds must be an integer between 1 and ${SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS}`,
        "parentSlot.durationSeconds",
        { durationSeconds: parent.durationSeconds },
      );
    }
    durationSeconds = parent.durationSeconds;
  }

  let orderIndex = 0;
  if (parent.orderIndex !== undefined) {
    if (!isSafeIntegerInRange(parent.orderIndex, 0, Number.MAX_SAFE_INTEGER)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
        "parentSlot.orderIndex must be a non-negative safe integer",
        "parentSlot.orderIndex",
        { orderIndex: parent.orderIndex },
      );
    }
    orderIndex = parent.orderIndex;
  }

  return { slotId, eventId, capacity: parent.capacity, durationSeconds, orderIndex };
}

/**
 * Produces a deterministic, deeply frozen slot split plan after verifying:
 * - parent slot is splittable and neither archived nor locked
 * - child part specs are valid and conserve parent capacity (and duration when applicable)
 * - resulting event slot count stays within maxEventSlots
 * - all active reservations/submitted videos are validly reassigned without orphan or overflow
 */
export function planSlotAdminSplit(input: SlotAdminSplitPlanInput): SlotAdminSplitPlan {
  if (!isPlainObject(input)) {
    fail(SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT, "input must be a plain object", "input");
  }

  const parent = validateParentSlot(input.parentSlot);

  const maxEventSlots = input.maxEventSlots ?? SLOT_ADMIN_SPLIT_DEFAULT_MAX_EVENT_SLOTS;
  if (!isSafeIntegerInRange(maxEventSlots, 1, 100_000)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EVENT_SLOT_LIMIT,
      "maxEventSlots must be a positive safe integer",
      "maxEventSlots",
      { maxEventSlots },
    );
  }

  if (!isSafeIntegerInRange(input.currentEventSlotCount, 1, 100_000)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EVENT_SLOT_LIMIT,
      "currentEventSlotCount must be a positive safe integer",
      "currentEventSlotCount",
      { currentEventSlotCount: input.currentEventSlotCount },
    );
  }

  const requireDurationConservation = input.requireDurationConservation !== false;
  const validatedParts = validateSplitPartSpecs(input.parts, {
    minParts: input.minParts,
    maxParts: input.maxParts,
    expectedParentCapacity: parent.capacity,
    expectedParentDurationSeconds:
      requireDurationConservation && parent.durationSeconds !== undefined
        ? parent.durationSeconds
        : undefined,
    baseOrderIndex: parent.orderIndex,
  });

  const resultingEventSlotCount = input.currentEventSlotCount - 1 + validatedParts.partCount;
  if (resultingEventSlotCount > maxEventSlots) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.EVENT_SLOT_CAP_EXCEEDED,
      `Splitting parent slot would produce ${resultingEventSlotCount} event slots, exceeding cap of ${maxEventSlots}`,
      "currentEventSlotCount",
      {
        currentEventSlotCount: input.currentEventSlotCount,
        addedParts: validatedParts.partCount - 1,
        resultingEventSlotCount,
        maxEventSlots,
      },
    );
  }

  const existingItemsInput = input.existingItems ?? [];
  if (!Array.isArray(existingItemsInput)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
      "existingItems must be an array",
      "existingItems",
    );
  }

  interface NormalizedItem {
    id: string;
    kind: "reservation" | "video";
    active: boolean;
  }

  const itemsById = new Map<string, NormalizedItem>();
  const inactiveItemIds: string[] = [];

  for (let i = 0; i < existingItemsInput.length; i += 1) {
    const rawItem = existingItemsInput[i];
    const path = `existingItems[${i}]`;
    if (!isPlainObject(rawItem)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
        `existingItems[${i}] must be a plain object`,
        path,
      );
    }

    const id = normalizeNonEmptyString(rawItem.id, SLOT_ADMIN_SPLIT_MAX_ID_LENGTH);
    if (id === null || FORBIDDEN_KEYS.has(id)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
        `existingItems[${i}].id must be a valid non-empty string`,
        `${path}.id`,
      );
    }

    if (itemsById.has(id)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.DUPLICATE_ITEM_ID,
        `Duplicate existing item id "${id}"`,
        `${path}.id`,
        { id },
      );
    }

    if (typeof rawItem.kind !== "string" || !VALID_ITEM_KINDS.has(rawItem.kind)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
        `existingItems[${i}].kind must be "reservation" or "video"`,
        `${path}.kind`,
        { kind: rawItem.kind },
      );
    }

    let active = true;
    if (rawItem.status !== undefined) {
      if (typeof rawItem.status !== "string" || rawItem.status.trim().length === 0) {
        fail(
          SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
          `existingItems[${i}].status must be a non-empty string if provided`,
          `${path}.status`,
        );
      }
      active = !INACTIVE_ITEM_STATUSES.has(rawItem.status.trim().toLowerCase());
    }

    const normalizedItem: NormalizedItem = {
      id,
      kind: rawItem.kind as "reservation" | "video",
      active,
    };
    itemsById.set(id, normalizedItem);
    if (!active) {
      inactiveItemIds.push(id);
    }
  }

  const assignmentsInput = input.assignments ?? {};
  if (!isPlainObject(assignmentsInput)) {
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENTS,
      "assignments must be a plain object",
      "assignments",
    );
  }

  const partByKeyLower = new Map<string, NormalizedSplitPartSpec>();
  for (const part of validatedParts.parts) {
    partByKeyLower.set(part.partKey.toLowerCase(), part);
  }

  const assignedByPartIndex = new Map<number, string[]>();
  for (let i = 0; i < validatedParts.parts.length; i += 1) {
    assignedByPartIndex.set(i, []);
  }

  const assignedItemIds = new Set<string>();
  const reassignments: SlotAdminSplitReassignment[] = [];

  const assignmentKeys = Object.keys(assignmentsInput).sort((a, b) => a.localeCompare(b));
  for (const itemId of assignmentKeys) {
    if (FORBIDDEN_KEYS.has(itemId)) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENTS,
        `Forbidden key "${itemId}" in assignments`,
        `assignments.${itemId}`,
      );
    }

    const item = itemsById.get(itemId);
    if (!item) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.UNKNOWN_ASSIGNMENT_ITEM,
        `Assignment references unknown item id "${itemId}"`,
        `assignments.${itemId}`,
        { itemId },
      );
    }

    if (!item.active) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INACTIVE_ASSIGNMENT_ITEM,
        `Assignment references inactive item id "${itemId}"`,
        `assignments.${itemId}`,
        { itemId },
      );
    }

    const rawTarget = assignmentsInput[itemId];
    let targetPart: NormalizedSplitPartSpec | undefined;

    if (typeof rawTarget === "number") {
      if (isSafeIntegerInRange(rawTarget, 0, validatedParts.partCount - 1)) {
        targetPart = validatedParts.parts[rawTarget];
      }
    } else if (typeof rawTarget === "string") {
      const trimmedTarget = rawTarget.trim().toLowerCase();
      targetPart = partByKeyLower.get(trimmedTarget);
    }

    if (!targetPart) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENT_TARGET,
        `Invalid target part for item "${itemId}"`,
        `assignments.${itemId}`,
        { itemId, target: rawTarget },
      );
    }

    assignedByPartIndex.get(targetPart.partIndex)!.push(itemId);
    assignedItemIds.add(itemId);
    reassignments.push({
      itemId,
      kind: item.kind,
      fromSlotId: parent.slotId,
      toPartKey: targetPart.partKey,
      toPartIndex: targetPart.partIndex,
      toOrderIndex: targetPart.orderIndex,
    });
  }

  const orphanedIds: string[] = [];
  for (const [itemId, item] of itemsById.entries()) {
    if (item.active && !assignedItemIds.has(itemId)) {
      orphanedIds.push(itemId);
    }
  }
  if (orphanedIds.length > 0) {
    orphanedIds.sort((a, b) => a.localeCompare(b));
    fail(
      SLOT_ADMIN_SPLIT_ERROR_CODES.ORPHANED_ACTIVE_ITEM,
      `Active items must all be assigned to a child part; orphaned: ${orphanedIds.join(", ")}`,
      "assignments",
      { orphanedItemIds: orphanedIds },
    );
  }

  const children: SlotAdminSplitChildSpec[] = [];
  for (const part of validatedParts.parts) {
    const ids = assignedByPartIndex.get(part.partIndex)!.slice().sort((a, b) => a.localeCompare(b));
    if (ids.length > part.capacity) {
      fail(
        SLOT_ADMIN_SPLIT_ERROR_CODES.CHILD_CAPACITY_EXCEEDED,
        `Child part "${part.partKey}" assigned ${ids.length} items, exceeding capacity ${part.capacity}`,
        `parts[${part.partIndex}]`,
        { partKey: part.partKey, assignedCount: ids.length, capacity: part.capacity },
      );
    }
    children.push({
      partIndex: part.partIndex,
      partKey: part.partKey,
      parentSlotId: parent.slotId,
      eventId: parent.eventId,
      label: part.label,
      capacity: part.capacity,
      durationSeconds: part.durationSeconds,
      orderIndex: part.orderIndex,
      assignedItemIds: ids,
      assignedCount: ids.length,
      remainingCapacity: part.capacity - ids.length,
    });
  }

  inactiveItemIds.sort((a, b) => a.localeCompare(b));
  reassignments.sort((a, b) => a.itemId.localeCompare(b.itemId));

  return deepFreeze({
    ok: true,
    parentSlotId: parent.slotId,
    eventId: parent.eventId,
    totalParts: validatedParts.partCount,
    totalCapacity: validatedParts.totalCapacity,
    totalDurationSeconds: validatedParts.totalDurationSeconds,
    currentEventSlotCount: input.currentEventSlotCount,
    resultingEventSlotCount,
    maxEventSlots,
    activeItemCount: assignedItemIds.size,
    assignedItemCount: assignedItemIds.size,
    ignoredInactiveItemIds: inactiveItemIds,
    children,
    reassignments,
  });
}

/**
 * Non-throwing wrapper around `planSlotAdminSplit` returning a deeply frozen evaluation result.
 */
export function evaluateSlotAdminSplitPlan(
  input: SlotAdminSplitPlanInput,
): SlotAdminSplitEvaluation {
  try {
    const plan = planSlotAdminSplit(input);
    return deepFreeze({
      allowed: true,
      code: "OK",
      message: "Slot split plan allowed",
      issues: [],
      plan,
    });
  } catch (err) {
    if (err instanceof SlotAdminSplitPlanError) {
      return deepFreeze({
        allowed: false,
        code: err.code,
        message: err.message,
        issues: err.issues,
        plan: null,
      });
    }
    return deepFreeze({
      allowed: false,
      code: SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
      message: err instanceof Error ? err.message : "Invalid split plan input",
      issues: [
        {
          code: SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
          message: err instanceof Error ? err.message : "Invalid split plan input",
        },
      ],
      plan: null,
    });
  }
}

/**
 * Asserts that a slot split plan is allowed; returns the deeply frozen plan or throws `SlotAdminSplitPlanError`.
 */
export function assertSlotAdminSplitAllowed(
  input: SlotAdminSplitPlanInput,
): SlotAdminSplitPlan {
  return planSlotAdminSplit(input);
}
