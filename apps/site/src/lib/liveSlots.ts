/**
 * Browser read of RH-020 (`GET /api/live/events/{id}/slots`, CURRENT route kept until Phase 6). Returns null on
 * any failure so callers keep the static body and show a degraded note (MIG-0502 T05).
 */
export type LiveSlotStatus = "available" | "reserved" | "submitted";
export type LiveSlotRow = Readonly<{ id: string; status: LiveSlotStatus; display_name?: string | null; public_video_id?: string | null }>;
export type LiveSlots = Readonly<{ slots: readonly LiveSlotRow[]; truncated: boolean }>;

export function parseLiveSlots(value: unknown): LiveSlots | null {
  if (!value || typeof value !== "object") return null;
  const rows = (value as { slots?: unknown }).slots;
  if (!Array.isArray(rows)) return null;
  const slots: LiveSlotRow[] = [];
  const seenIds = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") return null;
    const r = row as Record<string, unknown>;
    // The UI treats every non-available status as taken; reject unknown values
    // instead of displaying corrupt or changed API data as occupied slots.
    if (typeof r.id !== "string" || !r.id || seenIds.has(r.id) ||
        (r.status !== "available" && r.status !== "reserved" && r.status !== "submitted")) return null;
    seenIds.add(r.id);
    if (r.public_video_id !== undefined && r.video_id !== undefined && r.public_video_id !== r.video_id) return null;
    const rawVideoId = r.public_video_id !== undefined ? r.public_video_id : r.video_id;
    if (rawVideoId !== undefined && rawVideoId !== null && typeof rawVideoId !== "string") return null;
    slots.push({
      id: r.id,
      status: r.status,
      display_name: typeof r.display_name === "string" ? r.display_name : null,
      public_video_id: rawVideoId ?? null,
    });
  }
  return { slots, truncated: (value as { truncated?: unknown }).truncated === true };
}

export async function fetchLiveSlots(
  eventId: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<LiveSlots | null> {
  // CURRENT and Hono normalize IDs by trimming and bounding to 128 UTF-16
  // units. Do not request a different event or a browser-normalized dot path.
  if (signal?.aborted || typeof eventId !== "string" || !eventId ||
      eventId !== eventId.trim() || eventId.length > 128 || eventId === "." || eventId === "..") return null;
  try {
    const response = await fetcher(`/api/live/events/${encodeURIComponent(eventId)}/slots`, {
      signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { accept: "application/json" },
    });
    if (signal?.aborted || !response.ok || response.status !== 200 || response.redirected ||
        response.type === "opaque" || response.type === "opaqueredirect") {
      void Promise.resolve(response.body?.cancel?.()).catch(() => {});
      return null;
    }
    const payload: unknown = await response.json();
    if (signal?.aborted || !payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const receipt = payload as Record<string, unknown>;
    // Both producers return event_id and an explicit boolean truncated. A
    // shape-valid wrong-event or malformed receipt must not admit private RH-014.
    if (receipt.event_id !== eventId || typeof receipt.truncated !== "boolean") return null;
    return parseLiveSlots(payload);
  } catch {
    return null;
  }
}
