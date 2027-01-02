import { videos } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import {
  canEditVideo,
  type CanEditVideoPrivilegeMode,
  type VideoEditAccessContext,
} from "../auth/ownership.ts";
import {
  resolveAllowedVideoEditSections,
  VIDEO_EDIT_SECTION_PERMISSION_KEYS,
  type AllowedVideoEditSections,
} from "@flamenode/domain/video";

/**
 * Resolve the CURRENT per-section video edit permissions from one request-local
 * authorization snapshot. Supplying accessContext is important: each section
 * probe must reuse the same ownership/event/staff snapshot rather than opening
 * another D1 read.
 */
export async function computeAllowedVideoEditSections(args: {
  db: ServerCoreDb;
  user: { id: string; role?: string | null };
  video: typeof videos.$inferSelect;
  privilegeMode: CanEditVideoPrivilegeMode;
  accessContext: VideoEditAccessContext;
}): Promise<AllowedVideoEditSections> {
  const results = await Promise.all(
    VIDEO_EDIT_SECTION_PERMISSION_KEYS.map(async ({ section, key }) => ({
      section,
      allowed: await canEditVideo({
        db: args.db,
        user: args.user,
        video: args.video,
        requiredKey: key,
        privilegeMode: args.privilegeMode,
        accessContext: args.accessContext,
      }),
    })),
  );
  return resolveAllowedVideoEditSections({
    results,
    video: args.video,
    privilegeMode: args.privilegeMode,
    isCreatorOwner: args.accessContext.ownership.isCreatorOwner,
  });
}
