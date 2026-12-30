/**
 * MIG-0737 U01 / RH-004..006: Ops spreadsheet mutation transport.
 * Contract parity with CURRENT spreadsheetApi.ts (PATCH, POST, DELETE /api/admin/spreadsheet/data).
 * No UI caller or route until MIG-0638 writes and MIG-0726 admin shell are merged and reviewed.
 * Authorization and atomicity MUST be enforced server-side. Never trust this client as a guard.
 */
import { z } from "zod";
import { isAdminSpreadsheetV1PatchTarget } from "@flamenode/contracts";
import type { OpsFetch, OpsResult } from "./read.js";
import { isDirectSpreadsheetResponse } from "./adminSpreadsheet.js";

export type SpreadsheetMutationResult = OpsResult<{ ok: true; pendingPublicReflection?: boolean }> |
  { status: "disabled" | "conflict" | "preconditionRequired" };

const mutationResponseSchema = z.object({
  ok: z.literal(true),
  pendingPublicReflection: z.boolean().optional(),
}).strict();

type SpreadsheetPrimaryKey = Record<string, string>;
type SpreadsheetInsertRow = Record<string, string | null>;

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// The CURRENT and staged write producer trim table and column names.
// Grid-selected identifiers must be exact, not normalized to another target.
function exactIdentifier(value: unknown): value is string {
  return nonBlank(value) && value === value.trim();
}
function validTable(table: unknown): table is string {
  return exactIdentifier(table);
}

function validPrimaryKey(value: unknown): value is SpreadsheetPrimaryKey {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(([key, part]) => nonBlank(key) && nonBlank(part));
}

function validInsertRow(value: unknown): value is SpreadsheetInsertRow {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length > 0 &&
    Object.entries(value).every(([key, cell]) =>
      nonBlank(key) && (typeof cell === "string" || cell === null));
}

function isDisabled(body: unknown): boolean {
  return body !== null && typeof body === "object" && !Array.isArray(body) &&
    Object.keys(body).length === 1 && Object.hasOwn(body, "error") &&
    "error" in body && body.error === "spreadsheet_disabled";
}

// A direct 404 or 409 is already a rejection; optional diagnostics
// must not leave the grid busy indefinitely. Use the same
// short diagnostic budget as RH-008's preview_required classifier.
async function readMutationRejectionBody(
  readBody: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) return null;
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
    return await Promise.race([
      Promise.resolve().then(() => signal?.aborted ? null : readBody()).catch(() => null),
      stopped,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

// The CRUD producer returns complete JSON, not a ranged representation
// or a proxy's text body. Keep this write boundary local: the shared read,
// export and import adapters have their own result/retirement policies.
function completeMutationJson(response: Response): boolean {
  const mime = response.headers?.get("content-type");
  return typeof mime === "string" &&
    /^[ \t]*application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i.test(mime) &&
    response.headers.get("content-range") === null;
}

function discardUnreadMutationReceipt(response: Response): void {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch { /* Cleanup must not delay or change the result. */ }
}

async function mutateSpreadsheet(
  fetchFn: OpsFetch,
  method: "PATCH" | "POST" | "DELETE",
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<SpreadsheetMutationResult> {
  const unavailable = { status: "unavailable" } as const;
  if (signal?.aborted) return unavailable;
  let onAbort: (() => void) | undefined;
  const retired = signal ? new Promise<typeof unavailable>(resolve => {
    onAbort = () => resolve(unavailable);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) resolve(unavailable);
  }) : null;
  try {
    if (signal?.aborted) return unavailable;
    const pending = (async (): Promise<SpreadsheetMutationResult> => {
      const response = await fetchFn("/api/admin/spreadsheet/data", {
        method,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
      let unread = true;
      const readBody = () => {
        const body = response.json();
        unread = false;
        return body;
      };
      try {
        // A noncooperative fetch can deliver headers after the caller retired.
        // Never classify a late denial or decode a late success.
        if (signal?.aborted || !isDirectSpreadsheetResponse(response) ||
            response.ok !== (response.status >= 200 && response.status < 300)) return unavailable;
        if (response.status === 401) return { status: "anonymous" };
        if (response.status === 403) return { status: "forbidden" };
        if (response.status === 501) return { status: "unsupported" };
        if (response.status === 409 && completeMutationJson(response) && Object.hasOwn(payload, "expectedValue")) {
          const body = await readMutationRejectionBody(readBody, signal);
          if (signal?.aborted) return unavailable;
          if (body !== null && typeof body === "object" &&
              Object.keys(body).length === 1 && Object.hasOwn(body, "error") &&
              "error" in body && body.error === "spreadsheet_edit_conflict") {
            return { status: "conflict" };
          }
          return unavailable;
        }
        if (response.status === 428 && completeMutationJson(response)) {
          const body = await readMutationRejectionBody(readBody, signal);
          if (signal?.aborted) return unavailable;
          if (body !== null && typeof body === "object" &&
              Object.keys(body).length === 1 && Object.hasOwn(body, "error") &&
              "error" in body && body.error === "spreadsheet_edit_precondition_required") {
            return { status: "preconditionRequired" };
          }
          return unavailable;
        }
        if (response.status === 404) {
          // Only a complete JSON marker distinguishes disabled from notFound.
          if (!completeMutationJson(response)) return { status: "notFound" };
          const body: unknown = await readMutationRejectionBody(readBody, signal);
          if (signal?.aborted) return unavailable;
          return isDisabled(body) ? { status: "disabled" } : { status: "notFound" };
        }
        if (response.status !== 200 || !completeMutationJson(response)) return unavailable;
        const raw: unknown = await readBody();
        if (signal?.aborted) return unavailable;
        const parsed = mutationResponseSchema.safeParse(raw);
        return parsed.success ? { status: "ok", data: parsed.data } : unavailable;
      } finally {
        // A started decoder owns the body; native Fetch handles its abort.
        // Retire only receipts deliberately left unread, including late headers.
        if (unread) discardUnreadMutationReceipt(response);
      }
    })();
    const result = retired ? await Promise.race([pending, retired]) : await pending;
    return signal?.aborted ? unavailable : result;
  } catch {
    return unavailable;
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** RH-004. PK is immutable; do not patch PK columns or secret fields from the UI. */
export function patchSpreadsheetCell(
  fetchFn: OpsFetch,
  args: {
    table: string; primaryKey: SpreadsheetPrimaryKey; column: string; value: string | null;
    expectedValue?: string | null;
  },
  signal?: AbortSignal,
): Promise<SpreadsheetMutationResult> {
  if (!validTable(args.table) || !validPrimaryKey(args.primaryKey) ||
    !exactIdentifier(args.column) ||
    !(args.value === null || typeof args.value === "string") ||
    Object.hasOwn(args.primaryKey, args.column)) {
    return Promise.resolve({ status: "unavailable" });
  }
  const expectedValue = isAdminSpreadsheetV1PatchTarget(args.table, args.column) ? args.expectedValue : undefined;
  return mutateSpreadsheet(fetchFn, "PATCH", {
    table: args.table, primaryKey: args.primaryKey, column: args.column, value: args.value,
    ...(expectedValue !== undefined ? { expectedValue } : {}),
  }, signal);
}

/** RH-005. Server still validates table registry, allowed columns, transaction and D1 budget. */
export function insertSpreadsheetRow(
  fetchFn: OpsFetch,
  args: { table: string; row: SpreadsheetInsertRow },
  signal?: AbortSignal,
): Promise<SpreadsheetMutationResult> {
  if (!validTable(args.table) || !validInsertRow(args.row)) {
    return Promise.resolve({ status: "unavailable" });
  }
  return mutateSpreadsheet(fetchFn, "POST", { table: args.table, row: args.row }, signal);
}

/** RH-006. Explicit user confirmation belongs in the UI; this transport never retries DELETE. */
export function deleteSpreadsheetRow(
  fetchFn: OpsFetch,
  args: { table: string; primaryKey: SpreadsheetPrimaryKey },
  signal?: AbortSignal,
): Promise<SpreadsheetMutationResult> {
  if (!validTable(args.table) || !validPrimaryKey(args.primaryKey)) {
    return Promise.resolve({ status: "unavailable" });
  }
  return mutateSpreadsheet(fetchFn, "DELETE", { table: args.table, primaryKey: args.primaryKey }, signal);
}
