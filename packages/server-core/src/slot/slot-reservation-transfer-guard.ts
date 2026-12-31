/**
 * Pure, deterministic, zero-external-dependency slot reservation transfer guard
 * for slot reserve/release/extend/merge APIs (SA-065..068).
 *
 * Micro-unit: MIG-0657-u15
 */

export const SLOT_RESERVATION_TRANSFER_GUARD_VERSION = "1.0.0" as const;

export const DEFAULT_MAX_TRANSFER_HOPS = 3;
export const DEFAULT_TRANSFER_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_ACTIVE_RESERVATIONS_PER_EVENT = 3;

export const KNOWN_RESERVATION_STATUSES = Object.freeze([
  "active",
  "released",
  "expired",
  "merged",
  "cancelled",
] as const);

export const ALLOWED_SOURCE_STATUSES = Object.freeze(["active"] as const);

export const TRANSFER_DENIAL_CODES = Object.freeze([
  "INVALID_INPUT",
  "INVALID_TIMESTAMP",
  "INVALID_QUOTA",
  "INVALID_POLICY",
  "EVENT_FROZEN",
  "SLOT_LOCKED",
  "SOURCE_NOT_ACTIVE",
  "LEASE_EXPIRED",
  "UNAUTHORIZED_ACTOR",
  "SELF_TRANSFER",
  "RECIPIENT_SUSPENDED",
  "RECIPIENT_INELIGIBLE",
  "RECIPIENT_QUOTA_EXCEEDED",
  "HOP_LIMIT_EXCEEDED",
  "COOLDOWN_NOT_ELAPSED",
] as const);

export type SlotReservationStatus = (typeof KNOWN_RESERVATION_STATUSES)[number];
export type TransferDenialCode = (typeof TRANSFER_DENIAL_CODES)[number];
export type TransferActorRole = "owner" | "admin";

export interface SlotReservationSnapshot {
  readonly reservationId: string;
  readonly slotId: string;
  readonly eventId: string;
  readonly ownerId: string;
  readonly status: SlotReservationStatus;
  readonly leaseExpiresAtMs: number;
  readonly transferHopCount: number;
  readonly lastTransferredAtMs?: number | null;
}

export interface SlotTransferActor {
  readonly actorId: string;
  readonly isAdmin?: boolean;
  readonly adminOverride?: boolean;
  readonly overrideReason?: string | null;
}

export interface SlotTransferRecipient {
  readonly userId: string;
  readonly eligible: boolean;
  readonly suspended: boolean;
  readonly activeReservationsInEvent: number;
}

export interface SlotTransferPolicy {
  readonly maxTransferHops?: number;
  readonly cooldownMs?: number;
  readonly maxActiveReservationsPerEvent?: number;
  readonly eventFrozen?: boolean;
  readonly slotLocked?: boolean;
  readonly requireOverrideReasonForAdmin?: boolean;
}

export interface SlotReservationTransferInput {
  readonly reservation: SlotReservationSnapshot;
  readonly actor: SlotTransferActor;
  readonly recipient: SlotTransferRecipient;
  readonly nowMs: number;
  readonly policy?: SlotTransferPolicy;
  readonly requestId?: string | null;
}

export interface SlotReservationTransferAudit {
  readonly reservationId: string;
  readonly slotId: string;
  readonly eventId: string;
  readonly fromOwnerId: string;
  readonly toOwnerId: string;
  readonly actorId: string;
  readonly actorRole: TransferActorRole;
  readonly adminOverride: boolean;
  readonly overrideReason: string | null;
  readonly previousHopCount: number;
  readonly nextHopCount: number;
  readonly evaluatedAtMs: number;
  readonly requestId: string | null;
  readonly guardVersion: string;
}

export interface SlotReservationTransferPlan {
  readonly reservationId: string;
  readonly slotId: string;
  readonly eventId: string;
  readonly previousOwnerId: string;
  readonly newOwnerId: string;
  readonly hopCount: number;
  readonly lastTransferredAtMs: number;
  readonly leaseExpiresAtMs: number;
  readonly remainingLeaseMs: number;
  readonly actorRole: TransferActorRole;
  readonly adminOverride: boolean;
  readonly audit: SlotReservationTransferAudit;
}

export interface SlotReservationTransferAllowed {
  readonly allowed: true;
  readonly code: null;
  readonly reason: null;
  readonly plan: SlotReservationTransferPlan;
}

export interface SlotReservationTransferDenied {
  readonly allowed: false;
  readonly code: TransferDenialCode;
  readonly reason: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export type SlotReservationTransferDecision =
  | SlotReservationTransferAllowed
  | SlotReservationTransferDenied;

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Object.isFrozen(value)) {
    return value;
  }
  const propNames = Reflect.ownKeys(value as object);
  for (const name of propNames) {
    const prop = (value as Record<PropertyKey, unknown>)[name];
    if (prop !== null && typeof prop === "object") {
      deepFreeze(prop);
    }
  }
  return Object.freeze(value);
}

export class SlotReservationTransferError extends Error {
  readonly code: TransferDenialCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: TransferDenialCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SlotReservationTransferError";
    this.code = code;
    this.details = deepFreeze({ ...details });
    Object.setPrototypeOf(this, SlotReservationTransferError.prototype);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value >= 1;
}

function isKnownStatus(value: unknown): value is SlotReservationStatus {
  return (
    typeof value === "string" &&
    (KNOWN_RESERVATION_STATUSES as readonly string[]).includes(value)
  );
}

function deny(
  code: TransferDenialCode,
  reason: string,
  details: Record<string, unknown> = {},
): SlotReservationTransferDenied {
  return deepFreeze({
    allowed: false as const,
    code,
    reason,
    details: { ...details },
  });
}

function normalizeOptionalBoolean(
  value: unknown,
  defaultValue: boolean,
): { ok: true; value: boolean } | { ok: false } {
  if (value === undefined) {
    return { ok: true, value: defaultValue };
  }
  if (typeof value === "boolean") {
    return { ok: true, value };
  }
  return { ok: false };
}

/**
 * Evaluates whether a slot reservation ownership transfer is permitted.
 * Pure, deterministic, never mutates inputs, fails closed on invalid inputs,
 * and returns a deeply frozen decision object.
 */
export function evaluateSlotReservationTransfer(
  input: SlotReservationTransferInput,
): SlotReservationTransferDecision {
  if (!isPlainRecord(input)) {
    return deny("INVALID_INPUT", "Transfer input must be a plain object.");
  }

  const nowMs = input.nowMs;
  if (!isNonNegativeSafeInteger(nowMs)) {
    return deny(
      "INVALID_TIMESTAMP",
      "nowMs must be a non-negative safe integer timestamp in milliseconds.",
      { field: "nowMs" },
    );
  }

  // Validate requestId if provided
  let requestId: string | null = null;
  if (input.requestId !== undefined && input.requestId !== null) {
    if (!isNonEmptyString(input.requestId)) {
      return deny(
        "INVALID_INPUT",
        "requestId must be a non-empty string when provided.",
        { field: "requestId" },
      );
    }
    requestId = input.requestId.trim();
  }

  // Validate policy
  if (input.policy !== undefined && !isPlainRecord(input.policy)) {
    return deny("INVALID_POLICY", "policy must be a plain object when provided.");
  }
  const rawPolicy: Record<string, unknown> = isPlainRecord(input.policy)
    ? input.policy
    : {};

  const maxTransferHops =
    rawPolicy.maxTransferHops === undefined
      ? DEFAULT_MAX_TRANSFER_HOPS
      : rawPolicy.maxTransferHops;
  if (!isNonNegativeSafeInteger(maxTransferHops)) {
    return deny(
      "INVALID_POLICY",
      "policy.maxTransferHops must be a non-negative safe integer.",
      { field: "policy.maxTransferHops" },
    );
  }

  const cooldownMs =
    rawPolicy.cooldownMs === undefined
      ? DEFAULT_TRANSFER_COOLDOWN_MS
      : rawPolicy.cooldownMs;
  if (!isNonNegativeSafeInteger(cooldownMs)) {
    return deny(
      "INVALID_POLICY",
      "policy.cooldownMs must be a non-negative safe integer.",
      { field: "policy.cooldownMs" },
    );
  }

  const maxActiveReservationsPerEvent =
    rawPolicy.maxActiveReservationsPerEvent === undefined
      ? DEFAULT_MAX_ACTIVE_RESERVATIONS_PER_EVENT
      : rawPolicy.maxActiveReservationsPerEvent;
  if (!isPositiveSafeInteger(maxActiveReservationsPerEvent)) {
    return deny(
      "INVALID_QUOTA",
      "policy.maxActiveReservationsPerEvent must be a positive safe integer.",
      { field: "policy.maxActiveReservationsPerEvent" },
    );
  }

  const eventFrozenCheck = normalizeOptionalBoolean(rawPolicy.eventFrozen, false);
  if (!eventFrozenCheck.ok) {
    return deny("INVALID_POLICY", "policy.eventFrozen must be a boolean.", {
      field: "policy.eventFrozen",
    });
  }
  const slotLockedCheck = normalizeOptionalBoolean(rawPolicy.slotLocked, false);
  if (!slotLockedCheck.ok) {
    return deny("INVALID_POLICY", "policy.slotLocked must be a boolean.", {
      field: "policy.slotLocked",
    });
  }
  const requireOverrideReasonCheck = normalizeOptionalBoolean(
    rawPolicy.requireOverrideReasonForAdmin,
    false,
  );
  if (!requireOverrideReasonCheck.ok) {
    return deny(
      "INVALID_POLICY",
      "policy.requireOverrideReasonForAdmin must be a boolean.",
      { field: "policy.requireOverrideReasonForAdmin" },
    );
  }

  // Validate reservation snapshot
  const reservation = input.reservation;
  if (!isPlainRecord(reservation)) {
    return deny("INVALID_INPUT", "reservation must be a plain object.", {
      field: "reservation",
    });
  }
  if (!isNonEmptyString(reservation.reservationId)) {
    return deny("INVALID_INPUT", "reservation.reservationId must be a non-empty string.", {
      field: "reservation.reservationId",
    });
  }
  if (!isNonEmptyString(reservation.slotId)) {
    return deny("INVALID_INPUT", "reservation.slotId must be a non-empty string.", {
      field: "reservation.slotId",
    });
  }
  if (!isNonEmptyString(reservation.eventId)) {
    return deny("INVALID_INPUT", "reservation.eventId must be a non-empty string.", {
      field: "reservation.eventId",
    });
  }
  if (!isNonEmptyString(reservation.ownerId)) {
    return deny("INVALID_INPUT", "reservation.ownerId must be a non-empty string.", {
      field: "reservation.ownerId",
    });
  }
  if (!isKnownStatus(reservation.status)) {
    return deny("INVALID_INPUT", "reservation.status is not a recognized status.", {
      field: "reservation.status",
    });
  }
  if (!isNonNegativeSafeInteger(reservation.leaseExpiresAtMs)) {
    return deny(
      "INVALID_TIMESTAMP",
      "reservation.leaseExpiresAtMs must be a non-negative safe integer.",
      { field: "reservation.leaseExpiresAtMs" },
    );
  }
  if (!isNonNegativeSafeInteger(reservation.transferHopCount)) {
    return deny(
      "INVALID_INPUT",
      "reservation.transferHopCount must be a non-negative safe integer.",
      { field: "reservation.transferHopCount" },
    );
  }

  let lastTransferredAtMs: number | null = null;
  if (
    reservation.lastTransferredAtMs !== undefined &&
    reservation.lastTransferredAtMs !== null
  ) {
    if (!isNonNegativeSafeInteger(reservation.lastTransferredAtMs)) {
      return deny(
        "INVALID_TIMESTAMP",
        "reservation.lastTransferredAtMs must be a non-negative safe integer or null.",
        { field: "reservation.lastTransferredAtMs" },
      );
    }
    if (reservation.lastTransferredAtMs > nowMs) {
      return deny(
        "INVALID_TIMESTAMP",
        "reservation.lastTransferredAtMs cannot be in the future relative to nowMs.",
        {
          field: "reservation.lastTransferredAtMs",
          lastTransferredAtMs: reservation.lastTransferredAtMs,
          nowMs,
        },
      );
    }
    lastTransferredAtMs = reservation.lastTransferredAtMs;
  }

  // Validate actor
  const actor = input.actor;
  if (!isPlainRecord(actor)) {
    return deny("INVALID_INPUT", "actor must be a plain object.", {
      field: "actor",
    });
  }
  if (!isNonEmptyString(actor.actorId)) {
    return deny("INVALID_INPUT", "actor.actorId must be a non-empty string.", {
      field: "actor.actorId",
    });
  }
  const isAdminCheck = normalizeOptionalBoolean(actor.isAdmin, false);
  if (!isAdminCheck.ok) {
    return deny("INVALID_INPUT", "actor.isAdmin must be a boolean.", {
      field: "actor.isAdmin",
    });
  }
  const adminOverrideCheck = normalizeOptionalBoolean(actor.adminOverride, false);
  if (!adminOverrideCheck.ok) {
    return deny("INVALID_INPUT", "actor.adminOverride must be a boolean.", {
      field: "actor.adminOverride",
    });
  }
  let overrideReason: string | null = null;
  if (actor.overrideReason !== undefined && actor.overrideReason !== null) {
    if (!isNonEmptyString(actor.overrideReason)) {
      return deny(
        "INVALID_INPUT",
        "actor.overrideReason must be a non-empty string when provided.",
        { field: "actor.overrideReason" },
      );
    }
    overrideReason = actor.overrideReason.trim();
  }

  // Validate recipient
  const recipient = input.recipient;
  if (!isPlainRecord(recipient)) {
    return deny("INVALID_INPUT", "recipient must be a plain object.", {
      field: "recipient",
    });
  }
  if (!isNonEmptyString(recipient.userId)) {
    return deny("INVALID_INPUT", "recipient.userId must be a non-empty string.", {
      field: "recipient.userId",
    });
  }
  if (typeof recipient.eligible !== "boolean") {
    return deny("INVALID_INPUT", "recipient.eligible must be a boolean.", {
      field: "recipient.eligible",
    });
  }
  if (typeof recipient.suspended !== "boolean") {
    return deny("INVALID_INPUT", "recipient.suspended must be a boolean.", {
      field: "recipient.suspended",
    });
  }
  if (!isNonNegativeSafeInteger(recipient.activeReservationsInEvent)) {
    return deny(
      "INVALID_QUOTA",
      "recipient.activeReservationsInEvent must be a non-negative safe integer.",
      { field: "recipient.activeReservationsInEvent" },
    );
  }

  const reservationId = reservation.reservationId.trim();
  const slotId = reservation.slotId.trim();
  const eventId = reservation.eventId.trim();
  const ownerId = reservation.ownerId.trim();
  const actorId = actor.actorId.trim();
  const recipientId = recipient.userId.trim();
  const isAdmin = isAdminCheck.value;
  const requestedAdminOverride = adminOverrideCheck.value;

  // Policy lock/freeze checks
  if (eventFrozenCheck.value) {
    return deny("EVENT_FROZEN", "Event is frozen; slot reservation transfers are disabled.", {
      eventId,
      slotId,
      reservationId,
    });
  }
  if (slotLockedCheck.value) {
    return deny("SLOT_LOCKED", "Slot is locked; slot reservation transfers are disabled.", {
      eventId,
      slotId,
      reservationId,
    });
  }

  // Source reservation status check
  if (!(ALLOWED_SOURCE_STATUSES as readonly string[]).includes(reservation.status)) {
    return deny(
      "SOURCE_NOT_ACTIVE",
      `Source reservation must be active to transfer (got '${reservation.status}').`,
      { reservationId, status: reservation.status },
    );
  }

  // Lease expiration check (at exact expiry instant lease is expired)
  if (reservation.leaseExpiresAtMs <= nowMs) {
    return deny(
      "LEASE_EXPIRED",
      "Source reservation lease has expired and cannot be transferred.",
      {
        reservationId,
        leaseExpiresAtMs: reservation.leaseExpiresAtMs,
        nowMs,
      },
    );
  }

  // Authorization check: owner or explicit admin override
  const isOwner = actorId === ownerId;
  const isAdminOverride = isAdmin && requestedAdminOverride;

  if (!isOwner && !isAdminOverride) {
    return deny(
      "UNAUTHORIZED_ACTOR",
      "Actor must own the reservation or act with an explicit admin override.",
      { reservationId, actorId, ownerId, isAdmin, adminOverride: requestedAdminOverride },
    );
  }

  if (isAdminOverride && requireOverrideReasonCheck.value && overrideReason === null) {
    return deny(
      "UNAUTHORIZED_ACTOR",
      "Admin override requires a non-empty overrideReason under current policy.",
      { reservationId, actorId },
    );
  }

  // Self-transfer check
  if (recipientId === ownerId) {
    return deny(
      "SELF_TRANSFER",
      "Recipient must be different from the current reservation owner.",
      { reservationId, ownerId, recipientId },
    );
  }

  // Recipient standing checks
  if (recipient.suspended) {
    return deny(
      "RECIPIENT_SUSPENDED",
      "Recipient account is suspended and cannot receive slot reservations.",
      { reservationId, recipientId },
    );
  }
  if (!recipient.eligible) {
    return deny(
      "RECIPIENT_INELIGIBLE",
      "Recipient is not eligible to receive slot reservations for this event.",
      { reservationId, eventId, recipientId },
    );
  }

  // Recipient per-event active reservation quota check
  if (recipient.activeReservationsInEvent >= maxActiveReservationsPerEvent) {
    return deny(
      "RECIPIENT_QUOTA_EXCEEDED",
      "Recipient has reached the per-event active reservation quota.",
      {
        reservationId,
        eventId,
        recipientId,
        activeReservationsInEvent: recipient.activeReservationsInEvent,
        maxActiveReservationsPerEvent,
      },
    );
  }

  // Transfer hop limit check
  if (reservation.transferHopCount >= maxTransferHops) {
    return deny(
      "HOP_LIMIT_EXCEEDED",
      "Reservation has reached the maximum allowed number of transfers.",
      {
        reservationId,
        transferHopCount: reservation.transferHopCount,
        maxTransferHops,
      },
    );
  }

  // Cooldown check (boundary: elapsed === cooldownMs is allowed)
  if (lastTransferredAtMs !== null) {
    const elapsedMs = nowMs - lastTransferredAtMs;
    if (elapsedMs < cooldownMs) {
      return deny(
        "COOLDOWN_NOT_ELAPSED",
        "Transfer cooldown window since the last transfer has not elapsed.",
        {
          reservationId,
          lastTransferredAtMs,
          nowMs,
          elapsedMs,
          cooldownMs,
          retryAfterMs: cooldownMs - elapsedMs,
        },
      );
    }
  }

  // Overflow safety for incremented hop count
  if (reservation.transferHopCount >= Number.MAX_SAFE_INTEGER) {
    return deny(
      "INVALID_INPUT",
      "reservation.transferHopCount cannot be incremented safely.",
      { field: "reservation.transferHopCount" },
    );
  }

  const actorRole: TransferActorRole = isAdminOverride ? "admin" : "owner";
  const nextHopCount = reservation.transferHopCount + 1;

  const audit: SlotReservationTransferAudit = {
    reservationId,
    slotId,
    eventId,
    fromOwnerId: ownerId,
    toOwnerId: recipientId,
    actorId,
    actorRole,
    adminOverride: isAdminOverride,
    overrideReason: isAdminOverride ? overrideReason : null,
    previousHopCount: reservation.transferHopCount,
    nextHopCount,
    evaluatedAtMs: nowMs,
    requestId,
    guardVersion: SLOT_RESERVATION_TRANSFER_GUARD_VERSION,
  };

  const plan: SlotReservationTransferPlan = {
    reservationId,
    slotId,
    eventId,
    previousOwnerId: ownerId,
    newOwnerId: recipientId,
    hopCount: nextHopCount,
    lastTransferredAtMs: nowMs,
    leaseExpiresAtMs: reservation.leaseExpiresAtMs,
    remainingLeaseMs: reservation.leaseExpiresAtMs - nowMs,
    actorRole,
    adminOverride: isAdminOverride,
    audit,
  };

  return deepFreeze({
    allowed: true as const,
    code: null,
    reason: null,
    plan,
  });
}

/**
 * Evaluates a slot reservation transfer and returns the deeply frozen transfer plan,
 * or throws a `SlotReservationTransferError` if denied.
 */
export function assertSlotReservationTransferAllowed(
  input: SlotReservationTransferInput,
): SlotReservationTransferPlan {
  const decision = evaluateSlotReservationTransfer(input);
  if (!decision.allowed) {
    throw new SlotReservationTransferError(
      decision.code,
      decision.reason,
      decision.details,
    );
  }
  return decision.plan;
}
