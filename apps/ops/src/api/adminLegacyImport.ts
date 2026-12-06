// D-16-1 provisional: replace with @flamenode/contracts at merge
/**
 * MIG-0737 U02 / RH-002: legacy JSON/CSV/TSV preview/apply transport.
 * Non-routed transport only. No automatic apply retries: a committed step may have
 * succeeded even when the response is lost, so retry requires a fresh status check.
 * CURRENT: LegacyCanonicalImportClient.tsx -> POST /api/admin/import/legacy
 */
import { z } from "zod";
import type { OpsFetch, OpsResult } from "./read.js";

const rangeSchema = z.object({
  fileName: z.string().min(1),
  sourceRows: z.number().int().nonnegative(),
  startRow: z.number().int().positive(),
  endRow: z.number().int().positive(),
  selectedRows: z.number().int().nonnegative(),
});
// RH-002 CURRENT and staged Hono project only these bounded sample fields.
// Do not expose the raw normalized plan, stored credential or provider data.
const previewEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  visibility_status: z.enum(["private", "public"]),
});
const previewVideoSchema = previewEventSchema.extend({
  creator_display_name: z.string(),
});
const previewSamplesSchema = z.object({
  events: z.array(previewEventSchema).max(20),
  videos: z.array(previewVideoSchema).max(50),
});
const previewSchema = z.object({
  ok: z.literal(true),
  mode: z.enum(["preview", "apply"]).optional(),
  preview_token: z.string().min(1),
  plan_hash: z.string().min(1),
  expires_at: z.number().int().positive(),
  continuation_required: z.boolean().optional(),
  requires_field_mapping: z.boolean().optional(),
  warnings: z.array(z.string()).optional(),
  errors: z.array(z.string()).optional(),
  summary: z.record(z.number().int().nonnegative().safe()).optional(),
  preview: previewSamplesSchema.optional(),
  file_ranges: z.array(rangeSchema).optional(),
  video_custom_field_candidates: z.array(z.object({
    source_key: z.string(),
    non_empty_rows: z.number().int().nonnegative(),
  })).optional(),
});
// CURRENT normalize.ts accepts at most 50 decision source keys, 120 characters each.
// Validation responses cannot grant apply credentials. Keep only the bounded DTO.
const validationCandidateSchema = z.object({
  source_key: z.string().min(1).max(120).refine(key => key === key.trim() &&
    !/[\u0000-\u001F\u007F]/.test(key)),
  non_empty_rows: z.number().int().positive().safe(),
});
const previewValidationSchema = z.object({
  ok: z.literal(false),
  mode: z.literal("preview"),
  video_custom_field_candidates: z.array(validationCandidateSchema).max(50)
    .refine(candidates => new Set(candidates.map(candidate => candidate.source_key)).size === candidates.length),
});
const applySchema = z.object({
  ok: z.literal(true),
  mode: z.enum(["preview", "apply"]).optional(),
  // Keep schema parsing tolerant; the success receipt gate below requires the
  // exact submitted plan hash before a 200 response can be reported as success.
  plan_hash: z.string().min(1).optional(),
  continuation_required: z.boolean().optional(),
  committed: z.boolean().optional(),
  kind: z.string().optional(),
  expires_at: z.number().int().positive().optional(),
  warnings: z.array(z.string()).optional(),
  errors: z.array(z.string()).optional(),
  progress: z.object({
    stage: z.string(),
    index: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }).optional(),
  result: z.unknown().optional(),
});
const recoveryProgressSchema = z.object({
  stage: z.enum(["system_user", "x_users", "softwares", "events", "custom_questions", "videos", "complete"]),
  index: z.number().int().nonnegative().safe(),
  completed: z.number().int().nonnegative().safe(),
  total: z.number().int().positive().safe(),
}).refine(progress => progress.index <= progress.completed && progress.completed <= progress.total &&
  (progress.stage === "complete"
    ? progress.index === 0 && progress.completed === progress.total
    : progress.completed < progress.total));
const committedPendingSchema = z.object({
  ok: z.literal(false),
  committed: z.literal(true),
  kind: z.literal("committed_progress_pending"),
  retryable: z.literal(true),
  requires_repreview: z.literal(false),
  plan_hash: z.string().min(1),
  attempt: z.number().int().positive().safe(),
  progress: recoveryProgressSchema,
  result: z.object({ complete: z.boolean() }),
}).refine(response => response.result.complete === (response.progress.stage === "complete"));

export type LegacyImportPreview = z.infer<typeof previewSchema>;
export type LegacyImportStep = z.infer<typeof applySchema>;

/** A current successful receipt contains the first min(total, cap) rows.
 * Legacy/injected receipts may omit the optional projection or summary.
 * When both are supplied, never display examples that contradict the plan.
 */
export function coherentLegacyPreviewSamples(
  data: Pick<LegacyImportPreview, "summary" | "preview">,
): boolean {
  if (!data.preview) return true;
  const { events, videos } = data.preview;
  const summary = data.summary;
  return (summary?.events === undefined || events.length === Math.min(summary.events, 20)) &&
    (summary?.videos === undefined || videos.length === Math.min(summary.videos, 50));
}


// RH-002 parser returns exactly one ordered range for each submitted file.
// Blank endpoints mean first/last parsed row, never the local text estimate.
type SubmittedLegacyRange = { fileName: string; start: number | undefined; end: number | undefined };

function submittedRangeBound(raw: FormDataEntryValue | null): number | undefined | null {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return undefined;
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

function captureLegacyPreviewRanges(form: FormData): SubmittedLegacyRange[] | null {
  const files = form.getAll("files");
  if (files.length < 1 || files.length > 20) return null;
  const submitted: SubmittedLegacyRange[] = [];
  for (const [index, file] of files.entries()) {
    if (typeof file === "string" || !file.name) return null;
    const start = submittedRangeBound(form.get(`range_start_${index}`));
    const end = submittedRangeBound(form.get(`range_end_${index}`));
    if (start === null || end === null || (start !== undefined && end !== undefined && start > end)) return null;
    submitted.push({ fileName: file.name, start, end });
  }
  return submitted;
}

/** Bind the returned ranges and aggregate counts to the actual multipart
 * selection. Missing optional projection remains provisional until U03;
 * do not use a browser estimate as proof of the producer's parsed row count.
 */
export function coherentLegacyPreviewRanges(
  data: Pick<LegacyImportPreview, "summary" | "file_ranges">,
  submitted: ReadonlyArray<SubmittedLegacyRange>,
): boolean {
  const summary = data.summary;
  if (summary?.inputFiles !== undefined && summary.inputFiles !== submitted.length) return false;
  if (summary?.inputRows !== undefined && (summary.inputRows < 1 || summary.inputRows > 250)) return false;
  if (summary?.sourceRows !== undefined && summary.sourceRows < submitted.length) return false;
  if (summary?.inputRows !== undefined && summary.sourceRows !== undefined &&
      summary.inputRows > summary.sourceRows) return false;
  if (data.file_ranges === undefined) return true;
  if (data.file_ranges.length !== submitted.length) return false;
  let sourceTotal = 0;
  let selectedTotal = 0;
  for (const [index, range] of data.file_ranges.entries()) {
    const input = submitted[index]!;
    const { fileName, sourceRows, startRow, endRow, selectedRows } = range;
    if (fileName !== input.fileName ||
        ![sourceRows, startRow, endRow, selectedRows].every(n => Number.isSafeInteger(n) && n > 0) ||
        startRow !== (input.start ?? 1) || endRow !== (input.end ?? sourceRows) ||
        endRow < startRow || endRow > sourceRows || selectedRows !== endRow - startRow + 1) return false;
    sourceTotal += sourceRows;
    selectedTotal += selectedRows;
    if (!Number.isSafeInteger(sourceTotal) || selectedTotal > 250) return false;
  }
  return (summary?.sourceRows === undefined || summary.sourceRows === sourceTotal) &&
    (summary?.inputRows === undefined || summary.inputRows === selectedTotal);
}

export type LegacyPreviewCredential = {
  token: string;
  planHash: string;
  expiresAt: number;
};
export type LegacyImportResponse<T> = OpsResult<T>;
export type LegacyImportPreviewResponse = LegacyImportResponse<LegacyImportPreview> |
  { status: "previewValidationFailed"; httpStatus: 413 | 422;
    candidates: z.infer<typeof validationCandidateSchema>[] };
export type LegacyImportApplyResponse = LegacyImportResponse<LegacyImportStep> |
  { status: "committedProgressPending"; progress: z.infer<typeof recoveryProgressSchema> };

const MAX_ERROR_RESPONSE_BYTES = 64 * 1024;

function validCredential(c: LegacyPreviewCredential, now: number): boolean {
  return typeof c.token === "string" && c.token.length > 0 &&
    typeof c.planHash === "string" && c.planHash.length > 0 &&
    Number.isSafeInteger(c.expiresAt) && c.expiresAt > now;
}

/** Decode every receipt as strict UTF-8. Success retains its existing size
 * contract; error bodies keep the strict byte bound. Replacement decoding
 * must not silently change an opaque plan/token or a committed receipt. */
async function readImportJson(response: Response, signal?: AbortSignal, maxBytes?: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (signal?.aborted) return null;
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (maxBytes !== undefined && size > maxBytes) return null;
      text += decoder.decode(value, { stream: true });
    }
    return null;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

// Unconsumed responses may retain a live stream. Cleanup is best-effort and
// must never delay or replace the authoritative HTTP/abort classification.
function discardResponseBody(response: Response): void {
  try { void response.body?.cancel().catch(() => undefined); }
  catch { /* A cleanup failure cannot change the request result. */ }
}

// Both CURRENT and Hono emit whole JSON for credential, validation and
// committed-progress receipts. Incomplete representations cannot attest
// an import outcome, even if their body happens to satisfy the DTO schema.
function completeLegacyImportReceipt(response: Response, status: number): boolean {
  try {
    return response.ok === (status === 200) &&
      response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json" &&
      response.headers.get("content-range") === null;
  } catch {
    return false;
  }
}

async function submit(
  fetchFn: OpsFetch,
  form: FormData,
  signal?: AbortSignal,
): Promise<OpsResult<{ httpStatus: number; body: unknown }>> {
  if (signal?.aborted) return { status: "unavailable" };
  try {
    // Bind the submitted mode before the asynchronous transport boundary.
    const mode = form.get("mode");
    const response = await fetchFn("/api/admin/import/legacy", {
      method: "POST",
      body: form,
      cache: "no-store",
      credentials: "same-origin",
      // A 307/308 could replay private files or an apply credential.
      // A redirected receipt is never evidence of a successful import step.
      redirect: "error",
      signal,
      // No content-type: browser generates the FormData multipart boundary.
    });
    if (signal?.aborted) {
      discardResponseBody(response);
      return { status: "unavailable" };
    }
    const status = response.status;
    // Injected ports may ignore redirect:error. Inspect status only once
    // and do not consume a followed, opaque, network-error or returned redirect.
    if (signal?.aborted || response.redirected || response.type === "opaqueredirect" ||
        response.type === "opaque" || response.type === "error" || status === 0 ||
        (status >= 300 && status < 400) || signal?.aborted) {
      discardResponseBody(response);
      return { status: "unavailable" };
    }
    const knownError = (mode === "apply" && (status === 409 || status === 503)) ||
      (mode === "preview" && (status === 413 || status === 422));
    if (status !== 200 && !knownError) {
      discardResponseBody(response);
      switch (status) {
        case 401: return { status: "anonymous" };
        case 403: return { status: "forbidden" };
        case 404: return { status: "notFound" };
        case 501: return { status: "unsupported" };
        default: return { status: "unavailable" };
      }
    }
    if (!completeLegacyImportReceipt(response, status) || signal?.aborted) {
      discardResponseBody(response);
      return { status: "unavailable" };
    }
    const parsed = await readImportJson(response, signal,
      status === 200 ? undefined : MAX_ERROR_RESPONSE_BYTES);
    if (signal?.aborted) return { status: "unavailable" };
    return { status: "ok", data: { httpStatus: status, body: parsed } };
  } catch {
    return { status: "unavailable" };
  }
}

export type LegacyFieldDecision =
  | { source_key: string; action: "ignore" }
  | { source_key: string; action: "custom_question"; question_label: string };

// RH-002's request envelope and normalize.ts validation, not DB authority.
// Do not mirror the server's canonical-column registry or event/answer limits.
export function serializeLegacyFieldDecisions(decisions: ReadonlyArray<LegacyFieldDecision>): string | null {
  if (!Array.isArray(decisions) || decisions.length > 50) return null;
  const seen = new Set<string>();
  const labels = new Set<string>();
  const wire: LegacyFieldDecision[] = [];
  for (let i = 0; i < decisions.length; i++) {
    if (!Object.hasOwn(decisions, i)) return null;
    const decision = decisions[i];
    if (!decision || typeof decision !== "object" || Array.isArray(decision)) return null;
    const { source_key: key, action } = decision;
    if (typeof key !== "string" || !key || key !== key.trim() ||
        key.length > 120 || /[\u0000-\u001F\u007F]/.test(key) || seen.has(key)) return null;
    seen.add(key);
    if (action === "ignore") {
      if (Object.keys(decision).some(k => k !== "source_key" && k !== "action")) return null;
      wire.push({ source_key: key, action });
    } else if (action === "custom_question") {
      if (Object.keys(decision).some(k => k !== "source_key" && k !== "action" && k !== "question_label")) return null;
      if (typeof decision.question_label !== "string") return null;
      const label = decision.question_label.trim();
      if (!label || label.length > 120 || labels.has(label) || labels.size >= 18) return null;
      labels.add(label);
      // CURRENT's UI sends the trimmed question label.
      wire.push({ source_key: key, action, question_label: label });
    } else {
      return null;
    }
  }
  const json = JSON.stringify(wire);
  return new TextEncoder().encode(json).byteLength <= 16 * 1024 ? json : null;
}

// CURRENT RH-002 and staged MIG-0645 bound the original uploaded bytes,
// not the selected row range. A range cannot make an oversized file safe.
// This is local request admission only; file parsing and authorization
// remain server-owned. Reject the envelope without reading any file.
export function legacyImportFileEnvelopeError(files: ReadonlyArray<Pick<File, "name" | "size">>): string | null {
  if (!Array.isArray(files) || files.length === 0) return "JSON・CSV・TSVファイルを選択してください。";
  if (files.length > 20) return "ファイル数は最大20件です。";
  let totalBytes = 0;
  for (const file of files) {
    if (!file || typeof file.name !== "string" || !file.name ||
        !Number.isSafeInteger(file.size) || file.size < 0) {
      return "ファイル情報を確認できません。ファイルを選択し直してください。";
    }
    if (file.size > 2 * 1024 * 1024) {
      return `${file.name}: 1ファイル2MBまでです。大きいファイルは物理分割してください。`;
    }
    totalBytes += file.size;
    if (totalBytes > 4 * 1024 * 1024) return "ファイル合計は4MBまでです。複数回に分けてください。";
  }
  return null;
}

export async function previewLegacyImport(
  fetchFn: OpsFetch,
  fields: FormData,
  files: ReadonlyArray<File>,
  decisions: ReadonlyArray<LegacyFieldDecision> = [],
  signal?: AbortSignal,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<LegacyImportPreviewResponse> {
  if (signal?.aborted || legacyImportFileEnvelopeError(files) !== null) return { status: "unavailable" };
  const serializedDecisions = serializeLegacyFieldDecisions(decisions);
  if (serializedDecisions === null) return { status: "unavailable" };
  const form = new FormData();
  // Preserve CURRENT form options without accidentally replaying stale preview credentials.
  for (const [key, value] of fields.entries()) {
    if (key !== "mode" && key !== "preview_token" && key !== "plan_hash" &&
        key !== "files" && key !== "video_custom_field_decisions") {
      form.append(key, value);
    }
  }
  form.set("mode", "preview");
  form.set("video_custom_field_decisions", serializedDecisions);
  for (const file of files) form.append("files", file);
  // Capture the exact first-value semantics of the serialized multipart body
  // before dispatch; caller-owned fields/arrays may change during the await.
  const submittedRanges = captureLegacyPreviewRanges(form);
  if (submittedRanges === null) return { status: "unavailable" };
  const result = await submit(fetchFn, form, signal);
  if (result.status !== "ok") return result;
  if (result.data.httpStatus === 413 || result.data.httpStatus === 422) {
    const rejected = previewValidationSchema.safeParse(result.data.body);
    return rejected.success ? { status: "previewValidationFailed", httpStatus: result.data.httpStatus,
      candidates: rejected.data.video_custom_field_candidates } : { status: "unavailable" };
  }
  const checked = previewSchema.safeParse(result.data.body);
  // Only a coherent preview success may grant a new apply credential.
  // An apply/continuation receipt or a plan with errors is not a preview.
  return checked.success && checked.data.mode === "preview" &&
    checked.data.continuation_required !== true &&
    (checked.data.errors?.length ?? 0) === 0 &&
    (checked.data.summary?.errors ?? 0) === 0 &&
    coherentLegacyPreviewSamples(checked.data) &&
    coherentLegacyPreviewRanges(checked.data, submittedRanges) &&
    Number.isSafeInteger(checked.data.expires_at) &&
    checked.data.expires_at > nowSeconds
    ? { status: "ok", data: checked.data }
    : { status: "unavailable" };
}

/** Apply *one* committed step. Calling code must confirm and handle continuation manually. */
export async function applyLegacyImportStep(
  fetchFn: OpsFetch,
  credential: LegacyPreviewCredential,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  signal?: AbortSignal,
): Promise<LegacyImportApplyResponse> {
  // Do not validate one credential and compare a later, caller-mutated plan
  // hash with the receipt. Read all three values once before the POST.
  let submitted: LegacyPreviewCredential;
  try {
    submitted = { token: credential.token, planHash: credential.planHash, expiresAt: credential.expiresAt };
  } catch { return { status: "unavailable" }; }
  if (!validCredential(submitted, nowSeconds)) return { status: "unavailable" };
  const form = new FormData();
  form.set("mode", "apply");
  form.set("preview_token", submitted.token);
  form.set("plan_hash", submitted.planHash);
  const result = await submit(fetchFn, form, signal);
  if (result.status !== "ok") return result;
  if (result.data.httpStatus === 200) {
    const checked = applySchema.safeParse(result.data.body);
    if (!checked.success) return { status: "unavailable" };
    // Every HTTP 200 success is a receipt for this exact submitted plan.
    // Terminal completion is no less authoritative than a continuation.
    const progress = recoveryProgressSchema.safeParse(checked.data.progress);
    const step = z.object({ complete: z.boolean() }).safeParse(checked.data.result);
    if (checked.data.mode !== "apply" || checked.data.plan_hash !== submitted.planHash ||
        checked.data.kind === "committed_progress_pending" || (checked.data.errors?.length ?? 0) !== 0 ||
        checked.data.expires_at === undefined || !Number.isSafeInteger(checked.data.expires_at) ||
        checked.data.expires_at <= nowSeconds || !progress.success || !step.success ||
        step.data.complete !== (progress.data.stage === "complete") ||
        checked.data.continuation_required !== (progress.data.stage !== "complete")) {
      return { status: "unavailable" };
    }
    return { status: "ok", data: checked.data };
  }
  const recovery = committedPendingSchema.safeParse(result.data.body);
  if (!recovery.success || recovery.data.plan_hash !== submitted.planHash) return { status: "unavailable" };
  // The view needs confirmed progress, never provider messages, credentials or raw result fields.
  return { status: "committedProgressPending", progress: recovery.data.progress };
}
