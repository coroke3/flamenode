/** MIG-0737 U01 / RH-008: CURRENT spreadsheet import two-phase transport.
 * IMPORTANT: isolated until MIG-0638 backend write routes and Ops admin auth are reviewed.
 * Preview tokens are server-issued opaque secrets, never stored in HTML or localStorage.
 */
import { z } from "zod";
import type { OpsFetch, OpsResult } from "./read.js";
import { classifySpreadsheet404, isDirectSpreadsheetResponse } from "./adminSpreadsheet.js";

export const MAX_IMPORT_TEXT_CHARS = 2_000_000;
export const MAX_IMPORT_APPLY_ROWS = 7;

export type SpreadsheetImportDraft = {
  table: string;
  text: string;
  hasHeader: boolean;
  delimiter: "auto" | "csv" | "tsv";
  mode: "insert" | "upsert";
};

const previewSchema = z.object({
  ok: z.literal(true),
  dryRun: z.literal(true),
  rowCount: z.number().int().nonnegative(),
  mappedColumns: z.array(z.string()),
  warnings: z.array(z.string()),
  preview: z.array(z.record(z.string().nullable())),
  previewToken: z.string().min(1),
  applyMaxRows: z.number().int().positive(),
});

const applySchema = z.object({
  ok: z.literal(true),
  inserted: z.number().int().nonnegative(),
  updated: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  errors: z.array(z.object({ index: z.number().int().nonnegative(), message: z.string() })),
  mappedColumns: z.array(z.string()),
  warnings: z.array(z.string()),
  pendingPublicReflection: z.boolean().optional(),
});

export type SpreadsheetImportPreview = z.infer<typeof previewSchema>;
export type SpreadsheetImportApplyResult = z.infer<typeof applySchema>;
export type SpreadsheetImportResponse<T> = OpsResult<T> | { status: "disabled" | "previewRequired" };

function validDraft(draft: SpreadsheetImportDraft): boolean {
  // Both CURRENT and staged Hono trim table names before resolution.
  // Reject a noncanonical selection instead of authorizing a different table.
  return typeof draft.table === "string" && draft.table.length > 0 &&
    draft.table === draft.table.trim() &&
    typeof draft.text === "string" && draft.text.trim().length > 0 &&
    draft.text.length <= MAX_IMPORT_TEXT_CHARS &&
    (draft.delimiter === "auto" || draft.delimiter === "csv" || draft.delimiter === "tsv") &&
    (draft.mode === "insert" || draft.mode === "upsert") &&
    typeof draft.hasHeader === "boolean";
}

/** Stable snapshot for preview invalidation. Token remains outside this string. */
export function spreadsheetImportFingerprint(draft: SpreadsheetImportDraft): string {
  return JSON.stringify([draft.table, draft.text, draft.hasHeader, draft.delimiter, draft.mode]);
}

// CURRENT and Hono return this exact error envelope on preview-token rejection.
// Other conflicts are still ambiguous; never turn them into permission to retry.
// The optional diagnostic must not indefinitely hold the form busy.
async function classifyImportConflict(
  response: Response,
  signal?: AbortSignal,
): Promise<SpreadsheetImportResponse<never>> {
  if (signal?.aborted || response.ok !== false ||
      response.headers?.get("content-range") != null ||
      response.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return { status: "unavailable" };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), 250);
    if (signal) {
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) resolve(null);
    }
  });
  try {
    const body: unknown = await Promise.race([
      Promise.resolve().then(() => response.json()).catch(() => null),
      stopped,
    ]);
    if (signal?.aborted) return { status: "unavailable" };
    return body && typeof body === "object" && !Array.isArray(body) &&
      Object.keys(body).length === 1 && Object.hasOwn(body, "error") &&
      "error" in body && body.error === "preview_required"
      ? { status: "previewRequired" } : { status: "unavailable" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function submitImport<T>(
  fetchFn: OpsFetch,
  body: Record<string, unknown>,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
): Promise<SpreadsheetImportResponse<T>> {
  if (signal?.aborted) return { status: "unavailable" };
  try {
    const res = await fetchFn("/api/admin/spreadsheet/import", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (signal?.aborted || !isDirectSpreadsheetResponse(res)) return { status: "unavailable" };
    if (res.status === 401) return { status: "anonymous" };
    if (res.status === 403) return { status: "forbidden" };
    if (res.status === 404) return classifySpreadsheet404(res, signal);
    if (res.status === 501) return { status: "unsupported" };
    if (res.status === 409) return await classifyImportConflict(res, signal);
    // RH-008 issues complete JSON receipts. A partial or unrelated media
    // type must not grant a preview credential or settle an atomic write.
    if (res.status !== 200 || res.ok !== true ||
        res.headers?.get("content-range") != null ||
        res.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
      return { status: "unavailable" };
    }
    const payload: unknown = await res.json();
    if (signal?.aborted) return { status: "unavailable" };
    // The canonical preview carries dryRun:true; an apply never carries
    // a dryRun marker. Check the raw envelope before Zod strips unknown keys.
    if (typeof payload !== "object" || payload === null || Array.isArray(payload) ||
        (body.dryRun === true
          ? !("dryRun" in payload) || payload.dryRun !== true
          : "dryRun" in payload)) return { status: "unavailable" };
    const checked = schema.safeParse(payload);
    return checked.success ? { status: "ok", data: checked.data } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

// Both CURRENT and the staged RH-008 producer return rows.slice(0, 20).
// A partial/missing sample is not confirmation of the proposed mutation.
export function validSpreadsheetImportPreview(preview: SpreadsheetImportPreview): boolean {
  if (!Number.isSafeInteger(preview.rowCount) || preview.rowCount < 1 || preview.rowCount > 500 ||
      !Array.isArray(preview.preview) || preview.preview.length !== Math.min(preview.rowCount, 20) ||
      !Number.isSafeInteger(preview.applyMaxRows) || preview.applyMaxRows < 1 ||
      typeof preview.previewToken !== "string" || !preview.previewToken ||
      !Array.isArray(preview.mappedColumns) ||
      !preview.mappedColumns.every(column => typeof column === "string" && column.length > 0)) return false;
  // CURRENT and Hono text imports assign every mapped column on every
  // sample row, including null for absent cells. Repeated header mappings
  // are legitimate (last assignment wins); an all-blank header can have
  // zero mapped columns. Preserve both cases without inventing values.
  const columns = new Set(preview.mappedColumns);
  return preview.preview.every(row => {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
    const keys = Object.keys(row);
    return keys.length === columns.size && keys.every(key =>
      columns.has(key) && (row[key] === null || typeof row[key] === "string"));
  });
}

export function previewSpreadsheetImport(
  fetchFn: OpsFetch,
  draft: SpreadsheetImportDraft,
  signal?: AbortSignal,
): Promise<SpreadsheetImportResponse<SpreadsheetImportPreview>> {
  if (!validDraft(draft)) return Promise.resolve({ status: "unavailable" });
  return submitImport(fetchFn, { ...draft, dryRun: true }, previewSchema, signal).then((result) => {
    if (result.status !== "ok") return result;
    const p = result.data;
    // CURRENT uses a 7-row D1 statement cap for apply. Previewing more is allowed,
    // but a token for >7 rows must never enable the apply action.
    if (!validSpreadsheetImportPreview(p)) {
      return { status: "unavailable" };
    }
    return result;
  });
}

/** CURRENT and staged Hono validate all rows before their atomic batch.
 * A 200 with row errors is a known no-write result, not a successful import.
 * A clean result must account for every row in the single-use preview.
 */
export function validSpreadsheetImportSettlement(
  result: SpreadsheetImportApplyResult,
  rowCount: number,
  mode: SpreadsheetImportDraft["mode"],
): boolean {
  if (!Number.isSafeInteger(rowCount) || rowCount < 1 || rowCount > MAX_IMPORT_APPLY_ROWS) return false;
  const { inserted, updated, skipped, errors, pendingPublicReflection } = result;
  const counts = [inserted, updated, skipped];
  if (counts.some(count => !Number.isSafeInteger(count) || count < 0 || count > rowCount)) return false;
  const total = inserted + updated + skipped;
  if (errors.length > 0) {
    const indices = errors.map(error => error.index);
    return total === 0 && pendingPublicReflection !== true &&
      indices.length <= rowCount && new Set(indices).size === indices.length &&
      indices.every(index => Number.isSafeInteger(index) && index >= 0 && index < rowCount);
  }
  return total === rowCount && (mode === "upsert" || (updated === 0 && skipped === 0));
}

/** Caller must provide a token bound to the identical draft; UI must re-confirm. */
export function applySpreadsheetImport(
  fetchFn: OpsFetch,
  draft: SpreadsheetImportDraft,
  preview: SpreadsheetImportPreview,
  previewFingerprint: string,
  signal?: AbortSignal,
): Promise<SpreadsheetImportResponse<SpreadsheetImportApplyResult>> {
  if (!validDraft(draft) || spreadsheetImportFingerprint(draft) !== previewFingerprint ||
    !preview.previewToken ||
    !validSpreadsheetImportPreview(preview) ||
    preview.rowCount > Math.min(preview.applyMaxRows, MAX_IMPORT_APPLY_ROWS)) {
    return Promise.resolve({ status: "unavailable" });
  }
  const rowCount = preview.rowCount;
  const mode = draft.mode;
  // Both producer stages parse the identical text/schema binding and echo
  // its ordered mapping, including repeated headers. A receipt with another
  // mapping cannot prove that the reviewed import settled (even on denial).
  const columns = [...preview.mappedColumns];
  return submitImport(fetchFn, { ...draft, previewToken: preview.previewToken }, applySchema, signal).then(result =>
    result.status !== "ok" || (validSpreadsheetImportSettlement(result.data, rowCount, mode) &&
      result.data.mappedColumns.length === columns.length &&
      columns.every((column, index) => result.data.mappedColumns[index] === column))
      ? result : { status: "unavailable" });

}
