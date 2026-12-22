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
  const normalizedVideoId = videoId.trim();
  const normalizedActorUserId = actorUserId.trim();
  if (!normalizedVideoId) return [];
  const targets = new Map<string, { recipientUserId: string; dedupeKey: string }>();
  for (const link of links) {
    if (!link) continue;
    const xUserId = link.x_user_id.trim();
    const authUserId = link.auth_user_id.trim();
    if (!xUserId || !authUserId) continue;
    if (authUserId === normalizedActorUserId) continue;
    const dedupeKey = `video_edit_permission_granted:${normalizedVideoId}:x:${xUserId}:user:${authUserId}`;
    targets.set(dedupeKey, { recipientUserId: authUserId, dedupeKey });
  }
  return [...targets.values()];
}
