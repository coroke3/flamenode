/**
 * Build-time data for `/user`, `/user/[id]` and `/user/[id]/portfolio` (MIG-0504 / R-PAGE / Runtime S0).
 * CURRENT reads `users/index.json`, `users/ID.json` and `users/ID/works|collabs/N.json` from R2 per request
 * and answers 404 / unavailable for anything it cannot show. Here the same objects are read once at build
 * (`FLAMENODE_SNAPSHOT_DIR`, `FLAMENODE_SNAPSHOT_MANIFEST_FILE`, `FLAMENODE_SNAPSHOT_GENERATION`, as for
 * the about stats) and projected with CURRENT normalizers, which drop every non-public video. A user with
 * no published, manifest-allowed profile object (banned, merged, unapproved, private) gets no page, so the
 * gateway answers 404. With no snapshot configured the fixtures stand in so the build stays testable.
 */
import { snapshotAccessFromEnv } from "./snapshotEnv.ts";
import {
  SnapshotBuildError,
  loadUserProfileSnapshot,
  loadUsersIndexSnapshot,
  userProfileSnapshotKey,
  type SnapshotManifest,
  type SnapshotSource,
} from "./publicDataLoader.ts";
import {
  STATIC_USER_COLLABS_PAGE_SIZE,
  STATIC_USER_MAX_PAGES,
  STATIC_USER_WORKS_PAGE_SIZE,
  normalizeStaticUserProfile,
  normalizeStaticUserVideoPage,
  type StaticUserProfile,
  type StaticUserVideoPage,
} from "../../../../src/lib/publicData/staticUserProfileCore.ts";
import {
  normalizeStaticUsersIndex,
  type StaticUsersIndexEntry,
} from "../../../../src/lib/publicData/staticUsersIndexCore.ts";
import { normalizeXId } from "../../../../src/lib/utils/xid.ts";
import { FIXTURE_USERS_INDEX, FIXTURE_USER_PAGES, FIXTURE_USER_PROFILES } from "./userFixtures.ts";

type Payload = Record<string, unknown>;

export interface UserBuildEntry {
  profile: StaticUserProfile;
  /** Artifact pages 2..5 that were published, keyed by artifact page number. */
  worksPages: Map<number, StaticUserVideoPage>;
  collabsPages: Map<number, StaticUserVideoPage>;
}

export interface UserBuildData {
  /** Emitted users, keyed by the normalized X ID (the URL key). */
  users: Map<string, UserBuildEntry>;
  /** CURRENT legacy index entries; null when the index object is not published. */
  index: StaticUsersIndexEntry[] | null;
  /** Generation timestamp from the SAME verified index read as the emitted user pages. */
  generatedAt: number | null;
  source: "snapshot" | "fixture";
}

export interface UserPayloadSource {
  kind: "snapshot" | "fixture";
  index(): Promise<Payload | null>;
  profile(id: string): Promise<Payload | null>;
  page(id: string, section: "works" | "collabs", page: number): Promise<Payload | null>;
}

const X_ID_PATTERN = /^[a-z0-9_]{1,20}$/;
/** Missing / non-public objects mean "no page"; any other failure (hash, generation, json...) fails the build. */
const SKIPPABLE = new Set(["NOT_PUBLIC", "SNAPSHOT_MISSING"]);

function skippable(error: unknown): boolean {
  return error instanceof SnapshotBuildError && SKIPPABLE.has(error.code);
}

export function fixturePayloadSource(): UserPayloadSource {
  return {
    kind: "fixture",
    async index() {
      return FIXTURE_USERS_INDEX;
    },
    async profile(id) {
      return FIXTURE_USER_PROFILES[id] ?? null;
    },
    async page(id, section, page) {
      return FIXTURE_USER_PAGES[`${id}.${section}.${page}`] ?? null;
    },
  };
}

export function snapshotPayloadSource(
  source: SnapshotSource,
  manifest: SnapshotManifest,
  generation: string,
): UserPayloadSource {
  const options = { manifest, generation } as const;
  const read = async (load: () => Promise<Payload>): Promise<Payload | null> => {
    try {
      return await load();
    } catch (error) {
      if (skippable(error)) return null;
      throw error;
    }
  };
  return {
    kind: "snapshot",
    index: () => read(() => loadUsersIndexSnapshot(source, options)),
    profile: (id) => read(() => loadUserProfileSnapshot(source, userProfileSnapshotKey(id), options)),
    page: (id, section, page) =>
      read(() => loadUserProfileSnapshot(source, userProfileSnapshotKey(id, section, page), options)),
  };
}

/** Env-configured snapshot, or null (fixtures: only when NO snapshot variable is set). A partly configured or unreadable snapshot throws. */
export function userPayloadSourceFromEnv(env: Record<string, string | undefined> = process.env): UserPayloadSource | null {
  const access = snapshotAccessFromEnv(env);
  if (!access) return null;
  return snapshotPayloadSource(access.source, access.options.manifest, access.options.generation);
}

// Both current producers emit integer page receipts. Older artifacts can
// omit them; preserve that fallback and decimal-string compatibility, but
// do not let normalization round a conflicting page into the requested one.
function matchesOptionalPageReceipt(value: unknown, expected: number): boolean {
  if (value === undefined) return true;
  if (!Number.isSafeInteger(expected)) return false;
  if (typeof value === "number") return Number.isSafeInteger(value) && value === expected;
  return typeof value === "string" && /^\d+$/.test(value.trim()) && Number(value) === expected;
}

async function loadPages(
  source: UserPayloadSource,
  id: string,
  section: "works" | "collabs",
  total: number,
  artifactPageSize: number,
): Promise<Map<number, StaticUserVideoPage>> {
  const pages = new Map<number, StaticUserVideoPage>();
  if (!Number.isSafeInteger(total) || total <= 0 ||
      !Number.isSafeInteger(artifactPageSize) || artifactPageSize <= 0) {
    return pages;
  }
  const last = Math.min(STATIC_USER_MAX_PAGES, Math.ceil(total / artifactPageSize));
  for (let page = 2; page <= last; page += 1) {
    const payload = await source.page(id, section, page);
    // The verified envelope names the key, not the meaning of the payload.
    // Never attach a contradictory page/size/section total to that key.
    // Keep the existing missing-page behavior (no stale/alternate read).
    if (!payload ||
        !matchesOptionalPageReceipt(payload.page, page) ||
        !matchesOptionalPageReceipt(payload.page_size, artifactPageSize) ||
        !matchesOptionalPageReceipt(payload.total, total)) continue;
    const normalized = normalizeStaticUserVideoPage(payload, page, artifactPageSize);
    if (normalized && normalized.page === page && normalized.pageSize === artifactPageSize) {
      pages.set(page, normalized);
    }
  }
  return pages;
}

/** Reads everything the three routes need. Pure of globals so tests can pass their own source. */
export async function loadUserBuildDataFrom(source: UserPayloadSource): Promise<UserBuildData> {
  const indexPayload = await source.index();
  const normalizedIndex = indexPayload ? normalizeStaticUsersIndex(indexPayload) : null;
  const index = normalizedIndex?.items ?? null;
  const users = new Map<string, UserBuildEntry>();
  const attempted = new Set<string>();
  const listed: StaticUsersIndexEntry[] | null = index ? [] : null;
  for (const entry of index ?? []) {
    const id = normalizeXId(entry.x_id);
    if (!X_ID_PATTERN.test(id) || attempted.has(id)) continue;
    // Admit a canonical identity once, including an omitted profile. Aliases
    // must not amplify missing-profile reads or retry a denied build receipt.
    attempted.add(id);
    const payload = await source.profile(id);
    const profile = payload ? normalizeStaticUserProfile(payload) : null;
    // A profile object that names another user is a producer error: never publish it under this URL.
    if (!profile || normalizeXId(profile.user.id) !== id) {
      // A missing/nonpublic/mismatched profile must stay omitted even if diagnostics fail.
      try {
        console.warn("[user-routes] profile snapshot unavailable");
      } catch {
        // Logging is best effort; it must not abort the public build.
      }
      continue;
    }
    users.set(id, {
      // Routes are keyed by id; the header, canonical, JSON-LD and
      // portfolio navigation also derive their identity from profile.user.
      // Preserve the display name and other metadata, not the raw alias.
      profile: { ...profile, user: { ...profile.user, id } },
      worksPages: await loadPages(source, id, "works", profile.works.total, STATIC_USER_WORKS_PAGE_SIZE),
      collabsPages: await loadPages(source, id, "collabs", profile.collabs.total, STATIC_USER_COLLABS_PAGE_SIZE),
    });
    // The page emitter, search JSON and initial Island must use the same
    // canonical ID inventory. Keep the first admitted row's metadata/order.
    listed?.push({ ...entry, x_id: id });
  }
  // Preserve the sitemap's previous Number(raw generated_at) semantics (including
  // sub-second fractions). normalizeStaticUsersIndex intentionally floors it for
  // user views; using that projection here silently changes sitemap lastmod.
  // Only a published user index may contribute a sitemap generation timestamp.
  const rawGeneratedAt = index && indexPayload ? Number(indexPayload.generated_at) : NaN;
  const generatedAt = Number.isFinite(rawGeneratedAt) && rawGeneratedAt > 0 ? rawGeneratedAt : null;
  return { users, index: listed, generatedAt, source: source.kind };
}

let cached: Promise<UserBuildData> | null = null;

/** One read per build process; `/user`, `/user/[id]`, the portfolio and `index.json` share it. */
export function loadUserBuildData(): Promise<UserBuildData> {
  cached ??= loadUserBuildDataFrom(userPayloadSourceFromEnv() ?? fixturePayloadSource());
  return cached;
}
