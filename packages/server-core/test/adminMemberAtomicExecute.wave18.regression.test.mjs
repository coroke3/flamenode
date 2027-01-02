import test from "node:test";
import assert from "node:assert/strict";
import {
  prepareAdminMemberAtomicExecution,
  executeAdminMemberAtomicCandidate,
} from "../src/video/adminMemberAtomicExecute.ts";

const VALID_SNAPSHOT = JSON.stringify({
  discord_id: null,
  discord_name: null,
  x_user_id: null,
  x_name: null,
  icon_url: null,
});

test("prepareAdminMemberAtomicExecution snapshots plan arrays once so flipping getters cannot swap statements", () => {
  let reads = 0;
  const statements = [{ getSQL: () => ({ sql: "SELECT 1" }) }];
  Object.defineProperty(statements, 0, {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? { getSQL: () => ({ sql: "SELECT 1" }) } : null;
    },
  });

  const prepared = prepareAdminMemberAtomicExecution({
    videoId: "v1",
    actorUserId: "u1",
    callerQueryCount: 0,
    preloaded: {
      settings: {},
      actorSnapshotJsonById: { u1: VALID_SNAPSHOT },
    },
    assembly: {
      noOp: false,
      budget: { withinLimit: true },
      targets: [],
      queue: { statements: [], expectedChanges: [], acceptedTargetCount: 0 },
      plan: {
        statements,
        expectedChanges: [1],
        audits: [{ strict: true, actor_user_id: "u1", target_id: "v1" }],
      },
    },
  });

  assert.equal(reads, 1);
  assert.ok(prepared);
  assert.notEqual(prepared.mutationStatements[0], null);
});

test("prepareAdminMemberAtomicExecution rejects inherited or array actorSnapshotJsonById lookups", () => {
  const base = {
    videoId: "v1",
    callerQueryCount: 0,
    assembly: {
      noOp: true,
      budget: null,
      targets: [],
      queue: { statements: [], expectedChanges: [], acceptedTargetCount: 0 },
      plan: { statements: [], expectedChanges: [], audits: [] },
    },
  };

  assert.throws(
    () =>
      prepareAdminMemberAtomicExecution({
        ...base,
        actorUserId: "0",
        preloaded: {
          settings: {},
          actorSnapshotJsonById: [VALID_SNAPSHOT],
        },
      }),
    RangeError,
  );

  const inherited = Object.create({ u1: VALID_SNAPSHOT });
  assert.throws(
    () =>
      prepareAdminMemberAtomicExecution({
        ...base,
        actorUserId: "u1",
        preloaded: { settings: {}, actorSnapshotJsonById: inherited },
      }),
    RangeError,
  );
});

test("executeAdminMemberAtomicCandidate reads item.getSQL only once when rebinding read-only plan", async () => {
  let getSqlReads = 0;
  const stmt = {
    get getSQL() {
      getSqlReads += 1;
      return getSqlReads === 1 ? () => ({ sql: "UPDATE t SET a = 1" }) : null;
    },
  };
  const db = {
    run: (sql) => sql,
    batch: async () => [{ meta: { changes: 1 } }],
  };

  try {
    await executeAdminMemberAtomicCandidate(
      db,
      {
        videoId: "v1",
        actorUserId: "u1",
        callerQueryCount: 0,
        preloaded: {
          settings: {},
          actorSnapshotJsonById: { u1: VALID_SNAPSHOT },
        },
        assembly: {
          noOp: false,
          budget: { withinLimit: true },
          targets: [],
          queue: { statements: [], expectedChanges: [], acceptedTargetCount: 0 },
          plan: {
            statements: [stmt],
            expectedChanges: [1],
            audits: [{ strict: true, actor_user_id: "u1", target_id: "v1" }],
          },
        },
      },
      undefined,
      { rebindReadOnlyPlan: true },
    );
  } catch (err) {
    assert.notEqual(err?.name, "TypeError");
  }
  assert.equal(getSqlReads, 1);
});
