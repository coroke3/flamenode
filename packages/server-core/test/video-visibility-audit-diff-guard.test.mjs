import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTOR_ROLES,
  DEFAULT_MAX_AUDIT_BYTES,
  REDACTED_VALUE,
  VIDEO_VISIBILITIES,
  VISIBILITY_RANK,
  evaluateVideoVisibilityTransition,
  isActorRole,
  isForcedVisibilityDowngrade,
  isSensitiveFieldName,
  isTransitionAuthorized,
  isVideoVisibility,
  requiresAuditReason,
  utf8ByteLength,
} from '../src/video/video-visibility-audit-diff-guard.ts';

function makeState(overrides = {}) {
  return {
    videoId: 'vid_001',
    visibility: 'draft',
    publishAt: null,
    unpublishAt: null,
    collaborators: [],
    moderationFlags: [],
    metadata: {},
    ...overrides,
  };
}

describe('type guards and helpers', () => {
  it('validates all VIDEO_VISIBILITIES', () => {
    for (const v of VIDEO_VISIBILITIES) {
      assert.equal(isVideoVisibility(v), true);
    }
    assert.equal(isVideoVisibility('archived'), false);
    assert.equal(isVideoVisibility(''), false);
    assert.equal(isVideoVisibility(null), false);
  });

  it('validates all ACTOR_ROLES', () => {
    for (const r of ACTOR_ROLES) {
      assert.equal(isActorRole(r), true);
    }
    assert.equal(isActorRole('moderator'), false);
    assert.equal(isActorRole(undefined), false);
  });

  it('computes UTF-8 byte length including multi-byte characters', () => {
    assert.equal(utf8ByteLength('abc'), 3);
    assert.equal(utf8ByteLength('あいう'), 9);
    assert.equal(utf8ByteLength(''), 0);
  });

  it('detects sensitive field names including extra redacted fields', () => {
    assert.equal(isSensitiveFieldName('internalNotes'), true);
    assert.equal(isSensitiveFieldName('reviewer_email'), true);
    assert.equal(isSensitiveFieldName('apiKey'), true);
    assert.equal(isSensitiveFieldName('ip'), true);
    assert.equal(isSensitiveFieldName('title'), false);
    assert.equal(isSensitiveFieldName('customPrivateTag', ['customPrivateTag']), true);
  });
});

describe('exhaustive role x transition authorization matrix (100 pairs)', () => {
  for (const role of ACTOR_ROLES) {
    for (const from of VIDEO_VISIBILITIES) {
      for (const to of VIDEO_VISIBILITIES) {
        it(`evaluates ${role}: ${from} -> ${to}`, () => {
          let expectedAuth = true;
          if (role === 'admin') {
            expectedAuth = true;
          } else if (role === 'event_manager' || role === 'owner') {
            expectedAuth = !(from === 'removed' && to !== 'removed');
          } else {
            // collaborator
            if (from === 'removed' || to === 'removed') {
              expectedAuth = false;
            } else if (from === to) {
              expectedAuth = true;
            } else {
              expectedAuth =
                (from === 'draft' && to === 'private') ||
                (from === 'private' && to === 'draft');
            }
          }

          assert.equal(isTransitionAuthorized(role, from, to), expectedAuth);

          const isRemoval = from !== 'removed' && to === 'removed';
          const isRestore = from === 'removed' && to !== 'removed';
          const isDowngrade =
            from !== to &&
            from !== 'removed' &&
            to !== 'removed' &&
            VISIBILITY_RANK[to] < VISIBILITY_RANK[from];
          const expectedForcedDowngrade =
            isDowngrade && (role === 'admin' || role === 'event_manager');
          const expectedReasonReq =
            isRemoval || isRestore || expectedForcedDowngrade;

          assert.equal(
            isForcedVisibilityDowngrade(role, from, to),
            expectedForcedDowngrade,
          );
          assert.equal(requiresAuditReason(role, from, to), expectedReasonReq);

          // Call guard with a valid reason supplied.
          const resWithReason = evaluateVideoVisibilityTransition({
            actorId: `actor_${role}`,
            actorRole: role,
            before: makeState({ visibility: from }),
            after: makeState({ visibility: to }),
            reason: 'Policy review complete',
            nowIso: '2027-01-02T07:00:00Z',
          });

          assert.equal(resWithReason.allowed, expectedAuth);
          if (expectedAuth) {
            assert.equal(resWithReason.code, null);
            assert.equal(resWithReason.isNoOp, from === to);
            assert.equal(resWithReason.isRemoval, isRemoval);
            assert.equal(resWithReason.isForcedDowngrade, expectedForcedDowngrade);
            assert.equal(resWithReason.requiresReason, expectedReasonReq);
            assert.equal(
              resWithReason.effects.manifestRebuildRequired,
              from !== to && (from === 'public' || to === 'public'),
            );
          } else {
            assert.equal(resWithReason.code, 'UNAUTHORIZED_TRANSITION');
            assert.equal(resWithReason.effects.manifestRebuildRequired, false);
          }

          // When authorized and reason is required, omitting reason must fail with REASON_REQUIRED.
          if (expectedAuth && expectedReasonReq) {
            const resNoReason = evaluateVideoVisibilityTransition({
              actorId: `actor_${role}`,
              actorRole: role,
              before: makeState({ visibility: from }),
              after: makeState({ visibility: to }),
              reason: '   ',
              nowIso: '2027-01-02T07:00:00Z',
            });
            assert.equal(resNoReason.allowed, false);
            assert.equal(resNoReason.code, 'REASON_REQUIRED');
            assert.equal(resNoReason.requiresReason, true);
          }
        });
      }
    }
  }
});

describe('no-op detection and canonical diffing', () => {
  it('treats identical state as no-op with empty diff and no side effects', () => {
    const state = makeState({
      visibility: 'public',
      publishAt: '2027-01-02T10:00:00.000Z',
      collaborators: [
        { userId: 'u2', role: 'editor' },
        { userId: 'u1', role: 'viewer' },
      ],
      moderationFlags: ['age_gated'],
      metadata: { title: 'Hello', tags: ['a', 'b'] },
    });
    const reordered = makeState({
      visibility: 'public',
      publishAt: '2027-01-02T10:00:00Z',
      collaborators: [
        { userId: 'u1', role: 'viewer' },
        { userId: 'u2', role: 'editor' },
      ],
      moderationFlags: ['AGE_GATED', 'age_gated'],
      metadata: { tags: ['a', 'b'], title: 'Hello' },
    });

    const res = evaluateVideoVisibilityTransition({
      actorId: 'admin_1',
      actorRole: 'admin',
      before: state,
      after: reordered,
    });

    assert.equal(res.allowed, true);
    assert.equal(res.isNoOp, true);
    assert.deepEqual(res.audit.diffs, []);
    assert.equal(res.effects.manifestRebuildRequired, false);
    assert.equal(res.effects.notificationFanOutRequired, false);
    assert.equal(res.effects.notificationEvent, 'none');
  });

  it('produces minimal diffs only for changed metadata keys in sorted order', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState({ metadata: { a: 1, b: 2, c: 3 } }),
      after: makeState({ metadata: { a: 1, b: 20, d: 4 } }),
    });

    assert.equal(res.allowed, true);
    assert.equal(res.isNoOp, false);
    assert.deepEqual(res.audit.diffs, [
      { path: 'metadata.b', op: 'set', before: 2, after: 20 },
      { path: 'metadata.c', op: 'remove', before: 3, after: undefined },
      { path: 'metadata.d', op: 'add', before: undefined, after: 4 },
    ]);
    assert.equal(res.effects.manifestRebuildRequired, false);
    assert.equal(res.effects.notificationFanOutRequired, false);
  });
});

describe('field authorization: schedule, collaborators, moderation flags', () => {
  it('blocks collaborator from modifying publishAt', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'collab_1',
      actorRole: 'collaborator',
      before: makeState({ visibility: 'draft', publishAt: null }),
      after: makeState({
        visibility: 'draft',
        publishAt: '2027-01-03T12:00:00Z',
      }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'UNAUTHORIZED_SCHEDULE_CHANGE');
  });

  it('blocks collaborator from modifying collaborators', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'collab_1',
      actorRole: 'collaborator',
      before: makeState({ visibility: 'draft', collaborators: [] }),
      after: makeState({
        visibility: 'draft',
        collaborators: [{ userId: 'u9', role: 'editor' }],
      }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'UNAUTHORIZED_COLLABORATOR_CHANGE');
  });

  it('blocks owner from modifying moderationFlags', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState({ visibility: 'public', moderationFlags: ['flagged'] }),
      after: makeState({ visibility: 'public', moderationFlags: [] }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'UNAUTHORIZED_MODERATION_CHANGE');
  });

  it('allows event_manager to modify moderationFlags and triggers notification', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'em_1',
      actorRole: 'event_manager',
      before: makeState({
        visibility: 'public',
        collaborators: [
          { userId: 'u1', role: 'editor' },
          { userId: 'em_1', role: 'manager' },
        ],
        moderationFlags: [],
      }),
      after: makeState({
        visibility: 'public',
        collaborators: [
          { userId: 'u1', role: 'editor' },
          { userId: 'em_1', role: 'manager' },
        ],
        moderationFlags: ['under_review'],
      }),
    });
    assert.equal(res.allowed, true);
    assert.equal(res.effects.notificationFanOutRequired, true);
    assert.equal(res.effects.notificationEvent, 'moderation_changed');
    assert.deepEqual(res.effects.notificationRecipients, ['u1']);
    assert.equal(res.effects.manifestRebuildRequired, false);
  });

  it('triggers manifest rebuild when public video schedule changes', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState({
        visibility: 'public',
        publishAt: '2027-01-02T10:00:00Z',
        collaborators: [{ userId: 'u1', role: 'editor' }],
      }),
      after: makeState({
        visibility: 'public',
        publishAt: '2027-01-04T10:00:00Z',
        collaborators: [{ userId: 'u1', role: 'editor' }],
      }),
    });
    assert.equal(res.allowed, true);
    assert.equal(res.effects.manifestRebuildRequired, true);
    assert.equal(res.effects.manifestReason, 'public_schedule_changed');
    assert.equal(res.effects.notificationEvent, 'schedule_updated');
    assert.deepEqual(res.effects.notificationRecipients, ['u1']);
  });
});

describe('redaction and D1 audit_logs byte-cap truncation', () => {
  it('redacts default and extra sensitive fields in diff entries', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'admin_1',
      actorRole: 'admin',
      before: makeState({
        metadata: {
          title: 'Old',
          internalNotes: 'top secret 1',
          reviewerEmail: 'a@example.com',
          vendorRef: 'old-ref',
        },
      }),
      after: makeState({
        metadata: {
          title: 'New',
          internalNotes: 'top secret 2',
          reviewerEmail: 'b@example.com',
          vendorRef: 'new-ref',
        },
      }),
      extraRedactedFields: ['vendorRef'],
    });

    assert.equal(res.allowed, true);
    const byPath = new Map(res.audit.diffs.map((d) => [d.path, d]));
    assert.equal(byPath.get('metadata.title')?.after, 'New');
    assert.equal(byPath.get('metadata.internalNotes')?.op, 'redact');
    assert.equal(byPath.get('metadata.internalNotes')?.before, REDACTED_VALUE);
    assert.equal(byPath.get('metadata.internalNotes')?.after, REDACTED_VALUE);
    assert.equal(byPath.get('metadata.internalNotes')?.redacted, true);
    assert.equal(byPath.get('metadata.reviewerEmail')?.redacted, true);
    assert.equal(byPath.get('metadata.vendorRef')?.redacted, true);
  });

  it('truncates oversized audit diffs to stay within maxAuditBytes', () => {
    const beforeMeta = {};
    const afterMeta = {};
    for (let i = 0; i < 60; i++) {
      beforeMeta[`field_${String(i).padStart(2, '0')}`] = `old_${'x'.repeat(60)}`;
      afterMeta[`field_${String(i).padStart(2, '0')}`] = `new_${'y'.repeat(60)}`;
    }
    const maxBytes = 1024;
    const res = evaluateVideoVisibilityTransition({
      actorId: 'admin_1',
      actorRole: 'admin',
      before: makeState({ metadata: beforeMeta }),
      after: makeState({ metadata: afterMeta }),
      maxAuditBytes: maxBytes,
    });

    assert.equal(res.allowed, true);
    assert.equal(res.audit.truncated, true);
    assert.ok(res.audit.omittedCount > 0);
    assert.ok(res.audit.byteLength <= maxBytes);
    assert.equal(
      utf8ByteLength(JSON.stringify(res.audit)),
      res.audit.byteLength,
    );
  });

  it('uses DEFAULT_MAX_AUDIT_BYTES (4096) by default', () => {
    assert.equal(DEFAULT_MAX_AUDIT_BYTES, 4096);
    const beforeMeta = {};
    const afterMeta = {};
    for (let i = 0; i < 80; i++) {
      beforeMeta[`k_${String(i).padStart(2, '0')}`] = 'a'.repeat(80);
      afterMeta[`k_${String(i).padStart(2, '0')}`] = 'b'.repeat(80);
    }
    const res = evaluateVideoVisibilityTransition({
      actorId: 'admin_1',
      actorRole: 'admin',
      before: makeState({ metadata: beforeMeta }),
      after: makeState({ metadata: afterMeta }),
    });
    assert.equal(res.audit.truncated, true);
    assert.ok(res.audit.byteLength <= DEFAULT_MAX_AUDIT_BYTES);
  });
});

describe('input validation', () => {
  it('rejects mismatched videoId', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState({ videoId: 'vid_1' }),
      after: makeState({ videoId: 'vid_2' }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'VIDEO_ID_MISMATCH');
  });

  it('rejects invalid actorRole', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'x',
      actorRole: 'superuser',
      before: makeState(),
      after: makeState(),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'INVALID_ACTOR_ROLE');
  });

  it('rejects empty actorId', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: '   ',
      actorRole: 'owner',
      before: makeState(),
      after: makeState(),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'INVALID_INPUT');
  });

  it('rejects invalid visibility enum value', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'admin_1',
      actorRole: 'admin',
      before: makeState({ visibility: 'draft' }),
      after: makeState({ visibility: 'hidden' }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'INVALID_VISIBILITY');
  });

  it('rejects invalid ISO timestamp', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState(),
      after: makeState({ publishAt: 'not-a-date' }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'INVALID_TIMESTAMP');
  });

  it('rejects unpublishAt <= publishAt schedule window', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState(),
      after: makeState({
        publishAt: '2027-01-05T10:00:00Z',
        unpublishAt: '2027-01-05T10:00:00Z',
      }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'INVALID_SCHEDULE_WINDOW');
  });

  it('rejects duplicate collaborator userId', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState(),
      after: makeState({
        collaborators: [
          { userId: 'u1', role: 'editor' },
          { userId: 'u1', role: 'viewer' },
        ],
      }),
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, 'INVALID_INPUT');
  });
});

describe('collaborator diffing and notification recipients', () => {
  it('tracks added, removed, and role-changed collaborators and notifies them excluding actor', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState({
        visibility: 'private',
        collaborators: [
          { userId: 'owner_1', role: 'co_owner' },
          { userId: 'u1', role: 'viewer' },
          { userId: 'u2', role: 'editor' },
        ],
      }),
      after: makeState({
        visibility: 'private',
        collaborators: [
          { userId: 'owner_1', role: 'co_owner' },
          { userId: 'u1', role: 'editor' },
          { userId: 'u3', role: 'viewer' },
        ],
      }),
    });

    assert.equal(res.allowed, true);
    assert.equal(res.effects.notificationFanOutRequired, true);
    assert.equal(res.effects.notificationEvent, 'collaborators_changed');
    assert.deepEqual(res.effects.notificationRecipients, ['u1', 'u2', 'u3']);
    assert.deepEqual(res.audit.diffs, [
      { path: 'collaborators.u1', op: 'set', before: 'viewer', after: 'editor' },
      { path: 'collaborators.u2', op: 'remove', before: 'editor' },
      { path: 'collaborators.u3', op: 'add', after: 'viewer' },
    ]);
  });

  it('sets notificationEvent to video_removed on removal and notifies all collaborators', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'admin_1',
      actorRole: 'admin',
      before: makeState({
        visibility: 'public',
        collaborators: [
          { userId: 'u1', role: 'editor' },
          { userId: 'admin_1', role: 'manager' },
        ],
      }),
      after: makeState({
        visibility: 'removed',
        collaborators: [
          { userId: 'u1', role: 'editor' },
          { userId: 'admin_1', role: 'manager' },
        ],
      }),
      reason: 'Copyright claim',
    });

    assert.equal(res.allowed, true);
    assert.equal(res.isRemoval, true);
    assert.equal(res.effects.notificationEvent, 'video_removed');
    assert.deepEqual(res.effects.notificationRecipients, ['u1']);
    assert.equal(res.effects.manifestRebuildRequired, true);
    assert.equal(res.effects.manifestReason, 'video_left_public');
  });

  it('sets notificationEvent to video_published when transitioning to public', () => {
    const res = evaluateVideoVisibilityTransition({
      actorId: 'owner_1',
      actorRole: 'owner',
      before: makeState({
        visibility: 'unlisted',
        collaborators: [{ userId: 'u1', role: 'viewer' }],
      }),
      after: makeState({
        visibility: 'public',
        collaborators: [{ userId: 'u1', role: 'viewer' }],
      }),
    });

    assert.equal(res.allowed, true);
    assert.equal(res.effects.notificationEvent, 'video_published');
    assert.equal(res.effects.manifestRebuildRequired, true);
    assert.equal(res.effects.manifestReason, 'video_became_public');
    assert.deepEqual(res.effects.notificationRecipients, ['u1']);
  });
});
