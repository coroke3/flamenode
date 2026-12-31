import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ALLOWED_SOURCE_STATUSES,
  DEFAULT_MAX_ACTIVE_RESERVATIONS_PER_EVENT,
  DEFAULT_MAX_TRANSFER_HOPS,
  DEFAULT_TRANSFER_COOLDOWN_MS,
  KNOWN_RESERVATION_STATUSES,
  SLOT_RESERVATION_TRANSFER_GUARD_VERSION,
  SlotReservationTransferError,
  TRANSFER_DENIAL_CODES,
  assertSlotReservationTransferAllowed,
  evaluateSlotReservationTransfer,
} from "../src/slot/slot-reservation-transfer-guard.ts";

const BASE_NOW_MS = 1_798_700_000_000;
const BASE_EXPIRES_MS = BASE_NOW_MS + 300_000;

function makeBaseInput(overrides = {}) {
  return {
    reservation: {
      reservationId: "res-1001",
      slotId: "slot-42",
      eventId: "evt-2026",
      ownerId: "user-alice",
      status: "active",
      leaseExpiresAtMs: BASE_EXPIRES_MS,
      transferHopCount: 0,
      lastTransferredAtMs: null,
      ...(overrides.reservation ?? {}),
    },
    actor: {
      actorId: "user-alice",
      ...(overrides.actor ?? {}),
    },
    recipient: {
      userId: "user-bob",
      eligible: true,
      suspended: false,
      activeReservationsInEvent: 0,
      ...(overrides.recipient ?? {}),
    },
    nowMs: overrides.nowMs ?? BASE_NOW_MS,
    ...(overrides.policy !== undefined ? { policy: overrides.policy } : {}),
    ...(overrides.requestId !== undefined ? { requestId: overrides.requestId } : {}),
  };
}

describe("slot-reservation-transfer-guard constants", () => {
  it("01: exports expected guard version", () => {
    assert.equal(SLOT_RESERVATION_TRANSFER_GUARD_VERSION, "1.0.0");
  });

  it("02: exports expected default thresholds", () => {
    assert.equal(DEFAULT_MAX_TRANSFER_HOPS, 3);
    assert.equal(DEFAULT_TRANSFER_COOLDOWN_MS, 60_000);
    assert.equal(DEFAULT_MAX_ACTIVE_RESERVATIONS_PER_EVENT, 3);
  });

  it("03: exports frozen status and denial code lists", () => {
    assert.equal(Object.isFrozen(KNOWN_RESERVATION_STATUSES), true);
    assert.equal(Object.isFrozen(ALLOWED_SOURCE_STATUSES), true);
    assert.equal(Object.isFrozen(TRANSFER_DENIAL_CODES), true);
    assert.deepEqual(ALLOWED_SOURCE_STATUSES, ["active"]);
    assert.equal(TRANSFER_DENIAL_CODES.includes("SELF_TRANSFER"), true);
    assert.equal(TRANSFER_DENIAL_CODES.includes("LEASE_EXPIRED"), true);
  });
});

describe("owner happy-path transfers", () => {
  it("04: allows valid owner transfer with default policy", () => {
    const decision = evaluateSlotReservationTransfer(makeBaseInput());
    assert.equal(decision.allowed, true);
    assert.equal(decision.code, null);
    assert.equal(decision.reason, null);
    assert.equal(decision.plan.previousOwnerId, "user-alice");
    assert.equal(decision.plan.newOwnerId, "user-bob");
    assert.equal(decision.plan.hopCount, 1);
    assert.equal(decision.plan.lastTransferredAtMs, BASE_NOW_MS);
    assert.equal(decision.plan.leaseExpiresAtMs, BASE_EXPIRES_MS);
    assert.equal(decision.plan.remainingLeaseMs, 300_000);
    assert.equal(decision.plan.actorRole, "owner");
    assert.equal(decision.plan.adminOverride, false);
  });

  it("05: populates audit summary accurately for owner transfer", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({ requestId: "  req-abc-123  " }),
    );
    assert.equal(decision.allowed, true);
    assert.deepEqual(decision.plan.audit, {
      reservationId: "res-1001",
      slotId: "slot-42",
      eventId: "evt-2026",
      fromOwnerId: "user-alice",
      toOwnerId: "user-bob",
      actorId: "user-alice",
      actorRole: "owner",
      adminOverride: false,
      overrideReason: null,
      previousHopCount: 0,
      nextHopCount: 1,
      evaluatedAtMs: BASE_NOW_MS,
      requestId: "req-abc-123",
      guardVersion: SLOT_RESERVATION_TRANSFER_GUARD_VERSION,
    });
  });

  it("06: allows transfer with null requestId", () => {
    const decision = evaluateSlotReservationTransfer(makeBaseInput({ requestId: null }));
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.audit.requestId, null);
  });

  it("07: trims leading and trailing whitespace on identifiers", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: {
          reservationId: "  res-1  ",
          slotId: " slot-2 ",
          eventId: " evt-3 ",
          ownerId: " user-alice ",
        },
        actor: { actorId: "user-alice" },
        recipient: { userId: "  user-bob  " },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.reservationId, "res-1");
    assert.equal(decision.plan.slotId, "slot-2");
    assert.equal(decision.plan.eventId, "evt-3");
    assert.equal(decision.plan.previousOwnerId, "user-alice");
    assert.equal(decision.plan.newOwnerId, "user-bob");
  });

  it("08: allows transfer when lastTransferredAtMs is undefined", () => {
    const input = makeBaseInput();
    delete input.reservation.lastTransferredAtMs;
    const decision = evaluateSlotReservationTransfer(input);
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.hopCount, 1);
  });
});

describe("admin override & actor authorization", () => {
  it("09: allows transfer by admin with explicit adminOverride", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: {
          actorId: "admin-1",
          isAdmin: true,
          adminOverride: true,
          overrideReason: "support ticket #42",
        },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.actorRole, "admin");
    assert.equal(decision.plan.adminOverride, true);
    assert.equal(decision.plan.audit.overrideReason, "support ticket #42");
  });

  it("10: allows admin override without reason when policy does not require it", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true, adminOverride: true },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.actorRole, "admin");
    assert.equal(decision.plan.audit.overrideReason, null);
  });

  it("11: denies admin override without reason when requireOverrideReasonForAdmin is true", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true, adminOverride: true },
        policy: { requireOverrideReasonForAdmin: true },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "UNAUTHORIZED_ACTOR");
  });

  it("12: allows admin override with reason when requireOverrideReasonForAdmin is true", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: {
          actorId: "admin-1",
          isAdmin: true,
          adminOverride: true,
          overrideReason: "owner unavailable",
        },
        policy: { requireOverrideReasonForAdmin: true },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.audit.overrideReason, "owner unavailable");
  });

  it("13: denies admin who omits adminOverride flag", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "UNAUTHORIZED_ACTOR");
  });

  it("14: denies admin with adminOverride explicitly false", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true, adminOverride: false },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "UNAUTHORIZED_ACTOR");
  });

  it("15: denies non-admin who sets adminOverride true", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "user-charlie", isAdmin: false, adminOverride: true },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "UNAUTHORIZED_ACTOR");
  });

  it("16: denies unrelated regular user", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "user-charlie" },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "UNAUTHORIZED_ACTOR");
  });

  it("17: treats owner who is also admin without override flag as owner role", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: {
          actorId: "user-alice",
          isAdmin: true,
          adminOverride: false,
          overrideReason: "ignored",
        },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.actorRole, "owner");
    assert.equal(decision.plan.adminOverride, false);
    assert.equal(decision.plan.audit.overrideReason, null);
  });

  it("18: allows owner who is also admin with explicit override flag as admin role", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: {
          actorId: "user-alice",
          isAdmin: true,
          adminOverride: true,
          overrideReason: "forced handover",
        },
      }),
    );
    assert.equal(decision.allowed, true);
    assert.equal(decision.plan.actorRole, "admin");
    assert.equal(decision.plan.adminOverride, true);
    assert.equal(decision.plan.audit.overrideReason, "forced handover");
  });
});

describe("self-transfer denial", () => {
  it("19: denies owner transferring to self", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        recipient: { userId: "user-alice" },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "SELF_TRANSFER");
  });

  it("20: denies self-transfer masked by whitespace", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        recipient: { userId: "  user-alice  " },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "SELF_TRANSFER");
  });

  it("21: denies admin overriding transfer to existing owner", () => {
    const decision = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true, adminOverride: true },
        recipient: { userId: "user-alice" },
      }),
    );
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "SELF_TRANSFER");
  });
});

describe("source reservation status checks", () => {
  it("22: denies released reservation", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { status: "released" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "SOURCE_NOT_ACTIVE");
  });

  it("23: denies expired reservation status", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { status: "expired" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "SOURCE_NOT_ACTIVE");
  });

  it("24: denies merged reservation status", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { status: "merged" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "SOURCE_NOT_ACTIVE");
  });

  it("25: denies cancelled reservation status", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { status: "cancelled" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "SOURCE_NOT_ACTIVE");
  });

  it("26: fails closed on unknown reservation status", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { status: "pending" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });
});

describe("lease expiration boundaries", () => {
  it("27: allows transfer with 1ms remaining on lease", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        nowMs: BASE_EXPIRES_MS - 1,
        reservation: { leaseExpiresAtMs: BASE_EXPIRES_MS },
      }),
    );
    assert.equal(d.allowed, true);
    assert.equal(d.plan.remainingLeaseMs, 1);
  });

  it("28: denies transfer at exact lease expiration instant", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        nowMs: BASE_EXPIRES_MS,
        reservation: { leaseExpiresAtMs: BASE_EXPIRES_MS },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "LEASE_EXPIRED");
  });

  it("29: denies transfer after lease expiration", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        nowMs: BASE_EXPIRES_MS + 10_000,
        reservation: { leaseExpiresAtMs: BASE_EXPIRES_MS },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "LEASE_EXPIRED");
  });

  it("30: denies expired lease even with admin override", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true, adminOverride: true },
        nowMs: BASE_EXPIRES_MS,
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "LEASE_EXPIRED");
  });
});

describe("recipient eligibility, suspension & quota checks", () => {
  it("31: denies suspended recipient", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { suspended: true } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "RECIPIENT_SUSPENDED");
  });

  it("32: denies ineligible recipient", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { eligible: false } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "RECIPIENT_INELIGIBLE");
  });

  it("33: prioritizes suspension denial when recipient is both suspended and ineligible", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { suspended: true, eligible: false } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "RECIPIENT_SUSPENDED");
  });

  it("34: allows recipient one below default per-event quota", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { activeReservationsInEvent: 2 } }),
    );
    assert.equal(d.allowed, true);
  });

  it("35: denies recipient at default per-event quota", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { activeReservationsInEvent: 3 } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "RECIPIENT_QUOTA_EXCEEDED");
  });

  it("36: denies recipient exceeding custom per-event quota", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        recipient: { activeReservationsInEvent: 1 },
        policy: { maxActiveReservationsPerEvent: 1 },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "RECIPIENT_QUOTA_EXCEEDED");
    assert.equal(d.details.maxActiveReservationsPerEvent, 1);
  });

  it("37: allows recipient below higher custom per-event quota", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        recipient: { activeReservationsInEvent: 4 },
        policy: { maxActiveReservationsPerEvent: 5 },
      }),
    );
    assert.equal(d.allowed, true);
  });
});

describe("frozen event and locked slot checks", () => {
  it("38: denies transfer when event is frozen", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { eventFrozen: true } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "EVENT_FROZEN");
  });

  it("39: denies transfer when slot is locked", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { slotLocked: true } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "SLOT_LOCKED");
  });

  it("40: denies frozen event even with admin override", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        actor: { actorId: "admin-1", isAdmin: true, adminOverride: true },
        policy: { eventFrozen: true },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "EVENT_FROZEN");
  });

  it("41: prioritizes EVENT_FROZEN over SLOT_LOCKED when both true", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { eventFrozen: true, slotLocked: true } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "EVENT_FROZEN");
  });
});

describe("transfer hop count limits", () => {
  it("42: increments hopCount from 2 to 3 when maxTransferHops is 3", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { transferHopCount: 2 } }),
    );
    assert.equal(d.allowed, true);
    assert.equal(d.plan.hopCount, 3);
    assert.equal(d.plan.audit.previousHopCount, 2);
    assert.equal(d.plan.audit.nextHopCount, 3);
  });

  it("43: denies transfer when hopCount equals maxTransferHops", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { transferHopCount: 3 } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "HOP_LIMIT_EXCEEDED");
  });

  it("44: denies transfer when hopCount exceeds maxTransferHops", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { transferHopCount: 5 } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "HOP_LIMIT_EXCEEDED");
  });

  it("45: denies all transfers when maxTransferHops is 0", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { maxTransferHops: 0 } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "HOP_LIMIT_EXCEEDED");
  });

  it("46: allows transfer under custom higher maxTransferHops", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { transferHopCount: 4 },
        policy: { maxTransferHops: 5 },
      }),
    );
    assert.equal(d.allowed, true);
    assert.equal(d.plan.hopCount, 5);
  });
});

describe("cooldown window boundaries", () => {
  it("47: denies transfer when elapsed is 0ms and cooldown is positive", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { lastTransferredAtMs: BASE_NOW_MS },
        policy: { cooldownMs: 60_000 },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "COOLDOWN_NOT_ELAPSED");
    assert.equal(d.details.retryAfterMs, 60_000);
  });

  it("48: denies transfer 1ms before cooldown elapses", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { lastTransferredAtMs: BASE_NOW_MS - 59_999 },
        policy: { cooldownMs: 60_000 },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "COOLDOWN_NOT_ELAPSED");
    assert.equal(d.details.retryAfterMs, 1);
  });

  it("49: allows transfer at exact cooldown boundary", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { lastTransferredAtMs: BASE_NOW_MS - 60_000 },
        policy: { cooldownMs: 60_000 },
      }),
    );
    assert.equal(d.allowed, true);
  });

  it("50: allows transfer after cooldown window has elapsed", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { lastTransferredAtMs: BASE_NOW_MS - 120_000 },
        policy: { cooldownMs: 60_000 },
      }),
    );
    assert.equal(d.allowed, true);
  });

  it("51: allows immediate re-transfer when cooldownMs is 0", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { lastTransferredAtMs: BASE_NOW_MS },
        policy: { cooldownMs: 0 },
      }),
    );
    assert.equal(d.allowed, true);
  });

  it("52: fails closed when lastTransferredAtMs is in the future", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { lastTransferredAtMs: BASE_NOW_MS + 1 },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });
});

describe("fail-closed malformed input validation", () => {
  it("53: denies null input", () => {
    const d = evaluateSlotReservationTransfer(null);
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });

  it("54: denies array input", () => {
    const d = evaluateSlotReservationTransfer([]);
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });

  it("55: denies non-plain object input", () => {
    class CustomInput {}
    const d = evaluateSlotReservationTransfer(new CustomInput());
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });

  it("56: denies NaN nowMs", () => {
    const d = evaluateSlotReservationTransfer(makeBaseInput({ nowMs: Number.NaN }));
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });

  it("57: denies Infinity nowMs", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ nowMs: Number.POSITIVE_INFINITY }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });

  it("58: denies negative nowMs", () => {
    const d = evaluateSlotReservationTransfer(makeBaseInput({ nowMs: -1 }));
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });

  it("59: denies fractional nowMs", () => {
    const d = evaluateSlotReservationTransfer(makeBaseInput({ nowMs: BASE_NOW_MS + 0.5 }));
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });

  it("60: denies invalid reservation.leaseExpiresAtMs", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { leaseExpiresAtMs: "2026-12-31" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });

  it("61: denies invalid reservation.lastTransferredAtMs type", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { lastTransferredAtMs: "yesterday" } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_TIMESTAMP");
  });

  it("62: denies blank reservationId", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ reservation: { reservationId: "   " } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });

  it("63: denies blank actorId", () => {
    const d = evaluateSlotReservationTransfer(makeBaseInput({ actor: { actorId: "" } }));
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });

  it("64: denies blank recipient userId", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { userId: "  " } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });

  it("65: denies negative recipient activeReservationsInEvent", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { activeReservationsInEvent: -1 } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_QUOTA");
  });

  it("66: denies zero policy.maxActiveReservationsPerEvent", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { maxActiveReservationsPerEvent: 0 } }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_QUOTA");
  });

  it("67: denies negative policy.maxTransferHops and cooldownMs", () => {
    const d1 = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { maxTransferHops: -1 } }),
    );
    const d2 = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { cooldownMs: -100 } }),
    );
    assert.equal(d1.code, "INVALID_POLICY");
    assert.equal(d2.code, "INVALID_POLICY");
  });

  it("68: denies non-boolean recipient.eligible / suspended and policy flags", () => {
    const d1 = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { eligible: "true" } }),
    );
    const d2 = evaluateSlotReservationTransfer(
      makeBaseInput({ recipient: { suspended: 0 } }),
    );
    const d3 = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { eventFrozen: "yes" } }),
    );
    assert.equal(d1.code, "INVALID_INPUT");
    assert.equal(d2.code, "INVALID_INPUT");
    assert.equal(d3.code, "INVALID_POLICY");
  });

  it("69: denies MAX_SAFE_INTEGER transferHopCount overflow", () => {
    const d = evaluateSlotReservationTransfer(
      makeBaseInput({
        reservation: { transferHopCount: Number.MAX_SAFE_INTEGER },
        policy: { maxTransferHops: Number.MAX_SAFE_INTEGER },
      }),
    );
    assert.equal(d.allowed, false);
    assert.equal(d.code, "HOP_LIMIT_EXCEEDED");
  });

  it("70: denies blank requestId when explicitly passed", () => {
    const d = evaluateSlotReservationTransfer(makeBaseInput({ requestId: "   " }));
    assert.equal(d.allowed, false);
    assert.equal(d.code, "INVALID_INPUT");
  });
});

describe("assertSlotReservationTransferAllowed, determinism & immutability", () => {
  it("71: assert returns frozen plan on allowed transfer", () => {
    const plan = assertSlotReservationTransferAllowed(makeBaseInput());
    assert.equal(plan.newOwnerId, "user-bob");
    assert.equal(Object.isFrozen(plan), true);
    assert.equal(Object.isFrozen(plan.audit), true);
  });

  it("72: assert throws SlotReservationTransferError on denied transfer", () => {
    assert.throws(
      () => assertSlotReservationTransferAllowed(makeBaseInput({ recipient: { suspended: true } })),
      (err) => {
        assert.equal(err instanceof Error, true);
        assert.equal(err instanceof SlotReservationTransferError, true);
        assert.equal(err.name, "SlotReservationTransferError");
        assert.equal(err.code, "RECIPIENT_SUSPENDED");
        assert.equal(Object.isFrozen(err.details), true);
        return true;
      },
    );
  });

  it("73: is deterministic across repeated evaluations", () => {
    const input = makeBaseInput({ requestId: "req-det-1" });
    const first = evaluateSlotReservationTransfer(input);
    const second = evaluateSlotReservationTransfer(input);
    assert.deepEqual(first, second);
  });

  it("74: does not mutate inputs and deeply freezes outputs", () => {
    const input = makeBaseInput({ policy: { cooldownMs: 1000 } });
    const snapshot = structuredClone(input);
    const allowed = evaluateSlotReservationTransfer(input);
    assert.deepEqual(input, snapshot);
    assert.equal(Object.isFrozen(allowed), true);
    assert.equal(Object.isFrozen(allowed.plan), true);
    assert.equal(Object.isFrozen(allowed.plan.audit), true);
    assert.throws(() => {
      allowed.plan.hopCount = 999;
    }, TypeError);

    const denied = evaluateSlotReservationTransfer(
      makeBaseInput({ policy: { slotLocked: true } }),
    );
    assert.equal(Object.isFrozen(denied), true);
    assert.equal(Object.isFrozen(denied.details), true);
  });
});
