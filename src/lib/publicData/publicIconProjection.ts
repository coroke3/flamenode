import { normalizeXId } from "../utils/xid.ts";

export const PUBLIC_X_ICON_MAP_OBJECT_KEY =
  "users/public-x-icon-map.v1.json";
export const PUBLIC_X_ICON_MAP_SCHEMA_VERSION = 1 as const;
export const PUBLIC_X_ICON_MAP_MAX_OBJECT_BYTES = 8 * 1024 * 1024;

export type PublicXIconSource = "registered" | "video" | "none";

export interface PublicXIconEntry {
  icon_url: string | null;
  source: PublicXIconSource;
}

export interface PublicXIconMapPayload {
  schema_version: 1;
  generated_at: number;
  entries: Record<string, PublicXIconEntry>;
}

export function normalizePublicIconUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (!url || /[\u0000-\u001f\u007f]/.test(url)) return null;
  if (url.startsWith("/") && !url.startsWith("//") && !url.startsWith("/\\")) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * mapにキーがある: entry.icon_urlを採用（nullなら汎用＝呼び出し側）。
 * mapにキーがない: legacyIconUrlを後方互換として採用。
 */
export function resolveProjectedIcon(args: {
  xUserId: string | null | undefined;
  iconMap: ReadonlyMap<string, PublicXIconEntry> | null | undefined;
  legacyIconUrl?: unknown;
}): string | null {
  const xId = normalizeXId(args.xUserId ?? "");
  if (!xId) {
    return normalizePublicIconUrl(args.legacyIconUrl);
  }
  const entry = args.iconMap?.get(xId);
  if (entry) {
    return normalizePublicIconUrl(entry.icon_url);
  }
  return normalizePublicIconUrl(args.legacyIconUrl);
}

/**
 * 共有アイコン正本だけから、公開プロフィールとして掲載可能かを判定する。
 * `none` は登録済みユーザーに利用可能なアイコンがない状態を表す。
 */
export function hasProjectedPublicProfile(args: {
  xUserId: string | null | undefined;
  iconMap: ReadonlyMap<string, PublicXIconEntry> | null | undefined;
}): boolean {
  const xId = normalizeXId(args.xUserId ?? "");
  if (!xId) return false;
  const source = args.iconMap?.get(xId)?.source;
  return source === "registered" || source === "none";
}

export function buildPublicXIconMapPayloadFromProjection(
  sources: {
    registeredUsers: ReadonlyArray<{
      id: string;
      icon_url: string | null;
    }>;
    iconUrls: ReadonlyMap<string, string>;
    orphans?: ReadonlyArray<{ x_id: string }>;
  },
  generatedAt: number,
): PublicXIconMapPayload {
  // X handles such as __proto__ and constructor are valid IDs, not object methods.
  const entries: Record<string, PublicXIconEntry> = Object.create(null);

  for (const user of sources.registeredUsers) {
    const xId = normalizeXId(user.id);
    if (!xId) continue;
    const registered = normalizePublicIconUrl(user.icon_url);
    const historical =
      normalizePublicIconUrl(sources.iconUrls.get(user.id)) ??
      normalizePublicIconUrl(sources.iconUrls.get(xId));
    entries[xId] = registered
      ? { icon_url: registered, source: "registered" }
      : { icon_url: historical ?? null, source: "none" };
  }

  for (const orphan of sources.orphans ?? []) {
    const xId = normalizeXId(orphan.x_id);
    if (!xId || entries[xId]) continue;
    const historical =
      normalizePublicIconUrl(sources.iconUrls.get(orphan.x_id)) ??
      normalizePublicIconUrl(sources.iconUrls.get(xId));
    if (!historical) continue;
    entries[xId] = { icon_url: historical, source: "video" };
  }

  return {
    schema_version: PUBLIC_X_ICON_MAP_SCHEMA_VERSION,
    generated_at: generatedAt,
    entries,
  };
}

export function normalizePublicXIconMap(
  value: unknown,
): PublicXIconMapPayload | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as {
    schema_version?: unknown;
    generated_at?: unknown;
    entries?: unknown;
  };
  if (payload.schema_version !== 1) return null;
  if (!payload.entries || typeof payload.entries !== "object" || Array.isArray(payload.entries)) return null;

  // X handles such as __proto__ and constructor are valid IDs, not object methods.
  const entries: Record<string, PublicXIconEntry> = Object.create(null);
  for (const [rawXId, rawEntry] of Object.entries(
    payload.entries as Record<string, unknown>,
  )) {
    const xId = normalizeXId(rawXId);
    if (!xId || !rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as { icon_url?: unknown; source?: unknown };
    const source = entry.source;
    if (source !== "registered" && source !== "video" && source !== "none") {
      continue;
    }
    entries[xId] = {
      icon_url: normalizePublicIconUrl(entry.icon_url),
      source,
    };
  }

  const generated = Number(payload.generated_at);
  return {
    schema_version: 1,
    generated_at: Number.isFinite(generated) ? Math.floor(generated) : 0,
    entries,
  };
}

export function publicXIconEntriesToMap(
  payload: PublicXIconMapPayload | null | undefined,
): Map<string, PublicXIconEntry> {
  const map = new Map<string, PublicXIconEntry>();
  if (!payload) return map;
  for (const [xId, entry] of Object.entries(payload.entries)) {
    map.set(xId, entry);
  }
  return map;
}

export function publicXIconMapByteLength(
  payload: PublicXIconMapPayload,
): number {
  return new TextEncoder().encode(JSON.stringify(payload)).byteLength;
}
