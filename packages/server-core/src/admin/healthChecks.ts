import { and, desc, eq, gte, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { ServerCoreDb as AnyDb } from "../db.ts";
import { events as eventsTable, auditLogs as auditLogsTable, notificationOutbox as notificationOutboxTable, slots as slotsTable, systemSettings, videoEvents as videoEventsTable, videoInteractions as videoInteractionsTable, videoModerationCases as videoModerationCasesTable, videoYoutubeMetadata as videoYoutubeMetadataTable, videos as videosTable, xIdentityRequests as xIdentityRequestsTable } from "@flamenode/db/schema";

export type HealthCheckResult = {
  id: string;
  label: string;
  status: "ok" | "warn" | "info";
  count: number;
  samples: string[];
  note?: string;
};


/** system_settings が default 1 行であるか */
async function checkSystemSettingsSingleRow(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const rows = await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(systemSettings);
  const count = Number(rows[0]?.c ?? 0);
  return {
    id: "system_settings_single_row",
    label: "system_settings グローバル 1 行性",
    status: count === 1 ? "ok" : "warn",
    count,
    samples: [],
  };
}

/** videos.primary_event_id が video_events に対応行を持つか */
async function checkPrimaryEventSync(db: AnyDb): Promise<HealthCheckResult> {
  // primary_event_id が設定されているが video_events に存在しない
  // count は実数を返したいので COUNT(*) と LIMIT サンプルを分離する。
  const where = and(
    isNotNull(videosTable.primary_event_id),
    isNull(videoEventsTable.video_id),
  );
  const join = and(
    eq(videoEventsTable.video_id, videosTable.id),
    eq(videoEventsTable.event_id, videosTable.primary_event_id!),
  );
  const [countRows, sampleRows] = await Promise.all([
    db
      .select({ c: sql<number>`COUNT(*)` })
      .from(videosTable)
      .leftJoin(videoEventsTable, join)
      .where(where),
    db
      .select({ id: videosTable.id })
      .from(videosTable)
      .leftJoin(videoEventsTable, join)
      .where(where)
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "primary_event_sync",
    label: "primary_event_id / video_events 同期",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
  };
}

/** video_events の event_id が events に存在するか */
async function checkOrphanEventRef(db: AnyDb): Promise<HealthCheckResult> {
  const [countRows, sampleRows] = await Promise.all([
    db
      .select({ c: sql<number>`COUNT(*)` })
      .from(videoEventsTable)
      .leftJoin(eventsTable, eq(eventsTable.id, videoEventsTable.event_id))
      .where(isNull(eventsTable.id)),
    db
      .select({ video_id: videoEventsTable.video_id })
      .from(videoEventsTable)
      .leftJoin(eventsTable, eq(eventsTable.id, videoEventsTable.event_id))
      .where(isNull(eventsTable.id))
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "orphan_event_ref",
    label: "video_events.event_id 参照整合性",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.video_id),
  };
}

/** video_events の video_id が videos に存在するか */
async function checkOrphanVideoRef(db: AnyDb): Promise<HealthCheckResult> {
  const [countRows, sampleRows] = await Promise.all([
    db
      .select({ c: sql<number>`COUNT(*)` })
      .from(videoEventsTable)
      .leftJoin(videosTable, eq(videosTable.id, videoEventsTable.video_id))
      .where(isNull(videosTable.id)),
    db
      .select({ video_id: videoEventsTable.video_id })
      .from(videoEventsTable)
      .leftJoin(videosTable, eq(videosTable.id, videoEventsTable.video_id))
      .where(isNull(videosTable.id))
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "orphan_video_ref",
    label: "video_events.video_id 参照整合性",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.video_id),
  };
}

/** available slot に video_id がある */
async function checkAvailableSlotWithVideo(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const where = and(
    eq(slotsTable.status, "available"),
    isNotNull(slotsTable.video_id),
  );
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(slotsTable).where(where),
    db.select({ id: slotsTable.id }).from(slotsTable).where(where).limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "available_slot_with_video",
    label: "available 枠に video_id あり",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
  };
}

/** submitted slot に video_id がない */
async function checkSubmittedSlotWithoutVideo(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const where = and(
    eq(slotsTable.status, "submitted"),
    isNull(slotsTable.video_id),
  );
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(slotsTable).where(where),
    db.select({ id: slotsTable.id }).from(slotsTable).where(where).limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "submitted_slot_without_video",
    label: "submitted 枠に video_id なし",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
  };
}

/** reservation_group_id 内に別ユーザー混在 */
async function checkReservationGroupUserMix(
  db: AnyDb,
): Promise<HealthCheckResult> {
  // 同一 reservation_group_id に内部ユーザーまたは X ID が複数いるグループ。
  // count は混在グループの実数を返したいので、ノーリミットの中間結果から長さを取る。
  // (groupBy + HAVING を COUNT(*) でラップするには subquery が必要だが、混在は実運用で
  //  数十件以下に収まる想定のため、サンプル取得とは分けても合算でも変わらない。)
  const rows = await db
    .select({ reservation_group_id: slotsTable.reservation_group_id })
    .from(slotsTable)
    .where(isNotNull(slotsTable.reservation_group_id))
    .groupBy(slotsTable.reservation_group_id)
    .having(sql`
      COUNT(DISTINCT ${slotsTable.reserved_by_user_id}) > 1
      OR COUNT(DISTINCT ${slotsTable.x_user_id}) > 1
    `);
  const count = rows.length;
  return {
    id: "reservation_group_user_mix",
    label: "reservation_group_id 内に別ユーザー混在",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: rows
      .slice(0, 5)
      .map((r) => r.reservation_group_id ?? "(null)"),
  };
}

/** public 動画のうち YouTube URL 未設定の件数（情報表示用） */
async function checkPublicVideoWithoutYoutubeId(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const where = and(
    eq(videosTable.visibility_status, "public"),
    or(
      isNull(videosTable.youtube_video_id),
      eq(videosTable.youtube_video_id, ""),
    ),
  );
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(videosTable).where(where),
    db.select({ id: videosTable.id }).from(videosTable).where(where).limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "public_video_without_youtube_id",
    label: "public 動画（YouTube URL未設定）",
    status: count === 0 ? "ok" : "info",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
    note:
      count > 0
        ? "YouTube未設定でも作品情報は公開できます。必要に応じて後からURLを追加してください。"
        : undefined,
  };
}

/** voided 動画が非削除・非非表示 */
async function checkVoidedVideoVisible(db: AnyDb): Promise<HealthCheckResult> {
  const where = eq(videosTable.visibility_status, "voided");
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(videosTable).where(where),
    db.select({ id: videosTable.id }).from(videosTable).where(where).limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "voided_video_visible",
    label: "voided videos (visibility_status=voided)",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
    note:
      "visibility_status=voided の動画です。公開導線から除外されているか確認してください。",
  };
}

/** Detect same-start slots that are not part of the same reservation group. */
async function checkSlotDuplicateStartTime(db: AnyDb): Promise<HealthCheckResult> {
  // Keep the existing semantics (NULL groups are distinct, while two
  // non-NULL rows in the same reservation group are one continuous slot),
  // but let SQLite/D1 compare pairs instead of loading every slot into JS.
  // `s1.id < s2.id` makes each unordered pair count once.
  const pairWhere = sql`
    s1.start_time IS NOT NULL
    AND s2.start_time = s1.start_time
    AND s2.event_id = s1.event_id
    AND s1.id < s2.id
    AND (
      s1.reservation_group_id IS NULL
      OR s2.reservation_group_id IS NULL
      OR s1.reservation_group_id <> s2.reservation_group_id
    )
  `;
  const pairFrom = sql`slots AS s1, slots AS s2`;
  const sampleRows = await db
    .select({
      left_id: sql<string>`s1.id`,
      right_id: sql<string>`s2.id`,
      total_count: sql<number>`COUNT(*) OVER()`,
    })
    .from(pairFrom)
    .where(pairWhere)
    .orderBy(sql`s1.event_id, s1.start_time, s1.id, s2.id`)
    .limit(5);
  const duplicateCount = Number(sampleRows[0]?.total_count ?? 0);
  const duplicateSamples = sampleRows.map(
    (row) => `${row.left_id} / ${row.right_id}`,
  );

  return {
    id: "slot_duplicate_start_time",
    label: "同一開始時刻の別枠",
    status: duplicateCount === 0 ? "ok" : "warn",
    count: duplicateCount,
    samples: duplicateSamples,
    note:
      duplicateCount > 0
        ? "同一 event 内に同じ開始時刻で、reservation_group_id が異なる枠ペアがあります。"
        : undefined,
  };
}

/** like_count 実数差分チェック */
const LIKE_COUNT_DRIFT_ABS = 5;
const LIKE_COUNT_DRIFT_RATIO = 0.05;

async function loadVideosWithStoredLikes(
  db: AnyDb,
): Promise<{ id: string; like_count: number }[]> {
  const rows = await db
    .select({
      id: videosTable.id,
      like_count: videosTable.app_like_count,
    })
    .from(videosTable)
    .where(gte(videosTable.app_like_count, 1));
  return rows.map((r) => ({ id: r.id, like_count: r.like_count ?? 0 }));
}

async function checkLikeCountDrift(db: AnyDb): Promise<HealthCheckResult> {
  const videoRows = await loadVideosWithStoredLikes(db);

  if (videoRows.length === 0) {
    return {
      id: "like_count_drift",
      label: "like_count 実数差分 (閾値 max(±5, ±5%))",
      status: "ok",
      count: 0,
      samples: [],
    };
  }

  // video_interactions から like 件数を group by video_id で取得
  const interactionRows = await db
    .select({
      video_id: videoInteractionsTable.video_id,
      cnt: sql<number>`COUNT(*)`,
    })
    .from(videoInteractionsTable)
    .where(eq(videoInteractionsTable.interaction_type, "like"))
    .groupBy(videoInteractionsTable.video_id);

  // JS 側で video_id -> count のマップを作成
  const interactionMap = new Map<string, number>();
  for (const r of interactionRows) {
    interactionMap.set(r.video_id, Number(r.cnt));
  }

  const driftSamples: string[] = [];
  let driftCount = 0;

  for (const video of videoRows) {
    const actual = interactionMap.get(video.id) ?? 0;
    const stored = video.like_count ?? 0;
    const absThreshold = LIKE_COUNT_DRIFT_ABS;
    const ratioThreshold = Math.ceil(actual * LIKE_COUNT_DRIFT_RATIO);
    const threshold = Math.max(absThreshold, ratioThreshold);
    const diff = Math.abs(stored - actual);
    if (diff >= threshold) {
      driftCount++;
      if (driftSamples.length < 5) {
        const triggeredBy =
          ratioThreshold >= absThreshold ? `ratio(${ratioThreshold})` : `abs(${absThreshold})`;
        driftSamples.push(
          `video:${video.id} stored:${stored} actual:${actual} diff:${diff} threshold:${threshold} [${triggeredBy}]`,
        );
      }
    }
  }

  return {
    id: "like_count_drift",
    label: "like_count 実数差分 (閾値 max(±5, ±5%))",
    status: driftCount === 0 ? "ok" : "warn",
    count: driftCount,
    samples: driftSamples,
    note:
      driftCount > 0
        ? "保存されているいいね数と video_interactions の実数が大きくズレている作品があります。"
        : undefined,
  };
}


const LIKE_COUNT_DIAGNOSTIC_MAX_SAMPLE_ID_BYTES = 256;
const MAX_SAFE_DIAGNOSTIC_INTEGER = 9007199254740991;

function readDiagnosticRowField(row: unknown, index: number, name: string): unknown {
  if (!row || typeof row !== "object") throw new Error("invalid diagnostic row");
  // D1 projects ordinary own data fields. Missing or accessor-backed
  // columns cannot establish a complete provider receipt.
  const field = Object.getOwnPropertyDescriptor(row, Array.isArray(row) ? String(index) : name);
  if (!field || !("value" in field)) throw new Error("invalid diagnostic row field");
  return field.value;
}

/** Snapshot the at-most-five provider rows before inspecting their fields.
 * Do not use the provider array's getters, inherited slots or iterator. */
function snapshotDiagnosticRows(receipt: unknown, label: string): unknown[] {
  const invalid = () => new Error(`invalid ${label} diagnostic receipt`);
  try {
    if (!Array.isArray(receipt)) throw invalid();
    const length = Object.getOwnPropertyDescriptor(receipt, "length");
    if (!length || !("value" in length) ||
        typeof length.value !== "number" || !Number.isSafeInteger(length.value) ||
        length.value < 1 || length.value > 5) throw invalid();
    const count = length.value;
    const rows: unknown[] = [];
    for (let index = 0; index < count; index++) {
      const slot = Object.getOwnPropertyDescriptor(receipt, String(index));
      if (!slot || !("value" in slot)) throw invalid();
      rows.push(slot.value);
    }
    return rows;
  } catch {
    throw invalid();
  }
}

function diagnosticNonNegativeSafeInteger(value: unknown): number {
  const decimal = typeof value === "number"
    ? Number.isSafeInteger(value) ? String(value) : ""
    : typeof value === "string" ? value : "";
  // The largest safe integer has 16 decimal digits; reject longer
  // provider receipts before scanning or converting their text.
  if (decimal.length > 16 || !/^(0|[1-9][0-9]*)$/.test(decimal)) {
    throw new Error("unrepresentable diagnostic integer");
  }
  const parsed = Number(decimal);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("unrepresentable diagnostic integer");
  }
  return parsed;
}

const RESERVATION_GROUP_DIAGNOSTIC_MAX_SAMPLES = 5;
// Draft conservative aggregate ceiling: even six JSON escape bytes per
// decoded byte leave room for the fixed 64 KiB response envelope.
const RESERVATION_GROUP_DIAGNOSTIC_MAX_SAMPLE_BYTES = 10_000;

/**
 * Staged U06 alternative only. The per-check route continues to use the
 * CURRENT runner until the corresponding Work Order decision is recorded.
 */
export async function runBoundedReservationGroupUserMixCandidate(db: AnyDb): Promise<HealthCheckResult> {
  const rows = snapshotDiagnosticRows(await db.all(sql`
    WITH mixed AS MATERIALIZED (
      SELECT reservation_group_id
      FROM ${slotsTable}
      WHERE reservation_group_id IS NOT NULL
      GROUP BY reservation_group_id
      HAVING COUNT(DISTINCT reserved_by_user_id) > 1
        OR COUNT(DISTINCT x_user_id) > 1
    ), selected AS MATERIALIZED (
      SELECT reservation_group_id FROM mixed
      ORDER BY reservation_group_id
      LIMIT ${RESERVATION_GROUP_DIAGNOSTIC_MAX_SAMPLES}
    ), bounds AS MATERIALIZED (
      SELECT CASE WHEN COALESCE(SUM(length(CAST(reservation_group_id AS BLOB))), 0) <= ${RESERVATION_GROUP_DIAGNOSTIC_MAX_SAMPLE_BYTES}
        AND COALESCE(MIN(typeof(reservation_group_id) = 'text'), 1) = 1
        THEN 1 ELSE 0 END AS sample_ok
      FROM selected
    )
    SELECT CASE WHEN bounds.sample_ok = 1 THEN selected.reservation_group_id END AS reservation_group_id,
           (SELECT COUNT(*) FROM mixed) AS total_count,
           bounds.sample_ok
    -- Keep one explicit count/validity receipt even when no groups match.
    FROM bounds LEFT JOIN selected ON 1 = 1
    ORDER BY selected.reservation_group_id
  `), "reservation-group");
  // An empty provider response is not evidence of zero matching groups.
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("missing reservation-group diagnostic receipt");
  }
  const count = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(rows[0], 1, "total_count"));
  if (rows.length !== Math.max(1, Math.min(count, RESERVATION_GROUP_DIAGNOSTIC_MAX_SAMPLES))) {
    throw new Error("invalid reservation-group diagnostic sample count");
  }
  let remainingBytes = RESERVATION_GROUP_DIAGNOSTIC_MAX_SAMPLE_BYTES;
  const encoder = HEALTH_CHECKS_UTF8_ENCODER;
  const samples: string[] = [];
  const seenGroupIds = new Set<string>();
  for (const row of rows) {
    if (diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 1, "total_count")) !== count ||
        diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 2, "sample_ok")) !== 1) {
      throw new Error("invalid or oversized reservation-group diagnostic sample");
    }
    const group = readDiagnosticRowField(row, 0, "reservation_group_id");
    if (count === 0) {
      if (group !== null) throw new Error("invalid empty reservation-group diagnostic receipt");
      continue;
    }
    // Bound the provider-decoded representation as well as stored SQL bytes.
    // Reject before allocation if the code units already exceed the remainder.
    if (typeof group !== "string" || group.length > remainingBytes) {
      throw new Error("invalid or oversized reservation-group diagnostic identifier");
    }
    remainingBytes -= encoder.encode(group).byteLength;
    if (remainingBytes < 0) {
      throw new Error("oversized reservation-group diagnostic identifier");
    }
    if (seenGroupIds.has(group)) throw new Error("duplicate reservation-group diagnostic identifier");
    seenGroupIds.add(group);
    samples.push(group);
  }
  return {
    id: "reservation_group_user_mix",
    label: "reservation_group_id 内に別ユーザー混在",
    status: count === 0 ? "ok" : "warn",
    count,
    samples,
  };
}


const SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLES = 5;
// Provisional candidate-only cap, matching the existing mixed-group
// conservative escape-byte allowance. Not an accepted availability policy.
const SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLE_BYTES = 10_000;

/**
 * U06 staged alternative for the Hono per-check route. Keep the existing
 * CURRENT shared health/integrity helpers and route unchanged until actual
 * dense AND sparse Workerd/provider measurements and review select a plan.
 * Each left ID contributes its later IDs minus its later same nonnull-group
 * IDs; five eligible left IDs suffice for the first five ordered pairs.
 */
export async function runBoundedSlotDuplicateStartTimeCandidate(db: AnyDb): Promise<HealthCheckResult> {
  const rows = snapshotDiagnosticRows(await db.all(sql`
    WITH suffixes AS MATERIALIZED (
      SELECT id,event_id,start_time,reservation_group_id,
        COUNT(*) OVER (PARTITION BY event_id,start_time ORDER BY id
          ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) AS after_count,
        COUNT(*) OVER (PARTITION BY event_id,start_time,reservation_group_id ORDER BY id
          ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING) AS same_after_count
      FROM ${slotsTable} WHERE start_time IS NOT NULL
    ), scored AS MATERIALIZED (
      SELECT id,event_id,start_time,reservation_group_id,
        after_count-CASE WHEN reservation_group_id IS NULL THEN 0 ELSE same_after_count END AS pairs
      FROM suffixes
    ), summary AS MATERIALIZED (
      SELECT COALESCE(SUM(pairs),0) AS total_count FROM scored
    ), first_left AS MATERIALIZED (
      SELECT id,event_id,start_time,reservation_group_id FROM scored WHERE pairs>0
      ORDER BY event_id,start_time,id LIMIT ${SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLES}
    ), selected AS MATERIALIZED (
      SELECT s1.id AS left_id,s2.id AS right_id,s1.event_id,s1.start_time
      FROM first_left s1 CROSS JOIN ${slotsTable} s2
      WHERE s2.event_id=s1.event_id AND s2.start_time=s1.start_time AND s1.id<s2.id
        AND (s1.reservation_group_id IS NULL OR s2.reservation_group_id IS NULL
          OR s1.reservation_group_id<>s2.reservation_group_id)
      ORDER BY s1.event_id,s1.start_time,s1.id,s2.id LIMIT ${SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLES}
    ), bounds AS MATERIALIZED (
      SELECT CASE WHEN COALESCE(SUM(length(CAST(left_id AS BLOB))+length(CAST(right_id AS BLOB))),0)
          <= ${SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLE_BYTES}
        AND COALESCE(MIN(typeof(left_id)='text' AND typeof(right_id)='text'),1)=1
        THEN 1 ELSE 0 END AS sample_ok FROM selected
    )
    SELECT CASE WHEN bounds.sample_ok=1 THEN selected.left_id END AS left_id,
           CASE WHEN bounds.sample_ok=1 THEN selected.right_id END AS right_id,
           summary.total_count,bounds.sample_ok
    FROM summary CROSS JOIN bounds LEFT JOIN selected ON 1=1
    ORDER BY selected.event_id,selected.start_time,selected.left_id,selected.right_id
  `), "slot-pair");
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("missing slot-pair diagnostic receipt");
  }
  const count = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(rows[0], 2, "total_count"));
  if (rows.length !== Math.max(1, Math.min(count, SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLES))) {
    throw new Error("invalid slot-pair diagnostic sample count");
  }
  let remainingBytes = SLOT_PAIR_DIAGNOSTIC_MAX_SAMPLE_BYTES;
  const encoder = HEALTH_CHECKS_UTF8_ENCODER;
  const samples: string[] = [];
  const seenPairs = new Set<string>();
  for (const row of rows) {
    if (diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 2, "total_count")) !== count ||
        diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 3, "sample_ok")) !== 1) {
      throw new Error("invalid or oversized slot-pair diagnostic sample");
    }
    const left = readDiagnosticRowField(row, 0, "left_id");
    const right = readDiagnosticRowField(row, 1, "right_id");
    if (count === 0) {
      if (left !== null || right !== null) throw new Error("invalid empty slot-pair diagnostic receipt");
      continue;
    }
    for (const id of [left, right]) {
      if (typeof id !== "string" || id.length > remainingBytes) {
        throw new Error("invalid or oversized slot-pair diagnostic identifier");
      }
      remainingBytes -= encoder.encode(id).byteLength;
      if (remainingBytes < 0) throw new Error("oversized slot-pair diagnostic identifier");
    }
    // The SQL self-join yields distinct unordered pairs of distinct primary
    // keys. Canonicalize only the identity key, not the SQL sample order.
    if (typeof left !== "string" || typeof right !== "string" || left === right) {
      throw new Error("invalid slot-pair diagnostic identity");
    }
    const pairKey = JSON.stringify([left, right].sort());
    if (seenPairs.has(pairKey)) throw new Error("duplicate slot-pair diagnostic identity");
    seenPairs.add(pairKey);
    samples.push(`${left} / ${right}`);
  }
  return {
    id: "slot_duplicate_start_time",
    label: "同一開始時刻の別枠",
    status: count === 0 ? "ok" : "warn",
    count,
    samples,
    note: count > 0
      ? "同一 event 内に同じ開始時刻で、reservation_group_id が異なる枠ペアがあります。"
      : undefined,
  };
}

/**
 * Staged U06 alternative only; the route uses the CURRENT runner above.
 * D-13-51 assigns the warm-max decision to MIG-0606 U02; do not mount this
 * SQL aggregation until that measurement and its owning decision are recorded.
 */
export async function runBoundedLikeCountDriftCandidate(db: AnyDb): Promise<HealthCheckResult> {
  const rows = snapshotDiagnosticRows(await db.all(sql`
    WITH observed AS MATERIALIZED (
      SELECT
        v.rowid AS row_order,
        v.id AS id,
        v.app_like_count AS stored,
        (
          SELECT COUNT(*)
          FROM ${videoInteractionsTable} AS i
          WHERE i.video_id = v.id
            AND i.interaction_type = 'like'
        ) AS actual,
        typeof(v.app_like_count) AS stored_type
      FROM ${videosTable} AS v
      WHERE v.app_like_count >= 1
    ),
    validated AS MATERIALIZED (
      SELECT
        row_order,
        id,
        stored,
        actual,
        CASE
          WHEN stored_type = 'integer'
            AND stored >= 1
            AND stored <= ${MAX_SAFE_DIAGNOSTIC_INTEGER}
            AND typeof(actual) = 'integer'
            AND actual >= 0
            AND actual <= ${MAX_SAFE_DIAGNOSTIC_INTEGER}
          THEN 1
          ELSE 0
        END AS valid
      FROM observed
    ),
    classified AS MATERIALIZED (
      SELECT
        row_order,
        id,
        stored,
        actual,
        valid,
        CASE WHEN valid = 1 THEN CAST(abs(stored - actual) AS INTEGER) END AS diff,
        CASE
          WHEN valid = 1 THEN CAST(max(
            ${LIKE_COUNT_DRIFT_ABS},
            actual / 20 + CASE WHEN actual % 20 = 0 THEN 0 ELSE 1 END
          ) AS INTEGER)
        END AS threshold,
        CASE
          WHEN valid = 1 THEN CAST(actual / 20 + CASE WHEN actual % 20 = 0 THEN 0 ELSE 1 END AS INTEGER)
        END AS ratio_threshold
      FROM validated
    ),
    summary AS (
      SELECT
        CAST(COALESCE(SUM(CASE WHEN valid = 0 THEN 1 ELSE 0 END), 0) AS TEXT) AS invalid_count,
        CAST(COALESCE(SUM(CASE WHEN valid = 1 AND diff >= threshold THEN 1 ELSE 0 END), 0) AS TEXT) AS drift_count
      FROM classified
    ),
    samples AS (
      SELECT
        row_order,
        CASE
          WHEN typeof(id) = 'text'
            AND length(CAST(id AS BLOB)) <= ${LIKE_COUNT_DIAGNOSTIC_MAX_SAMPLE_ID_BYTES}
          THEN id
          ELSE NULL
        END AS id,
        length(CAST(id AS BLOB)) AS id_bytes,
        CAST(stored AS TEXT) AS stored,
        CAST(actual AS TEXT) AS actual,
        CAST(diff AS TEXT) AS diff,
        CAST(threshold AS TEXT) AS threshold,
        CAST(ratio_threshold AS TEXT) AS ratio_threshold,
        CASE WHEN ratio_threshold >= ${LIKE_COUNT_DRIFT_ABS} THEN 1 ELSE 0 END AS ratio_triggered
      FROM classified
      WHERE valid = 1 AND diff >= threshold
      ORDER BY row_order
      LIMIT 5
    )
    SELECT
      summary.invalid_count,
      summary.drift_count,
      samples.id,
      samples.id_bytes,
      samples.stored,
      samples.actual,
      samples.diff,
      samples.threshold,
      samples.ratio_threshold,
      samples.ratio_triggered
    FROM summary
    LEFT JOIN samples ON 1 = 1
    ORDER BY samples.row_order
    LIMIT 5
  `), "like-count");

  if (!Array.isArray(rows) || rows.length === 0) throw new Error("missing diagnostic summary");
  const first = rows[0];
  const invalidCount = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(first, 0, "invalid_count"));
  if (invalidCount !== 0) throw new Error("invalid like-count diagnostic input");
  const driftCount = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(first, 1, "drift_count"));
  const samples: string[] = [];
  const seenVideoIds = new Set<string>();
  if (rows.length !== Math.max(1, Math.min(driftCount, 5))) {
    throw new Error("invalid like-count diagnostic sample count");
  }

  for (const row of rows) {
    if (diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 0, "invalid_count")) !== 0 ||
        diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 1, "drift_count")) !== driftCount) {
      throw new Error("inconsistent like-count diagnostic summary");
    }
    const idValue = readDiagnosticRowField(row, 2, "id");
    const idBytesValue = readDiagnosticRowField(row, 3, "id_bytes");
    if (driftCount === 0) {
      // LEFT JOIN emits exactly one summary-only row, with every sample field NULL.
      const sampleFields = ["id", "id_bytes", "stored", "actual", "diff", "threshold", "ratio_threshold", "ratio_triggered"];
      if (sampleFields.some((name, index) => readDiagnosticRowField(row, index + 2, name) !== null)) {
        throw new Error("invalid empty like-count diagnostic sample");
      }
      continue;
    }
    if (idValue === null || idValue === undefined) {
      throw new Error("invalid diagnostic sample identifier");
    }
    if (typeof idValue !== "string") throw new Error("invalid diagnostic sample identifier");
    const idBytes = diagnosticNonNegativeSafeInteger(idBytesValue);
    if (
      idBytes > LIKE_COUNT_DIAGNOSTIC_MAX_SAMPLE_ID_BYTES ||
      idValue.length > LIKE_COUNT_DIAGNOSTIC_MAX_SAMPLE_ID_BYTES
    ) {
      throw new Error("diagnostic sample identifier exceeds byte bound");
    }
    const decodedBytes = HEALTH_CHECKS_UTF8_ENCODER.encode(idValue).byteLength;
    if (decodedBytes > LIKE_COUNT_DIAGNOSTIC_MAX_SAMPLE_ID_BYTES) {
      throw new Error("diagnostic sample identifier exceeds byte bound");
    }
    // The SQL receipt carries the stored UTF-8 byte length. Do not present
    // a sample as exact if its provider-decoded identifier disagrees.
    if (decodedBytes !== idBytes) throw new Error("invalid like-count diagnostic identifier length");

    const stored = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 4, "stored"));
    const actual = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 5, "actual"));
    const diff = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 6, "diff"));
    const threshold = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 7, "threshold"));
    const ratioThreshold = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 8, "ratio_threshold"));
    const ratioTriggered = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 9, "ratio_triggered"));
    if (
      // CURRENT and the SQL candidate both select only stored counts >= 1.
      stored < 1 ||
      diff !== Math.abs(stored - actual) ||
      ratioThreshold !== Math.floor(actual / 20) + (actual % 20 === 0 ? 0 : 1) ||
      threshold !== Math.max(LIKE_COUNT_DRIFT_ABS, ratioThreshold) ||
      diff < threshold ||
      ratioTriggered > 1 ||
      (ratioTriggered === 1) !== (ratioThreshold >= LIKE_COUNT_DRIFT_ABS)
    ) {
      throw new Error("invalid like-count diagnostic receipt");
    }
    if (seenVideoIds.has(idValue)) throw new Error("duplicate like-count diagnostic sample identifier");
    seenVideoIds.add(idValue);
    samples.push(
      "video:" + idValue +
      " stored:" + stored +
      " actual:" + actual +
      " diff:" + diff +
      " threshold:" + threshold +
      " [" + (ratioTriggered === 1 ? "ratio(" + ratioThreshold + ")" : "abs(" + LIKE_COUNT_DRIFT_ABS + ")") + "]",
    );
  }

  if (samples.length !== Math.min(driftCount, 5)) {
    throw new Error("invalid like-count diagnostic sample count");
  }
  return {
    id: "like_count_drift",
    label: "like_count 実数差分 (閾値 max(±5, ±5%))",
    status: driftCount === 0 ? "ok" : "warn",
    count: driftCount,
    samples,
    note: driftCount > 0
      ? "保存されているいいね数と video_interactions の実数が大きくズレている作品があります。"
      : undefined,
  };
}
/** videos statistic columns are canonical. */
async function checkMissingVideoStats(
  _db: AnyDb,
): Promise<HealthCheckResult> {
  return {
    id: "video_statistics_columns",
    label: "video statistics columns",
    status: "ok",
    count: 0,
    samples: [],
    note: "videos.score and videos.app_like_count are canonical.",
  };
}
/** videos に対応する video_youtube_metadata が存在するか */
async function checkMissingVideoYoutubeMetadata(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const where = isNull(videoYoutubeMetadataTable.video_id);
  const [countRows, sampleRows] = await Promise.all([
    db
      .select({ c: sql<number>`COUNT(*)` })
      .from(videosTable)
      .leftJoin(
        videoYoutubeMetadataTable,
        eq(videoYoutubeMetadataTable.video_id, videosTable.id),
      )
      .where(where),
    db
      .select({ id: videosTable.id })
      .from(videosTable)
      .leftJoin(
        videoYoutubeMetadataTable,
        eq(videoYoutubeMetadataTable.video_id, videosTable.id),
      )
      .where(where)
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "missing_video_youtube_metadata",
    label: "video_youtube_metadata 派生行不足",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
    note:
      count > 0
        ? "YouTube 同期状態の初期行がない作品があります。ensureVideoDerivedRows 相当の処理で pending 行を作成してください。"
        : undefined,
  };
}

/** deprecated: outro_comment は clean schema から削除済み */
async function checkVideosOutroComment(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const where = sql`0 = 1`;
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(videosTable).where(where),
    db.select({ id: videosTable.id }).from(videosTable).where(where).limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "videos_outro_comment_legacy",
    label: "outro_comment 削除済み確認",
    status: count === 0 ? "ok" : "info",
    count,
    samples: sampleRows.slice(0, 5).map((r) => r.id),
    note:
      count > 0
        ? "outro_comment は closing_comment に統一済み。旧データは表示のみで、新規書き込みは行わない。"
        : undefined,
  };
}

/** marker_kind 列は 0044 で削除済み */
async function checkChapterNonChapterMarker(
  _db: AnyDb,
): Promise<HealthCheckResult> {
  return {
    id: "chapter_non_chapter_marker",
    label: "video_chapters.marker_kind (削除済み)",
    status: "ok",
    count: 0,
    samples: [],
  };
}

/** video_members.video_id が videos に存在するか (orphan) */
async function checkOrphanVideoMember(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const [countRows, sampleRows] = await Promise.all([
    db
      .select({ c: sql<number>`COUNT(*)` })
      .from(sql`video_members AS vm`)
      .where(sql`NOT EXISTS (SELECT 1 FROM videos v WHERE v.id = vm.video_id)`),
    db
      .select({ id: sql<string>`vm.id`, video_id: sql<string>`vm.video_id` })
      .from(sql`video_members AS vm`)
      .where(sql`NOT EXISTS (SELECT 1 FROM videos v WHERE v.id = vm.video_id)`)
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "orphan_video_member",
    label: "video_members.video_id に対応する videos が無い (orphan)",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => `vm:${r.id} video:${r.video_id}`),
    note: count > 0 ? "video 削除時に video_members を残しています。" : undefined,
  };
}

/** notification_outbox の processing が固着していないか */
async function checkNotificationProcessingStuck(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - 15 * 60;
  const where = and(
    eq(notificationOutboxTable.status, "processing"),
    isNotNull(notificationOutboxTable.processing_started_at),
    lt(notificationOutboxTable.processing_started_at, cutoff),
  );
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(notificationOutboxTable).where(where),
    db
      .select({
        id: notificationOutboxTable.id,
        processing_started_at: notificationOutboxTable.processing_started_at,
      })
      .from(notificationOutboxTable)
      .where(where)
      .orderBy(notificationOutboxTable.processing_started_at)
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "notification_processing_stuck",
    label: "notification_outbox processing 固着",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows
      .slice(0, 5)
      .map((r) => `${r.id} (${r.processing_started_at ?? "?"})`),
    note:
      count > 0
        ? "Worker が処理中のまま戻せていない通知です。再送制御または手動キャンセルを確認してください。"
        : undefined,
  };
}

/** notification_outbox の failed が多すぎないか */
async function checkNotificationFailedVolume(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const [countRows, sampleRows] = await Promise.all([
    db
      .select({ c: sql<number>`COUNT(*)` })
      .from(notificationOutboxTable)
      .where(eq(notificationOutboxTable.status, "failed")),
    db
      .select({ id: notificationOutboxTable.id, type: notificationOutboxTable.type })
      .from(notificationOutboxTable)
      .where(eq(notificationOutboxTable.status, "failed"))
      .orderBy(desc(notificationOutboxTable.created_at))
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "notification_failed_volume",
    label: "notification_outbox failed 件数",
    status: count >= 20 ? "warn" : count > 0 ? "info" : "ok",
    count,
    samples: sampleRows.slice(0, 5).map((r) => `${r.id} (${r.type})`),
    note:
      count > 0
        ? "失敗通知は手動再送またはキャンセルし、古い failed は cleanup の TTL で削除します。"
        : undefined,
  };
}

const FAILED_NOTIFICATION_MAX_SAMPLE_BYTES = 10_000;

/** Staged U06 alternative only. The per-check route continues to use the
 * CURRENT two-read runner until the corresponding Work Order decision is recorded. */
export async function runBoundedNotificationFailedVolumeCandidate(db: AnyDb): Promise<HealthCheckResult> {
  const rows = snapshotDiagnosticRows(await db.all(sql`
    WITH selected AS MATERIALIZED (
      SELECT id, type, created_at FROM ${notificationOutboxTable}
      WHERE status = 'failed' ORDER BY created_at DESC LIMIT 10
    ), samples AS MATERIALIZED (
      SELECT id, type, row_number() OVER (ORDER BY created_at DESC) AS seq
      FROM selected ORDER BY created_at DESC LIMIT 5
    ), bounds AS MATERIALIZED (
      SELECT CASE WHEN COALESCE(SUM(length(CAST(id AS BLOB)) + length(CAST(type AS BLOB))), 0)
        <= ${FAILED_NOTIFICATION_MAX_SAMPLE_BYTES}
        AND COALESCE(MIN(typeof(id) = 'text' AND typeof(type) = 'text'), 1) = 1
        THEN 1 ELSE 0 END AS sample_ok FROM samples
    ), summary AS MATERIALIZED (
      SELECT COUNT(*) AS total_count FROM ${notificationOutboxTable} WHERE status = 'failed'
    )
    SELECT CASE WHEN bounds.sample_ok = 1 THEN samples.id END AS notification_id,
           CASE WHEN bounds.sample_ok = 1 THEN samples.type END AS notification_type,
           summary.total_count, bounds.sample_ok, samples.seq
    FROM bounds CROSS JOIN summary LEFT JOIN samples ON 1 = 1
    ORDER BY samples.seq
  `), "failed-notification");
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 5) {
    throw new Error("invalid failed-notification diagnostic receipt");
  }
  const count = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(rows[0], 2, "total_count"));
  if (rows.length !== Math.max(1, Math.min(count, 5))) {
    throw new Error("invalid failed-notification diagnostic sample count");
  }
  let remaining = FAILED_NOTIFICATION_MAX_SAMPLE_BYTES;
  const encoder = HEALTH_CHECKS_UTF8_ENCODER;
  const samples: string[] = [];
  const seenNotificationIds = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 2, "total_count")) !== count ||
        diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 3, "sample_ok")) !== 1) {
      throw new Error("invalid or oversized failed-notification diagnostic sample");
    }
    const id = readDiagnosticRowField(row, 0, "notification_id");
    const type = readDiagnosticRowField(row, 1, "notification_type");
    const seq = readDiagnosticRowField(row, 4, "seq");
    if (count === 0) {
      if (id !== null || type !== null || seq !== null) {
        throw new Error("invalid empty failed-notification diagnostic receipt");
      }
      continue;
    }
    if (diagnosticNonNegativeSafeInteger(seq) !== index + 1) {
      throw new Error("invalid failed-notification diagnostic sample order");
    }
    for (const value of [id, type]) {
      if (typeof value !== "string" || value.length > remaining) {
        throw new Error("invalid or oversized failed-notification diagnostic text");
      }
      remaining -= encoder.encode(value).byteLength;
      if (remaining < 0) throw new Error("oversized failed-notification diagnostic text");
    }
    // `id` was validated as text in the field loop above. Distinct SQL PKs
    // must not collapse to the same provider-decoded identifier.
    if (typeof id !== "string" || seenNotificationIds.has(id)) {
      throw new Error("duplicate or invalid failed-notification diagnostic identifier");
    }
    seenNotificationIds.add(id);
    samples.push(`${id} (${type})`);
  }
  return {
    id: "notification_failed_volume",
    label: "notification_outbox failed 件数",
    status: count >= 20 ? "warn" : count > 0 ? "info" : "ok",
    count,
    samples,
    note: count > 0
      ? "失敗通知は手動再送またはキャンセルし、古い failed は cleanup の TTL で削除します。"
      : undefined,
  };
}

/** open の video_moderation_cases が期限切れになっていないか */
async function checkOpenModerationCasesOverdue(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const now = Math.floor(Date.now() / 1000);
  const where = and(
    eq(videoModerationCasesTable.status, "open"),
    isNotNull(videoModerationCasesTable.due_at),
    lt(videoModerationCasesTable.due_at, now),
  );
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(videoModerationCasesTable).where(where),
    db
      .select({
        id: videoModerationCasesTable.id,
        video_id: videoModerationCasesTable.video_id,
        due_at: videoModerationCasesTable.due_at,
      })
      .from(videoModerationCasesTable)
      .where(where)
      .orderBy(videoModerationCasesTable.due_at)
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "open_moderation_cases_overdue",
    label: "未解決モデレーション期限切れ",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows.slice(0, 5).map((r) => `${r.id} video:${r.video_id}`),
    note:
      count > 0
        ? "期限切れの open case です。/admin/moderation で解決・却下・キャンセルしてください。"
        : undefined,
  };
}

/** events.public_api_enabled is canonical for public API exposure. */
async function checkActiveApiEndpointsOrphanEvent(
  _db: AnyDb,
): Promise<HealthCheckResult> {
  return {
    id: "public_api_event_flag",
    label: "public API event flag",
    status: "ok",
    count: 0,
    samples: [],
    note: "events.public_api_enabled is canonical.",
  };
}
/** x_identity_requests の merge pending が放置されていないか */
async function checkXIdMergePendingStale(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const cutoff = Math.floor(Date.now() / 1000) - 7 * 86400;
  const where = and(
    eq(xIdentityRequestsTable.request_type, "merge"),
    eq(xIdentityRequestsTable.status, "pending"),
    lt(xIdentityRequestsTable.requested_at, cutoff),
  );
  const [countRows, sampleRows] = await Promise.all([
    db.select({ c: sql<number>`COUNT(*)` }).from(xIdentityRequestsTable).where(where),
    db
      .select({
        id: xIdentityRequestsTable.id,
        from_x_user_id: xIdentityRequestsTable.source_x_user_id,
        to_x_user_id: xIdentityRequestsTable.target_x_user_id,
      })
      .from(xIdentityRequestsTable)
      .where(where)
      .orderBy(xIdentityRequestsTable.requested_at)
      .limit(10),
  ]);
  const count = Number(countRows[0]?.c ?? 0);
  return {
    id: "x_id_merge_pending_stale",
    label: "X ID 統合申請 pending 放置",
    status: count === 0 ? "ok" : "warn",
    count,
    samples: sampleRows
      .slice(0, 5)
      .map((r) => `${r.id} @${r.from_x_user_id} -> @${r.to_x_user_id}`),
    note:
      count > 0
        ? "危険操作のため自動実行せず、影響範囲を確認して承認・却下してください。"
        : undefined,
  };
}

/** audit_logs の normal retention 対象件数 */
async function checkAuditLogsRetentionCandidates(
  db: AnyDb,
): Promise<HealthCheckResult> {
  const settings = await db
    .select({ audit_normal_retention_days: systemSettings.audit_normal_retention_days })
    .from(systemSettings)
    .limit(1);
  const days = Math.max(7, Number(settings[0]?.audit_normal_retention_days ?? 30) || 30);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const where = and(
    or(isNull(auditLogsTable.retention_class), eq(auditLogsTable.retention_class, "normal")),
    lt(auditLogsTable.created_at, cutoff),
  );
  // One D1 statement returns both the full eligible count and the first 5
  // displayed sample rows. The window count is computed before LIMIT; empty results
  // correctly imply zero candidates. Along with settings and session this
  // stays within the S2 maximum of 3 D1 statements.
  const sampleRows = await db
    .select({
      id: auditLogsTable.id,
      table_name: auditLogsTable.table_name,
      created_at: auditLogsTable.created_at,
      total_candidates: sql<number>`COUNT(*) OVER ()`,
    })
    .from(auditLogsTable)
    .where(where)
    .orderBy(auditLogsTable.created_at)
    .limit(5);
  const count = Number(sampleRows[0]?.total_candidates ?? 0);
  return {
    id: "audit_logs_retention_candidates",
    label: "audit_logs normal retention 対象",
    status: count === 0 ? "ok" : "info",
    count,
    samples: sampleRows.map((r) => `${r.id} ${r.table_name}`),
    note:
      count > 0
        ? "normal 監査ログの削除候補です。cleanup Worker の retention 設定を確認してください。"
        : undefined,
  };
}

const RETENTION_DIAGNOSTIC_MAX_SAMPLES = 5;
// Bound JSON-quoted sample fields before returning them from D1. The 48-KiB
// field budget leaves 16 KiB for row keys, counts, separators and provider envelope.
const RETENTION_DIAGNOSTIC_MAX_ENCODED_SAMPLE_BYTES = 48 * 1024;

/** U06 staged Hono-only retention transfer/receipt candidate; no live caller. */
export async function runBoundedAuditRetentionCandidate(db: AnyDb): Promise<HealthCheckResult> {
  const settings = await db
    .select({ audit_normal_retention_days: systemSettings.audit_normal_retention_days })
    .from(systemSettings)
    .limit(1);
  const days = Math.max(7, Number(settings[0]?.audit_normal_retention_days ?? 30) || 30);
  const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
  const rows = snapshotDiagnosticRows(await db.all(sql`
    WITH total AS MATERIALIZED (
      SELECT COUNT(*) AS total_candidates FROM ${auditLogsTable}
      WHERE (retention_class IS NULL OR retention_class = 'normal') AND created_at < ${cutoff}
    ), selected AS MATERIALIZED (
      SELECT id, table_name, created_at
      FROM total CROSS JOIN ${auditLogsTable}
      WHERE total.total_candidates > 0
        AND (retention_class IS NULL OR retention_class = 'normal') AND created_at < ${cutoff}
      ORDER BY created_at LIMIT ${RETENTION_DIAGNOSTIC_MAX_SAMPLES}
    ), bounds AS MATERIALIZED (
      SELECT CASE WHEN COALESCE(SUM(length(CAST(json_quote(id) AS BLOB)) + length(CAST(json_quote(table_name) AS BLOB))), 0)
          <= ${RETENTION_DIAGNOSTIC_MAX_ENCODED_SAMPLE_BYTES}
          AND COALESCE(MIN(typeof(id) = 'text' AND typeof(table_name) = 'text'), 1) = 1
          THEN 1 ELSE 0 END AS sample_ok
      FROM selected
    )
    SELECT CASE WHEN bounds.sample_ok = 1 THEN selected.id END AS id,
           CASE WHEN bounds.sample_ok = 1 THEN selected.table_name END AS table_name,
           total.total_candidates, bounds.sample_ok
    FROM total CROSS JOIN bounds LEFT JOIN selected ON 1 = 1
    ORDER BY selected.created_at
  `), "retention");
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("missing retention diagnostic receipt");
  }
  const count = diagnosticNonNegativeSafeInteger(readDiagnosticRowField(rows[0], 2, "total_candidates"));
  if (rows.length !== Math.max(1, Math.min(count, RETENTION_DIAGNOSTIC_MAX_SAMPLES))) {
    throw new Error("invalid retention diagnostic sample count");
  }
  let remainingBytes = RETENTION_DIAGNOSTIC_MAX_ENCODED_SAMPLE_BYTES;
  const encoder = HEALTH_CHECKS_UTF8_ENCODER;
  const samples: string[] = [];
  const seenAuditIds = new Set<string>();
  for (const row of rows) {
    if (diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 2, "total_candidates")) !== count ||
        diagnosticNonNegativeSafeInteger(readDiagnosticRowField(row, 3, "sample_ok")) !== 1) {
      throw new Error("invalid or oversized retention diagnostic sample");
    }
    const id = readDiagnosticRowField(row, 0, "id");
    const tableName = readDiagnosticRowField(row, 1, "table_name");
    if (count === 0) {
      if (id !== null || tableName !== null) throw new Error("invalid empty retention diagnostic receipt");
      continue;
    }
    if (typeof id !== "string" || typeof tableName !== "string") {
      throw new Error("invalid retention diagnostic identifiers");
    }
    for (const field of [id, tableName]) {
      if (field.length > remainingBytes) throw new Error("oversized retention diagnostic identifier");
      remainingBytes -= encoder.encode(JSON.stringify(field)).byteLength;
      if (remainingBytes < 0) throw new Error("oversized retention diagnostic identifier");
    }
    // Each selected audit row has a distinct primary key. A duplicated
    // decoded identifier cannot establish the requested sample receipt.
    if (seenAuditIds.has(id)) throw new Error("duplicate retention diagnostic identifier");
    seenAuditIds.add(id);
    samples.push(`${id} ${tableName}`);
  }
  return {
    id: "audit_logs_retention_candidates",
    label: "audit_logs normal retention 対象",
    status: count === 0 ? "ok" : "info",
    count,
    samples,
    note: count > 0
      ? "normal 監査ログの削除候補です。cleanup Worker の retention 設定を確認してください。"
      : undefined,
  };
}

/** Explicit, non-user-controlled deep-health check catalog (CURRENT runHealthChecks order). */
export const HEALTH_CHECK_IDS = [
  "system_settings_single_row",
  "primary_event_sync",
  "orphan_event_ref",
  "orphan_video_ref",
  "available_slot_with_video",
  "submitted_slot_without_video",
  "reservation_group_user_mix",
  "public_video_without_youtube_id",
  "voided_video_visible",
  "slot_duplicate_start_time",
  "like_count_drift",
  "video_statistics_columns",
  "missing_video_youtube_metadata",
  "videos_outro_comment_legacy",
  "chapter_non_chapter_marker",
  "orphan_video_member",
  "notification_processing_stuck",
  "notification_failed_volume",
  "open_moderation_cases_overdue",
  "public_api_event_flag",
  "x_id_merge_pending_stale",
  "audit_logs_retention_candidates",
] as const;

type HealthCheckId = (typeof HEALTH_CHECK_IDS)[number];
const healthRunners: Record<HealthCheckId, (db: AnyDb) => Promise<HealthCheckResult>> = {
  system_settings_single_row: checkSystemSettingsSingleRow,
  primary_event_sync: checkPrimaryEventSync,
  orphan_event_ref: checkOrphanEventRef,
  orphan_video_ref: checkOrphanVideoRef,
  available_slot_with_video: checkAvailableSlotWithVideo,
  submitted_slot_without_video: checkSubmittedSlotWithoutVideo,
  reservation_group_user_mix: checkReservationGroupUserMix,
  public_video_without_youtube_id: checkPublicVideoWithoutYoutubeId,
  voided_video_visible: checkVoidedVideoVisible,
  slot_duplicate_start_time: checkSlotDuplicateStartTime,
  like_count_drift: checkLikeCountDrift,
  video_statistics_columns: checkMissingVideoStats,
  missing_video_youtube_metadata: checkMissingVideoYoutubeMetadata,
  videos_outro_comment_legacy: checkVideosOutroComment,
  chapter_non_chapter_marker: checkChapterNonChapterMarker,
  orphan_video_member: checkOrphanVideoMember,
  notification_processing_stuck: checkNotificationProcessingStuck,
  notification_failed_volume: checkNotificationFailedVolume,
  open_moderation_cases_overdue: checkOpenModerationCasesOverdue,
  public_api_event_flag: checkActiveApiEndpointsOrphanEvent,
  x_id_merge_pending_stale: checkXIdMergePendingStale,
  audit_logs_retention_candidates: checkAuditLogsRetentionCandidates,
};

/** Unknown IDs do no work. Each valid request executes only its selected CURRENT check. */
export async function runHealthCheckById(db: AnyDb, id: string): Promise<HealthCheckResult | null> {
  if (!Object.prototype.hasOwnProperty.call(healthRunners, id)) return null;
  return healthRunners[id as HealthCheckId](db);
}

export async function runHealthChecks(db: AnyDb): Promise<HealthCheckResult[]> {
  return Promise.all(HEALTH_CHECK_IDS.map((id) => healthRunners[id](db)));
}

/**
 * 通常の管理画面表示で確認する、短時間で終わる運用チェックだけを実行する。
 *
 * 参照整合性の全件走査、like_count の全動画集計、slot のペア検査などは
 * `runHealthChecks`（deep/run 明示時）へ残し、通常アクセスでD1を圧迫しない。
 */
export async function runOperationalHealthChecks(
  db: AnyDb,
): Promise<HealthCheckResult[]> {
  return Promise.all([
    checkSystemSettingsSingleRow(db),
    checkNotificationProcessingStuck(db),
    checkNotificationFailedVolume(db),
    checkOpenModerationCasesOverdue(db),
    checkXIdMergePendingStale(db),
  ]);
}

const HEALTH_CHECKS_UTF8_ENCODER = new TextEncoder();
