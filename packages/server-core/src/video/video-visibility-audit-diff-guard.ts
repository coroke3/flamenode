/**
 * Video visibility audit diff & transition guard.
 *
 * Pure zero-dependency TypeScript (ES2022, NodeNext, Cloudflare Workers safe).
 * No node:* imports or runtime globals beyond standard ES2022 + TextEncoder.
 */

export const VIDEO_VISIBILITIES = [
  'public',
  'unlisted',
  'private',
  'draft',
  'removed',
] as const;

export type VideoVisibility = (typeof VIDEO_VISIBILITIES)[number];

export const ACTOR_ROLES = [
  'owner',
  'collaborator',
  'event_manager',
  'admin',
] as const;

export type ActorRole = (typeof ACTOR_ROLES)[number];

export const VISIBILITY_RANK: Readonly<Record<VideoVisibility, number>> = {
  removed: -1,
  draft: 0,
  private: 1,
  unlisted: 2,
  public: 3,
};

export const DEFAULT_MAX_AUDIT_BYTES = 4096;
export const DEFAULT_MAX_REASON_LENGTH = 500;
export const REDACTED_VALUE = '[REDACTED]';

const DEFAULT_SENSITIVE_KEY_TOKENS: readonly string[] = [
  'secret',
  'token',
  'password',
  'passwd',
  'apikey',
  'api_key',
  'signature',
  'sessionid',
  'session_id',
  'authheader',
  'auth_header',
  'authorization',
  'cookie',
  'credential',
  'email',
  'phone',
  'ipaddress',
  'ip_address',
  'internalnote',
  'internal_note',
  'privatememo',
  'private_memo',
  'adminnote',
  'admin_note',
];

const DEFAULT_SENSITIVE_EXACT_KEYS: ReadonlySet<string> = new Set([
  'ip',
  'ssn',
  'key',
  'auth',
]);

const ISO_DATETIME_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const textEncoder = new TextEncoder();

export interface VideoCollaborator {
  readonly userId: string;
  readonly role: string;
}

export interface VideoVisibilityState {
  readonly videoId: string;
  readonly visibility: VideoVisibility;
  readonly publishAt?: string | null;
  readonly unpublishAt?: string | null;
  readonly collaborators?: readonly VideoCollaborator[];
  readonly moderationFlags?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface AuditTransitionInput {
  readonly actorId: string;
  readonly actorRole: ActorRole;
  readonly before: VideoVisibilityState;
  readonly after: VideoVisibilityState;
  readonly reason?: string | null;
  readonly nowIso?: string;
  readonly maxAuditBytes?: number;
  readonly extraRedactedFields?: readonly string[];
}

export type AuditDiffOp = 'set' | 'add' | 'remove' | 'redact';

export interface AuditDiffEntry {
  readonly path: string;
  readonly op: AuditDiffOp;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly redacted?: boolean;
}

export type TransitionErrorCode =
  | 'INVALID_INPUT'
  | 'VIDEO_ID_MISMATCH'
  | 'INVALID_ACTOR_ROLE'
  | 'INVALID_VISIBILITY'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_SCHEDULE_WINDOW'
  | 'UNAUTHORIZED_TRANSITION'
  | 'UNAUTHORIZED_COLLABORATOR_CHANGE'
  | 'UNAUTHORIZED_MODERATION_CHANGE'
  | 'UNAUTHORIZED_SCHEDULE_CHANGE'
  | 'REASON_REQUIRED';

export type NotificationEvent =
  | 'none'
  | 'visibility_changed'
  | 'video_removed'
  | 'video_published'
  | 'schedule_updated'
  | 'collaborators_changed'
  | 'moderation_changed';

export interface ManifestAndNotificationEffects {
  readonly manifestRebuildRequired: boolean;
  readonly manifestReason: string | null;
  readonly notificationFanOutRequired: boolean;
  readonly notificationRecipients: readonly string[];
  readonly notificationEvent: NotificationEvent;
}

export interface AuditPayload {
  readonly schemaVersion: 1;
  readonly videoId: string;
  readonly actorId: string;
  readonly actorRole: ActorRole;
  readonly reason: string | null;
  readonly timestamp: string | null;
  readonly visibilityTransition: {
    readonly from: VideoVisibility;
    readonly to: VideoVisibility;
  };
  readonly diffs: readonly AuditDiffEntry[];
  readonly truncated: boolean;
  readonly omittedCount: number;
  readonly byteLength: number;
}

export interface AuditGuardResult {
  readonly allowed: boolean;
  readonly isNoOp: boolean;
  readonly code: TransitionErrorCode | null;
  readonly message: string | null;
  readonly requiresReason: boolean;
  readonly isForcedDowngrade: boolean;
  readonly isRemoval: boolean;
  readonly audit: AuditPayload;
  readonly effects: ManifestAndNotificationEffects;
}

/**
 * Returns true if value is a valid VideoVisibility literal.
 */
export function isVideoVisibility(value: unknown): value is VideoVisibility {
  return (
    typeof value === 'string' &&
    (VIDEO_VISIBILITIES as readonly string[]).includes(value)
  );
}

/**
 * Returns true if value is a valid ActorRole literal.
 */
export function isActorRole(value: unknown): value is ActorRole {
  return (
    typeof value === 'string' &&
    (ACTOR_ROLES as readonly string[]).includes(value)
  );
}

/**
 * Computes UTF-8 byte length using standard Web TextEncoder.
 */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/**
 * Checks whether a visibility transition is permitted for a given actor role.
 */
export function isTransitionAuthorized(
  actorRole: ActorRole,
  from: VideoVisibility,
  to: VideoVisibility,
): boolean {
  if (actorRole === 'admin') {
    return true;
  }

  if (actorRole === 'event_manager' || actorRole === 'owner') {
    // Only admin can restore from removed state.
    if (from === 'removed' && to !== 'removed') {
      return false;
    }
    return true;
  }

  // Collaborator:
  // - Cannot touch removed state (except no-op is also disallowed to avoid leaking/editing removed items).
  if (from === 'removed' || to === 'removed') {
    return false;
  }
  // - Can keep same visibility (for metadata-only edits) except removed.
  if (from === to) {
    return true;
  }
  // - Can only transition between draft and private.
  if (
    (from === 'draft' && to === 'private') ||
    (from === 'private' && to === 'draft')
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true if a transition is a forced downgrade (admin/event_manager restricting visibility).
 */
export function isForcedVisibilityDowngrade(
  actorRole: ActorRole,
  from: VideoVisibility,
  to: VideoVisibility,
): boolean {
  if (from === to || from === 'removed') {
    return false;
  }
  if (to === 'removed') {
    return false;
  }
  const isDowngrade = VISIBILITY_RANK[to] < VISIBILITY_RANK[from];
  if (!isDowngrade) {
    return false;
  }
  return actorRole === 'admin' || actorRole === 'event_manager';
}

/**
 * Returns true if the given transition requires a non-empty audit reason.
 */
export function requiresAuditReason(
  actorRole: ActorRole,
  from: VideoVisibility,
  to: VideoVisibility,
): boolean {
  // Any removal always requires a reason.
  if (from !== 'removed' && to === 'removed') {
    return true;
  }
  // Restoring from removed (admin only) requires a reason.
  if (from === 'removed' && to !== 'removed') {
    return true;
  }
  // Forced visibility downgrades by privileged actors require a reason.
  return isForcedVisibilityDowngrade(actorRole, from, to);
}

/**
 * Checks whether a metadata key name should be redacted in audit logs.
 */
export function isSensitiveFieldName(
  key: string,
  extraRedactedFields: readonly string[] = [],
): boolean {
  const normalized = key.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  if (DEFAULT_SENSITIVE_EXACT_KEYS.has(normalized)) {
    return true;
  }
  for (const extra of extraRedactedFields) {
    const normExtra = extra.trim().toLowerCase();
    if (normExtra.length > 0 && normalized === normExtra) {
      return true;
    }
  }
  for (const token of DEFAULT_SENSITIVE_KEY_TOKENS) {
    if (normalized.includes(token)) {
      return true;
    }
  }
  return false;
}

function normalizeTimestamp(value: string | null | undefined): {
  ok: boolean;
  value: string | null;
} {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return { ok: false, value: null };
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!ISO_DATETIME_REGEX.test(trimmed)) {
    return { ok: false, value: null };
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return { ok: false, value: null };
  }
  return { ok: true, value: new Date(parsed).toISOString() };
}

function normalizeCollaborators(
  list: readonly VideoCollaborator[] | undefined,
): { ok: boolean; map: Map<string, string>; list: VideoCollaborator[] } {
  const map = new Map<string, string>();
  if (list === undefined) {
    return { ok: true, map, list: [] };
  }
  if (!Array.isArray(list)) {
    return { ok: false, map, list: [] };
  }
  for (const item of list) {
    if (
      item === null ||
      typeof item !== 'object' ||
      typeof item.userId !== 'string' ||
      typeof item.role !== 'string'
    ) {
      return { ok: false, map, list: [] };
    }
    const userId = item.userId.trim();
    const role = item.role.trim().toLowerCase();
    if (userId.length === 0 || role.length === 0) {
      return { ok: false, map, list: [] };
    }
    if (map.has(userId)) {
      return { ok: false, map, list: [] };
    }
    map.set(userId, role);
  }
  const sorted = [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([userId, role]) => ({ userId, role }));
  return { ok: true, map, list: sorted };
}

function normalizeFlags(flags: readonly string[] | undefined): string[] {
  if (!Array.isArray(flags)) {
    return [];
  }
  const set = new Set<string>();
  for (const f of flags) {
    if (typeof f === 'string') {
      const normalized = f.trim().toLowerCase();
      if (normalized.length > 0) {
        set.add(normalized);
      }
    }
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'undefined';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalStringify(record[k])}`)
    .join(',')}}`;
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  if (utf8ByteLength(text) <= maxBytes) {
    return text;
  }
  const ellipsis = '…';
  const ellipsisBytes = utf8ByteLength(ellipsis);
  if (maxBytes <= ellipsisBytes) {
    return '';
  }
  const budget = maxBytes - ellipsisBytes;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = utf8ByteLength(ch);
    if (used + chBytes > budget) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return out + ellipsis;
}

function buildBoundedAuditPayload(
  base: Omit<AuditPayload, 'diffs' | 'truncated' | 'omittedCount' | 'byteLength'>,
  allDiffs: readonly AuditDiffEntry[],
  maxAuditBytes: number,
): AuditPayload {
  const safeMax = Math.max(256, Math.floor(maxAuditBytes));
  let reason = base.reason;
  const diffs = [...allDiffs];
  let truncated = false;
  let omittedCount = 0;

  const measure = (r: string | null, d: readonly AuditDiffEntry[], t: boolean, o: number): AuditPayload => {
    const draft: AuditPayload = {
      ...base,
      reason: r,
      diffs: d,
      truncated: t,
      omittedCount: o,
      byteLength: 0,
    };
    const raw = JSON.stringify(draft);
    let len = utf8ByteLength(raw);
    // Stabilize byteLength field width if digit count grows.
    let finalPayload: AuditPayload = { ...draft, byteLength: len };
    for (let i = 0; i < 3; i++) {
      const nextLen = utf8ByteLength(JSON.stringify(finalPayload));
      if (nextLen === len) {
        break;
      }
      len = nextLen;
      finalPayload = { ...draft, byteLength: len };
    }
    return finalPayload;
  };

  let candidate = measure(reason, diffs, truncated, omittedCount);
  while (candidate.byteLength > safeMax && diffs.length > 0) {
    diffs.pop();
    truncated = true;
    omittedCount += 1;
    candidate = measure(reason, diffs, truncated, omittedCount);
  }

  if (candidate.byteLength > safeMax && reason !== null && reason.length > 0) {
    truncated = true;
    const overhead = measure('', diffs, true, omittedCount).byteLength;
    const remainingBudget = Math.max(0, safeMax - overhead);
    reason = remainingBudget > 0 ? truncateToUtf8Bytes(reason, remainingBudget) : '';
    candidate = measure(reason, diffs, true, omittedCount);
  }

  return candidate;
}

function emptyEffects(): ManifestAndNotificationEffects {
  return {
    manifestRebuildRequired: false,
    manifestReason: null,
    notificationFanOutRequired: false,
    notificationRecipients: [],
    notificationEvent: 'none',
  };
}

function failureResult(
  code: TransitionErrorCode,
  message: string,
  input: AuditTransitionInput,
  opts: {
    requiresReason?: boolean;
    isForcedDowngrade?: boolean;
    isRemoval?: boolean;
    diffs?: readonly AuditDiffEntry[];
    reason?: string | null;
    timestamp?: string | null;
    maxAuditBytes?: number;
  } = {},
): AuditGuardResult {
  const fromVis = isVideoVisibility(input.before?.visibility)
    ? input.before.visibility
    : 'draft';
  const toVis = isVideoVisibility(input.after?.visibility)
    ? input.after.visibility
    : 'draft';
  const role: ActorRole = isActorRole(input.actorRole)
    ? input.actorRole
    : 'collaborator';
  const maxBytes = opts.maxAuditBytes ?? input.maxAuditBytes ?? DEFAULT_MAX_AUDIT_BYTES;

  const audit = buildBoundedAuditPayload(
    {
      schemaVersion: 1,
      videoId: typeof input.before?.videoId === 'string' ? input.before.videoId : '',
      actorId: typeof input.actorId === 'string' ? input.actorId : '',
      actorRole: role,
      reason: opts.reason ?? null,
      timestamp: opts.timestamp ?? null,
      visibilityTransition: { from: fromVis, to: toVis },
    },
    opts.diffs ?? [],
    maxBytes,
  );

  return {
    allowed: false,
    isNoOp: false,
    code,
    message,
    requiresReason: opts.requiresReason ?? false,
    isForcedDowngrade: opts.isForcedDowngrade ?? false,
    isRemoval: opts.isRemoval ?? false,
    audit,
    effects: emptyEffects(),
  };
}

/**
 * Evaluates a video visibility / schedule / collaborator / moderation state
 * transition, enforces authorization and reason requirements, produces a
 * canonical redacted byte-bounded audit diff, and computes downstream effects.
 */
export function evaluateVideoVisibilityTransition(
  input: AuditTransitionInput,
): AuditGuardResult {
  if (!input || typeof input !== 'object' || !input.before || !input.after) {
    return failureResult(
      'INVALID_INPUT',
      'Missing before or after video visibility state.',
      input,
    );
  }

  const actorId = typeof input.actorId === 'string' ? input.actorId.trim() : '';
  if (actorId.length === 0) {
    return failureResult('INVALID_INPUT', 'actorId must be a non-empty string.', input);
  }

  if (!isActorRole(input.actorRole)) {
    return failureResult(
      'INVALID_ACTOR_ROLE',
      `Unsupported actor role: ${String(input.actorRole)}.`,
      input,
    );
  }

  const beforeVideoId =
    typeof input.before.videoId === 'string' ? input.before.videoId.trim() : '';
  const afterVideoId =
    typeof input.after.videoId === 'string' ? input.after.videoId.trim() : '';
  if (beforeVideoId.length === 0 || afterVideoId.length === 0) {
    return failureResult('INVALID_INPUT', 'videoId must be a non-empty string.', input);
  }
  if (beforeVideoId !== afterVideoId) {
    return failureResult(
      'VIDEO_ID_MISMATCH',
      `videoId mismatch: before="${beforeVideoId}", after="${afterVideoId}".`,
      input,
    );
  }

  if (!isVideoVisibility(input.before.visibility)) {
    return failureResult(
      'INVALID_VISIBILITY',
      `Invalid before visibility: ${String(input.before.visibility)}.`,
      input,
    );
  }
  if (!isVideoVisibility(input.after.visibility)) {
    return failureResult(
      'INVALID_VISIBILITY',
      `Invalid after visibility: ${String(input.after.visibility)}.`,
      input,
    );
  }

  const beforePublish = normalizeTimestamp(input.before.publishAt);
  const beforeUnpublish = normalizeTimestamp(input.before.unpublishAt);
  const afterPublish = normalizeTimestamp(input.after.publishAt);
  const afterUnpublish = normalizeTimestamp(input.after.unpublishAt);
  if (
    !beforePublish.ok ||
    !beforeUnpublish.ok ||
    !afterPublish.ok ||
    !afterUnpublish.ok
  ) {
    return failureResult(
      'INVALID_TIMESTAMP',
      'Schedule timestamps must be valid ISO-8601 date-time strings.',
      input,
    );
  }

  if (
    afterPublish.value !== null &&
    afterUnpublish.value !== null &&
    Date.parse(afterUnpublish.value) <= Date.parse(afterPublish.value)
  ) {
    return failureResult(
      'INVALID_SCHEDULE_WINDOW',
      'unpublishAt must be strictly after publishAt.',
      input,
    );
  }

  const nowTs = normalizeTimestamp(input.nowIso);
  if (!nowTs.ok) {
    return failureResult(
      'INVALID_TIMESTAMP',
      'nowIso must be a valid ISO-8601 date-time string.',
      input,
    );
  }

  const beforeCollabs = normalizeCollaborators(input.before.collaborators);
  const afterCollabs = normalizeCollaborators(input.after.collaborators);
  if (!beforeCollabs.ok || !afterCollabs.ok) {
    return failureResult(
      'INVALID_INPUT',
      'Collaborators must have unique non-empty userId and role strings.',
      input,
    );
  }

  const beforeFlags = normalizeFlags(input.before.moderationFlags);
  const afterFlags = normalizeFlags(input.after.moderationFlags);

  const normalizedReason =
    typeof input.reason === 'string' && input.reason.trim().length > 0
      ? input.reason.trim().slice(0, DEFAULT_MAX_REASON_LENGTH)
      : null;

  const fromVis = input.before.visibility;
  const toVis = input.after.visibility;
  const isRemoval = fromVis !== 'removed' && toVis === 'removed';
  const isForcedDowngrade = isForcedVisibilityDowngrade(
    input.actorRole,
    fromVis,
    toVis,
  );
  const reasonRequired = requiresAuditReason(input.actorRole, fromVis, toVis);
  const extraRedacted = input.extraRedactedFields ?? [];
  const maxAuditBytes = input.maxAuditBytes ?? DEFAULT_MAX_AUDIT_BYTES;

  // Build canonical minimal diff entries.
  const diffs: AuditDiffEntry[] = [];
  let visibilityChanged = false;
  if (fromVis !== toVis) {
    visibilityChanged = true;
    diffs.push({
      path: 'visibility',
      op: 'set',
      before: fromVis,
      after: toVis,
    });
  }

  let scheduleChanged = false;
  if (beforePublish.value !== afterPublish.value) {
    scheduleChanged = true;
    diffs.push({
      path: 'publishAt',
      op:
        beforePublish.value === null
          ? 'add'
          : afterPublish.value === null
            ? 'remove'
            : 'set',
      before: beforePublish.value,
      after: afterPublish.value,
    });
  }
  if (beforeUnpublish.value !== afterUnpublish.value) {
    scheduleChanged = true;
    diffs.push({
      path: 'unpublishAt',
      op:
        beforeUnpublish.value === null
          ? 'add'
          : afterUnpublish.value === null
            ? 'remove'
            : 'set',
      before: beforeUnpublish.value,
      after: afterUnpublish.value,
    });
  }

  let collaboratorsChanged = false;
  const affectedCollabIds = new Set<string>();
  const allCollabIds = [
    ...new Set([...beforeCollabs.map.keys(), ...afterCollabs.map.keys()]),
  ].sort((a, b) => a.localeCompare(b));
  for (const userId of allCollabIds) {
    const prevRole = beforeCollabs.map.get(userId);
    const nextRole = afterCollabs.map.get(userId);
    if (prevRole === undefined && nextRole !== undefined) {
      collaboratorsChanged = true;
      affectedCollabIds.add(userId);
      diffs.push({
        path: `collaborators.${userId}`,
        op: 'add',
        after: nextRole,
      });
    } else if (prevRole !== undefined && nextRole === undefined) {
      collaboratorsChanged = true;
      affectedCollabIds.add(userId);
      diffs.push({
        path: `collaborators.${userId}`,
        op: 'remove',
        before: prevRole,
      });
    } else if (prevRole !== nextRole) {
      collaboratorsChanged = true;
      affectedCollabIds.add(userId);
      diffs.push({
        path: `collaborators.${userId}`,
        op: 'set',
        before: prevRole,
        after: nextRole,
      });
    }
  }

  let moderationChanged = false;
  const beforeFlagSet = new Set(beforeFlags);
  const afterFlagSet = new Set(afterFlags);
  for (const flag of afterFlags) {
    if (!beforeFlagSet.has(flag)) {
      moderationChanged = true;
      diffs.push({
        path: `moderationFlags.${flag}`,
        op: 'add',
        after: true,
      });
    }
  }
  for (const flag of beforeFlags) {
    if (!afterFlagSet.has(flag)) {
      moderationChanged = true;
      diffs.push({
        path: `moderationFlags.${flag}`,
        op: 'remove',
        before: true,
      });
    }
  }

  // Metadata diff with redaction of sensitive fields.
  const beforeMeta = input.before.metadata ?? {};
  const afterMeta = input.after.metadata ?? {};
  const metaKeys = [
    ...new Set([...Object.keys(beforeMeta), ...Object.keys(afterMeta)]),
  ].sort((a, b) => a.localeCompare(b));
  for (const key of metaKeys) {
    const hasBefore = Object.prototype.hasOwnProperty.call(beforeMeta, key);
    const hasAfter = Object.prototype.hasOwnProperty.call(afterMeta, key);
    const prevVal = hasBefore ? beforeMeta[key] : undefined;
    const nextVal = hasAfter ? afterMeta[key] : undefined;
    if (canonicalStringify(prevVal) === canonicalStringify(nextVal)) {
      continue;
    }
    if (isSensitiveFieldName(key, extraRedacted)) {
      diffs.push({
        path: `metadata.${key}`,
        op: 'redact',
        before: hasBefore ? REDACTED_VALUE : undefined,
        after: hasAfter ? REDACTED_VALUE : undefined,
        redacted: true,
      });
    } else {
      diffs.push({
        path: `metadata.${key}`,
        op: !hasBefore ? 'add' : !hasAfter ? 'remove' : 'set',
        before: hasBefore ? prevVal : undefined,
        after: hasAfter ? nextVal : undefined,
      });
    }
  }

  // Check authorization matrix.
  if (!isTransitionAuthorized(input.actorRole, fromVis, toVis)) {
    return failureResult(
      'UNAUTHORIZED_TRANSITION',
      `Role "${input.actorRole}" is not authorized to transition visibility from "${fromVis}" to "${toVis}".`,
      input,
      {
        requiresReason: reasonRequired,
        isForcedDowngrade,
        isRemoval,
        diffs,
        reason: normalizedReason,
        timestamp: nowTs.value,
        maxAuditBytes,
      },
    );
  }

  if (scheduleChanged && input.actorRole === 'collaborator') {
    return failureResult(
      'UNAUTHORIZED_SCHEDULE_CHANGE',
      'Collaborators cannot modify video schedule timestamps.',
      input,
      {
        requiresReason: reasonRequired,
        isForcedDowngrade,
        isRemoval,
        diffs,
        reason: normalizedReason,
        timestamp: nowTs.value,
        maxAuditBytes,
      },
    );
  }

  if (collaboratorsChanged && input.actorRole === 'collaborator') {
    return failureResult(
      'UNAUTHORIZED_COLLABORATOR_CHANGE',
      'Collaborators cannot modify collaborator roles.',
      input,
      {
        requiresReason: reasonRequired,
        isForcedDowngrade,
        isRemoval,
        diffs,
        reason: normalizedReason,
        timestamp: nowTs.value,
        maxAuditBytes,
      },
    );
  }

  if (
    moderationChanged &&
    input.actorRole !== 'admin' &&
    input.actorRole !== 'event_manager'
  ) {
    return failureResult(
      'UNAUTHORIZED_MODERATION_CHANGE',
      `Role "${input.actorRole}" cannot modify moderation flags.`,
      input,
      {
        requiresReason: reasonRequired,
        isForcedDowngrade,
        isRemoval,
        diffs,
        reason: normalizedReason,
        timestamp: nowTs.value,
        maxAuditBytes,
      },
    );
  }

  // Enforce required audit reason for forced downgrades, removals, and restores.
  if (reasonRequired && normalizedReason === null) {
    return failureResult(
      'REASON_REQUIRED',
      `A non-empty audit reason is required when role "${input.actorRole}" transitions from "${fromVis}" to "${toVis}".`,
      input,
      {
        requiresReason: true,
        isForcedDowngrade,
        isRemoval,
        diffs,
        reason: null,
        timestamp: nowTs.value,
        maxAuditBytes,
      },
    );
  }

  const isNoOp = diffs.length === 0;

  // Determine manifest rebuild & notification fan-out effects.
  const touchesPublic = fromVis === 'public' || toVis === 'public';
  let manifestRebuildRequired = false;
  let manifestReason: string | null = null;
  if (!isNoOp && touchesPublic) {
    if (visibilityChanged) {
      manifestRebuildRequired = true;
      manifestReason =
        toVis === 'public'
          ? 'video_became_public'
          : 'video_left_public';
    } else if (scheduleChanged) {
      manifestRebuildRequired = true;
      manifestReason = 'public_schedule_changed';
    }
  }

  let notificationEvent: NotificationEvent = 'none';
  if (isRemoval) {
    notificationEvent = 'video_removed';
  } else if (visibilityChanged && toVis === 'public') {
    notificationEvent = 'video_published';
  } else if (visibilityChanged) {
    notificationEvent = 'visibility_changed';
  } else if (moderationChanged) {
    notificationEvent = 'moderation_changed';
  } else if (scheduleChanged) {
    notificationEvent = 'schedule_updated';
  } else if (collaboratorsChanged) {
    notificationEvent = 'collaborators_changed';
  }

  const recipientSet = new Set<string>();
  if (notificationEvent !== 'none') {
    if (
      visibilityChanged ||
      scheduleChanged ||
      moderationChanged
    ) {
      for (const userId of allCollabIds) {
        recipientSet.add(userId);
      }
    } else {
      for (const userId of affectedCollabIds) {
        recipientSet.add(userId);
      }
    }
    recipientSet.delete(actorId);
  }

  const notificationRecipients = [...recipientSet].sort((a, b) =>
    a.localeCompare(b),
  );
  const notificationFanOutRequired = notificationEvent !== 'none';

  const audit = buildBoundedAuditPayload(
    {
      schemaVersion: 1,
      videoId: afterVideoId,
      actorId,
      actorRole: input.actorRole,
      reason: normalizedReason,
      timestamp: nowTs.value,
      visibilityTransition: { from: fromVis, to: toVis },
    },
    diffs,
    maxAuditBytes,
  );

  return {
    allowed: true,
    isNoOp,
    code: null,
    message: null,
    requiresReason: reasonRequired,
    isForcedDowngrade,
    isRemoval,
    audit,
    effects: {
      manifestRebuildRequired,
      manifestReason,
      notificationFanOutRequired,
      notificationRecipients,
      notificationEvent,
    },
  };
}
