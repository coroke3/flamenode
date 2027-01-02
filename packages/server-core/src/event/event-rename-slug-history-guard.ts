/**
 * Event create / update / delete / rename (SA-021..024) slug normalization,
 * reserved-route protection, redirect loop/chain detection, cooldown collision
 * guard, and ZERO_1102 D1-budgeted redirect-history planner.
 *
 * Pure zero-dependency TypeScript (ES2022, NodeNext, Cloudflare Workers free tier).
 * No node:* imports. Compatible with Node 22 --experimental-strip-types.
 */

export const DEFAULT_MIN_SLUG_LENGTH = 3;
export const DEFAULT_MAX_SLUG_LENGTH = 64;
export const DEFAULT_MAX_REDIRECT_HOPS = 5;
export const DEFAULT_MAX_ALIASES_PER_EVENT = 20;
export const DEFAULT_COOLDOWN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_REDIRECT_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days
export const DEFAULT_MAX_D1_WRITE_BUDGET = 25;

export const DEFAULT_RESERVED_SLUGS: readonly string[] = Object.freeze([
  'admin',
  'manage',
  'api',
  'auth',
  'dashboard',
  'entry',
  'event',
  'events',
  'health',
  'healthz',
  'login',
  'logout',
  'signup',
  'signin',
  'signout',
  'register',
  'settings',
  'account',
  'profile',
  'static',
  'assets',
  'public',
  'internal',
  'webhooks',
  'webhook',
  'metrics',
  'robots',
  'sitemap',
  'favicon',
  'well-known',
  'new',
  'create',
  'edit',
  'delete',
  'rename',
  'search',
  'help',
  'docs',
  'support',
  'status',
  'billing',
  'pricing',
  'terms',
  'privacy',
]);

export const DEFAULT_RESERVED_PREFIXES: readonly string[] = Object.freeze([
  'admin',
  'manage',
  'api',
  'auth',
  'dashboard',
  'entry',
  'event',
  'internal',
  'webhook',
  'webhooks',
  'well-known',
]);

export type SlugErrorCode =
  | 'EMPTY_SLUG'
  | 'NON_ASCII_CHARACTER'
  | 'INVALID_FORMAT'
  | 'TOO_SHORT'
  | 'TOO_LONG'
  | 'NUMERIC_ONLY'
  | 'RESERVED_SLUG'
  | 'RESERVED_PREFIX'
  | 'ACTIVE_SLUG_COLLISION'
  | 'REDIRECT_ALIAS_COLLISION'
  | 'COOLDOWN_COLLISION'
  | 'REDIRECT_LOOP_DETECTED'
  | 'MAX_HOPS_EXCEEDED'
  | 'D1_WRITE_BUDGET_EXCEEDED'
  | 'INVALID_EVENT_ID'
  | 'INVALID_TIMESTAMP';

export type SlugGuardConfig = {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly reservedSlugs?: readonly string[];
  readonly reservedPrefixes?: readonly string[];
  readonly maxRedirectHops?: number;
  readonly maxAliasesPerEvent?: number;
  readonly cooldownWindowMs?: number;
  readonly redirectTtlMs?: number | null;
  readonly maxD1WriteBudget?: number;
  readonly allowReuseOwnRetiredSlug?: boolean;
  readonly allowReuseOwnRedirectSlug?: boolean;
  readonly rejectNumericOnly?: boolean;
};

export type ResolvedSlugGuardConfig = {
  readonly minLength: number;
  readonly maxLength: number;
  readonly reservedSlugs: ReadonlySet<string>;
  readonly reservedPrefixes: readonly string[];
  readonly maxRedirectHops: number;
  readonly maxAliasesPerEvent: number;
  readonly cooldownWindowMs: number;
  readonly redirectTtlMs: number | null;
  readonly maxD1WriteBudget: number;
  readonly allowReuseOwnRetiredSlug: boolean;
  readonly allowReuseOwnRedirectSlug: boolean;
  readonly rejectNumericOnly: boolean;
};

export type SlugRedirectEntry = {
  readonly oldSlug: string;
  readonly targetSlug: string;
  readonly eventId: string;
  readonly createdAtMs: number;
  readonly expiresAtMs?: number | null;
};

export type RetiredSlugEntry = {
  readonly slug: string;
  readonly eventId: string;
  readonly retiredAtMs: number;
  readonly cooldownUntilMs: number;
};

export type ActiveEventSlug = {
  readonly eventId: string;
  readonly slug: string;
};

export type SlugNormalizationResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly changed: boolean;
    }
  | {
      readonly ok: false;
      readonly code: SlugErrorCode;
      readonly message: string;
      readonly candidate: string;
    };

export type SlugValidationResult =
  | {
      readonly ok: true;
      readonly slug: string;
      readonly normalized: boolean;
    }
  | {
      readonly ok: false;
      readonly code: SlugErrorCode;
      readonly message: string;
      readonly candidate: string;
    };

export type RedirectResolutionResult = {
  readonly inputSlug: string;
  readonly canonicalSlug: string;
  readonly hops: number;
  readonly path: readonly string[];
  readonly loopDetected: boolean;
  readonly exceededMaxHops: boolean;
  readonly targetEventId: string | null;
  readonly terminalEntry: SlugRedirectEntry | null;
};

export type RedirectHistoryOp =
  | {
      readonly op: 'insert_redirect';
      readonly entry: SlugRedirectEntry;
    }
  | {
      readonly op: 'update_redirect';
      readonly oldSlug: string;
      readonly previousTargetSlug: string;
      readonly targetSlug: string;
      readonly eventId: string;
      readonly expiresAtMs: number | null;
    }
  | {
      readonly op: 'delete_redirect';
      readonly oldSlug: string;
      readonly eventId: string;
      readonly reason: 'expired' | 'reclaimed_canonical' | 'pruned_limit' | 'event_deleted' | 'loop_broken';
    }
  | {
      readonly op: 'insert_retired';
      readonly entry: RetiredSlugEntry;
    }
  | {
      readonly op: 'update_event_slug';
      readonly eventId: string;
      readonly previousSlug: string | null;
      readonly newSlug: string;
    };

export type PlanFailure = {
  readonly ok: false;
  readonly code: SlugErrorCode;
  readonly message: string;
  readonly slug?: string;
  readonly conflictEventId?: string;
  readonly cooldownUntilMs?: number;
  readonly requiredWrites?: number;
  readonly maxD1WriteBudget?: number;
  readonly loopPath?: readonly string[];
  readonly hopCount?: number;
};

export type CreateSlugPlan =
  | {
      readonly ok: true;
      readonly kind: 'create';
      readonly eventId: string;
      readonly slug: string;
      readonly normalized: boolean;
      readonly operations: readonly RedirectHistoryOp[];
      readonly writeCount: number;
      readonly remainingWriteBudget: number;
    }
  | PlanFailure;

export type RenameSlugPlan =
  | {
      readonly ok: true;
      readonly kind: 'noop' | 'rename';
      readonly eventId: string;
      readonly previousSlug: string;
      readonly newSlug: string;
      readonly normalized: boolean;
      readonly operations: readonly RedirectHistoryOp[];
      readonly writeCount: number;
      readonly remainingWriteBudget: number;
      readonly collapsedCount: number;
      readonly prunedCount: number;
      readonly reclaimedAlias: boolean;
    }
  | PlanFailure;

export type DeleteSlugPlan =
  | {
      readonly ok: true;
      readonly kind: 'delete';
      readonly eventId: string;
      readonly retiredSlug: string;
      readonly cooldownUntilMs: number;
      readonly operations: readonly RedirectHistoryOp[];
      readonly writeCount: number;
      readonly remainingWriteBudget: number;
      readonly removedRedirectsCount: number;
    }
  | PlanFailure;

export type HistorySnapshot = {
  readonly activeEvents: readonly ActiveEventSlug[];
  readonly redirects: readonly SlugRedirectEntry[];
  readonly retiredSlugs: readonly RetiredSlugEntry[];
  readonly nowMs: number;
};

const SLUG_FORMAT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NUMERIC_ONLY_RE = /^[0-9]+$/;
const NON_ASCII_RE = /[^\x00-\x7F]/;

export function resolveSlugGuardConfig(config: SlugGuardConfig = {}): ResolvedSlugGuardConfig {
  const minLength =
    config.minLength !== undefined && Number.isInteger(config.minLength) && config.minLength >= 1
      ? config.minLength
      : DEFAULT_MIN_SLUG_LENGTH;

  const maxLength =
    config.maxLength !== undefined && Number.isInteger(config.maxLength) && config.maxLength >= minLength
      ? config.maxLength
      : Math.max(DEFAULT_MAX_SLUG_LENGTH, minLength);

  const reservedSlugs = new Set<string>(
    (config.reservedSlugs ?? DEFAULT_RESERVED_SLUGS).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );

  const reservedPrefixes = (config.reservedPrefixes ?? DEFAULT_RESERVED_PREFIXES)
    .map((p) => p.trim().toLowerCase().replace(/-+$/g, ''))
    .filter(Boolean);

  const maxRedirectHops =
    config.maxRedirectHops !== undefined && Number.isInteger(config.maxRedirectHops) && config.maxRedirectHops >= 1
      ? config.maxRedirectHops
      : DEFAULT_MAX_REDIRECT_HOPS;

  const maxAliasesPerEvent =
    config.maxAliasesPerEvent !== undefined &&
    Number.isInteger(config.maxAliasesPerEvent) &&
    config.maxAliasesPerEvent >= 0
      ? config.maxAliasesPerEvent
      : DEFAULT_MAX_ALIASES_PER_EVENT;

  const cooldownWindowMs =
    config.cooldownWindowMs !== undefined && Number.isFinite(config.cooldownWindowMs) && config.cooldownWindowMs >= 0
      ? Math.floor(config.cooldownWindowMs)
      : DEFAULT_COOLDOWN_WINDOW_MS;

  const redirectTtlMs =
    config.redirectTtlMs === null
      ? null
      : config.redirectTtlMs !== undefined && Number.isFinite(config.redirectTtlMs) && config.redirectTtlMs > 0
        ? Math.floor(config.redirectTtlMs)
        : DEFAULT_REDIRECT_TTL_MS;

  const maxD1WriteBudget =
    config.maxD1WriteBudget !== undefined && Number.isInteger(config.maxD1WriteBudget) && config.maxD1WriteBudget >= 0
      ? config.maxD1WriteBudget
      : DEFAULT_MAX_D1_WRITE_BUDGET;

  return {
    minLength,
    maxLength,
    reservedSlugs,
    reservedPrefixes,
    maxRedirectHops,
    maxAliasesPerEvent,
    cooldownWindowMs,
    redirectTtlMs,
    maxD1WriteBudget,
    allowReuseOwnRetiredSlug: config.allowReuseOwnRetiredSlug ?? true,
    allowReuseOwnRedirectSlug: config.allowReuseOwnRedirectSlug ?? true,
    rejectNumericOnly: config.rejectNumericOnly ?? false,
  };
}

/**
 * Normalizes a raw slug candidate to lowercase ASCII alphanumeric + single hyphen.
 * Rejects non-ASCII characters and strings that normalize to empty or invalid characters.
 */
export function normalizeEventSlug(rawSlug: string): SlugNormalizationResult {
  if (typeof rawSlug !== 'string') {
    return {
      ok: false,
      code: 'EMPTY_SLUG',
      message: 'Event slug must be a string.',
      candidate: '',
    };
  }

  const trimmed = rawSlug.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_SLUG',
      message: 'Event slug cannot be empty.',
      candidate: rawSlug,
    };
  }

  if (NON_ASCII_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'NON_ASCII_CHARACTER',
      message: 'Event slug must contain only ASCII characters.',
      candidate: trimmed,
    };
  }

  const lowered = trimmed.toLowerCase();
  const collapsed = lowered
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (collapsed.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_SLUG',
      message: 'Event slug becomes empty after normalization.',
      candidate: trimmed,
    };
  }

  if (!SLUG_FORMAT_RE.test(collapsed)) {
    return {
      ok: false,
      code: 'INVALID_FORMAT',
      message: 'Event slug must contain only lowercase ASCII letters, digits, and single hyphens.',
      candidate: collapsed,
    };
  }

  return {
    ok: true,
    slug: collapsed,
    changed: collapsed !== rawSlug,
  };
}

/**
 * Validates and normalizes an event slug against length bounds, format,
 * optional numeric-only restriction, and reserved exact names / prefixes.
 */
export function validateEventSlug(rawSlug: string, config?: SlugGuardConfig): SlugValidationResult {
  const cfg = resolveSlugGuardConfig(config);
  const norm = normalizeEventSlug(rawSlug);
  if (!norm.ok) {
    return norm;
  }

  const { slug } = norm;

  if (slug.length < cfg.minLength) {
    return {
      ok: false,
      code: 'TOO_SHORT',
      message: `Event slug "${slug}" is shorter than minimum length ${cfg.minLength}.`,
      candidate: slug,
    };
  }

  if (slug.length > cfg.maxLength) {
    return {
      ok: false,
      code: 'TOO_LONG',
      message: `Event slug "${slug}" exceeds maximum length ${cfg.maxLength}.`,
      candidate: slug,
    };
  }

  if (cfg.rejectNumericOnly && NUMERIC_ONLY_RE.test(slug)) {
    return {
      ok: false,
      code: 'NUMERIC_ONLY',
      message: `Event slug "${slug}" cannot be numeric only.`,
      candidate: slug,
    };
  }

  if (cfg.reservedSlugs.has(slug)) {
    return {
      ok: false,
      code: 'RESERVED_SLUG',
      message: `Event slug "${slug}" is reserved for system routes.`,
      candidate: slug,
    };
  }

  for (const prefix of cfg.reservedPrefixes) {
    if (slug === prefix || slug.startsWith(`${prefix}-`)) {
      return {
        ok: false,
        code: 'RESERVED_PREFIX',
        message: `Event slug "${slug}" uses reserved route prefix "${prefix}".`,
        candidate: slug,
      };
    }
  }

  return {
    ok: true,
    slug,
    normalized: norm.changed,
  };
}

export function isRedirectExpired(entry: SlugRedirectEntry, nowMs: number): boolean {
  return entry.expiresAtMs !== undefined && entry.expiresAtMs !== null && nowMs >= entry.expiresAtMs;
}

export function isCooldownActive(entry: RetiredSlugEntry, nowMs: number): boolean {
  return nowMs < entry.cooldownUntilMs;
}

/**
 * Follows active (non-expired) redirect entries starting at `slug` to resolve
 * the canonical slug, detect loops, and enforce max hop depth.
 */
export function resolveCanonicalSlug(
  slug: string,
  redirects: readonly SlugRedirectEntry[],
  options?: { readonly nowMs?: number; readonly maxRedirectHops?: number },
): RedirectResolutionResult {
  const nowMs = options?.nowMs ?? 0;
  const maxHops = options?.maxRedirectHops ?? DEFAULT_MAX_REDIRECT_HOPS;

  const byOldSlug = new Map<string, SlugRedirectEntry>();
  for (const entry of redirects) {
    if (!isRedirectExpired(entry, nowMs)) {
      byOldSlug.set(entry.oldSlug, entry);
    }
  }

  const visited = new Set<string>([slug]);
  const path: string[] = [slug];
  let current = slug;
  let hops = 0;
  let terminalEntry: SlugRedirectEntry | null = null;

  while (true) {
    const next = byOldSlug.get(current);
    if (!next) {
      return {
        inputSlug: slug,
        canonicalSlug: current,
        hops,
        path,
        loopDetected: false,
        exceededMaxHops: false,
        targetEventId: terminalEntry ? terminalEntry.eventId : null,
        terminalEntry,
      };
    }

    hops += 1;
    terminalEntry = next;
    const target = next.targetSlug;
    path.push(target);

    if (visited.has(target)) {
      return {
        inputSlug: slug,
        canonicalSlug: target,
        hops,
        path,
        loopDetected: true,
        exceededMaxHops: hops > maxHops,
        targetEventId: next.eventId,
        terminalEntry: next,
      };
    }

    if (hops > maxHops) {
      return {
        inputSlug: slug,
        canonicalSlug: target,
        hops,
        path,
        loopDetected: false,
        exceededMaxHops: true,
        targetEventId: next.eventId,
        terminalEntry: next,
      };
    }

    visited.add(target);
    current = target;
  }
}

/**
 * Scans all active redirects to detect any cycle or chain exceeding maxRedirectHops.
 */
export function detectRedirectGraphAnomalies(
  redirects: readonly SlugRedirectEntry[],
  options?: { readonly nowMs?: number; readonly maxRedirectHops?: number },
): {
  readonly loops: readonly (readonly string[])[];
  readonly overDepthChains: readonly (readonly string[])[];
} {
  const nowMs = options?.nowMs ?? 0;
  const maxRedirectHops = options?.maxRedirectHops ?? DEFAULT_MAX_REDIRECT_HOPS;
  const loops: (readonly string[])[] = [];
  const overDepthChains: (readonly string[])[] = [];
  const seenLoopKeys = new Set<string>();
  const seenChainKeys = new Set<string>();

  for (const entry of redirects) {
    if (isRedirectExpired(entry, nowMs)) continue;
    const res = resolveCanonicalSlug(entry.oldSlug, redirects, { nowMs, maxRedirectHops });
    if (res.loopDetected) {
      const key = [...new Set(res.path)].sort().join('|');
      if (!seenLoopKeys.has(key)) {
        seenLoopKeys.add(key);
        loops.push(res.path);
      }
    } else if (res.exceededMaxHops) {
      const key = res.path.join('>');
      if (!seenChainKeys.has(key)) {
        seenChainKeys.add(key);
        overDepthChains.push(res.path);
      }
    }
  }

  return { loops, overDepthChains };
}

function validateCommonInputs(eventId: string, nowMs: number): PlanFailure | null {
  if (typeof eventId !== 'string' || eventId.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_EVENT_ID',
      message: 'eventId must be a non-empty string.',
    };
  }
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return {
      ok: false,
      code: 'INVALID_TIMESTAMP',
      message: 'nowMs must be a non-negative finite number.',
    };
  }
  return null;
}

function checkCollisions(
  candidateSlug: string,
  eventId: string | null,
  snapshot: HistorySnapshot,
  cfg: ResolvedSlugGuardConfig,
): PlanFailure | null {
  for (const active of snapshot.activeEvents) {
    if (active.slug === candidateSlug && active.eventId !== eventId) {
      return {
        ok: false,
        code: 'ACTIVE_SLUG_COLLISION',
        message: `Slug "${candidateSlug}" is already assigned to active event "${active.eventId}".`,
        slug: candidateSlug,
        conflictEventId: active.eventId,
      };
    }
  }

  for (const redirect of snapshot.redirects) {
    if (isRedirectExpired(redirect, snapshot.nowMs)) continue;
    if (redirect.oldSlug === candidateSlug) {
      if (eventId !== null && redirect.eventId === eventId && cfg.allowReuseOwnRedirectSlug) {
        continue;
      }
      return {
        ok: false,
        code: 'REDIRECT_ALIAS_COLLISION',
        message: `Slug "${candidateSlug}" is currently a redirect alias for event "${redirect.eventId}".`,
        slug: candidateSlug,
        conflictEventId: redirect.eventId,
      };
    }
  }

  for (const retired of snapshot.retiredSlugs) {
    if (!isCooldownActive(retired, snapshot.nowMs)) continue;
    if (retired.slug === candidateSlug) {
      if (eventId !== null && retired.eventId === eventId && cfg.allowReuseOwnRetiredSlug) {
        continue;
      }
      return {
        ok: false,
        code: 'COOLDOWN_COLLISION',
        message: `Slug "${candidateSlug}" is in cooldown until ${retired.cooldownUntilMs} for event "${retired.eventId}".`,
        slug: candidateSlug,
        conflictEventId: retired.eventId,
        cooldownUntilMs: retired.cooldownUntilMs,
      };
    }
  }

  return null;
}

/**
 * Checks whether a slug is valid and available for creating a new event
 * (or reclaiming for the specified eventId).
 */
export function checkSlugAvailability(
  rawSlug: string,
  snapshot: HistorySnapshot,
  options?: { readonly eventId?: string; readonly config?: SlugGuardConfig },
):
  | { readonly ok: true; readonly slug: string; readonly normalized: boolean }
  | PlanFailure {
  const cfg = resolveSlugGuardConfig(options?.config);
  const validation = validateEventSlug(rawSlug, options?.config);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      message: validation.message,
      slug: validation.candidate,
    };
  }

  const collision = checkCollisions(validation.slug, options?.eventId ?? null, snapshot, cfg);
  if (collision) return collision;

  return {
    ok: true,
    slug: validation.slug,
    normalized: validation.normalized,
  };
}

/**
 * SA-021: Plans event slug creation with validation, reserved-route checks,
 * collision/cooldown checks, and ZERO_1102 D1 write budget enforcement.
 */
export function planEventSlugCreate(
  input: {
    readonly eventId: string;
    readonly slug: string;
    readonly snapshot: HistorySnapshot;
  },
  config?: SlugGuardConfig,
): CreateSlugPlan {
  const invalid = validateCommonInputs(input.eventId, input.snapshot.nowMs);
  if (invalid) return invalid;

  const cfg = resolveSlugGuardConfig(config);
  const availability = checkSlugAvailability(input.slug, input.snapshot, {
    eventId: input.eventId,
    config,
  });
  if (!availability.ok) return availability;

  const operations: RedirectHistoryOp[] = [
    {
      op: 'update_event_slug',
      eventId: input.eventId,
      previousSlug: null,
      newSlug: availability.slug,
    },
  ];

  if (operations.length > cfg.maxD1WriteBudget) {
    return {
      ok: false,
      code: 'D1_WRITE_BUDGET_EXCEEDED',
      message: `Create requires ${operations.length} writes, exceeding D1 budget ${cfg.maxD1WriteBudget}.`,
      slug: availability.slug,
      requiredWrites: operations.length,
      maxD1WriteBudget: cfg.maxD1WriteBudget,
    };
  }

  return {
    ok: true,
    kind: 'create',
    eventId: input.eventId,
    slug: availability.slug,
    normalized: availability.normalized,
    operations,
    writeCount: operations.length,
    remainingWriteBudget: cfg.maxD1WriteBudget - operations.length,
  };
}

/**
 * SA-022 / SA-024: Plans an atomic event slug rename.
 * - No-op when normalized newSlug === currentSlug.
 * - Validates format, length, reserved routes, active collisions, redirect collisions, and cooldowns.
 * - Detects loops and chains exceeding maxRedirectHops.
 * - Collapses existing redirect chains pointing to currentSlug (transitively) directly to newSlug.
 * - Reclaims own redirect entry if renaming back to an older alias of the same event.
 * - Prunes expired redirects and excess aliases beyond maxAliasesPerEvent (oldest first).
 * - Enforces ZERO_1102 maxD1WriteBudget.
 */
export function planEventSlugRename(
  input: {
    readonly eventId: string;
    readonly currentSlug: string;
    readonly newSlug: string;
    readonly snapshot: HistorySnapshot;
  },
  config?: SlugGuardConfig,
): RenameSlugPlan {
  const invalid = validateCommonInputs(input.eventId, input.snapshot.nowMs);
  if (invalid) return invalid;

  const cfg = resolveSlugGuardConfig(config);
  const currentNorm = normalizeEventSlug(input.currentSlug);
  const previousSlug = currentNorm.ok ? currentNorm.slug : input.currentSlug.trim().toLowerCase();

  const validation = validateEventSlug(input.newSlug, config);
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      message: validation.message,
      slug: validation.candidate,
    };
  }

  const targetSlug = validation.slug;

  // No-op rename
  if (previousSlug === targetSlug) {
    return {
      ok: true,
      kind: 'noop',
      eventId: input.eventId,
      previousSlug,
      newSlug: targetSlug,
      normalized: validation.normalized,
      operations: [],
      writeCount: 0,
      remainingWriteBudget: cfg.maxD1WriteBudget,
      collapsedCount: 0,
      prunedCount: 0,
      reclaimedAlias: false,
    };
  }

  // Active, redirect, and cooldown collision checks
  const collision = checkCollisions(targetSlug, input.eventId, input.snapshot, cfg);
  if (collision) return collision;

  // Loop & depth check on the hypothetical redirect graph after adding previousSlug -> targetSlug
  const hypothetical: SlugRedirectEntry[] = [];
  for (const r of input.snapshot.redirects) {
    if (isRedirectExpired(r, input.snapshot.nowMs)) continue;
    // Own alias being reclaimed as canonical will be removed
    if (r.oldSlug === targetSlug && r.eventId === input.eventId) continue;
    hypothetical.push(r);
  }
  const newExpiresAtMs = cfg.redirectTtlMs === null ? null : input.snapshot.nowMs + cfg.redirectTtlMs;
  const newEntry: SlugRedirectEntry = {
    oldSlug: previousSlug,
    targetSlug,
    eventId: input.eventId,
    createdAtMs: input.snapshot.nowMs,
    expiresAtMs: newExpiresAtMs,
  };
  hypothetical.push(newEntry);

  const forwardCheck = resolveCanonicalSlug(previousSlug, hypothetical, {
    nowMs: input.snapshot.nowMs,
    maxRedirectHops: cfg.maxRedirectHops,
  });
  if (forwardCheck.loopDetected) {
    return {
      ok: false,
      code: 'REDIRECT_LOOP_DETECTED',
      message: `Renaming "${previousSlug}" to "${targetSlug}" would create a redirect loop: ${forwardCheck.path.join(' -> ')}.`,
      slug: targetSlug,
      loopPath: forwardCheck.path,
    };
  }
  if (forwardCheck.exceededMaxHops) {
    return {
      ok: false,
      code: 'MAX_HOPS_EXCEEDED',
      message: `Renaming "${previousSlug}" to "${targetSlug}" exceeds max redirect hops (${cfg.maxRedirectHops}).`,
      slug: targetSlug,
      hopCount: forwardCheck.hops,
    };
  }

  // Also check if any existing redirect for this event forms a chain > maxRedirectHops before collapsing
  const eventRedirectsBefore = input.snapshot.redirects.filter(
    (r) => r.eventId === input.eventId && !isRedirectExpired(r, input.snapshot.nowMs),
  );
  for (const existing of eventRedirectsBefore) {
    if (existing.oldSlug === targetSlug) continue;
    const chainCheck = resolveCanonicalSlug(existing.oldSlug, hypothetical, {
      nowMs: input.snapshot.nowMs,
      maxRedirectHops: cfg.maxRedirectHops,
    });
    if (chainCheck.loopDetected) {
      return {
        ok: false,
        code: 'REDIRECT_LOOP_DETECTED',
        message: `Existing redirect "${existing.oldSlug}" creates a loop: ${chainCheck.path.join(' -> ')}.`,
        slug: targetSlug,
        loopPath: chainCheck.path,
      };
    }
  }

  const operations: RedirectHistoryOp[] = [];
  let collapsedCount = 0;
  let prunedCount = 0;
  let reclaimedAlias = false;

  // 1. Update event canonical slug
  operations.push({
    op: 'update_event_slug',
    eventId: input.eventId,
    previousSlug,
    newSlug: targetSlug,
  });

  // 2. Partition this event's redirect entries: expired, reclaimed, active
  const activeOwnRedirects: SlugRedirectEntry[] = [];
  for (const entry of input.snapshot.redirects) {
    if (entry.eventId !== input.eventId) continue;

    if (isRedirectExpired(entry, input.snapshot.nowMs)) {
      operations.push({
        op: 'delete_redirect',
        oldSlug: entry.oldSlug,
        eventId: entry.eventId,
        reason: 'expired',
      });
      prunedCount += 1;
      continue;
    }

    if (entry.oldSlug === targetSlug) {
      operations.push({
        op: 'delete_redirect',
        oldSlug: entry.oldSlug,
        eventId: entry.eventId,
        reason: 'reclaimed_canonical',
      });
      reclaimedAlias = true;
      continue;
    }

    if (entry.oldSlug === previousSlug) {
      // Replaced by fresh redirect entry pointing to targetSlug
      operations.push({
        op: 'update_redirect',
        oldSlug: entry.oldSlug,
        previousTargetSlug: entry.targetSlug,
        targetSlug,
        eventId: entry.eventId,
        expiresAtMs: newExpiresAtMs,
      });
      collapsedCount += 1;
      continue;
    }

    activeOwnRedirects.push(entry);
  }

  // 3. Enforce maxAliasesPerEvent: account for the new previousSlug redirect (unless already updated above)
  const alreadyUpdatedPrevious = input.snapshot.redirects.some(
    (r) => r.eventId === input.eventId && !isRedirectExpired(r, input.snapshot.nowMs) && r.oldSlug === previousSlug,
  );
  const newAliasSlot = cfg.maxAliasesPerEvent > 0 && !alreadyUpdatedPrevious ? 1 : 0;
  const maxKeepExisting = Math.max(0, cfg.maxAliasesPerEvent - newAliasSlot);

  // Sort oldest first so we prune stale aliases first
  const sortedActive = [...activeOwnRedirects].sort((a, b) => a.createdAtMs - b.createdAtMs);
  const overflowCount = Math.max(0, sortedActive.length - maxKeepExisting);
  const toPrune = sortedActive.slice(0, overflowCount);
  const toKeep = sortedActive.slice(overflowCount);

  for (const stale of toPrune) {
    operations.push({
      op: 'delete_redirect',
      oldSlug: stale.oldSlug,
      eventId: stale.eventId,
      reason: 'pruned_limit',
    });
    prunedCount += 1;
  }

  // 4. Collapse all kept aliases so they point directly to targetSlug
  for (const keep of toKeep) {
    if (keep.targetSlug !== targetSlug) {
      operations.push({
        op: 'update_redirect',
        oldSlug: keep.oldSlug,
        previousTargetSlug: keep.targetSlug,
        targetSlug,
        eventId: keep.eventId,
        expiresAtMs: keep.expiresAtMs ?? null,
      });
      collapsedCount += 1;
    }
  }

  // 5. Append previousSlug -> targetSlug if allowed by maxAliasesPerEvent and not already updated
  if (!alreadyUpdatedPrevious && cfg.maxAliasesPerEvent > 0) {
    operations.push({
      op: 'insert_redirect',
      entry: newEntry,
    });
  }

  if (operations.length > cfg.maxD1WriteBudget) {
    return {
      ok: false,
      code: 'D1_WRITE_BUDGET_EXCEEDED',
      message: `Rename requires ${operations.length} writes, exceeding D1 budget ${cfg.maxD1WriteBudget}.`,
      slug: targetSlug,
      requiredWrites: operations.length,
      maxD1WriteBudget: cfg.maxD1WriteBudget,
    };
  }

  return {
    ok: true,
    kind: 'rename',
    eventId: input.eventId,
    previousSlug,
    newSlug: targetSlug,
    normalized: validation.normalized,
    operations,
    writeCount: operations.length,
    remainingWriteBudget: cfg.maxD1WriteBudget - operations.length,
    collapsedCount,
    prunedCount,
    reclaimedAlias,
  };
}

/**
 * SA-022: Plans an event slug update. When `newSlug` is omitted/undefined,
 * returns a no-op rename plan.
 */
export function planEventSlugUpdate(
  input: {
    readonly eventId: string;
    readonly currentSlug: string;
    readonly newSlug?: string;
    readonly snapshot: HistorySnapshot;
  },
  config?: SlugGuardConfig,
): RenameSlugPlan {
  if (input.newSlug === undefined) {
    const invalid = validateCommonInputs(input.eventId, input.snapshot.nowMs);
    if (invalid) return invalid;
    const cfg = resolveSlugGuardConfig(config);
    return {
      ok: true,
      kind: 'noop',
      eventId: input.eventId,
      previousSlug: input.currentSlug,
      newSlug: input.currentSlug,
      normalized: false,
      operations: [],
      writeCount: 0,
      remainingWriteBudget: cfg.maxD1WriteBudget,
      collapsedCount: 0,
      prunedCount: 0,
      reclaimedAlias: false,
    };
  }

  return planEventSlugRename(
    {
      eventId: input.eventId,
      currentSlug: input.currentSlug,
      newSlug: input.newSlug,
      snapshot: input.snapshot,
    },
    config,
  );
}

/**
 * SA-023: Plans event deletion slug retirement: records cooldown entry for the
 * canonical slug and deletes redirect aliases owned by the event within budget.
 */
export function planEventSlugDelete(
  input: {
    readonly eventId: string;
    readonly currentSlug: string;
    readonly snapshot: HistorySnapshot;
  },
  config?: SlugGuardConfig,
): DeleteSlugPlan {
  const invalid = validateCommonInputs(input.eventId, input.snapshot.nowMs);
  if (invalid) return invalid;

  const cfg = resolveSlugGuardConfig(config);
  const norm = normalizeEventSlug(input.currentSlug);
  const retiredSlug = norm.ok ? norm.slug : input.currentSlug.trim().toLowerCase();
  const cooldownUntilMs = input.snapshot.nowMs + cfg.cooldownWindowMs;

  const operations: RedirectHistoryOp[] = [
    {
      op: 'insert_retired',
      entry: {
        slug: retiredSlug,
        eventId: input.eventId,
        retiredAtMs: input.snapshot.nowMs,
        cooldownUntilMs,
      },
    },
  ];

  let removedRedirectsCount = 0;
  for (const entry of input.snapshot.redirects) {
    if (entry.eventId !== input.eventId) continue;
    operations.push({
      op: 'delete_redirect',
      oldSlug: entry.oldSlug,
      eventId: entry.eventId,
      reason: 'event_deleted',
    });
    removedRedirectsCount += 1;
  }

  if (operations.length > cfg.maxD1WriteBudget) {
    return {
      ok: false,
      code: 'D1_WRITE_BUDGET_EXCEEDED',
      message: `Delete requires ${operations.length} writes, exceeding D1 budget ${cfg.maxD1WriteBudget}.`,
      slug: retiredSlug,
      requiredWrites: operations.length,
      maxD1WriteBudget: cfg.maxD1WriteBudget,
    };
  }

  return {
    ok: true,
    kind: 'delete',
    eventId: input.eventId,
    retiredSlug,
    cooldownUntilMs,
    operations,
    writeCount: operations.length,
    remainingWriteBudget: cfg.maxD1WriteBudget - operations.length,
    removedRedirectsCount,
  };
}

/**
 * Plans bounded pruning of stale/expired redirect entries across events
 * without exceeding the ZERO_1102 D1 write budget.
 */
export function planStaleRedirectPrune(
  redirects: readonly SlugRedirectEntry[],
  options: { readonly nowMs: number; readonly maxD1WriteBudget?: number; readonly maxAliasesPerEvent?: number },
): {
  readonly operations: readonly RedirectHistoryOp[];
  readonly writeCount: number;
  readonly remainingCandidates: number;
} {
  const budget = options.maxD1WriteBudget ?? DEFAULT_MAX_D1_WRITE_BUDGET;
  const maxAliasesPerEvent = options.maxAliasesPerEvent ?? DEFAULT_MAX_ALIASES_PER_EVENT;
  const candidates: RedirectHistoryOp[] = [];

  // Expired first
  const byEvent = new Map<string, SlugRedirectEntry[]>();
  for (const entry of redirects) {
    if (isRedirectExpired(entry, options.nowMs)) {
      candidates.push({
        op: 'delete_redirect',
        oldSlug: entry.oldSlug,
        eventId: entry.eventId,
        reason: 'expired',
      });
    } else {
      const list = byEvent.get(entry.eventId) ?? [];
      list.push(entry);
      byEvent.set(entry.eventId, list);
    }
  }

  // Then per-event overflow (oldest first)
  for (const list of byEvent.values()) {
    if (list.length <= maxAliasesPerEvent) continue;
    const sorted = [...list].sort((a, b) => a.createdAtMs - b.createdAtMs);
    const overflow = sorted.slice(0, sorted.length - maxAliasesPerEvent);
    for (const stale of overflow) {
      candidates.push({
        op: 'delete_redirect',
        oldSlug: stale.oldSlug,
        eventId: stale.eventId,
        reason: 'pruned_limit',
      });
    }
  }

  const bounded = candidates.slice(0, Math.max(0, budget));
  return {
    operations: bounded,
    writeCount: bounded.length,
    remainingCandidates: Math.max(0, candidates.length - bounded.length),
  };
}

/**
 * Applies a planned list of redirect-history operations to an in-memory snapshot
 * (useful for testing atomic invariants and simulating sequential renames).
 */
export function applyRedirectHistoryOps(
  snapshot: HistorySnapshot,
  operations: readonly RedirectHistoryOp[],
): HistorySnapshot {
  const activeByEvent = new Map<string, string>();
  for (const a of snapshot.activeEvents) {
    activeByEvent.set(a.eventId, a.slug);
  }
  const redirectByOldSlug = new Map<string, SlugRedirectEntry>();
  for (const r of snapshot.redirects) {
    redirectByOldSlug.set(r.oldSlug, r);
  }
  const retired: RetiredSlugEntry[] = [...snapshot.retiredSlugs];

  for (const op of operations) {
    if (op.op === 'update_event_slug') {
      activeByEvent.set(op.eventId, op.newSlug);
    } else if (op.op === 'insert_redirect') {
      redirectByOldSlug.set(op.entry.oldSlug, op.entry);
    } else if (op.op === 'update_redirect') {
      const prev = redirectByOldSlug.get(op.oldSlug);
      if (prev) {
        redirectByOldSlug.set(op.oldSlug, {
          ...prev,
          targetSlug: op.targetSlug,
          expiresAtMs: op.expiresAtMs,
        });
      }
    } else if (op.op === 'delete_redirect') {
      redirectByOldSlug.delete(op.oldSlug);
    } else if (op.op === 'insert_retired') {
      retired.push(op.entry);
      activeByEvent.delete(op.entry.eventId);
    }
  }

  return {
    activeEvents: [...activeByEvent.entries()].map(([eventId, slug]) => ({ eventId, slug })),
    redirects: [...redirectByOldSlug.values()],
    retiredSlugs: retired,
    nowMs: snapshot.nowMs,
  };
}
