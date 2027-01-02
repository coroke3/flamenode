import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_RESTORABLE_ACTIONS,
  DEFAULT_SUPPORTED_SCHEMA_VERSIONS,
  DEFAULT_RETENTION_TTL_MS,
  DEFAULT_MAX_PATCH_KEYS,
  DEFAULT_MAX_SNAPSHOT_BYTES,
  DEFAULT_IGNORED_DRIFT_FIELDS,
  DEFAULT_PROTECTED_FIELDS,
  isPlainObject,
  normalizeAction,
  isNonEmptyString,
  buildForeignKeyKey,
  canonicalJsonStringify,
  utf8ByteLength,
  estimateSnapshotBytes,
  computeSnapshotFingerprint,
  deepEqual,
  checkRestorableEligibility,
  detectConcurrencyDrift,
  checkForeignKeyReadiness,
  computeRestorePatch,
  evaluateAuditRestorePrecheck,
} from '../src/audit/audit-restore-precheck-guard.ts';

const NOW_MS = Date.parse('2027-01-02T07:00:00.000Z');
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function makeEntry(overrides = {}) {
  return {
    id: 'aud_001',
    entityType: 'registration',
    entityId: 'reg_100',
    action: 'UPDATE',
    actorId: 'usr_admin',
    createdAtMs: NOW_MS - ONE_DAY_MS,
    schemaVersion: 1,
    beforeSnapshot: { id: 'reg_100', status: 'confirmed', note: 'initial', updatedAt: 100 },
    afterSnapshot: { id: 'reg_100', status: 'cancelled', note: 'changed', updatedAt: 200 },
    ...overrides,
  };
}

describe('audit-restore-precheck-guard: helpers', () => {
  it('isPlainObject accepts plain objects and null-prototype objects', () => {
    assert.equal(isPlainObject({ a: 1 }), true);
    assert.equal(isPlainObject(Object.create(null)), true);
  });

  it('isPlainObject rejects primitives, null, arrays, dates, and class instances', () => {
    assert.equal(isPlainObject(null), false);
    assert.equal(isPlainObject(undefined), false);
    assert.equal(isPlainObject('str'), false);
    assert.equal(isPlainObject(42), false);
    assert.equal(isPlainObject([]), false);
    assert.equal(isPlainObject(new Date()), false);
    assert.equal(isPlainObject(new Map()), false);
  });

  it('normalizeAction trims and uppercases action strings', () => {
    assert.equal(normalizeAction('  update '), 'UPDATE');
    assert.equal(normalizeAction('soft_delete'), 'SOFT_DELETE');
  });

  it('isNonEmptyString distinguishes valid strings from blank/non-strings', () => {
    assert.equal(isNonEmptyString('abc'), true);
    assert.equal(isNonEmptyString('   '), false);
    assert.equal(isNonEmptyString(''), false);
    assert.equal(isNonEmptyString(null), false);
    assert.equal(isNonEmptyString(123), false);
  });

  it('buildForeignKeyKey formats composite lookup key', () => {
    assert.equal(buildForeignKeyKey('event', 'evt_1'), 'event:evt_1');
  });

  it('canonicalJsonStringify sorts object keys deterministically', () => {
    const a = canonicalJsonStringify({ b: 2, a: 1, c: { z: 9, y: 8 } });
    const b = canonicalJsonStringify({ c: { y: 8, z: 9 }, a: 1, b: 2 });
    assert.equal(a, b);
    assert.equal(a, '{"a":1,"b":2,"c":{"y":8,"z":9}}');
  });

  it('canonicalJsonStringify omits undefined object properties', () => {
    assert.equal(canonicalJsonStringify({ a: 1, b: undefined }), '{"a":1}');
  });

  it('canonicalJsonStringify handles arrays with nested objects', () => {
    assert.equal(canonicalJsonStringify([{ b: 1, a: 2 }, null, true]), '[{"a":2,"b":1},null,true]');
  });

  it('canonicalJsonStringify returns null for circular references', () => {
    const obj = { a: 1 };
    obj.self = obj;
    assert.equal(canonicalJsonStringify(obj), null);
  });

  it('canonicalJsonStringify returns null for functions, symbols, bigints, and non-finite numbers', () => {
    assert.equal(canonicalJsonStringify({ f: () => {} }), null);
    assert.equal(canonicalJsonStringify({ s: Symbol('x') }), null);
    assert.equal(canonicalJsonStringify({ b: BigInt(10) }), null);
    assert.equal(canonicalJsonStringify({ n: Number.NaN }), null);
    assert.equal(canonicalJsonStringify({ n: Number.POSITIVE_INFINITY }), null);
  });

  it('canonicalJsonStringify returns null when nesting exceeds MAX_TRAVERSAL_DEPTH', () => {
    let deep = { leaf: true };
    for (let i = 0; i < 20; i += 1) {
      deep = { child: deep };
    }
    assert.equal(canonicalJsonStringify(deep), null);
  });

  it('utf8ByteLength computes ASCII and multi-byte UTF-8 lengths accurately', () => {
    assert.equal(utf8ByteLength('abc'), 3);
    assert.equal(utf8ByteLength('é'), 2);
    assert.equal(utf8ByteLength('あ'), 3);
    assert.equal(utf8ByteLength('😀'), 4);
  });

  it('estimateSnapshotBytes returns byte length or null on invalid input', () => {
    const size = estimateSnapshotBytes({ title: 'あ' });
    assert.equal(size, utf8ByteLength('{"title":"あ"}'));
    assert.equal(estimateSnapshotBytes({ bad: () => 1 }), null);
  });

  it('computeSnapshotFingerprint is deterministic regardless of key order', () => {
    const h1 = computeSnapshotFingerprint({ b: 2, a: 1 });
    const h2 = computeSnapshotFingerprint({ a: 1, b: 2 });
    assert.equal(h1, h2);
    assert.match(h1, /^[0-9a-f]{8}$/);
  });

  it('computeSnapshotFingerprint returns invalid for non-serializable snapshots', () => {
    assert.equal(computeSnapshotFingerprint({ bad: Number.NaN }), 'invalid');
  });

  it('computeSnapshotFingerprint handles null and undefined snapshots', () => {
    assert.equal(computeSnapshotFingerprint(null), computeSnapshotFingerprint(undefined));
    assert.match(computeSnapshotFingerprint(null), /^[0-9a-f]{8}$/);
  });

  it('deepEqual handles primitives, NaN, arrays, and nested objects', () => {
    assert.equal(deepEqual(1, 1), true);
    assert.equal(deepEqual(Number.NaN, Number.NaN), true);
    assert.equal(deepEqual([1, { a: 2 }], [1, { a: 2 }]), true);
    assert.equal(deepEqual([1, 2], [2, 1]), false);
    assert.equal(deepEqual({ a: 1, b: undefined }, { a: 1 }), true);
    assert.equal(deepEqual({ a: 1 }, { a: 2 }), false);
    assert.equal(deepEqual({ a: 1 }, [1]), false);
    assert.equal(deepEqual(null, {}), false);
  });

  it('exports expected policy constants', () => {
    assert.ok(DEFAULT_RESTORABLE_ACTIONS.includes('UPDATE'));
    assert.ok(DEFAULT_SUPPORTED_SCHEMA_VERSIONS.includes(1));
    assert.equal(DEFAULT_RETENTION_TTL_MS, 90 * ONE_DAY_MS);
    assert.equal(DEFAULT_MAX_PATCH_KEYS, 200);
    assert.equal(DEFAULT_MAX_SNAPSHOT_BYTES, 65_536);
    assert.ok(DEFAULT_IGNORED_DRIFT_FIELDS.includes('updatedAt'));
    assert.ok(DEFAULT_PROTECTED_FIELDS.includes('id'));
  });
});

describe('audit-restore-precheck-guard: action allowlist', () => {
  for (const action of DEFAULT_RESTORABLE_ACTIONS) {
    it(`allows default restorable action: ${action}`, () => {
      const issues = checkRestorableEligibility(makeEntry({ action }), { nowMs: NOW_MS });
      assert.equal(issues.length, 0);
    });
  }

  it('normalizes lowercase and padded action names against allowlist', () => {
    const issues = checkRestorableEligibility(makeEntry({ action: '  soft_delete  ' }), { nowMs: NOW_MS });
    assert.equal(issues.length, 0);
  });

  for (const action of ['CREATE', 'READ', 'LOGIN', 'LOGOUT', 'AUDIT_RESTORE', 'EXPORT']) {
    it(`rejects non-restorable action: ${action}`, () => {
      const issues = checkRestorableEligibility(makeEntry({ action }), { nowMs: NOW_MS });
      assert.ok(issues.some((i) => i.code === 'ACTION_NOT_RESTORABLE'));
    });
  }

  it('supports custom restorableActions override', () => {
    const issues = checkRestorableEligibility(makeEntry({ action: 'CUSTOM_FIX' }), {
      nowMs: NOW_MS,
      restorableActions: ['custom_fix'],
    });
    assert.equal(issues.length, 0);
  });

  it('rejects default action when excluded from custom restorableActions', () => {
    const issues = checkRestorableEligibility(makeEntry({ action: 'DELETE' }), {
      nowMs: NOW_MS,
      restorableActions: ['UPDATE'],
    });
    assert.ok(issues.some((i) => i.code === 'ACTION_NOT_RESTORABLE'));
  });
});

describe('audit-restore-precheck-guard: entry & timestamp validation', () => {
  it('rejects non-object entry', () => {
    const issues = checkRestorableEligibility(null, { nowMs: NOW_MS });
    assert.equal(issues[0].code, 'INVALID_ENTRY');
  });

  it('rejects missing entry id', () => {
    const issues = checkRestorableEligibility(makeEntry({ id: '' }), { nowMs: NOW_MS });
    assert.equal(issues[0].code, 'INVALID_ENTRY');
  });

  it('rejects missing entityType', () => {
    const issues = checkRestorableEligibility(makeEntry({ entityType: '   ' }), { nowMs: NOW_MS });
    assert.equal(issues[0].code, 'INVALID_ENTRY');
  });

  it('rejects missing entityId', () => {
    const issues = checkRestorableEligibility(makeEntry({ entityId: '' }), { nowMs: NOW_MS });
    assert.equal(issues[0].code, 'INVALID_ENTRY');
  });

  it('rejects empty action', () => {
    const issues = checkRestorableEligibility(makeEntry({ action: '' }), { nowMs: NOW_MS });
    assert.equal(issues[0].code, 'INVALID_ENTRY');
  });

  it('rejects non-finite nowMs', () => {
    const issues = checkRestorableEligibility(makeEntry(), { nowMs: Number.NaN });
    assert.ok(issues.some((i) => i.code === 'INVALID_NOW_MS'));
  });

  it('rejects non-finite createdAtMs', () => {
    const issues = checkRestorableEligibility(makeEntry({ createdAtMs: Number.POSITIVE_INFINITY }), {
      nowMs: NOW_MS,
    });
    assert.ok(issues.some((i) => i.code === 'INVALID_TIMESTAMP'));
  });

  it('rejects future createdAtMs relative to nowMs', () => {
    const issues = checkRestorableEligibility(makeEntry({ createdAtMs: NOW_MS + 1000 }), {
      nowMs: NOW_MS,
    });
    assert.ok(issues.some((i) => i.code === 'INVALID_TIMESTAMP'));
  });
});

describe('audit-restore-precheck-guard: snapshot integrity', () => {
  it('rejects null beforeSnapshot', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: null }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'MISSING_BEFORE_SNAPSHOT'));
  });

  it('rejects undefined beforeSnapshot', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: undefined }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'MISSING_BEFORE_SNAPSHOT'));
  });

  it('rejects empty object beforeSnapshot', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: {} }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'MISSING_BEFORE_SNAPSHOT'));
  });

  it('rejects array beforeSnapshot as corrupt', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: ['a'] }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_BEFORE_SNAPSHOT'));
  });

  it('rejects string beforeSnapshot as corrupt', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: '{"a":1}' }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_BEFORE_SNAPSHOT'));
  });

  it('rejects circular beforeSnapshot as corrupt', () => {
    const bad = { a: 1 };
    bad.self = bad;
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: bad }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_BEFORE_SNAPSHOT'));
  });

  it('rejects beforeSnapshot with NaN values as corrupt', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: { count: Number.NaN } }), {
      nowMs: NOW_MS,
    });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_BEFORE_SNAPSHOT'));
  });

  it('rejects beforeSnapshot with function values as corrupt', () => {
    const issues = checkRestorableEligibility(makeEntry({ beforeSnapshot: { fn: () => 1 } }), {
      nowMs: NOW_MS,
    });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_BEFORE_SNAPSHOT'));
  });

  it('rejects beforeSnapshot exceeding maxSnapshotBytes', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ beforeSnapshot: { payload: 'x'.repeat(200) } }),
      { nowMs: NOW_MS, maxSnapshotBytes: 100 },
    );
    assert.ok(issues.some((i) => i.code === 'SNAPSHOT_TOO_LARGE' && i.field === 'beforeSnapshot'));
  });

  it('accepts beforeSnapshot exactly at maxSnapshotBytes boundary', () => {
    const snap = { p: 'abcd' };
    const exactBytes = estimateSnapshotBytes(snap);
    const issues = checkRestorableEligibility(
      makeEntry({ beforeSnapshot: snap, afterSnapshot: null }),
      {
        nowMs: NOW_MS,
        maxSnapshotBytes: exactBytes,
      },
    );
    assert.equal(issues.length, 0);
  });

  it('rejects non-object afterSnapshot as corrupt', () => {
    const issues = checkRestorableEligibility(makeEntry({ afterSnapshot: ['oops'] }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_AFTER_SNAPSHOT'));
  });

  it('rejects circular afterSnapshot as corrupt', () => {
    const bad = { x: 1 };
    bad.self = bad;
    const issues = checkRestorableEligibility(makeEntry({ afterSnapshot: bad }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'CORRUPT_AFTER_SNAPSHOT'));
  });

  it('rejects afterSnapshot exceeding maxSnapshotBytes', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ afterSnapshot: { payload: 'y'.repeat(150) } }),
      { nowMs: NOW_MS, maxSnapshotBytes: 100 },
    );
    assert.ok(issues.some((i) => i.code === 'SNAPSHOT_TOO_LARGE' && i.field === 'afterSnapshot'));
  });
});

describe('audit-restore-precheck-guard: schema version compatibility', () => {
  it('accepts schema version 1', () => {
    const issues = checkRestorableEligibility(makeEntry({ schemaVersion: 1 }), { nowMs: NOW_MS });
    assert.equal(issues.length, 0);
  });

  it('accepts schema version 2', () => {
    const issues = checkRestorableEligibility(makeEntry({ schemaVersion: 2 }), { nowMs: NOW_MS });
    assert.equal(issues.length, 0);
  });

  it('rejects schema version 0', () => {
    const issues = checkRestorableEligibility(makeEntry({ schemaVersion: 0 }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'INCOMPATIBLE_SCHEMA_VERSION'));
  });

  it('rejects unsupported schema version 3', () => {
    const issues = checkRestorableEligibility(makeEntry({ schemaVersion: 3 }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'INCOMPATIBLE_SCHEMA_VERSION'));
  });

  it('rejects non-integer schema version', () => {
    const issues = checkRestorableEligibility(makeEntry({ schemaVersion: 1.5 }), { nowMs: NOW_MS });
    assert.ok(issues.some((i) => i.code === 'INCOMPATIBLE_SCHEMA_VERSION'));
  });

  it('supports custom supportedSchemaVersions list', () => {
    const issues = checkRestorableEligibility(makeEntry({ schemaVersion: 3 }), {
      nowMs: NOW_MS,
      supportedSchemaVersions: [2, 3],
    });
    assert.equal(issues.length, 0);
  });
});

describe('audit-restore-precheck-guard: retention TTL', () => {
  it('accepts entry within default 90-day retention window', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ createdAtMs: NOW_MS - 30 * ONE_DAY_MS }),
      { nowMs: NOW_MS },
    );
    assert.equal(issues.length, 0);
  });

  it('accepts entry at exact retention TTL boundary', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ createdAtMs: NOW_MS - DEFAULT_RETENTION_TTL_MS }),
      { nowMs: NOW_MS },
    );
    assert.equal(issues.length, 0);
  });

  it('rejects entry 1ms past retention TTL boundary', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ createdAtMs: NOW_MS - DEFAULT_RETENTION_TTL_MS - 1 }),
      { nowMs: NOW_MS },
    );
    assert.ok(issues.some((i) => i.code === 'RETENTION_EXPIRED'));
  });

  it('enforces custom retentionTtlMs', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ createdAtMs: NOW_MS - 8 * ONE_DAY_MS }),
      { nowMs: NOW_MS, retentionTtlMs: 7 * ONE_DAY_MS },
    );
    assert.ok(issues.some((i) => i.code === 'RETENTION_EXPIRED'));
  });

  it('disables retention check when retentionTtlMs is negative', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ createdAtMs: NOW_MS - 500 * ONE_DAY_MS }),
      { nowMs: NOW_MS, retentionTtlMs: -1 },
    );
    assert.equal(issues.length, 0);
  });
});

describe('audit-restore-precheck-guard: already-restored idempotency', () => {
  it('rejects entry with restoredByAuditId set', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ restoredByAuditId: 'aud_restore_9' }),
      { nowMs: NOW_MS },
    );
    assert.ok(issues.some((i) => i.code === 'ALREADY_RESTORED'));
  });

  it('rejects entry with restoredAtMs set', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ restoredAtMs: NOW_MS - 5000 }),
      { nowMs: NOW_MS },
    );
    assert.ok(issues.some((i) => i.code === 'ALREADY_RESTORED'));
  });

  it('rejects entry with both restoredByAuditId and restoredAtMs set', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ restoredByAuditId: 'aud_r1', restoredAtMs: NOW_MS - 1000 }),
      { nowMs: NOW_MS },
    );
    assert.equal(issues.filter((i) => i.code === 'ALREADY_RESTORED').length, 1);
  });

  it('ignores blank restoredByAuditId and null restoredAtMs', () => {
    const issues = checkRestorableEligibility(
      makeEntry({ restoredByAuditId: '   ', restoredAtMs: null }),
      { nowMs: NOW_MS },
    );
    assert.equal(issues.length, 0);
  });
});

describe('audit-restore-precheck-guard: concurrency drift vs forceOverwrite', () => {
  it('reports no drift when liveRow matches afterSnapshot', () => {
    const res = detectConcurrencyDrift(
      { id: '1', status: 'cancelled', updatedAt: 200 },
      { id: '1', status: 'cancelled', updatedAt: 200 },
    );
    assert.equal(res.drift.hasDrift, false);
    assert.equal(res.drift.requiresForceOverwrite, false);
    assert.equal(res.drift.comparedAgainst, 'afterSnapshot');
    assert.equal(res.issues.length, 0);
  });

  it('ignores default volatile fields such as updatedAt, version, etag', () => {
    const res = detectConcurrencyDrift(
      { id: '1', status: 'cancelled', updatedAt: 200, version: 1, etag: 'v1' },
      { id: '1', status: 'cancelled', updatedAt: 999, version: 5, etag: 'v5' },
    );
    assert.equal(res.drift.hasDrift, false);
    assert.equal(res.issues.length, 0);
  });

  it('detects single field drift and blocks without forceOverwrite', () => {
    const res = detectConcurrencyDrift(
      { id: '1', status: 'cancelled', note: 'a' },
      { id: '1', status: 'pending', note: 'a' },
    );
    assert.equal(res.drift.hasDrift, true);
    assert.equal(res.drift.requiresForceOverwrite, true);
    assert.equal(res.drift.forceOverwriteApplied, false);
    assert.equal(res.drift.diffs.length, 1);
    assert.equal(res.drift.diffs[0].field, 'status');
    assert.equal(res.issues[0].code, 'CONCURRENCY_DRIFT');
  });

  it('detects multi-field drift sorted alphabetically', () => {
    const res = detectConcurrencyDrift(
      { z: 1, a: 2, m: 3 },
      { z: 9, a: 8, m: 3 },
    );
    assert.deepEqual(res.drift.diffs.map((d) => d.field), ['a', 'z']);
  });

  it('detects nested object and array drift', () => {
    const res = detectConcurrencyDrift(
      { meta: { role: 'user' }, tags: ['a', 'b'] },
      { meta: { role: 'admin' }, tags: ['a', 'c'] },
    );
    assert.deepEqual(res.drift.diffs.map((d) => d.field), ['meta', 'tags']);
  });

  it('detects extra field present only in liveRow', () => {
    const res = detectConcurrencyDrift({ id: '1' }, { id: '1', extra: true });
    assert.equal(res.drift.hasDrift, true);
    assert.equal(res.drift.diffs[0].field, 'extra');
  });

  it('allows drift when forceOverwrite is true and records warning', () => {
    const res = detectConcurrencyDrift(
      { id: '1', status: 'cancelled' },
      { id: '1', status: 'pending' },
      { forceOverwrite: true },
    );
    assert.equal(res.drift.hasDrift, true);
    assert.equal(res.drift.requiresForceOverwrite, true);
    assert.equal(res.drift.forceOverwriteApplied, true);
    assert.equal(res.issues.length, 0);
    assert.equal(res.warnings[0].code, 'CONCURRENCY_DRIFT');
  });

  it('respects custom ignoredDriftFields list', () => {
    const res = detectConcurrencyDrift(
      { id: '1', status: 'a', cachedAt: 1 },
      { id: '1', status: 'a', cachedAt: 2 },
      { ignoredDriftFields: ['cachedAt'] },
    );
    assert.equal(res.drift.hasDrift, false);
    assert.equal(res.drift.checkedFields, 2);
  });

  it('skips drift when liveRow is null (deleted row recreate)', () => {
    const res = detectConcurrencyDrift({ id: '1' }, null);
    assert.equal(res.drift.comparedAgainst, 'skipped_no_live_row');
    assert.equal(res.issues.length, 0);
  });

  it('flags MISSING_AFTER_SNAPSHOT when liveRow exists and afterSnapshot is missing', () => {
    const res = detectConcurrencyDrift(null, { id: '1', status: 'a' });
    assert.equal(res.drift.comparedAgainst, 'skipped_missing_after_snapshot');
    assert.equal(res.drift.requiresForceOverwrite, true);
    assert.equal(res.issues[0].code, 'MISSING_AFTER_SNAPSHOT');
  });

  it('warns instead of failing on missing afterSnapshot when forceOverwrite is true', () => {
    const res = detectConcurrencyDrift(null, { id: '1', status: 'a' }, { forceOverwrite: true });
    assert.equal(res.issues.length, 0);
    assert.equal(res.warnings[0].code, 'MISSING_AFTER_SNAPSHOT');
    assert.equal(res.drift.forceOverwriteApplied, true);
  });

  it('skips missing afterSnapshot error when requireAfterSnapshotForLiveRow is false', () => {
    const res = detectConcurrencyDrift(null, { id: '1' }, { requireAfterSnapshotForLiveRow: false });
    assert.equal(res.issues.length, 0);
    assert.equal(res.warnings.length, 0);
  });

  it('flags CORRUPT_LIVE_ROW for non-serializable liveRow', () => {
    const res = detectConcurrencyDrift({ id: '1' }, { bad: () => {} });
    assert.equal(res.issues[0].code, 'CORRUPT_LIVE_ROW');
  });
});

describe('audit-restore-precheck-guard: foreign-key readiness', () => {
  it('passes when no foreign keys are required', () => {
    const res = checkForeignKeyReadiness([], {});
    assert.equal(res.results.length, 0);
    assert.equal(res.issues.length, 0);
  });

  it('passes when required parent FK exists and is active', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'eventId', targetType: 'event', targetId: 'evt_1' }],
      { 'event:evt_1': { exists: true, active: true } },
    );
    assert.equal(res.results[0].ready, true);
    assert.equal(res.results[0].status, 'ok');
    assert.equal(res.issues.length, 0);
  });

  it('defaults active=true when omitted on existing parent FK', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'userId', targetType: 'user', targetId: 'usr_1' }],
      { 'user:usr_1': { exists: true } },
    );
    assert.equal(res.results[0].ready, true);
    assert.equal(res.issues.length, 0);
  });

  it('blocks when required parent FK is missing from lookup map', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'eventId', targetType: 'event', targetId: 'evt_missing' }],
      {},
    );
    assert.equal(res.results[0].ready, false);
    assert.equal(res.results[0].status, 'missing');
    assert.equal(res.issues[0].code, 'MISSING_PARENT_FK');
  });

  it('blocks when required parent FK has exists=false', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'eventId', targetType: 'event', targetId: 'evt_2' }],
      { 'event:evt_2': { exists: false, reason: 'Purged' } },
    );
    assert.equal(res.results[0].reason, 'Purged');
    assert.equal(res.issues[0].code, 'MISSING_PARENT_FK');
  });

  it('blocks when required parent FK is deleted', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'eventId', targetType: 'event', targetId: 'evt_3' }],
      { 'event:evt_3': { exists: true, deleted: true } },
    );
    assert.equal(res.results[0].status, 'deleted');
    assert.equal(res.issues[0].code, 'MISSING_PARENT_FK');
  });

  it('blocks when required parent FK is inactive', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'userId', targetType: 'user', targetId: 'usr_9' }],
      { 'user:usr_9': { exists: true, active: false, reason: 'Suspended' } },
    );
    assert.equal(res.results[0].status, 'inactive');
    assert.equal(res.issues[0].code, 'INACTIVE_PARENT_FK');
  });

  it('warns without blocking when optional parent FK is missing', () => {
    const res = checkForeignKeyReadiness(
      [{ field: 'sponsorId', targetType: 'sponsor', targetId: 'sp_1', required: false }],
      {},
    );
    assert.equal(res.results[0].ready, true);
    assert.equal(res.results[0].status, 'optional_missing');
    assert.equal(res.issues.length, 0);
    assert.equal(res.warnings[0].code, 'MISSING_PARENT_FK');
  });

  it('warns without blocking when optional parent FK is inactive or deleted', () => {
    const res = checkForeignKeyReadiness(
      [
        { field: 'aId', targetType: 'a', targetId: '1', required: false },
        { field: 'bId', targetType: 'b', targetId: '2', required: false },
      ],
      {
        'a:1': { exists: true, inactive: true, active: false },
        'b:2': { exists: true, deleted: true },
      },
    );
    assert.equal(res.issues.length, 0);
    assert.equal(res.warnings.length, 2);
  });

  it('evaluates multiple FKs and collects all failures', () => {
    const res = checkForeignKeyReadiness(
      [
        { field: 'eventId', targetType: 'event', targetId: 'evt_1' },
        { field: 'userId', targetType: 'user', targetId: 'usr_1' },
      ],
      {},
    );
    assert.equal(res.issues.length, 2);
  });
});

describe('audit-restore-precheck-guard: patch generation', () => {
  it('generates minimal update patch containing only changed non-protected keys', () => {
    const { patch, issues } = computeRestorePatch(
      { id: 'reg_1', status: 'confirmed', note: 'orig', createdAt: 10 },
      { id: 'reg_1', status: 'cancelled', note: 'orig', createdAt: 10 },
    );
    assert.equal(issues.length, 0);
    assert.equal(patch.operation, 'update');
    assert.deepEqual(patch.fields, { status: 'confirmed' });
    assert.deepEqual(patch.changedKeys, ['status']);
    assert.deepEqual(patch.omittedProtectedKeys, []);
    assert.equal(patch.truncated, false);
  });

  it('omits changed protected fields on update and tracks them', () => {
    const { patch } = computeRestorePatch(
      { id: 'old_id', tenantId: 't_old', status: 'confirmed' },
      { id: 'new_id', tenantId: 't_new', status: 'cancelled' },
    );
    assert.deepEqual(patch.fields, { status: 'confirmed' });
    assert.deepEqual(patch.omittedProtectedKeys, ['id', 'tenantId']);
  });

  it('generates full recreate patch when liveRow is null', () => {
    const before = { id: 'reg_1', status: 'confirmed', note: 'orig' };
    const { patch, issues } = computeRestorePatch(before, null);
    assert.equal(issues.length, 0);
    assert.equal(patch.operation, 'recreate');
    assert.deepEqual(patch.fields, before);
    assert.deepEqual(patch.changedKeys, ['id', 'note', 'status']);
  });

  it('returns noop patch when liveRow already matches beforeSnapshot', () => {
    const { patch, issues } = computeRestorePatch(
      { id: 'reg_1', status: 'confirmed' },
      { id: 'reg_1', status: 'confirmed' },
    );
    assert.equal(issues.length, 0);
    assert.equal(patch.operation, 'noop');
    assert.equal(patch.keyCount, 0);
    assert.deepEqual(patch.fields, {});
  });

  it('supports custom protectedFields list', () => {
    const { patch } = computeRestorePatch(
      { id: '1', immutableCode: 'A', status: 'open' },
      { id: '1', immutableCode: 'B', status: 'closed' },
      { protectedFields: ['immutableCode'] },
    );
    assert.deepEqual(patch.fields, { status: 'open' });
    assert.deepEqual(patch.omittedProtectedKeys, ['immutableCode']);
  });

  it('truncates patch and flags PATCH_LIMIT_EXCEEDED when exceeding maxPatchKeys', () => {
    const before = { f1: 1, f2: 2, f3: 3, f4: 4 };
    const live = { f1: 0, f2: 0, f3: 0, f4: 0 };
    const { patch, issues } = computeRestorePatch(before, live, { maxPatchKeys: 2 });
    assert.equal(patch.truncated, true);
    assert.equal(patch.keyCount, 2);
    assert.deepEqual(patch.changedKeys, ['f1', 'f2']);
    assert.equal(issues[0].code, 'PATCH_LIMIT_EXCEEDED');
  });
});

describe('audit-restore-precheck-guard: evaluateAuditRestorePrecheck integration', () => {
  it('approves clean restore and emits patch + compensating audit metadata', () => {
    const entry = makeEntry({
      parentRefs: [{ field: 'eventId', targetType: 'event', targetId: 'evt_42' }],
    });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: { id: 'reg_100', status: 'cancelled', note: 'changed', updatedAt: 999 },
      fkStatuses: { 'event:evt_42': { exists: true, active: true } },
      restoreActorId: 'usr_ops',
      restoreReason: 'Accidental cancel',
      compensatingAuditId: 'aud_restore_1',
    });

    assert.equal(res.ok, true);
    assert.equal(res.eligible, true);
    assert.equal(res.requiresForceOverwrite, false);
    assert.equal(res.issues.length, 0);
    assert.equal(res.patch?.operation, 'update');
    assert.deepEqual(res.patch?.fields, { note: 'initial', status: 'confirmed', updatedAt: 100 });
    assert.equal(res.compensatingAudit?.id, 'aud_restore_1');
    assert.equal(res.compensatingAudit?.action, 'AUDIT_RESTORE');
    assert.equal(res.compensatingAudit?.sourceAuditId, 'aud_001');
    assert.equal(res.compensatingAudit?.actorId, 'usr_ops');
    assert.equal(res.compensatingAudit?.reason, 'Accidental cancel');
    assert.equal(res.compensatingAudit?.driftDetected, false);
    assert.match(res.compensatingAudit?.beforeSnapshotHash ?? '', /^[0-9a-f]{8}$/);
    assert.match(res.compensatingAudit?.liveSnapshotHash ?? '', /^[0-9a-f]{8}$/);
  });

  it('approves DELETE recreate restore when liveRow is null', () => {
    const entry = makeEntry({
      action: 'DELETE',
      afterSnapshot: null,
    });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: null,
    });
    assert.equal(res.ok, true);
    assert.equal(res.patch?.operation, 'recreate');
    assert.equal(res.compensatingAudit?.liveSnapshotHash, null);
  });

  it('blocks drifted update without forceOverwrite but still exposes drift report', () => {
    const entry = makeEntry();
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: { id: 'reg_100', status: 'archived', note: 'changed', updatedAt: 300 },
    });
    assert.equal(res.ok, false);
    assert.equal(res.eligible, true);
    assert.equal(res.requiresForceOverwrite, true);
    assert.ok(res.issues.some((i) => i.code === 'CONCURRENCY_DRIFT'));
    assert.deepEqual(res.drift.diffs.map((d) => d.field), ['status']);
  });

  it('approves drifted update when forceOverwrite is true', () => {
    const entry = makeEntry();
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: { id: 'reg_100', status: 'archived', note: 'changed', updatedAt: 300 },
      forceOverwrite: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.requiresForceOverwrite, true);
    assert.equal(res.compensatingAudit?.forceOverwrite, true);
    assert.equal(res.compensatingAudit?.driftDetected, true);
    assert.deepEqual(res.compensatingAudit?.driftFields, ['status']);
  });

  it('merges parentRefs from entry and foreignKeys from options', () => {
    const entry = makeEntry({
      parentRefs: [{ field: 'eventId', targetType: 'event', targetId: 'evt_1' }],
    });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: entry.afterSnapshot,
      foreignKeys: [{ field: 'userId', targetType: 'user', targetId: 'usr_1' }],
      fkStatuses: {
        'event:evt_1': { exists: true, active: true },
        'user:usr_1': { exists: false },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.foreignKeys.length, 2);
    assert.ok(res.issues.some((i) => i.code === 'MISSING_PARENT_FK' && i.field === 'userId'));
  });

  it('returns null patch and null compensatingAudit when entry is ineligible', () => {
    const entry = makeEntry({ action: 'LOGIN' });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: entry.afterSnapshot,
    });
    assert.equal(res.ok, false);
    assert.equal(res.eligible, false);
    assert.equal(res.patch, null);
    assert.equal(res.compensatingAudit, null);
  });

  it('emits NO_CHANGES_NEEDED warning when liveRow matches beforeSnapshot', () => {
    const entry = makeEntry({
      beforeSnapshot: { id: 'reg_100', status: 'confirmed' },
      afterSnapshot: { id: 'reg_100', status: 'confirmed' },
    });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: { id: 'reg_100', status: 'confirmed' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.patch?.operation, 'noop');
    assert.ok(res.warnings.some((w) => w.code === 'NO_CHANGES_NEEDED'));
  });

  it('fails cleanly when already restored even if forceOverwrite is true', () => {
    const entry = makeEntry({ restoredByAuditId: 'aud_prev_restore' });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: entry.afterSnapshot,
      forceOverwrite: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.eligible, false);
    assert.ok(res.issues.some((i) => i.code === 'ALREADY_RESTORED'));
  });

  it('fails cleanly when retention is expired even if forceOverwrite is true', () => {
    const entry = makeEntry({ createdAtMs: NOW_MS - 120 * ONE_DAY_MS });
    const res = evaluateAuditRestorePrecheck(entry, {
      nowMs: NOW_MS,
      liveRow: entry.afterSnapshot,
      forceOverwrite: true,
    });
    assert.equal(res.ok, false);
    assert.equal(res.eligible, false);
    assert.ok(res.issues.some((i) => i.code === 'RETENTION_EXPIRED'));
  });
});
