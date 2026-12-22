// Port of CURRENT src/lib/utils/next.ts + sanitizeAuthCompleteNext (src/lib/auth/authComplete.ts).
const MAX_NEXT_PATH_LEN = 512;
const BLOCKED_PREFIXES = ["/api/auth", "/auth/complete", "/onboarding", "/rules"] as const;

export function isSafeRelativePath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false;
  if (path.includes("\\") || path.includes("://")) return false;
  if (path.length > MAX_NEXT_PATH_LEN) return false;
  return !/[\u0000-\u001f\u007f]/.test(path);
}

export function sanitizeNextPath(next: string | null | undefined, fallback = "/dashboard"): string {
  if (!next) return fallback;
  const trimmed = next.trim();
  return isSafeRelativePath(trimmed) ? trimmed : fallback;
}

/** CURRENT sanitizeOnboardingNext: also rejects auth/onboarding/rules loops. */
export function sanitizeOnboardingNext(next?: string | null, fallback = "/dashboard"): string {
  const candidate = sanitizeNextPath(next, fallback);
  const pathOnly = candidate.split(/[?#]/, 1)[0] || "/";
  for (const prefix of BLOCKED_PREFIXES) {
    if (pathOnly === prefix || pathOnly.startsWith(`${prefix}/`)) return fallback;
  }
  return candidate;
}

export function onboardingHref(next?: string): string {
  return `/onboarding?next=${encodeURIComponent(sanitizeOnboardingNext(next))}`;
}

export function entryLoginHref(next?: string): string {
  return `/entry?next=${encodeURIComponent(sanitizeNextPath(next, "/dashboard"))}`;
}

/** CURRENT authComplete.ts: OAuth finishes on the lightweight landing, never a raw external URL. */
export function sanitizeAuthCompleteNext(next?: string | null, fallback = "/dashboard"): string {
  const candidate = sanitizeNextPath(next, fallback);
  const pathOnly = candidate.split(/[?#]/, 1)[0] || "/";
  if (pathOnly === "/auth/complete" || pathOnly.startsWith("/auth/complete/")) return fallback;
  for (const prefix of BLOCKED_PREFIXES) {
    if (pathOnly === prefix || pathOnly.startsWith(`${prefix}/`)) return fallback;
  }
  return candidate;
}

export function buildAuthCompleteHref(next?: string | null): string {
  return `/auth/complete?next=${encodeURIComponent(sanitizeAuthCompleteNext(next))}`;
}

/** CURRENT entryLoginRedirectTo: the first fallback is /entry, the callback fallback is /dashboard. */
export function entryLoginRedirectTo(next?: string | null): string {
  return buildAuthCompleteHref(sanitizeNextPath(next, "/entry"));
}

/** CURRENT settings/page.tsx:72-79: guard next = sanitized ?next unless it is settings itself. */
export function settingsNext(rawNextParam: string | null | undefined): string | null {
  const rawNext = rawNextParam?.trim();
  if (!rawNext) return null;
  const candidate = sanitizeNextPath(rawNext, "/dashboard");
  const pathOnly = candidate.split(/[?#]/, 1)[0] || "/";
  if (pathOnly === "/dashboard/settings" || pathOnly.startsWith("/dashboard/settings/")) return null;
  return candidate;
}

export function settingsGateNext(rawNextParam: string | null | undefined): string {
  return settingsNext(rawNextParam) ?? "/dashboard/settings";
}

/** CURRENT onboardingRulesHref (src/lib/auth/onboardingUrls.ts). */
export function onboardingRulesHref(next: string): string {
  return `/rules?next=${encodeURIComponent(sanitizeOnboardingNext(next, "/dashboard"))}`;
}

/** CURRENT dashboard/youtube-playlists/page.tsx: admin -> admin SPA, everyone else -> /dashboard. */
export function youtubePlaylistsTarget(role: "user" | "admin" | "moderator"): string {
  return role === "admin" ? "/admin/youtube-sync/playlists" : "/dashboard";
}
