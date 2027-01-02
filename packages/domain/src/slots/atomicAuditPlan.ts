/**
 * MIG-0657 U01g — pure preflight and audit snapshot planning for SA-065..068.
 * This is not a D1 mutation executor: the host retains row/version/snapshot
 * CAS, operation/actor authorization, atomic audit+Queue, and postcommit.
 * Keep its first-failure message and audit delta identical to CURRENT.
 */
export type SlotAtomicMutationStatus = "available" | "reserved" | "submitted";

export function buildSlotAtomicAuditPlan<
  Row extends { id: string; version: number; updated_at: number },
  Patch extends object,
>(
  mutations: readonly {
    rows: readonly Row[];
    patch: Patch;
    statusGuard?: SlotAtomicMutationStatus;
  }[],
  now: number,
): {
  updates: Array<{
    rows: readonly Row[];
    patch: Patch;
    statusGuard?: SlotAtomicMutationStatus;
    expectedChanges: number;
  }>;
  auditDeltas: Array<{
    targetId: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }>;
} {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("slot_mutation_invalid_timestamp");
  }
  const auditedIds = new Set<string>();
  const updates: Array<{
    rows: readonly Row[];
    patch: Patch;
    statusGuard?: SlotAtomicMutationStatus;
    expectedChanges: number;
  }> = [];
  const auditDeltas: Array<{
    targetId: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }> = [];
  for (const mutation of mutations) {
    if (!Array.isArray(mutation.rows) || mutation.rows.length === 0) continue;
    const capturedRows: Row[] = [];
    for (let index = 0; index < mutation.rows.length; index += 1) {
      if (!Object.hasOwn(mutation.rows, index)) {
        throw new Error("slot_mutation_invalid_row");
      }
      const rawRow = mutation.rows[index];
      if (!rawRow || typeof rawRow !== "object") {
        throw new Error("slot_mutation_invalid_row");
      }
      const row = { ...rawRow };
      if (typeof row.id !== "string" || row.id.length === 0) {
        throw new Error("slot_mutation_invalid_row");
      }
      if (!Number.isSafeInteger(row.version) || row.version < 0 || row.version >= Number.MAX_SAFE_INTEGER) {
        throw new Error("slot_mutation_invalid_version");
      }
      if (auditedIds.has(row.id)) {
        throw new Error("同一枠を複数の更新に含めることはできません。");
      }
      auditedIds.add(row.id);
      capturedRows.push(row);
    }
    const definedPatch = Object.fromEntries(
      Object.entries(mutation.patch).filter(([, value]) => value !== undefined),
    );
    updates.push({
      rows: capturedRows,
      patch: definedPatch as Patch,
      statusGuard: mutation.statusGuard,
      expectedChanges: capturedRows.length,
    });
    for (const row of capturedRows) {
      auditDeltas.push({
        targetId: row.id,
        before: { ...row },
        after: {
          ...row,
          ...definedPatch,
          id: row.id,
          updated_at: now,
          version: row.version + 1,
        },
      });
    }
  }
  if (updates.length === 0) {
    throw new Error("更新対象の枠がありません。");
  }
  return { updates, auditDeltas };
}
