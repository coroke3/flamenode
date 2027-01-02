import {
  MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS,
  memberSuggestionsTarget,
} from "../staticRebuild/hooks.ts";
import type { EnqueueStaticRebuildInput } from "../staticRebuild/types.ts";

/**
 * Pure SA-082..084 CURRENT static rebuild fanout, after atomic permission
 * preflight and bounded event-ID resolution. The caller enqueues these as
 * part of the SAME audited D1 mutation batch. This is not a Queue sender.
 */
export function permissionRebuildTargets(input: {
  hasNewXUsers: boolean;
  visibilityStatus: string | null;
  eventIds: readonly string[];
  actorUserId: string;
}): EnqueueStaticRebuildInput[] {
  const { hasNewXUsers, visibilityStatus, eventIds, actorUserId } = input;
  if (eventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS) {
    throw new RangeError("video_permission_rebuild_target_limit_exceeded");
  }
  const normalizedEventIds: string[] = [];
  const seenEvents = new Set<string>();
  for (let index = 0; index < eventIds.length; index += 1) {
    if (!Object.hasOwn(eventIds, index)) continue;
    const raw = eventIds[index];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seenEvents.has(trimmed)) continue;
    seenEvents.add(trimmed);
    normalizedEventIds.push(trimmed);
  }
  return [
    memberSuggestionsTarget("video_permissions_batch"),
    ...(hasNewXUsers
      ? [{
          targetType: "users_index" as const,
          targetId: "global",
          reason: "video_permissions_new_x_user",
          priority: "low" as const,
          requestedByUserId: actorUserId,
        }]
      : []),
    ...(visibilityStatus === "public"
      ? normalizedEventIds.map((eventId) => ({
          targetType: "event_release" as const,
          targetId: eventId,
          reason: "video_permissions_batch",
          priority: "high" as const,
          requestedByUserId: actorUserId,
        }))
      : []),
  ];
}
