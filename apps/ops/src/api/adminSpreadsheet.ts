import {
  AdminSpreadsheetPageResponseSchema,
  AdminSpreadsheetTablesResponseSchema,
  type AdminSpreadsheetPageResponse,
  type AdminSpreadsheetTableDef,
  type AdminSpreadsheetTablesResponse,
} from "@flamenode/contracts";
import type { ZodType } from "zod";
import { cancelUnreadBody, getJson, type OpsFetch, type OpsResult } from "./read.js";

/** MIG-0737 U01: CURRENT RH-003/009 paths; the feature-disabled 404 is distinct from an unknown table. */
export type SpreadsheetReadResult<T> = OpsResult<T> | { status: "disabled" };

// RH-003/007/009 are direct same-origin administrative reads. An opaque
// or followed receipt cannot identify the requested endpoint or its denial.
export function isDirectSpreadsheetResponse(response: Response): boolean {
  return !response.redirected && response.type !== "opaque" &&
    response.type !== "opaqueredirect" && response.type !== "error" &&
    Number.isInteger(response.status) && response.status >= 200 &&
    response.status < 600 && !(response.status >= 300 && response.status < 400);
}

// Both Hono and CURRENT trim the decoded table query. Do not request a
// different table from the one selected by the caller. Invalid UTF-16 must
// also settle as unavailable, rather than throwing out of the read adapter.
function encodeSpreadsheetTable(table: string): string | null {
  if (typeof table !== "string" || !table || table !== table.trim()) return null;
  try { return encodeURIComponent(table); }
  catch { return null; }
}

function isSpreadsheetJsonReceipt(response: Response): boolean {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

// A cancelled 404 read must settle even if its optional body reader ignores abort.
export async function classifySpreadsheet404(
  response: Response,
  signal?: AbortSignal,
): Promise<SpreadsheetReadResult<never>> {
  let onAbort: (() => void) | undefined;
  try {
    if (signal?.aborted) { cancelUnreadBody(response); return { status: "unavailable" }; }
    // The feature flag contract is a JSON error envelope. A proxy HTML/text
    // 404 that happens to contain JSON is not proof that the feature is disabled.
    if (!isSpreadsheetJsonReceipt(response)) return { status: "notFound" };
    const aborted = new Promise<null>(resolve => {
      if (!signal) return;
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) resolve(null);
    });
    // Preserve the existing distinction: only the explicit marker means disabled.
    // No live-read deadline or ambiguous-404 export policy is introduced here.
    const body: unknown = await Promise.race([response.json().catch(() => null), aborted]);
    if (signal?.aborted) return { status: "unavailable" };
    return body && typeof body === "object" && !Array.isArray(body) &&
      "error" in body && body.error === "spreadsheet_disabled"
      ? { status: "disabled" } : { status: "notFound" };
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function getSpreadsheetJson<T>(
  fetchFn: OpsFetch,
  path: string,
  schema: ZodType<T>,
  signal?: AbortSignal,
): Promise<SpreadsheetReadResult<T>> {
  try {
    if (signal?.aborted) return { status: "unavailable" };
    const response = await fetchFn(path, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { accept: "application/json" },
      signal,
    });
    if (signal?.aborted || !isDirectSpreadsheetResponse(response)) { cancelUnreadBody(response); return { status: "unavailable" }; }
    if (response.status === 401) { cancelUnreadBody(response); return { status: "anonymous" }; }
    if (response.status === 404) return await classifySpreadsheet404(response, signal);
    if (response.status === 501) { cancelUnreadBody(response); return { status: "unsupported" }; }
    if (response.status === 403) {
      // Reuse the bounded, allowlisted Ops denial parser on this already
      // fetched response. Optional metadata must not turn a 403 into a
      // transient failure and leave an earlier export lease alive.
      return getJson<T>(async () => response, path, signal);
    }
    if (response.status !== 200) { cancelUnreadBody(response); return { status: "unavailable" }; }
    const body: unknown = await response.json();
    if (signal?.aborted) return { status: "unavailable" };
    const parsed = schema.safeParse(body);
    return parsed.success ? { status: "ok", data: parsed.data } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export function loadSpreadsheetCatalog(
  fetchFn: OpsFetch,
  refresh = false,
  signal?: AbortSignal,
): Promise<SpreadsheetReadResult<AdminSpreadsheetTablesResponse>> {
  return getSpreadsheetJson(
    fetchFn,
    refresh ? "/api/admin/spreadsheet/tables?refresh=1" : "/api/admin/spreadsheet/tables",
    AdminSpreadsheetTablesResponseSchema,
    signal,
  );
}

// RH-003 requests the staged producer's configured page size (1..50).
// A normal limit+1 probe only reports another page after filling this one.
// Byte-budget truncation is different: it drops a suffix of this page and
// may return zero rows, but must report hasMore and a short page.
export function validSpreadsheetPageWindow(data: AdminSpreadsheetPageResponse): boolean {
  if (!Number.isSafeInteger(data.limit) || data.limit < 1 || data.limit > 50 ||
      data.rows.length > data.limit) return false;
  if (data.truncated === true) return data.hasMore && data.rows.length < data.limit;
  return !data.hasMore || data.rows.length === data.limit;
}

/** The same registry supplies catalog and page definitions. A divergent
 * receipt is still inspectable, but must not activate the staged write UI.
 * D1 table_xinfo supplies unique columns and contiguous PK ranks; the
 * producer excludes generated and PK-less tables. The server remains the
 * authority for allowed columns, identity, authorization and mutations.
 */
export function canEditSpreadsheetPage(
  enabled: boolean,
  tables: readonly AdminSpreadsheetTableDef[],
  data: AdminSpreadsheetPageResponse,
): boolean {
  if (enabled !== true || data.def.mode !== "editable") return false;
  const selected = tables.filter(table => table.table === data.def.table);
  if (selected.length !== 1 || selected[0].mode !== "editable") return false;
  const { columns, primaryKeys } = data;
  if (!columns.length || !primaryKeys.length ||
      new Set(columns.map(column => column.name)).size !== columns.length ||
      columns.some(column => !column.name || column.name !== column.name.trim() ||
        column.generated === true || !Number.isSafeInteger(column.pk) || column.pk < 0)) return false;
  const ranked = columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk);
  return ranked.length === primaryKeys.length &&
    ranked.every((column, index) => column.pk === index + 1 && column.name === primaryKeys[index]);
}

export async function loadSpreadsheetPage(
  fetchFn: OpsFetch,
  table: string,
  page: number,
  signal?: AbortSignal,
): Promise<SpreadsheetReadResult<AdminSpreadsheetPageResponse>> {
  const encoded = encodeSpreadsheetTable(table);
  if (encoded === null || !Number.isSafeInteger(page) || page < 1) {
    return { status: "unavailable" };
  }
  const result = await getSpreadsheetJson(
    fetchFn,
    `/api/admin/spreadsheet/data?table=${encoded}&page=${page}`,
    AdminSpreadsheetPageResponseSchema,
    signal,
  );
  // The producer echoes the resolved table and normalized page. Bind them
  // before returning success, including post-mutation reload callers.
  if (result.status === "ok" && (result.data.def.table !== table || result.data.page !== page ||
      !validSpreadsheetPageWindow(result.data))) {
    return { status: "unavailable" };
  }
  return result;
}

/** MIG-0737 U01 RH-007: bounded CSV/TSV export. A JSON response must never be offered as a download. */
export type SpreadsheetExportData = { blob: Blob; truncated: boolean };
export type SpreadsheetExportResult = SpreadsheetReadResult<SpreadsheetExportData>;

export async function loadSpreadsheetExport(
  fetchFn: OpsFetch,
  table: string,
  format: "csv" | "tsv",
  signal?: AbortSignal,
): Promise<SpreadsheetExportResult> {
  const encoded = encodeSpreadsheetTable(table);
  if (encoded === null || signal?.aborted || (format !== "csv" && format !== "tsv")) return { status: "unavailable" };
  let unread: Response | null = null;
  try {
    const response = await fetchFn(
      `/api/admin/spreadsheet/export?table=${encoded}&format=${format}&header=1`,
      {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { accept: format === "csv" ? "text/csv" : "text/tab-separated-values" },
        signal,
      },
    );
    unread = response;
    if (signal?.aborted || !isDirectSpreadsheetResponse(response) ||
        response.ok !== (response.status >= 200 && response.status < 300)) return { status: "unavailable" };
    if (response.status === 401) return { status: "anonymous" };
    if (response.status === 403) return { status: "forbidden" };
    if (response.status === 404) {
      // Keep the existing shared optional-404 classification contract.
      unread = null;
      return await classifySpreadsheet404(response, signal);
    }
    if (response.status === 501) return { status: "unsupported" };
    if (response.status !== 200) return { status: "unavailable" };
    // Both producers always send a complete delimited response, even when
    // the server intentionally limits its rows/bytes. A range-marked HTTP
    // response or absent/ambiguous truncation marker is not that contract.
    const mime = response.headers.get("content-type") ?? "";
    const validMime = format === "csv"
      ? /^[ \t]*text\/csv(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*(?![\s\S])/i.test(mime)
      : /^[ \t]*text\/tab-separated-values(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*(?![\s\S])/i.test(mime);
    const truncated = response.headers.get("x-spreadsheet-truncated");
    if (!validMime || response.headers.get("content-range") !== null ||
        (truncated !== "0" && truncated !== "1")) {
      return { status: "unavailable" };
    }
    const pendingBlob = response.blob();
    // Once decoding starts, the body reader/native signal owns the stream.
    unread = null;
    const blob = await pendingBlob;
    if (signal?.aborted) return { status: "unavailable" };
    // Snapshot the admitted marker before async body reading. Never infer
    // complete export from a missing header or trust a remote filename.
    return { status: "ok", data: { blob, truncated: truncated === "1" } };
  } catch {
    return { status: "unavailable" };
  } finally {
    if (unread !== null) cancelUnreadBody(unread);
  }
}
