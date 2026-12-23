import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import {
  actorSnapshotFromRow,
  actorXPairKey,
  readCanonicalPreloadedActorJson,
} from "@flamenode/server-core/audit/logger";
import { AuditMutationError, mutateWithAudit } from "@flamenode/server-core/audit/mutate";

test("actorXPairKey does not collide across NUL delimiters", () => {
  const k1 = actorXPairKey("a", "b\u0000c");
  const k2 = actorXPairKey("a\u0000b", "c");
  assert.notEqual(k1, k2);
  assert.equal(actorXPairKey("admin-1", "  Alice "), actorXPairKey("admin-1", "alice"));
});

test("readCanonicalPreloadedActorJson rejects prototype-inherited properties while accepting own canonical entries", () => {
  const canonical = JSON.stringify(actorSnapshotFromRow(null));
  const inherited = Object.create({ "admin-1": canonical });
  assert.equal(
    readCanonicalPreloadedActorJson({ actorSnapshotJsonById: inherited }, "admin-1"),
    null,
  );

  const ownPlain = { "admin-1": canonical };
  assert.equal(
    readCanonicalPreloadedActorJson({ actorSnapshotJsonById: ownPlain }, "admin-1"),
    canonical,
  );
});

test("mutateWithAudit rejects non-safe-integer or negative expectedMutationChanges fail-fast", async () => {
  const fakeDb = {
    all: async () => {
      throw new Error("should not query DB before validating expectedMutationChanges");
    },
    batch: async () => {
      throw new Error("should not execute batch before validating expectedMutationChanges");
    },
    run: (s) => ({ getSQL: () => s, toSQL: () => ({ sql: 'SELECT 1', params: [] }), execute: async () => ({}), _prepare: () => ({}) }),
  };
  const audit = {
    actor_user_id: "admin-1",
    action: "update",
    table_name: "events",
    target_id: "ev-1",
  };
  const stmt = sql`UPDATE events SET title = 'x' WHERE id = 'ev-1'`;
  for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, [Number.NaN], [-1], [1.5]]) {
    await assert.rejects(
      () =>
        mutateWithAudit(fakeDb, {
          mutationStatements: [stmt],
          expectedMutationChanges: bad,
          audits: [audit],
        }),
      AuditMutationError,
    );
  }
});

test("mutateWithAudit freezes statement arrays before await to prevent TOCTOU injection", async () => {
  const stmt1 = sql`UPDATE events SET title = 'x' WHERE id = 'ev-1'`;
  const stmt2 = sql`DELETE FROM events WHERE id = 'ev-2'`;
  const mutableStatements = [stmt1];
  let batchSize = 0;

  const fakeDb = {
    dialect: {
      sqlToQuery: () => ({ sql: "UPDATE events SET title = ? WHERE id = ?", params: ["x", "ev-1"] }),
    },
    select: () => ({
      from: () => ({
        where: () => ({
          get: async () => {
            // Mutate caller's array during async audit preparation
            mutableStatements.push(stmt2);
            return { auditLoggingEnabled: 1, auditRetentionDays: 90, auditLogViewEvents: 0 };
          },
        }),
      }),
    }),
    all: async () => [{ id: "admin-1", name: "Admin", email: null, role: "admin", image: null }],
    batch: async (items) => {
      batchSize = items.length;
      return items.map(() => ({ success: true, meta: { changes: 1 } }));
    },
    run: (s) => ({ getSQL: () => s, toSQL: () => ({ sql: 'SELECT 1', params: [] }), execute: async () => ({}), _prepare: () => ({}) }),
  };

  await mutateWithAudit(fakeDb, {
    mutationStatements: mutableStatements,
    expectedMutationChanges: 1,
    preloaded: {
      actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
    },
    audits: [
      {
        actor_user_id: "admin-1",
        action: "update",
        table_name: "events",
        target_id: "ev-1",
      },
    ],
  });

  // 1 mutation + 1 assertChanges + 1 auditInsert + 1 auditAssertion = 4 items (not 5)
  assert.equal(batchSize, 4);
});
