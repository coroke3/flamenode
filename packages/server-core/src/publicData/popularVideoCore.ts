import {
  normalizeCount,
  normalizeNumericUnix as normalizeUnix,
  normalizePresentString as normalizeNullableString,
} from "./normalize.ts";
import { normalizeStaticVideoCardBase } from "./videoCardCore.ts";
import type { StaticRecentVideo, StaticRecentVideoPage } from "./recentVideoCore.ts";

export interface StaticPopularVideosPayload {
  generated_at?: unknown;
  total?: unknown;
  items?: unknown;
}

export function normalizeStaticPopularVideoPage(
  payload: StaticPopularVideosPayload,
  page: number,
  pageSize: number,
): StaticRecentVideoPage | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.items)) return null;
  const normalized = payload.items
    .map(normalizeStaticPopularVideoRow)
    .filter((row): row is StaticRecentVideo => row !== null);
  const rawTotal = normalizeCount(payload.total) ?? normalized.length;
  const total = Math.min(rawTotal, normalized.length);
  const pageNum = Math.max(1, Math.floor(page));
  const size = Math.max(1, Math.floor(pageSize));
  const offset = (pageNum - 1) * size;
  return {
    videos: normalized.slice(offset, offset + size),
    total,
    generatedAt: normalizeUnix(payload.generated_at),
  };
}

function normalizeStaticPopularVideoRow(value: unknown): StaticRecentVideo | null {
  const base = normalizeStaticVideoCardBase(value);
  if (!base) return null;
  const row = value as Record<string, unknown>;
  // Old public snapshot rows omitted visibility fields; preserve those rows.
  // If either visibility field is present, never re-label a revoked row public.
  if ((row.status != null && row.status !== "public") ||
      (row.visibility_status != null && row.visibility_status !== "public")) {
    return null;
  }
  return {
    ...base,
    primary_event_title: normalizeNullableString(row.primary_event_title),
    status: "public",
    part: null,
  };
}
