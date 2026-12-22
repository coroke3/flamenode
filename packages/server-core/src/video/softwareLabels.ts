import { asc, eq } from "drizzle-orm";
import { softwareCatalog, videoSoftwares } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";

/**
 * Read the CURRENT display labels for a video's linked software.
 * Keep the join, video predicate, and stable two-column ordering identical;
 * this helper performs no writes, audit, queue, or host work.
 */
export async function getVideoSoftwareLabels(
  db: ServerCoreDb,
  videoId: string,
): Promise<string[]> {
  const rows = await db
    .select({ raw_label: videoSoftwares.raw_label })
    .from(videoSoftwares)
    .innerJoin(
      softwareCatalog,
      eq(softwareCatalog.id, videoSoftwares.software_id),
    )
    .where(eq(videoSoftwares.video_id, videoId))
    .orderBy(
      asc(softwareCatalog.name),
      asc(videoSoftwares.raw_label),
    );
  return rows.map((row) => row.raw_label);
}

export async function getVideoSoftwareLabel(
  db: ServerCoreDb,
  videoId: string,
): Promise<string | null> {
  const labels = await getVideoSoftwareLabels(db, videoId);
  return labels.length > 0 ? labels.join(", ") : null;
}
