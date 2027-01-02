import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { softwareAliases, softwareCatalog, videoSoftwares } from "@flamenode/db/schema";
import { MAX_ATOMIC_VIDEO_SOFTWARES } from "@flamenode/domain/video/atomicLimits";
import { normalizeSoftwareCatalogName, normalizeSoftwareKey, normalizeSoftwareLabels } from "@flamenode/domain/software/labels";
import type { ServerCoreDb } from "../db.ts";
import { generateId } from "../id.ts";
import type { UnslottedVideoAtomicPlan } from "./unslottedEventPlans.ts";

/**
 * Re-evaluate alias-first active software selection inside the same D1 batch.
 * This must run BEFORE every video, software, or audit write. All lookups
 * use unique indexes; at most four labels and one JSON1 bind.
 */
export function buildFreeVideoSoftwareSelectionGuardSql(
  expected: readonly { aliasKey: string; name: string; targetId: string | null }[],
): SQL {
  if (expected.length < 1 || expected.length > MAX_ATOMIC_VIDEO_SOFTWARES ||
      expected.some(row => !row.aliasKey || !row.name ||
        row.aliasKey !== normalizeSoftwareKey(row.name) ||
        (row.targetId !== null && !row.targetId.trim())) ||
      new Set(expected.map(row => row.aliasKey)).size !== expected.length) {
    throw new Error("free_video_software_selection_guard_arguments_invalid");
  }
  return sql`
    WITH incoming AS (
      SELECT json_extract(value, '$.aliasKey') AS alias_key,
             json_extract(value, '$.name') AS name_key,
             json_extract(value, '$.targetId') AS expected_id
      FROM json_each(${JSON.stringify(expected)})
    ),
    resolved AS (
      SELECT expected_id,
        COALESCE(
          (SELECT c.id FROM software_aliases a
            JOIN software_catalog c ON c.id = a.software_id
            WHERE a.normalized_alias = incoming.alias_key AND c.is_active = 1 LIMIT 1),
          (SELECT c.id FROM software_catalog c
            WHERE c.normalized_name = incoming.name_key AND c.is_active = 1 LIMIT 1)
        ) AS actual_id
      FROM incoming
    )
    SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM resolved WHERE actual_id IS NOT expected_id
    ) THEN 1 ELSE json_extract('not-valid-json', '$') END
  `;
}

/** The existing UNIQUE indexes and LEFT JOIN bound this receipt to at most
 * one row per requested alias, plus one null-alias row per requested name.
 * A catalog may appear for several distinct aliases, but never with conflicting
 * names or both a null and a matching alias. Do not normalize stored identity.
 * This checks receipt shape, not completeness/freshness: the existing
 * transaction-time selection guard still has to re-evaluate all input keys.
 */
function decodeSoftwareLookup(
  rows: unknown, names: readonly string[], aliasKeys: readonly string[],
) {
  const invalid = () => new Error("free_video_software_lookup_receipt_invalid");
  const own = (object: object, key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !("value" in descriptor)) throw invalid();
    return descriptor.value;
  };
  if (!Array.isArray(rows)) throw invalid();
  const length = own(rows, "length");
  if (typeof length !== "number" || !Number.isSafeInteger(length) ||
      length < 0 || length > names.length + aliasKeys.length) throw invalid();
  const aliasByKey = new Map<string, string>();
  const catalogByName = new Map<string, string>();
  const nameById = new Map<string, string>();
  const nullAliasIds = new Set<string>();
  const aliasedIds = new Set<string>();
  const requestedNames = new Set(names);
  const requestedAliases = new Set(aliasKeys);
  for (let index = 0; index < length; index++) {
    const row = own(rows, String(index));
    if (!row || typeof row !== "object" || Array.isArray(row)) throw invalid();
    const id = own(row, "softwareId");
    const name = own(row, "normalizedName");
    const alias = own(row, "normalizedAlias");
    if (typeof id !== "string" || !id.trim() || typeof name !== "string" ||
        (nameById.has(id) && nameById.get(id) !== name) ||
        (catalogByName.has(name) && catalogByName.get(name) !== id)) throw invalid();
    if (alias === null) {
      if (!requestedNames.has(name) || nullAliasIds.has(id) || aliasedIds.has(id)) throw invalid();
      nullAliasIds.add(id);
    } else {
      if (typeof alias !== "string" || !requestedAliases.has(alias) ||
          aliasByKey.has(alias) || nullAliasIds.has(id)) throw invalid();
      aliasByKey.set(alias, id);
      aliasedIds.add(id);
    }
    nameById.set(id, name);
    catalogByName.set(name, id);
  }
  return { aliasByKey, catalogByName };
}

/**
 * MIG-0651 SA-086 U02 UNMOUNTED: bounded new-video software INSERT plan.
 * Mirrors CURRENT alias-first resolution and active catalog lookup. Unlike
 * update, creation has no pre-existing video_softwares rows to delete.
 * Caller MUST append all statements/audits to the video INSERT in ONE
 * mutateWithAudit batch and include the actual 0..3 pre-read D1 queries in
 * the S3 budget. Never execute a statement or trust client-owned snapshots.
 * A concurrent new normalized catalog name violates the canonical UNIQUE
 * index and fails the whole transaction rather than creating an orphan.
 */
export async function buildFreeVideoSoftwareInsertPlan(
  db: ServerCoreDb,
  args: { videoId: string; actorUserId: string; raw: string | null | undefined; now: number },
): Promise<UnslottedVideoAtomicPlan> {
  const { videoId, actorUserId, now } = args;
  if (!videoId || !actorUserId || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("free_video_software_arguments_invalid");
  }
  const labels = normalizeSoftwareLabels(args.raw);
  if (labels.length > MAX_ATOMIC_VIDEO_SOFTWARES) {
    throw new Error("video_software_atomic_limit_exceeded");
  }
  if (labels.length === 0) return { statements: [], expectedChanges: [], audits: [] };

  const aliasKeys = labels.map(normalizeSoftwareKey);
  const names = labels.map(normalizeSoftwareCatalogName);
  // S3: one bounded SELECT resolves direct names and active alias targets.
  // Putting the joined alias's nullable column in an outer OR forces a full
  // scan of software_catalog (confirmed via SQLite EXPLAIN QUERY PLAN).
  // Instead filter catalog IDs through the indexed software_aliases subquery:
  // SQLite can use MULTI-INDEX OR on normalized_name and catalog PK.
  // Names and aliases are globally unique, so <=4 labels bound the result.
  // Alias-first wins even if the input is also a direct catalog name.
  const matching = await db.select({
    softwareId: softwareCatalog.id,
    normalizedName: softwareCatalog.normalized_name,
    normalizedAlias: softwareAliases.normalized_alias,
  }).from(softwareCatalog)
    .leftJoin(softwareAliases, and(
      eq(softwareAliases.software_id, softwareCatalog.id),
      inArray(softwareAliases.normalized_alias, aliasKeys),
    ))
    .where(and(
      eq(softwareCatalog.is_active, 1),
      or(
        inArray(softwareCatalog.normalized_name, names),
        inArray(softwareCatalog.id, db.select({
          software_id: softwareAliases.software_id,
        }).from(softwareAliases).where(
          inArray(softwareAliases.normalized_alias, aliasKeys),
        )),
      ),
    ));
  const { aliasByKey, catalogByName } = decodeSoftwareLookup(matching, names, aliasKeys);
  const newCatalogs: (typeof softwareCatalog.$inferSelect)[] = [];
  const links: (typeof videoSoftwares.$inferSelect)[] = [];
  const seen = new Set<string>();
  const preflightSelections: Array<{ aliasKey: string; name: string; targetId: string | null }> = [];
  for (const [index, label] of labels.entries()) {
    const name = names[index];
    let softwareId = aliasByKey.get(aliasKeys[index]) ?? catalogByName.get(name);
    preflightSelections.push({aliasKey: aliasKeys[index], name, targetId: softwareId ?? null});
    if (!softwareId) {
      softwareId = generateId("sw");
      newCatalogs.push({
        id: softwareId, name: label, normalized_name: name, category: null,
        usage_count: 0, is_active: 1, is_verified: 0, created_at: now, updated_at: now,
      });
    }
    if (seen.has(softwareId)) continue;
    seen.add(softwareId);
    links.push({ video_id: videoId, software_id: softwareId, raw_label: label });
  }
  const statements: UnslottedVideoAtomicPlan["statements"] = [];
  const expectedChanges: UnslottedVideoAtomicPlan["expectedChanges"] = [];
  const audits: UnslottedVideoAtomicPlan["audits"] = [];
  // A prepared SELECT (not a request-time D1 read). Composer hoists it before video INSERT.
  statements.push(db.run(buildFreeVideoSoftwareSelectionGuardSql(preflightSelections)));
  expectedChanges.push(null);
  if (newCatalogs.length > 0) {
    statements.push(db.insert(softwareCatalog).values(newCatalogs));
    expectedChanges.push(newCatalogs.length);
    audits.push(...newCatalogs.map((row) => ({
      table_name: "software_catalog", target_id: row.id, operation: "CREATE" as const,
      before: null, after: { ...row }, actor_user_id: actorUserId,
      context: "video-save:software-catalog", retention_class: "normal" as const, strict: true,
    })));
  }
  if (links.length > 0) {
    statements.push(db.insert(videoSoftwares).values(links));
    expectedChanges.push(links.length);
    audits.push(...links.map((row) => ({
      table_name: "video_softwares",
      target_id: [row.video_id, row.software_id].map(encodeURIComponent).join(":"),
      operation: "CREATE" as const, before: null, after: { ...row },
      actor_user_id: actorUserId, context: "video-save:software",
      retention_class: "normal" as const, strict: true,
    })));
  }
  return { statements, expectedChanges, audits };
}
