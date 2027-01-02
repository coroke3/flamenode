/**
 * MIG-0638 U02: staged parity handler for RH-008 POST /api/admin/spreadsheet/import.
 * The default-off V1 surface does not perform import preview or application.
 * CURRENT: app/api/admin/spreadsheet/import/route.ts + src/lib/admin/spreadsheet/{query,importPrepCore,importPreviewToken}.ts.
 *
 * Security & atomicity invariants:
 *   - Guard order: origin -> ADMIN_SPREADSHEET_ENABLED -> session -> writeGuard -> db -> CostGuard("admin_spreadsheet").
 *   - Bounded 8 MiB UTF-8 JSON body reader, max 500 preview rows / max 7 apply rows.
 *   - Dry run issues an HMAC-SHA256 preview token and inserts an unconsumed nonce row in spreadsheet_import_runs.
 *   - Apply verifies the signed preview token BEFORE any D1 read, checks existing rows & FKs within S3 bounds,
 *     and executes nonce consumption + all row mutations + strict audit + static_rebuild_queue in ONE atomic D1 batch
 *     (partial failure rolls back every row, audit entry, queue entry, and nonce consumption).
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import {
  AdminSpreadsheetImportApplyResponseSchema,
  AdminSpreadsheetImportDryRunResponseSchema,
} from "@flamenode/contracts";
import {
  assertAtomicAuditMutationBindLimits,
  mutateWithAudit,
  planAtomicAuditMutationBudget,
  type AtomicAuditMutationInput,
} from "@flamenode/server-core/audit/mutate";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import { sql } from "@flamenode/server-core/sql";
import { buildStaticRebuildQueueBatch } from "@flamenode/server-core/staticRebuild/enqueue";
import type { EnqueueStaticRebuildInput } from "@flamenode/server-core/staticRebuild/types";
import { sessionMiddleware } from "../../../auth/session.ts";
import type { AppEnv } from "../../../env.ts";
import { auditPreloaded } from "../body.ts";
import { getSpreadsheetDb } from "./catalog.ts";
import { assertSpreadsheetImportColumns, collectSpreadsheetImportColumns, prepareSpreadsheetImportRows } from "./importPrepCore.ts";
import {
  buildSpreadsheetImportPreviewBinding,
  issueSpreadsheetImportPreviewToken,
  isAuthenticatedSpreadsheetImportPreviewTimeValid,
  matchesAuthenticatedSpreadsheetImportPreviewBinding,
  requireSpreadsheetImportPreviewSecret,
  verifySpreadsheetImportPreviewToken,
  verifySpreadsheetImportPreviewTokenEnvelope,
  verifySpreadsheetImportPreviewPayloadForBinding,
  type SpreadsheetImportPreviewClaims,
} from "./importPreviewToken.ts";
import type { SpreadsheetDelimiterMode } from "./paste.ts";
import { isSpreadsheetColumnEditable, isValidSqliteTableName } from "./registry.ts";
import {
  applySpreadsheetWriteAvailability,
  applySpreadsheetWriteMiddleware,
  spreadsheetV1Admission,
  spreadsheetV1Unsupported,
  countingRawDb,
  deriveSpreadsheetQueueTargets,
  buildSpreadsheetMemberFkReleaseLookup,
  buildSpreadsheetMemberImportSnapshotFkReleaseLookup,
  validateSpreadsheetMemberFkReleaseLookupReceipt,
  validateSpreadsheetMemberImportFkReleaseLookupReceipt,
  validateSpreadsheetMemberImportSnapshotReceipt,
  spreadsheetMemberForeignKeyRowFromAudit,
  loadSpreadsheetVideoReleaseEvents,
  NOOP_WAKE_HOST,
  PRIVATE_HEADERS,
  resolveSpreadsheetWriteTableContext,
  buildSpreadsheetImportSnapshotFkLookup,
  validateSpreadsheetImportSnapshotFkReceipt,
  validateSpreadsheetImportFkLookupReceipt,
  resolveSpreadsheetSoftwareCatalogImportUpsert,
  resolveSpreadsheetAnnouncementsImportUpsert,
  resolveSpreadsheetSoftwareAliasesImportUpsert,
  resolveSpreadsheetVideoChaptersImportUpsert,
  resolveSpreadsheetVideoYoutubeMetadataImportUpsert,
  resolveSpreadsheetVideoEventsImportUpsert,
  validateSpreadsheetVideoEventsImportReleaseReceipt,
  SPREADSHEET_MAX_STATIC_REBUILD_QUEUE_STATEMENTS,
  SPREADSHEET_STATIC_REBUILD_SPLIT_REQUIRED,
  spreadsheetWriteFailure,
  type SpreadsheetWriteTableContext,
} from "./write.ts";
import { readSpreadsheetJsonBody } from "./writeBody.ts";
import {
  prepareSpreadsheetAtomicImportBase,
  assertSpreadsheetQueueTargets,
  fetchSpreadsheetExistingImportRows,
  planSpreadsheetImportMutations,
  prepareSpreadsheetImportMutationRows,
  SPREADSHEET_FK_PREFLIGHT_MAX_QUERIES,
  SPREADSHEET_IMPORT_APPLY_MAX_ROWS,
  SPREADSHEET_IMPORT_PREVIEW_MAX_ROWS,
  validateSpreadsheetPlannedImportForeignKeys,
  assertSpreadsheetForeignKeyLookup,
  type SpreadsheetImportMutationPlan,
  type SpreadsheetForeignKey,
} from "./writeValidation.ts";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeInputRows(rawRows: unknown): Record<string, string | null>[] | undefined {
  if (rawRows === undefined || rawRows === null) return undefined;
  if (!Array.isArray(rawRows)) throw new Error("invalid_row");
  if (rawRows.length > SPREADSHEET_IMPORT_PREVIEW_MAX_ROWS) {
    throw new Error("too_many_rows");
  }
  return rawRows.map((row) => {
    if (!isPlainRecord(row)) throw new Error("invalid_row");
    const entries: Array<[string, string | null]> = [];
    for (const [key, cell] of Object.entries(row)) {
      if (typeof cell !== "string" && cell !== null) {
        throw new Error("invalid_row");
      }
      entries.push([key, cell]);
    }
    return Object.freeze(Object.fromEntries(entries));
  });
}

export async function buildImportAtomicBatch(
  db: ServerCoreDb,
  ctx: SpreadsheetWriteTableContext,
  planned: SpreadsheetImportMutationPlan,
  claims: SpreadsheetImportPreviewClaims,
  options: {
    authorizedActorId: string;
    consumedAt: number;
    callerQueryCount: number;
    queueTargets: readonly EnqueueStaticRebuildInput[];
    preloaded: ReturnType<typeof auditPreloaded>;
  },
): Promise<AtomicAuditMutationInput> {
  if (!Array.isArray(options.queueTargets)) throw new Error("invalid_row");
  // CURRENT uses one composer for zero, small and wide fanout. Apply
  // the same nonce, PK, audit and Queue attribution checks to all route
  // topologies without the standalone planner's 256-character ID cap.
  const base = prepareSpreadsheetAtomicImportBase(db, ctx, planned, claims, options);
  if (planned.mutations.length === 0 && options.queueTargets.length !== 0) {
    throw new Error("invalid_row");
  }
  assertSpreadsheetQueueTargets(options.queueTargets, options.authorizedActorId);
  const queue =
    options.queueTargets.length > 0
      ? await buildStaticRebuildQueueBatch(
          db,
          options.queueTargets.map((target) => ({
            ...target,
            requestedByUserId: options.authorizedActorId,
          })),
        )
      : { statements: [], expectedChanges: [], acceptedTargetCount: 0 };
  if ((options.queueTargets.length > 0 &&
      (queue.acceptedTargetCount < 1 || queue.statements.length < 1)) ||
      queue.statements.length !== queue.expectedChanges.length) {
    throw new Error("invalid_row");
  }
  if (queue.statements.length > SPREADSHEET_MAX_STATIC_REBUILD_QUEUE_STATEMENTS) {
    throw new Error(SPREADSHEET_STATIC_REBUILD_SPLIT_REQUIRED);
  }
  const mutationStatements = [...base.mutationStatements, ...queue.statements];
  const expectedMutationChanges = [
    ...base.expectedMutationChanges,
    ...queue.expectedChanges,
  ];
  const input: AtomicAuditMutationInput = {
    mutationStatements,
    expectedMutationChanges,
    audits: base.audits,
    callerQueryCount: options.callerQueryCount,
    preloaded: options.preloaded,
    staticRebuildWakeSource: queue.statements.length > 0 ? "admin" : undefined,
  };
  if (!planAtomicAuditMutationBudget(input).withinLimit) {
    throw new Error("batch_too_large");
  }
  assertAtomicAuditMutationBindLimits(db, input);
  return input;
}

async function handleImportPost(c: Context<AppEnv>): Promise<Response> {
  const user = c.get("user");
  if (!user) return c.json({ ok: false, reason: "unauthenticated" }, 401, PRIVATE_HEADERS);

  try {
    const rawBody = await readSpreadsheetJsonBody<unknown>(c.req.raw);
    if (!isPlainRecord(rawBody)) {
      return c.json({ error: "invalid_json" }, 400, PRIVATE_HEADERS);
    }

    const table = typeof rawBody.table === "string" ? rawBody.table.trim() : "";
    if (!table) {
      return c.json({ error: "unknown_table" }, 400, PRIVATE_HEADERS);
    }

    const mode = rawBody.mode === "upsert" ? "upsert" : "insert";
    const hasHeader = rawBody.hasHeader !== false;
    const delimiter: SpreadsheetDelimiterMode =
      rawBody.delimiter === "csv" || rawBody.delimiter === "tsv" ? rawBody.delimiter : "auto";
    if (rawBody.text !== undefined && rawBody.text !== null && typeof rawBody.text !== "string") {
      throw new Error("invalid_row");
    }
    const text = typeof rawBody.text === "string" ? rawBody.text : undefined;
    const inputRows = normalizeInputRows(rawBody.rows);
    const dryRun = rawBody.dryRun === true;

    const rawDb = getSpreadsheetDb(c.env.DB);
    const db = c.get("db");
    const preloaded = auditPreloaded(c);

    const readCounter = { reads: 0 };
    const countedDb = countingRawDb(rawDb, readCounter);
    const previewToken = typeof rawBody.previewToken === "string" ? rawBody.previewToken : "";
    let secret: string | null = null;
    let authenticatedEnvelope: SpreadsheetImportPreviewClaims | null = null;
    let verifiedPayload: Awaited<ReturnType<typeof verifySpreadsheetImportPreviewPayloadForBinding>> = null;
    let ctx: SpreadsheetWriteTableContext;
    let foreignKeys: readonly SpreadsheetForeignKey[];
    let rows: Record<string, string | null>[];
    let warnings: string[];
    let mappedColumns: string[];
    let invalidColumns: string[];
    let preloadedExistingRows: Map<string, Record<string, unknown>> | null = null;
    let preloadedSoftwareAliasesImport: Awaited<ReturnType<typeof resolveSpreadsheetSoftwareAliasesImportUpsert>> = null;
    let preloadedVideoChaptersImport: Awaited<ReturnType<typeof resolveSpreadsheetVideoChaptersImportUpsert>> = null;
    let preloadedVideoYoutubeMetadataImport: Awaited<ReturnType<typeof resolveSpreadsheetVideoYoutubeMetadataImportUpsert>> = null;
    let preloadedVideoEventsImport: Awaited<ReturnType<typeof resolveSpreadsheetVideoEventsImportUpsert>> = null;

    if (!dryRun && mode === "upsert" &&
        (table === "software_catalog" || table === "software_aliases" || table === "announcements" || table === "video_chapters" || table === "video_youtube_metadata" || table === "video_events")) {
      // Authenticate the HMAC envelope and payload before reading any row
      // snapshot. The live schema fingerprint is still checked below.
      if (!previewToken) {
        return c.json({ error: "preview_required" }, 409, PRIVATE_HEADERS);
      }
      secret = requireSpreadsheetImportPreviewSecret(
        (c.env as { SPREADSHEET_IMPORT_PREVIEW_SECRET?: string }).SPREADSHEET_IMPORT_PREVIEW_SECRET,
      );
      const envelope = await verifySpreadsheetImportPreviewTokenEnvelope(
        previewToken,
        secret,
        { operatorUserId: user.id, table, mode },
      );
      if (!envelope) {
        return c.json({ error: "preview_required" }, 409, PRIVATE_HEADERS);
      }
      authenticatedEnvelope = envelope;

      const safeClaimColumns =
        envelope.columns.every(isValidSqliteTableName) &&
        new Set(envelope.columns).size === envelope.columns.length;
      if (safeClaimColumns) {
        const parsed = prepareSpreadsheetImportRows({
          text,
          rows: inputRows,
          // Do not hand the authenticated claim's own array to the parser.
          columnNames: [...envelope.columns],
          hasHeader,
          delimiter,
        });
        verifiedPayload = await verifySpreadsheetImportPreviewPayloadForBinding(envelope, parsed.rows);
        if (!verifiedPayload) {
          return c.json({ error: "preview_required" }, 409, PRIVATE_HEADERS);
        }
        const verifiedRows = verifiedPayload.rows;
        let combinedCatalog: Awaited<ReturnType<typeof resolveSpreadsheetSoftwareCatalogImportUpsert>> = null;
        let combinedAliases: Awaited<ReturnType<typeof resolveSpreadsheetSoftwareAliasesImportUpsert>> = null;
        let combinedAnnouncements: Awaited<ReturnType<typeof resolveSpreadsheetAnnouncementsImportUpsert>> = null;
        let combinedVideoChapters: Awaited<ReturnType<typeof resolveSpreadsheetVideoChaptersImportUpsert>> = null;
        let combinedVideoYoutubeMetadata: Awaited<ReturnType<typeof resolveSpreadsheetVideoYoutubeMetadataImportUpsert>> = null;
        let combinedVideoEvents: Awaited<ReturnType<typeof resolveSpreadsheetVideoEventsImportUpsert>> = null;
        if (table === "software_catalog" &&
            envelope.primaryKeys.length === 1 && envelope.primaryKeys[0] === "id") {
          combinedCatalog = await resolveSpreadsheetSoftwareCatalogImportUpsert(countedDb, verifiedRows);
        } else if (table === "software_aliases" &&
            envelope.primaryKeys.length === 2 &&
            envelope.primaryKeys[0] === "software_id" &&
            envelope.primaryKeys[1] === "normalized_alias") {
          combinedAliases = await resolveSpreadsheetSoftwareAliasesImportUpsert(countedDb, verifiedRows);
        } else if (table === "announcements" &&
            envelope.primaryKeys.length === 1 && envelope.primaryKeys[0] === "id") {
          combinedAnnouncements = await resolveSpreadsheetAnnouncementsImportUpsert(countedDb, verifiedRows);
        } else if (table === "video_chapters" &&
            envelope.primaryKeys.length === 1 && envelope.primaryKeys[0] === "id") {
          combinedVideoChapters = await resolveSpreadsheetVideoChaptersImportUpsert(countedDb, verifiedRows);
        } else if (table === "video_youtube_metadata" &&
            envelope.primaryKeys.length === 1 && envelope.primaryKeys[0] === "video_id") {
          combinedVideoYoutubeMetadata = await resolveSpreadsheetVideoYoutubeMetadataImportUpsert(countedDb, verifiedRows);
        } else if (table === "video_events" &&
            envelope.primaryKeys.length === 2 &&
            envelope.primaryKeys[0] === "video_id" &&
            envelope.primaryKeys[1] === "event_id") {
          combinedVideoEvents = await resolveSpreadsheetVideoEventsImportUpsert(countedDb, verifiedRows);
        }
        const combined = combinedCatalog ?? combinedAliases ?? combinedAnnouncements ?? combinedVideoChapters ?? combinedVideoYoutubeMetadata ?? combinedVideoEvents;
        const resolved = combined ?? await resolveSpreadsheetWriteTableContext(countedDb, table);
        ctx = resolved.ctx;
        foreignKeys = resolved.foreignKeys;
        rows = verifiedRows;
        warnings = parsed.warnings;
        mappedColumns = parsed.mappedColumns;
        invalidColumns = parsed.invalidColumns;
        if (combined) preloadedExistingRows = combined.existingRowsByPk;
        if (combinedAliases) preloadedSoftwareAliasesImport = combinedAliases;
        if (combinedVideoChapters) preloadedVideoChaptersImport = combinedVideoChapters;
        if (combinedVideoYoutubeMetadata) preloadedVideoYoutubeMetadataImport = combinedVideoYoutubeMetadata;
        if (combinedVideoEvents) preloadedVideoEventsImport = combinedVideoEvents;
      } else {
        const resolved = await resolveSpreadsheetWriteTableContext(countedDb, table);
        ctx = resolved.ctx;
        foreignKeys = resolved.foreignKeys;
        // CURRENT rejects a known readonly table before parsing import rows.
        if (ctx.def.mode !== "editable") {
          return c.json({ error: "table_readonly" }, 400, PRIVATE_HEADERS);
        }
        const parsed = prepareSpreadsheetImportRows({
          text,
          rows: inputRows,
          columnNames: ctx.columnNames,
          hasHeader,
          delimiter,
        });
        rows = parsed.rows;
        warnings = parsed.warnings;
        mappedColumns = parsed.mappedColumns;
        invalidColumns = parsed.invalidColumns;
      }
    } else {
      const resolved = await resolveSpreadsheetWriteTableContext(countedDb, table);
      ctx = resolved.ctx;
      foreignKeys = resolved.foreignKeys;
      // CURRENT rejects a known readonly table before parsing import rows.
      if (ctx.def.mode !== "editable") {
        return c.json({ error: "table_readonly" }, 400, PRIVATE_HEADERS);
      }
      const parsed = prepareSpreadsheetImportRows({
        text,
        rows: inputRows,
        columnNames: ctx.columnNames,
        hasHeader,
        delimiter,
      });
      rows = parsed.rows;
      warnings = parsed.warnings;
      mappedColumns = parsed.mappedColumns;
      invalidColumns = parsed.invalidColumns;
    }
    if (ctx.def.mode !== "editable") {
      return c.json({ error: "table_readonly" }, 400, PRIVATE_HEADERS);
    }
    const importedColumns = collectSpreadsheetImportColumns(rows, mappedColumns);
    const knownColumns = new Set(ctx.columns.map(column => column.name));
    const readonlyColumns = [...importedColumns].filter((column) =>
      knownColumns.has(column) && !isSpreadsheetColumnEditable(ctx.def, column),
    );
    assertSpreadsheetImportColumns({
      mappedColumns: mappedColumns.length > 0 ? mappedColumns : [...importedColumns],
      invalidColumns,
      columnNames: ctx.columnNames,
      readonlyColumns,
    });

    const importWarnings = [...warnings];
    if (rows.length > SPREADSHEET_IMPORT_APPLY_MAX_ROWS) {
      importWarnings.push(
        `一括反映は ${SPREADSHEET_IMPORT_APPLY_MAX_ROWS} 行までです。500 行まではプレビューできますが、分割して反映してください。`,
      );
    }

    const signingSecret = secret ?? requireSpreadsheetImportPreviewSecret(
      (c.env as { SPREADSHEET_IMPORT_PREVIEW_SECRET?: string }).SPREADSHEET_IMPORT_PREVIEW_SECRET,
    );
    const previewBinding = await buildSpreadsheetImportPreviewBinding({
      operatorUserId: user.id,
      table: ctx.def.table,
      mode,
      columns: ctx.columnNames,
      primaryKeys: [...ctx.primaryKeys],
      schemaColumns: ctx.columns.map((col) => ({
        ...col,
        enumValues: col.enumValues ? [...col.enumValues] : undefined,
      })),
      rows,
    }, verifiedPayload);

    if (dryRun) {
      const issued = await issueSpreadsheetImportPreviewToken(previewBinding, signingSecret);
      await db.run(sql`
        INSERT INTO "spreadsheet_import_runs" (
          "nonce", "operator_user_id", "table_name", "mode",
          "payload_hash", "schema_fingerprint", "expires_at", "consumed_at", "created_at"
        ) VALUES (
          ${issued.claims.nonce},
          ${issued.claims.operatorUserId},
          ${issued.claims.table},
          ${issued.claims.mode},
          ${issued.claims.payloadHash},
          ${issued.claims.schemaFingerprint},
          ${issued.claims.expiresAt},
          ${null},
          ${issued.claims.issuedAt}
        )
      `);
      const response = AdminSpreadsheetImportDryRunResponseSchema.parse({
        ok: true,
        dryRun: true,
        previewToken: issued.token,
        applyMaxRows: SPREADSHEET_IMPORT_APPLY_MAX_ROWS,
        rowCount: rows.length,
        mappedColumns,
        warnings: importWarnings,
        preview: rows.slice(0, 20),
      });
      return c.json(response, 200, PRIVATE_HEADERS);
    }

    if (!previewToken) {
      return c.json({ error: "preview_required" }, 409, PRIVATE_HEADERS);
    }
    // Reuse only this request's authenticated envelope. CURRENT verifies
    // after the live binding is built, so repeat the cheap time predicate
    // at this boundary without repeating HMAC or reading D1.
    const claims = authenticatedEnvelope
      ? (matchesAuthenticatedSpreadsheetImportPreviewBinding(authenticatedEnvelope, previewBinding) &&
          isAuthenticatedSpreadsheetImportPreviewTimeValid(authenticatedEnvelope)
          ? authenticatedEnvelope : null)
      : await verifySpreadsheetImportPreviewToken(previewToken, signingSecret, previewBinding);
    if (!claims) {
      return c.json({ error: "preview_required" }, 409, PRIVATE_HEADERS);
    }

    const prepared = prepareSpreadsheetImportMutationRows(ctx, rows);
    if (prepared.errors.length > 0) {
      const response = AdminSpreadsheetImportApplyResponseSchema.parse({
        ok: true,
        inserted: 0,
        updated: 0,
        skipped: 0,
        errors: prepared.errors,
        mappedColumns,
        warnings: importWarnings,
      });
      return c.json(response, 200, PRIVATE_HEADERS);
    }

    const upsertReads = mode === "upsert" ? 1 : 0;
    if (SPREADSHEET_FK_PREFLIGHT_MAX_QUERIES < upsertReads) {
      throw new Error("batch_too_large");
    }
    let existing: Map<string, Record<string, unknown>> | null = preloadedExistingRows;
    let memberImportLookup: ReturnType<typeof buildSpreadsheetMemberImportSnapshotFkReleaseLookup> = null;
    let memberImportSnapshot: ReturnType<typeof validateSpreadsheetMemberImportSnapshotReceipt> | null = null;
    let snapshotFkImportLookup: ReturnType<typeof buildSpreadsheetImportSnapshotFkLookup> = null;
    let snapshotFkImportSnapshot: ReturnType<typeof validateSpreadsheetImportSnapshotFkReceipt> | null = null;
    if (preloadedVideoChaptersImport) {
      snapshotFkImportLookup = preloadedVideoChaptersImport.fkLookup;
      snapshotFkImportSnapshot = preloadedVideoChaptersImport.fkSnapshot;
    }
    if (upsertReads > 0 && existing === null) {
      if (ctx.def.table === "video_members") {
        memberImportLookup = buildSpreadsheetMemberImportSnapshotFkReleaseLookup(ctx, foreignKeys, prepared);
        if (memberImportLookup) {
          const receipt = await countedDb.prepare(memberImportLookup.statement)
            .bind(...memberImportLookup.binds).all<unknown>();
          memberImportSnapshot = validateSpreadsheetMemberImportSnapshotReceipt(
            ctx, memberImportLookup, receipt,
          );
          existing = memberImportSnapshot.existingRowsByPk;
        } else {
          existing = await fetchSpreadsheetExistingImportRows(
            countedDb, ctx, prepared, SPREADSHEET_FK_PREFLIGHT_MAX_QUERIES,
          );
        }
      } else if (ctx.def.table === "slots" || ctx.def.table === "video_chapters") {
        snapshotFkImportLookup = buildSpreadsheetImportSnapshotFkLookup(ctx, foreignKeys, prepared);
        if (snapshotFkImportLookup) {
          const receipt = await countedDb.prepare(snapshotFkImportLookup.statement)
            .bind(...snapshotFkImportLookup.binds).all<unknown>();
          snapshotFkImportSnapshot = validateSpreadsheetImportSnapshotFkReceipt(
            ctx, foreignKeys, snapshotFkImportLookup, receipt,
          );
          existing = snapshotFkImportSnapshot.existingRowsByPk;
        } else {
          existing = await fetchSpreadsheetExistingImportRows(
            countedDb, ctx, prepared, SPREADSHEET_FK_PREFLIGHT_MAX_QUERIES,
          );
        }
      } else {
        existing = await fetchSpreadsheetExistingImportRows(
          countedDb, ctx, prepared, SPREADSHEET_FK_PREFLIGHT_MAX_QUERIES,
        );
      }
    }
    const planned = planSpreadsheetImportMutations(ctx, prepared, mode, existing, user.id);
    const remainingReadBudget = SPREADSHEET_FK_PREFLIGHT_MAX_QUERIES - upsertReads;
    let eventIdsByVideo: Map<string, string[]>;
    let videoReads = 0;
    if (ctx.def.table === "software_aliases" && preloadedSoftwareAliasesImport) {
      // The composite-PK/FK receipt is checked after pure planning so row and
      // planner errors retain precedence over referential-integrity failures.
      assertSpreadsheetForeignKeyLookup(
        preloadedSoftwareAliasesImport.fkLookup,
        preloadedSoftwareAliasesImport.fkRows,
      );
      eventIdsByVideo = new Map();
    } else if (ctx.def.table === "video_youtube_metadata" && preloadedVideoYoutubeMetadataImport) {
      // video_id is both the canonical PK and the videos.id FK. The combined
      // receipt is asserted after pure planning; metadata writes enqueue only
      // video/global YouTube projections, not event-release lookups.
      assertSpreadsheetForeignKeyLookup(
        preloadedVideoYoutubeMetadataImport.fkLookup,
        preloadedVideoYoutubeMetadataImport.fkRows,
      );
      eventIdsByVideo = new Map();
    } else if (ctx.def.table === "video_events" && preloadedVideoEventsImport) {
      // Both composite PK columns are required FKs. Assert them in live catalog
      // order after pure planning, then validate the pre-read release rows.
      for (let index = 0; index < preloadedVideoEventsImport.fkLookups.length; index++) {
        const column = foreignKeys[index]!.column;
        assertSpreadsheetForeignKeyLookup(
          preloadedVideoEventsImport.fkLookups[index]!,
          preloadedVideoEventsImport.fkRowsByColumn[column] ?? [],
        );
      }
      eventIdsByVideo = planned.mutations.length > 0
        ? validateSpreadsheetVideoEventsImportReleaseReceipt(
            preloadedVideoEventsImport.releaseIds,
            preloadedVideoEventsImport.releaseRows,
          )
        : new Map<string, string[]>();
    } else if (ctx.def.table === "video_members" && memberImportLookup && memberImportSnapshot) {
      // The combined UPSERT CTE already captured all before-images, supplied
      // UPDATE FK values, effective INSERT defaults and release rows. Keep the
      // planner's structural/audit checks before applying FK error precedence.
      await validateSpreadsheetPlannedImportForeignKeys(
        countedDb, ctx, [], prepared, planned, remainingReadBudget,
      );
      eventIdsByVideo = validateSpreadsheetMemberImportFkReleaseLookupReceipt(
        ctx, foreignKeys, memberImportLookup, memberImportSnapshot, planned,
      );
    } else if (ctx.def.table === "video_members" && planned.mutations.length > 0) {
      // INSERT mode and unsupported dynamic-default schemas retain the
      // existing bounded FK/release CTE and safe fallback.
      await validateSpreadsheetPlannedImportForeignKeys(
        countedDb, ctx, [], prepared, planned, remainingReadBudget,
      );
      const fkRows = prepared.preparedRows.map((entry) => entry.row);
      for (const mutation of planned.mutations) {
        if (mutation.audit.operation === "CREATE") {
          fkRows.push(spreadsheetMemberForeignKeyRowFromAudit(mutation.audit, foreignKeys));
        }
      }
      const audits = planned.mutations.map((mutation) => mutation.audit);
      const combined = buildSpreadsheetMemberFkReleaseLookup(foreignKeys, fkRows, audits);
      if (combined) {
        const receipt = await countedDb.prepare(combined.statement).bind(...combined.binds).all<unknown>();
        eventIdsByVideo = validateSpreadsheetMemberFkReleaseLookupReceipt(combined, receipt).eventIdsByVideo;
      } else {
        await validateSpreadsheetPlannedImportForeignKeys(
          countedDb, ctx, foreignKeys, prepared, planned, remainingReadBudget,
        );
        const loaded = await loadSpreadsheetVideoReleaseEvents(rawDb, audits);
        eventIdsByVideo = loaded.eventIdsByVideo;
        videoReads = loaded.reads;
      }
    } else if ((ctx.def.table === "slots" || ctx.def.table === "video_chapters") &&
        snapshotFkImportLookup && snapshotFkImportSnapshot) {
      // Keep planner/audit errors ahead of FK errors; the one-query CTE has
      // already returned all effective FK rows, so this validation is pure.
      await validateSpreadsheetPlannedImportForeignKeys(
        countedDb, ctx, [], prepared, planned, remainingReadBudget,
      );
      validateSpreadsheetImportFkLookupReceipt(foreignKeys, snapshotFkImportLookup, snapshotFkImportSnapshot);
      if (ctx.def.table === "video_chapters") {
        // Chapter changes enqueue the owning video detail only; there is no
        // event-release target or additional release lookup for this table.
        eventIdsByVideo = new Map<string, string[]>();
      } else {
        const audits = planned.mutations.map((mutation) => mutation.audit);
        const loaded = audits.length > 0
          ? await loadSpreadsheetVideoReleaseEvents(rawDb, audits)
          : { eventIdsByVideo: new Map<string, string[]>(), reads: 0 };
        eventIdsByVideo = loaded.eventIdsByVideo;
        videoReads = loaded.reads;
      }
    } else {
      await validateSpreadsheetPlannedImportForeignKeys(
        countedDb, ctx, foreignKeys, prepared, planned, remainingReadBudget,
      );
      const loaded = planned.mutations.length > 0
        ? await loadSpreadsheetVideoReleaseEvents(rawDb, planned.mutations.map((m) => m.audit))
        : { eventIdsByVideo: new Map<string, string[]>(), reads: 0 };
      eventIdsByVideo = loaded.eventIdsByVideo;
      videoReads = loaded.reads;
    }
    const queueTargets =
      planned.mutations.length > 0
        ? deriveSpreadsheetQueueTargets(
            planned.mutations.map((m) => m.audit),
            eventIdsByVideo,
          )
        : [];
    const callerQueryCount = 3 + readCounter.reads + videoReads;

    // CURRENT samples consumption after preparation. Its nonce CAS
    // permits equality at expiration after successful verification.
    // The table CHECK (consumed_at >= created_at) independently rejects
    // a backward clock jump before issuance, rolling back the batch.
    // Preserve the actual clock and existing error path; do not clamp it.
    const consumedAt = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(consumedAt) || consumedAt > claims.expiresAt) {
      throw new Error("preview_required");
    }
    const atomic = await buildImportAtomicBatch(db, ctx, planned, claims, {
      authorizedActorId: user.id,
      consumedAt,
      callerQueryCount,
      queueTargets,
      preloaded,
    });
    await mutateWithAudit(db, atomic, NOOP_WAKE_HOST);

    const response = AdminSpreadsheetImportApplyResponseSchema.parse({
      ok: true,
      inserted: planned.inserted,
      updated: planned.updated,
      skipped: planned.skipped,
      errors: [],
      pendingPublicReflection: queueTargets.length > 0,
      mappedColumns,
      warnings: importWarnings,
    });
    return c.json(response, 200, PRIVATE_HEADERS);
  } catch (error) {
    return spreadsheetWriteFailure(c, error);
  }
}

/** This router is only mounted by the full CURRENT parity harness. */
export function createSpreadsheetImportParityRoutes(
  options: { session?: MiddlewareHandler<AppEnv> } = {},
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  applySpreadsheetWriteMiddleware(routes, "/import", options.session);

  // RH-008 POST /api/admin/spreadsheet/import
  routes.post("/import", handleImportPost);

  return routes;
}


export function createSpreadsheetImportRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  applySpreadsheetWriteAvailability(routes, "/import");
  routes.post(
    "/import",
    sessionMiddleware() as unknown as MiddlewareHandler<AppEnv>,
    spreadsheetV1Admission,
    spreadsheetV1Unsupported,
  );
  return routes;
}
