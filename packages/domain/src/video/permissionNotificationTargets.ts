/**
 * Pure SA-082..084 recipient selection, shared by CURRENT and future Hono.
 * Approval and notification opt-in filtering MUST already be enforced by the
 * D1 recipient loader. Never treat this function as authorization.
 */
export function selectVideoPermissionNotificationTargets(
  links: readonly { x_user_id: string; auth_user_id: string }[],
  actorUserId: string,
  videoId: string,
): Array<{ recipientUserId: string; dedupeKey: string }> {
  if (typeof videoId !== "string" || !Array.isArray(links)) return [];
  const normalizedVideoId = videoId.trim();
  const normalizedActorUserId = typeof actorUserId === "string" ? actorUserId.trim() : "";
  if (!normalizedVideoId) return [];
  const targets = new Map<string, { recipientUserId: string; dedupeKey: string }>();
  for (let i = 0; i < links.length; i += 1) {
    if (!Object.hasOwn(links, i)) continue;
    const link = links[i];
    if (!link || typeof link !== "object") continue;
    const rawXUserId = (link as { x_user_id?: unknown }).x_user_id;
    const rawAuthUserId = (link as { auth_user_id?: unknown }).auth_user_id;
    if (typeof rawXUserId !== "string" || typeof rawAuthUserId !== "string") continue;
    const xUserId = rawXUserId.trim();
    const authUserId = rawAuthUserId.trim();
    if (!xUserId || !authUserId) continue;
    if (authUserId === normalizedActorUserId) continue;
    const dedupeKey = `video_edit_permission_granted:${normalizedVideoId}:x:${xUserId}:user:${authUserId}`;
    targets.set(dedupeKey, { recipientUserId: authUserId, dedupeKey });
  }
  return [...targets.values()];
}
