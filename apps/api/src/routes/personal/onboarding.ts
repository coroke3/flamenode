import { Hono } from "hono";
import type { OnboardingResponse, OnboardingRules } from "@flamenode/contracts";
import type { AppEnv } from "../../env.ts";
import { resolveGuardMode } from "../../lib/publicSnapshot.ts";
import { computeOnboardingState, loadPersonalContext } from "./context.ts";
import { readVisibilityManifestObject } from "@flamenode/server-core/visibility/manifestR2";

// CURRENT: app/(auth)/onboarding/page.tsx.
// D1: 1 batch (terms + linked X + pending request), plus the rules text only while terms acceptance is
// pending (1 R2 GET, then 1 D1 statement only when R2 has no usable object).
//
// NOT reproduced (GET must stay read-only): maybeMarkOnboardingComplete(), CURRENT's conditional
// UPDATE user.onboarding_completed_at on every /onboarding view. It is not used for authorization.
export const RULES_OBJECT_KEY = "rules/current.json";
/** CURRENT allows 16 MiB (PUBLIC_STATIC_JSON_MAX_OBJECT_BYTES); ZERO_1102 S2 keeps JSON.parse inputs <= 64 KiB. */
export const MAX_RULES_OBJECT_BYTES = 64 * 1024;

function present(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** CURRENT normalizeStaticRules (staticRulesCore.ts), projected to the fields the page uses. */
export function normalizeRules(payload: unknown): OnboardingRules | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const bodyMarkdown = present(record.body_markdown);
  const versionLabel = present(record.version_label);
  if (!bodyMarkdown || !versionLabel) return null;
  return { versionLabel, bodyMarkdown };
}

async function readRulesObject(bucket: R2Bucket | undefined): Promise<unknown | undefined> {
  if (!bucket) return undefined;
  let object: R2ObjectBody | null = null;
  let consumed = false;
  try {
    object = await bucket.get(RULES_OBJECT_KEY);
    if (!object) return undefined;
    // Check the native object's metadata once, before consuming the body.
    const size = object.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_RULES_OBJECT_BYTES) {
      return undefined;
    }
    const value = await object.json<unknown>();
    consumed = true;
    return value;
  } catch {
    return undefined;
  } finally {
    // Invalid metadata, failed JSON reads and unused oversize objects must
    // release the stream, but cancellation must never delay the D1 fallback.
    if (object && !consumed) {
      try {
        void object.body?.cancel().catch(() => undefined);
      } catch {
        // Resource cleanup is best effort; preserve the fallback outcome.
      }
    }
  }
}

/** CURRENT publicVisibilityManifestCore.ts */
export const VISIBILITY_MANIFEST_KEY = "visibility/blocked-entities.v1.json";
export const VISIBILITY_MANIFEST_MAX_BYTES = 1024 * 1024;

/**
 * CURRENT enforce-mode parity: do not trust a committed HEAD/ETag alone.
 * The shared bounded reader parses the manifest and validates schema, entries
 * and size. A missing, malformed, oversized or uncommitted snapshot denies
 * access to both R2 rules and older degraded D1 rules.
 *
 * The shared manifest reader permits up to 1 MiB (CURRENT contract), so the
 * S2 64-KiB JSON/CPU budget remains an explicit migration acceptance gate.
 */
async function visibilityGuardAllows(env: AppEnv["Bindings"]): Promise<boolean> {
  // Use the same normalized mode as other public snapshot consumers. A
  // case/whitespace variant of enforce must never bypass this fence.
  if (resolveGuardMode(env.PUBLIC_VISIBILITY_GUARD_MODE) !== "enforce") return true;
  if (!env.BUCKET) return false;
  try {
    const { etag } = await readVisibilityManifestObject(env.BUCKET);
    return Boolean(etag?.trim());
  } catch {
    return false;
  }
}

/**
 * Only published terms are ever returned: the R2 artifact is generated from published terms and the
 * D1 fallback filters status = 'published' (CURRENT fetchDegradedRulesPayload). Cache API use and the
 * miss-time rebuild enqueue of CURRENT are intentionally skipped (GET must not write): known gap.
 */
async function loadRules(env: AppEnv["Bindings"]): Promise<OnboardingRules | null> {
  if (!(await visibilityGuardAllows(env))) return null;
  const fromR2 = await readRulesObject(env.BUCKET);
  if (fromR2 !== undefined && fromR2 !== null) return normalizeRules(fromR2);
  try {
    // The body is only transferred when it fits the S2 bound (an oversize newest version yields null, it must
    // not fall through to an older version).
    const row = await env.DB.prepare(
      `SELECT version_label,
         CASE WHEN length(CAST(body_markdown AS BLOB)) <= ? THEN body_markdown END AS body_markdown
       FROM terms_versions
       WHERE status = 'published'
       ORDER BY published_at DESC, updated_at DESC
       LIMIT 1`,
    )
      .bind(MAX_RULES_OBJECT_BYTES)
      .first<{ version_label: string; body_markdown: string | null }>();
    return row ? normalizeRules(row) : null;
  } catch {
    // CURRENT's loader does not throw to the page on a degraded-read failure; the page falls back to default terms.
    return null;
  }
}

export const personalOnboardingRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const sessionUser = c.get("user");
  if (!sessionUser) return c.json({ error: "Unauthorized" }, 401);
  const ctx = await loadPersonalContext(c.env.DB, sessionUser, { pendingRequest: true });
  if (!ctx) return c.json({ error: "Unauthorized" }, 401);
  const state = computeOnboardingState({
    user: ctx.user,
    linkedRows: ctx.linkedRows,
    pendingRequest: ctx.pendingRequest,
  });
  const body: OnboardingResponse = {
    user: ctx.user,
    state,
    rules: state.needsTermsAcceptance ? await loadRules(c.env) : null,
  };
  return c.json(body);
});
