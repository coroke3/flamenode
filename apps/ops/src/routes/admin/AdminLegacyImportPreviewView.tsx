import * as React from "react";
import type { OpsFetch } from "../../api/read.js";
import {
  applyLegacyImportStep,
  previewLegacyImport,
  legacyImportFileEnvelopeError,
  serializeLegacyFieldDecisions,
  type LegacyFieldDecision,
  type LegacyPreviewCredential,
  type LegacyImportPreview,
  type LegacyImportApplyResponse,
  type LegacyImportStep,
} from "../../api/adminLegacyImport.js";

type ImportProgress = NonNullable<LegacyImportStep["progress"]>;
const IMPORT_STAGE_ORDER: readonly string[] = [
  "system_user", "x_users", "softwares", "events", "custom_questions", "videos", "complete",
];

/** RH-002 projects progress over the same fixed plan: each stage has at least
 * one step, and completed is the sum of prior stage sizes plus current index.
 * An equal receipt may be a replay, and a different authorized session may
 * advance several steps. Do not require exactly one increment. */
export function compatibleLegacyImportProgress(previous: ImportProgress, next: ImportProgress): boolean {
  const from = IMPORT_STAGE_ORDER.indexOf(previous.stage);
  const to = IMPORT_STAGE_ORDER.indexOf(next.stage);
  if (from < 0 || to < from || next.total !== previous.total ||
      next.completed < previous.completed) return false;
  const advanced = next.completed - previous.completed;
  return to === from
    ? next.index - previous.index === advanced
    : advanced >= to - from + next.index;
}

type FileRange = { start: string; end: string };

type FieldCandidate = NonNullable<LegacyImportPreview["video_custom_field_candidates"]>[number];

function fieldCandidateStatus(candidates: ReadonlyArray<FieldCandidate>): "ok" | "overflow" | "invalid" {
  // A successful CURRENT preview can auto-ignore more than 50 optional
  // candidates. Do not truncate or generate decisions for a partial list.
  if (candidates.length > 50) return "overflow";
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const { source_key: key, non_empty_rows: count } = candidate;
    if (!key || key !== key.trim() || key.length > 120 ||
        /[\u0000-\u001F\u007F]/.test(key) || seen.has(key) ||
        !Number.isSafeInteger(count) || count < 1) return "invalid";
    seen.add(key);
  }
  return "ok";
}

function reconcileFieldDrafts(
  candidates: ReadonlyArray<FieldCandidate>,
  drafts: ReadonlyMap<string, LegacyFieldDecision>,
): Map<string, LegacyFieldDecision> {
  const next = new Map<string, LegacyFieldDecision>();
  for (const { source_key } of candidates) {
    const existing = drafts.get(source_key);
    if (existing) next.set(source_key, existing);
  }
  return next;
}


function validRange({ start, end }: FileRange): boolean {
  const valid = (raw: string) => !raw.trim() ||
    (/^[1-9]\d*$/.test(raw.trim()) && Number.isSafeInteger(Number(raw.trim())));
  return valid(start) && valid(end) && (!start.trim() || !end.trim() || Number(start) <= Number(end));
}

// RH-002 CURRENT file envelope and chunk options; provisional until MIG-0645.
const CHUNK_SIZES = [50, 100, 150, 250];

function estimateJsonSourceRows(text: string): number {
  const parsed: unknown = JSON.parse(text);
  if (Array.isArray(parsed)) return parsed.length;
  if (parsed && typeof parsed === "object") {
    let largest = 0;
    for (const value of Object.values(parsed)) {
      if (Array.isArray(value) && value.length > largest) largest = value.length;
    }
    return largest;
  }
  return 0;
}

function estimateDelimitedSourceRows(text: string): number {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter(line => line.trim() !== "");
  return Math.max(0, lines.length - 1);
}

const MAX_ESTIMATE_TEXT_CHARS = 2 * 1024 * 1024;

export function estimateSourceRows(name: string, text: string): number | null {
  if (text.length > MAX_ESTIMATE_TEXT_CHARS) return null;
  try {
    if (/\.json$/i.test(name)) return estimateJsonSourceRows(text);
    if (/\.(csv|tsv)$/i.test(name)) return estimateDelimitedSourceRows(text);
    try {
      return estimateJsonSourceRows(text);
    } catch {
      return estimateDelimitedSourceRows(text);
    }
  } catch {
    return null;
  }
}

type SuggestedRange = { startRow: number; endRow: number };

// CURRENT first/next rule without allocating a range for every chunk.
// These are estimates only; the server validates actual rows.
function nextSuggestedRange(
  sourceRows: number, chunkSize: number, range: FileRange, completed: ReadonlySet<number>,
): SuggestedRange | null {
  if (!Number.isSafeInteger(sourceRows) || sourceRows <= chunkSize || !CHUNK_SIZES.includes(chunkSize)) return null;
  const start = range.start.trim() ? Number(range.start) : 1;
  const end = range.end.trim() ? Number(range.end) : sourceRows;
  const valid = Boolean(range.start.trim() || range.end.trim()) && validRange(range) &&
    start <= sourceRows && end <= sourceRows;
  // CURRENT picks the first chunk whose start is greater than the current start.
  let next = valid ? (Math.floor((start - 1) / chunkSize) + 1) * chunkSize + 1 : 1;
  while (next <= sourceRows && completed.has(next)) next += chunkSize;
  return next <= sourceRows ? { startRow: next, endRow: Math.min(next + chunkSize - 1, sourceRows) } : null;
}

const CHUNK_PAGE_SIZE = 20;

type SuggestedChunkPage = {
  index: number;
  pageCount: number;
  total: number;
  ranges: SuggestedRange[];
};

// Preserve access to every CURRENT suggested range without allocating or
// rendering the complete list. Bounds are inclusive and the final page may
// have fewer entries. Page changes are presentation-only, not form edits.
function suggestedChunkPage(sourceRows: number, chunkSize: number, requestedPage: number): SuggestedChunkPage | null {
  if (!Number.isSafeInteger(sourceRows) || sourceRows <= chunkSize || !CHUNK_SIZES.includes(chunkSize)) return null;
  const total = Math.floor((sourceRows - 1) / chunkSize) + 1;
  const pageCount = Math.floor((total - 1) / CHUNK_PAGE_SIZE) + 1;
  const index = Number.isSafeInteger(requestedPage) ? Math.max(0, Math.min(requestedPage, pageCount - 1)) : 0;
  const offset = index * CHUNK_PAGE_SIZE;
  const ranges: SuggestedRange[] = [];
  for (let i = offset; i < Math.min(total, offset + CHUNK_PAGE_SIZE); i++) {
    const startRow = i * chunkSize + 1;
    const endRow = startRow + Math.min(chunkSize - 1, sourceRows - startRow);
    ranges.push({ startRow, endRow });
  }
  return { index, pageCount, total, ranges };
}

function pageForChunkStart(startRow: number, chunkSize: number): number {
  return Math.floor(Math.floor((startRow - 1) / chunkSize) / CHUNK_PAGE_SIZE);
}

type CompletedChunkStarts = Map<number, Set<number>>;

function isCompletedPlan(step: LegacyImportStep, planHash: string): boolean {
  const result = step.result;
  const progress = step.progress;
  return step.mode === "apply" && step.plan_hash === planHash && step.continuation_required === false &&
    step.kind !== "committed_progress_pending" && (step.errors?.length ?? 0) === 0 &&
    typeof result === "object" && result !== null && "complete" in result && result.complete === true &&
    progress !== undefined && progress.stage === "complete" && progress.index === 0 &&
    Number.isSafeInteger(progress.total) && progress.total >= 0 && progress.completed === progress.total;
}

// Only record server-confirmed ranges from the current preview. Do not
// infer completed rows from an estimate, a file name alone, or manual input.
function completedChunkEntries({
  files, ranges, estimatedRows, previewRanges, chunkSize,
}: {
  files: ReadonlyArray<Pick<File, "name">>;
  ranges: ReadonlyArray<FileRange>;
  estimatedRows: ReadonlyArray<number | null | undefined>;
  previewRanges: LegacyImportPreview["file_ranges"];
  chunkSize: number;
}): Array<[number, number]> {
  if (!previewRanges || files.length > 20 || previewRanges.length !== files.length ||
      new Set(files.map(file => file.name)).size !== files.length || !CHUNK_SIZES.includes(chunkSize)) return [];
  const entries: Array<[number, number]> = [];
  for (const [index, receipt] of previewRanges.entries()) {
    const rows = estimatedRows[index];
    const input = ranges[index];
    const { startRow: start, endRow: end, sourceRows, selectedRows, fileName } = receipt;
    if (typeof rows !== "number" || !Number.isSafeInteger(rows) || rows <= chunkSize ||
        rows !== sourceRows || fileName !== files[index].name || !input || !validRange(input) ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || start > rows ||
        start !== (input.start.trim() ? Number(input.start) : 1) ||
        end !== (input.end.trim() ? Number(input.end) : rows) ||
        (start - 1) % chunkSize !== 0 || end !== Math.min(start + chunkSize - 1, rows) ||
        selectedRows !== end - start + 1) continue;
    entries.push([index, start]);
  }
  return entries;
}

function recordCompletedChunks(current: CompletedChunkStarts, entries: ReadonlyArray<readonly [number, number]>): CompletedChunkStarts {
  const next = new Map(current);
  for (const [index, start] of entries) {
    const completed = new Set(next.get(index));
    completed.add(start);
    next.set(index, completed);
  }
  return next;
}

type FileSelectionEntry = { file: File; previousIndex: number | null };

// CURRENT identifies a repeated selection by name, size and lastModified.
// Only append deduplicates; retained files keep their exact prior indexes.
function appendFileEntries(files: ReadonlyArray<File>, incoming: ReadonlyArray<File>): FileSelectionEntry[] {
  const key = (file: File) => `${file.name}\u0000${file.size}\u0000${file.lastModified}`;
  const seen = new Set(files.map(key));
  const entries: FileSelectionEntry[] = files.map((file, previousIndex) => ({ file, previousIndex }));
  for (const file of incoming) {
    const id = key(file);
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ file, previousIndex: null });
  }
  return entries;
}

// A successful range receipt is already bound by previewLegacyImport to
// the exact ordered multipart selection. Its parser count, not File.text()
// line estimates, drives subsequent chunk suggestions. A conflicting count
// for a retained immutable File requires reselection; do not revive marks
// from a different parsed source.
export function verifiedLegacySourceRows(
  previous: ReadonlyMap<number, number>,
  ranges: LegacyImportPreview["file_ranges"],
): Map<number, number> | null {
  const next = new Map(previous);
  if (ranges === undefined) return next;
  for (const [index, range] of ranges.entries()) {
    const known = previous.get(index);
    if (known !== undefined && known !== range.sourceRows) return null;
    next.set(index, range.sourceRows);
  }
  return next;
}

function remapVerifiedLegacyRows(
  entries: ReadonlyArray<FileSelectionEntry>, rows: ReadonlyMap<number, number>,
): Map<number, number> {
  const next = new Map<number, number>();
  for (const [index, entry] of entries.entries()) {
    if (entry.previousIndex === null) continue;
    const count = rows.get(entry.previousIndex);
    if (count !== undefined) next.set(index, count);
  }
  return next;
}

function remapFileSelection(entries: ReadonlyArray<FileSelectionEntry>, ranges: ReadonlyArray<FileRange>,
  completed: CompletedChunkStarts, pages: ReadonlyMap<number, number>) {
  const nextCompleted = new Map<number, Set<number>>();
  const nextPages = new Map<number, number>();
  const nextRanges = entries.map(({ previousIndex }, index) => {
    if (previousIndex === null) return { start: "", end: "" };
    const done = completed.get(previousIndex);
    const page = pages.get(previousIndex);
    if (done) nextCompleted.set(index, done);
    if (page !== undefined) nextPages.set(index, page);
    return ranges[previousIndex] ?? { start: "", end: "" };
  });
  return { ranges: nextRanges, completed: nextCompleted, pages: nextPages };
}

// CURRENT's complete count projection, in its producer order. Unknown
// numeric metadata is deliberately not rendered as an import plan field.
const PREVIEW_SUMMARY_FIELDS = [
  ["inputFiles", "入力ファイル"], ["sourceRows", "元データ行数"], ["inputRows", "選択行数"],
  ["events", "イベント"], ["eventStaff", "イベントスタッフ"], ["videos", "作品"],
  ["videoEvents", "作品・イベントの紐付け"], ["videoMembers", "作品メンバー"],
  ["videoChapters", "チャプター"], ["xUsers", "X名義"], ["softwares", "使用ソフト"],
  ["customQuestions", "カスタム質問"], ["customAnswers", "カスタム回答"],
  ["unmappedVideoFields", "未対応の動画列"], ["warnings", "警告"], ["errors", "エラー"],
] as const;

export function legacyPreviewSummaryEntries(summary: LegacyImportPreview["summary"]) {
  return PREVIEW_SUMMARY_FIELDS.flatMap(([key, label]) =>
    summary && Object.hasOwn(summary, key) ? [{ key, label, count: summary[key]! }] : []);
}

function LegacyImportPreviewDetails({ data }: { data: LegacyImportPreview }): React.ReactElement {
  const counts = legacyPreviewSummaryEntries(data.summary);
  const samples = data.preview;
  return <>
    {counts.length > 0 ? <section aria-label="取込予定件数">
      <h3>取込予定件数</h3>
      <dl className="fn-summary-grid">
        {counts.map(({ key, label, count }) => <div key={key} data-legacy-summary-key={key}>
          <dt>{label}</dt><dd>{count.toLocaleString("ja-JP")}</dd>
        </div>)}
      </dl>
      {data.summary?.customQuestions !== undefined && data.summary?.customAnswers !== undefined ? (
        <p>カスタム質問 {data.summary.customQuestions.toLocaleString("ja-JP")} 件、
          カスタム回答 {data.summary.customAnswers.toLocaleString("ja-JP")} 件をプレビュー plan に含めました。
          {data.summary.customQuestions > 0 || data.summary.customAnswers > 0
            ? " 列の割り当ては確定済みです。"
            : " 追加列をカスタム質問にする場合は列を指定して再プレビューしてください。"}</p>
      ) : null}
    </section> : null}
    {data.file_ranges?.length ? <details open>
      <summary>今回の読み込み範囲 ({data.file_ranges.length}ファイル)</summary>
      <ul>{data.file_ranges.map((range, i) => <li key={i}>
        <code>{range.fileName}</code>：{range.startRow.toLocaleString("ja-JP")}〜{range.endRow.toLocaleString("ja-JP")}行
        （全{range.sourceRows.toLocaleString("ja-JP")}行中 {range.selectedRows.toLocaleString("ja-JP")}行）
      </li>)}</ul>
    </details> : null}
    {samples?.events.length ? <details>
      <summary>イベント例 ({samples.events.length}件)</summary>
      <ul>{samples.events.map((row, i) => <li key={i}>
        <code>{row.id}</code> {row.title} ({row.visibility_status})
      </li>)}</ul>
    </details> : null}
    {samples?.videos.length ? <details>
      <summary>作品例 ({samples.videos.length}件)</summary>
      <ul>{samples.videos.map((row, i) => <li key={i}>
        <code>{row.id}</code> {row.title} / {row.creator_display_name} ({row.visibility_status})
      </li>)}</ul>
    </details> : null}
  </>;
}

/** MIG-0737 U02: isolated legacy-import shell.
 * Not routed, apply OFF by default until MIG-0645, MIG-0726 and independent review.
 * CURRENT's progressive apply/recovery/session persistence are not yet ported.
 */
export function AdminLegacyImportPreviewView({
  fetchFn = fetch,
  allowApply = false,
  confirmApply = (text) => window.confirm(text),
}: {
  fetchFn?: OpsFetch;
  allowApply?: boolean;
  confirmApply?: (text: string) => boolean;
}): React.ReactElement {
  const [files, setFiles] = React.useState<File[]>([]);
  const [ranges, setRanges] = React.useState<FileRange[]>([]);
  const [estimatedRows, setEstimatedRows] = React.useState<Array<number | null | undefined>>([]);
  const [verifiedRows, setVerifiedRows] = React.useState<Map<number, number>>(() => new Map());
  const rowCounts = files.map((_, index) => verifiedRows.get(index) ?? estimatedRows[index]);
  const [chunkSize, setChunkSize] = React.useState(250);
  const [completedChunks, setCompletedChunks] = React.useState<CompletedChunkStarts>(() => new Map());
  const [chunkPages, setChunkPages] = React.useState<Map<number, number>>(() => new Map());
  const estimateEpoch = React.useRef(0);
  const [credential, setCredential] = React.useState<LegacyPreviewCredential | null>(null);
  const [preview, setPreview] = React.useState<LegacyImportPreview | null>(null);
  const [fieldCandidates, setFieldCandidates] = React.useState<FieldCandidate[]>([]);
  const [fieldDrafts, setFieldDrafts] = React.useState<Map<string, LegacyFieldDecision>>(() => new Map());
  const [mappingOverflow, setMappingOverflow] = React.useState(false);
  const mappingId = React.useId();
  const [applyStatus, setApplyStatus] = React.useState<
    Extract<LegacyImportApplyResponse, { status: "ok" | "committedProgressPending" }> | null
  >(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const controller = React.useRef<AbortController | null>(null);
  const generation = React.useRef(0);
  const active = React.useRef(false);
  const confirming = React.useRef(false);
  const activeFetch = React.useRef(fetchFn);
  // Only committed opt-in grants this view local write admission. An
  // A -> B -> A transition must not revive an earlier confirmation.
  const activeAllowApply = React.useRef(allowApply);
  const writeEpoch = React.useRef(0);
  React.useLayoutEffect(() => {
    activeAllowApply.current = allowApply;
    writeEpoch.current += 1;
    return () => {
      activeAllowApply.current = false;
      writeEpoch.current += 1;
    };
  }, [allowApply]);
  const [source, setSource] = React.useState<OpsFetch>(() => fetchFn);

  // Do not render a preview or apply control from a prior transport / session,
  // including during the render before the effect clears the old state.
  const trusted = source === fetchFn;
  const currentPreview = trusted ? preview : null;
  const currentApplyStatus = trusted ? applyStatus : null;
  const recoveryPending = currentApplyStatus?.status === "committedProgressPending";
  const progress = currentApplyStatus?.status === "ok"
    ? currentApplyStatus.data.progress : currentApplyStatus?.progress;
  const continuationRequired = currentApplyStatus?.status === "ok" &&
    currentApplyStatus.data.continuation_required;
  const validCredential = trusted && credential &&
    credential.expiresAt > Math.floor(Date.now() / 1000);
  const fileEnvelopeError = legacyImportFileEnvelopeError(files);
  const invalidRange = ranges.some(range => !validRange(range));
  const decisions = [...reconcileFieldDrafts(fieldCandidates, fieldDrafts).values()];
  const invalidMapping = serializeLegacyFieldDecisions(decisions) === null;
  const renderedGeneration = generation.current;
  const liveForm = () => renderedGeneration === generation.current && activeFetch.current === fetchFn;
  const canApply = Boolean(fileEnvelopeError === null && !invalidRange && !invalidMapping && allowApply && validCredential && !busy && !recoveryPending && files.length > 0 &&
    !currentPreview?.requires_field_mapping);

  function reset(): void {
    generation.current += 1;
    controller.current?.abort();
    controller.current = null;
    active.current = false;
    setBusy(false);
    setCredential(null);
    setPreview(null);
    setApplyStatus(null);
    setMessage(null);
  }

  function clearMappings(): void {
    setFieldCandidates([]);
    setFieldDrafts(new Map());
    setMappingOverflow(false);
  }

  function syncFieldCandidates(candidates: FieldCandidate[]): "ok" | "overflow" | "invalid" {
    const status = fieldCandidateStatus(candidates);
    if (status !== "ok") {
      clearMappings();
      setMappingOverflow(status === "overflow");
      return status;
    }
    setMappingOverflow(false);
    setFieldCandidates(candidates);
    setFieldDrafts(current => reconcileFieldDrafts(candidates, current));
    return "ok";
  }

  // Retire the committed transport lifetime before a host confirmation
  // callback can return, including synchronous A -> B -> A or unmount.
  React.useLayoutEffect(() => {
    activeFetch.current = fetchFn;
    reset();
    clearMappings();
    setFiles([]);
    setRanges([]);
    setEstimatedRows([]);
    setVerifiedRows(new Map());
    setCompletedChunks(new Map());
    setChunkPages(new Map());
    estimateEpoch.current += 1;
    // React treats function values as updaters; wrap the fetch transport in a thunk.
    setSource(() => fetchFn);
    return () => {
      generation.current += 1;
      estimateEpoch.current += 1;
      controller.current?.abort();
      controller.current = null;
    };
  }, [fetchFn]);

  function changeSelection(entries: ReadonlyArray<FileSelectionEntry>): void {
    // A same-session selection edit must not discard confirmed committed progress.
    if (busy || active.current || !trusted || recoveryPending || !liveForm()) return;
    reset();
    clearMappings();
    const next = remapFileSelection(entries, ranges, completedChunks, chunkPages);
    setCompletedChunks(next.completed);
    setChunkPages(next.pages);
    const nextVerified = remapVerifiedLegacyRows(entries, verifiedRows);
    setVerifiedRows(nextVerified);
    const selected = entries.map(entry => entry.file);
    setFiles(selected);
    setRanges(next.ranges);
    const epoch = ++estimateEpoch.current;
    const live = () => epoch === estimateEpoch.current && activeFetch.current === fetchFn;
    const admitted = legacyImportFileEnvelopeError(selected) === null;
    setEstimatedRows(selected.map(() => admitted ? undefined : null));
    if (!admitted) return;
    // Retiring a selection cannot cancel File.text(), but must stop later reads/parse.
    void (async () => {
      for (const [index, file] of selected.entries()) {
        if (!live()) return;
        if (nextVerified.has(index)) continue;
        let rows: number | null = null;
        try {
          const text = await file.text();
          if (!live()) return;
          rows = estimateSourceRows(file.name, text);
        } catch {
          if (!live()) return;
        }
        setEstimatedRows(current => live() ? current.map((value, i) => i === index ? rows : value) : current);
      }
    })();
  }

  function chooseFiles(list: FileList | null): void {
    changeSelection(Array.from(list ?? [], file => ({ file, previousIndex: null })));
  }

  function appendFiles(list: FileList | null): void {
    if (!list?.length) return;
    changeSelection(appendFileEntries(files, Array.from(list)));
  }

  function removeFile(index: number): void {
    if (!Number.isSafeInteger(index) || index < 0 || index >= files.length) return;
    changeSelection(files.map((file, previousIndex) => ({ file, previousIndex }))
      .filter(entry => entry.previousIndex !== index));
  }

  function chooseChunkSize(next: number): void {
    if (busy || active.current || !trusted || recoveryPending || !liveForm() || !CHUNK_SIZES.includes(next) || next === chunkSize) return;
    const hadPreview = currentPreview !== null;
    reset();
    setChunkSize(next);
    setCompletedChunks(new Map());
    setChunkPages(new Map());
    if (hadPreview) setMessage("入力が変更されたため、プレビューをやり直してください。");
  }

  function chooseChunkPage(index: number, requestedPage: number): void {
    if (!trusted || !liveForm() || busy || active.current || recoveryPending) return;
    const count = rowCounts[index];
    if (typeof count !== "number") return;
    const page = suggestedChunkPage(count, chunkSize, requestedPage);
    if (!page) return;
    setChunkPages(current => new Map(current).set(index, page.index));
  }

  function applySuggestedRange(index: number, range: SuggestedRange): void {
    const count = rowCounts[index];
    if (busy || active.current || !trusted || recoveryPending || !liveForm() ||
        typeof count !== "number" || range.startRow < 1 || range.endRow > count ||
        range.startRow > range.endRow || !Number.isSafeInteger(range.startRow) || !Number.isSafeInteger(range.endRow)) return;
    reset();
    setRanges(current => current.map((value, i) => i === index ?
      { start: String(range.startRow), end: String(range.endRow) } : value));
    setChunkPages(current => new Map(current).set(index, pageForChunkStart(range.startRow, chunkSize)));
    setMessage("入力が変更されたため、プレビューをやり直してください。");
  }

  function changeRange(index: number, field: keyof FileRange, value: string): void {
    if (busy || active.current || !trusted || recoveryPending || !liveForm()) return;
    const hadPreview = currentPreview !== null;
    reset();
    setRanges(current => current.map((range, i) => i === index ? { ...range, [field]: value } : range));
    if (hadPreview) setMessage("入力が変更されたため、プレビューをやり直してください。");
  }

  function changeFieldDecision(sourceKey: string, action: LegacyFieldDecision["action"], questionLabel?: string): void {
    if (busy || active.current || !trusted || recoveryPending || !liveForm() ||
        !fieldCandidates.some(candidate => candidate.source_key === sourceKey)) return;
    reset();
    setFieldDrafts(current => {
      const next = new Map(current);
      const existing = current.get(sourceKey);
      next.set(sourceKey, action === "ignore" ? { source_key: sourceKey, action } : {
        source_key: sourceKey, action, question_label: questionLabel ??
          (existing?.action === "custom_question" ? existing.question_label : ""),
      });
      return next;
    });
    setMessage("入力が変更されたため、プレビューをやり直してください。");
  }

  function ignoreAllFields(): void {
    if (busy || active.current || !trusted || recoveryPending || !liveForm() || !fieldCandidates.length) return;
    reset();
    setFieldDrafts(new Map(fieldCandidates.map(({ source_key }) => [source_key, { source_key, action: "ignore" }])));
    setMessage("入力が変更されたため、プレビューをやり直してください。");
  }

  async function runPreview(): Promise<void> {
    if (active.current || confirming.current || fileEnvelopeError !== null || !trusted || recoveryPending || invalidRange ||
        invalidMapping || !liveForm()) return;
    active.current = true;
    const id = ++generation.current;
    const signalController = new AbortController();
    controller.current = signalController;
    setBusy(true);
    setMessage(null);
    setCredential(null);
    setPreview(null);
    setApplyStatus(null);
    try {
      const fields = new FormData();
      // RH-002 associates inclusive, one-based bounds with the repeated files' order.
      ranges.forEach((range, index) => {
        fields.set(`range_start_${index}`, range.start);
        fields.set(`range_end_${index}`, range.end);
      });
      const result = await previewLegacyImport(fetchFn, fields, files,
        decisions, signalController.signal);
      if (id !== generation.current || signalController.signal.aborted ||
          activeFetch.current !== fetchFn) return;
      if (result.status === "previewValidationFailed") {
        syncFieldCandidates(result.candidates);
        setMessage("プレビューに失敗しました。入力・範囲・列マッピングを確認して再プレビューしてください。");
        return;
      }
      if (result.status !== "ok") {
        setMessage("プレビューに失敗しました。権限・サーバー状態を確認してください。");
        return;
      }
      const nextVerified = verifiedLegacySourceRows(verifiedRows, result.data.file_ranges);
      if (nextVerified === null) {
        setMessage("解析済み行数が前回のプレビューと一致しません。ファイルを選択し直してください。");
        return;
      }
      // Optional unmapped columns are auto-ignored by CURRENT. Overflow
      // disables mapping editing, not an otherwise valid preview credential.
      if (result.data.video_custom_field_candidates &&
          syncFieldCandidates(result.data.video_custom_field_candidates) === "invalid") {
        setMessage("追加列の情報を確認できません。再プレビューしてください。");
        return;
      }
      if (result.data.file_ranges !== undefined) {
        // All file counts are confirmed. Retire any delayed local estimate
        // and stop reading the remaining files just for row suggestions.
        estimateEpoch.current += 1;
        setVerifiedRows(nextVerified);
      }
      setPreview(result.data);
      setCredential({
        token: result.data.preview_token,
        planHash: result.data.plan_hash,
        expiresAt: result.data.expires_at,
      });
      setMessage(result.data.requires_field_mapping
        ? "未対応の動画列があります。列マッピングを確認して再プレビューしてください。"
        : "プレビューを確認してください。反映には明示的な承認が必要です。");
    } finally {
      if (controller.current === signalController) {
        controller.current = null;
        active.current = false;
        setBusy(false);
      }
    }
  }

  async function runApply(): Promise<void> {
    if (!canApply || !activeAllowApply.current || active.current || confirming.current || !credential || !liveForm()) return;
    const approvalEpoch = writeEpoch.current;
    confirming.current = true;
    let approved = false;
    try {
      approved = confirmApply("プレビュー済みの旧形式データをDB正本へ反映します。続行しますか？");
    } catch {
      if (liveForm() && activeAllowApply.current && writeEpoch.current === approvalEpoch) {
        setMessage("確認操作を完了できませんでした。再度確認してください。");
      }
      return;
    } finally {
      confirming.current = false;
    }
    // The callback may synchronously reenter, edit the form, retire the
    // transport or revoke and regrant write opt-in. Never reuse its approval.
    if (approved !== true || !liveForm() || !activeAllowApply.current ||
        writeEpoch.current !== approvalEpoch || active.current) return;
    const issued = credential;
    if (issued.expiresAt <= Math.floor(Date.now() / 1000)) {
      setCredential(null);
      setMessage("プレビューの有効期限が切れました。");
      return;
    }
    active.current = true;
    const id = ++generation.current;
    const signalController = new AbortController();
    controller.current = signalController;
    setBusy(true);
    setMessage(null);
    // One apply HTTP step per explicit approval; never automatically repeat a
    // potentially committed step after an ambiguous network failure.
    setCredential(null);
    try {
      const result = await applyLegacyImportStep(fetchFn, issued,
        Math.floor(Date.now() / 1000), signalController.signal);
      if (id !== generation.current || signalController.signal.aborted ||
          activeFetch.current !== fetchFn) return;
      // The previous accepted progress belongs to the same preview plan.
      // A shape-valid response can still contradict that plan's fixed total
      // or move its cursor backwards. Keep the last confirmed display, and
      // never restore the credential or record a completed chunk from it.
      const nextProgress = result.status === "ok" ? result.data.progress
        : result.status === "committedProgressPending" ? result.progress : undefined;
      if (progress && nextProgress &&
          !compatibleLegacyImportProgress(progress, nextProgress)) {
        setMessage("反映結果を確認できません。前回確認済みの進捗と一致しません。自動再送は行いません。操作前にサーバー状態を確認してください。");
        return;
      }
      if (result.status === "committedProgressPending") {
        setApplyStatus(result);
        setMessage("このステップは保存済み。進捗復旧中。保存済みの処理は再送しません。サーバーの進捗復旧を確認してから続行してください。");
        return;
      }
      if (result.status !== "ok") {
        setMessage("反映結果を確認できません。自動再送は行いません。操作前にサーバー状態を確認してください。");
        return;
      }
      setApplyStatus(result);
      if (result.data.continuation_required) {
        setCredential({
          ...issued,
          expiresAt: result.data.expires_at ?? issued.expiresAt,
        });
        setMessage("1ステップが完了しました。続きは内容を確認して再度承認してください。");
      } else {
        if (isCompletedPlan(result.data, issued.planHash)) {
          const entries = completedChunkEntries({
            files, ranges, estimatedRows: rowCounts, previewRanges: currentPreview?.file_ranges, chunkSize,
          });
          if (entries.length) setCompletedChunks(current => recordCompletedChunks(current, entries));
        }
        setMessage("反映処理が終了しました。結果と公開反映を確認してください。");
      }
    } finally {
      if (controller.current === signalController) {
        controller.current = null;
        active.current = false;
        setBusy(false);
      }
    }
  }

  // Derive the completion notice only from the currently displayed successful
  // plan and confirmed range records; editing the form clears applyStatus.
  const completedNoticeEntries = currentApplyStatus?.status === "ok" && currentPreview &&
    isCompletedPlan(currentApplyStatus.data, currentPreview.plan_hash)
    ? completedChunkEntries({ files, ranges, estimatedRows: rowCounts, previewRanges: currentPreview.file_ranges, chunkSize })
    : [];

  return (
    <section aria-label="旧形式インポート">
      <h2>旧形式インポート</h2>
      <p>旧JSON・CSV・TSVを現行DB正本に変換します。プレビューが完了するまで反映できません。</p>
      <p>現行の複数ステップ自動再開・進捗復旧・セッション再開は移行準備中です。</p>
      <label>インポートファイル（入れ替え）
        <input type="file" multiple accept=".json,.csv,.tsv,application/json,text/csv,text/tab-separated-values"
          disabled={busy || !trusted || recoveryPending} onChange={(event) => {
            chooseFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }} />
      </label>
      {trusted && files.length > 0 ? <label>ファイルを追加
        <input type="file" multiple aria-label="ファイルを追加" accept=".json,.csv,.tsv,application/json,text/csv,text/tab-separated-values"
          disabled={busy || recoveryPending} onChange={event => {
            appendFiles(event.currentTarget.files);
            event.currentTarget.value = "";
          }} />
      </label> : null}
      {trusted && files.length > 0 ? <label>提案チャンクサイズ（行）
        <select aria-label="提案チャンクサイズ" value={chunkSize} disabled={busy || recoveryPending}
          onChange={event => chooseChunkSize(Number(event.currentTarget.value))}>
          {CHUNK_SIZES.map(size => <option key={size} value={size}>{size}行ごと{size === 250 ? "（上限）" : ""}</option>)}
        </select>
      </label> : null}
      {files.length > 0 ? <ul>{files.map((file, i) => {
        const count = trusted ? rowCounts[i] : undefined;
        const verifiedCount = trusted && verifiedRows.has(i);
        const first = typeof count === "number" && count > chunkSize ? { startRow: 1, endRow: chunkSize } : null;
        const completed = trusted ? completedChunks.get(i) ?? new Set<number>() : new Set<number>();
        const next = typeof count === "number" ? nextSuggestedRange(count, chunkSize, ranges[i] ?? { start: "", end: "" }, completed) : null;
        const inputRange = ranges[i] ?? { start: "", end: "" };
        const selectedStart = inputRange.start.trim() ? Number(inputRange.start) : 1;
        const selectedEnd = inputRange.end.trim() ? Number(inputRange.end) : count;
        const selectedComplete = typeof count === "number" && validRange(inputRange) && completed.has(selectedStart) &&
          selectedEnd === Math.min(selectedStart + chunkSize - 1, count);
        const page = typeof count === "number" ? suggestedChunkPage(count, chunkSize, chunkPages.get(i) ?? 0) : null;
        const showCompletionNotice = !busy && selectedComplete &&
          completedNoticeEntries.some(([index, start]) => index === i && start === selectedStart);
        return (
        <li key={i}>
          {file.name}（{file.size} bytes）
          <button type="button" data-legacy-remove-file aria-label={`${file.name}を削除`}
            disabled={busy || !trusted || recoveryPending} onClick={() => removeFile(i)}>削除</button>
          {trusted ? <p>{count === undefined ? "行数を推定中…" : count === null ?
            "行数を推定できませんでした" : `${verifiedCount ? "解析済み" : "推定"} ${count.toLocaleString()} 行`}</p> : null}
          <label>開始位置（1始まり）
            <input type="number" name={`range_start_${i}`} min={1} step={1}
              inputMode="numeric" placeholder="先頭" aria-label={`${file.name}の開始位置`}
              value={ranges[i]?.start ?? ""} disabled={busy || !trusted || recoveryPending}
              onChange={event => changeRange(i, "start", event.currentTarget.value)} />
          </label>
          <label>終了位置（この行を含む）
            <input type="number" name={`range_end_${i}`} min={1} step={1}
              inputMode="numeric" placeholder="末尾" aria-label={`${file.name}の終了位置`}
              value={ranges[i]?.end ?? ""} disabled={busy || !trusted || recoveryPending}
              onChange={event => changeRange(i, "end", event.currentTarget.value)} />
          </label>
          {first ? <div data-legacy-chunk-suggestions>
            <p>{verifiedCount ? "提案範囲はサーバーで解析した行数に基づきます。" : "提案範囲は推定です。"}各チャンクの反映完了を確認してから次の範囲をプレビューしてください。</p>
            <p data-legacy-completed-chunks>完了チャンク: {completed.size}/{typeof count === "number" ? Math.ceil(count / chunkSize) : 0}</p>
            {selectedComplete ? <p role="status">この範囲は反映完了済みです。</p> : null}
            <button type="button" disabled={busy || !trusted || recoveryPending}
              onClick={() => applySuggestedRange(i, first)}>先頭{chunkSize}行を入力</button>
            <button type="button" disabled={busy || !trusted || recoveryPending || !next}
              onClick={() => { if (next) applySuggestedRange(i, next); }}>次のチャンクを入力</button>
            {page ? <section aria-label={`${file.name}の提案チャンク一覧`} data-legacy-chunk-page>
              <p>チャンク一覧 {page.index + 1}/{page.pageCount}ページ（全{page.total.toLocaleString()}件）</p>
              {page.pageCount > 1 ? <div>
                <button type="button" disabled={busy || recoveryPending || page.index === 0}
                  onClick={() => chooseChunkPage(i, page.index - 1)}>前の一覧ページ</button>
                <button type="button" disabled={busy || recoveryPending || page.index + 1 >= page.pageCount}
                  onClick={() => chooseChunkPage(i, page.index + 1)}>次の一覧ページ</button>
              </div> : null}
              <ul>{page.ranges.map(range => {
                const selected = validRange(inputRange) && selectedStart === range.startRow && selectedEnd === range.endRow;
                const done = completed.has(range.startRow);
                return <li key={range.startRow} data-legacy-chunk-row
                  aria-current={selected ? "true" : undefined}>
                  <span>{range.startRow.toLocaleString()}〜{range.endRow.toLocaleString()}行</span>
                  {done ? <span data-legacy-chunk-done> 完了</span> : null}
                  <button type="button" disabled={busy || recoveryPending}
                    aria-label={`${range.startRow}〜${range.endRow}行を入力`}
                    onClick={() => applySuggestedRange(i, range)}>この範囲を入力</button>
                </li>;
              })}</ul>
            </section> : null}
            {showCompletionNotice ? <div role="status" data-legacy-chunk-completion-notice>
              <p>チャンクの反映完了を確認しました。{next ? `次の提案範囲は${next.startRow}〜${next.endRow}行です。` :
                "これより後ろに未完了の提案範囲はありません。"}</p>
              {next ? <button type="button" disabled={busy || recoveryPending}
                onClick={() => applySuggestedRange(i, next)}>完了後の次の範囲を入力</button> : null}
            </div> : null}
          </div> : null}
        </li>
        );
      })}</ul> : null}
      {trusted && files.length > 0 && fileEnvelopeError !== null ? <p role="alert">{fileEnvelopeError}</p> : null}
      {invalidRange ? <p role="alert">範囲は1以上の整数で、終了位置は開始位置以上にしてください。空欄は先頭または末尾を意味します。</p> : null}
      {trusted && mappingOverflow ? <p role="status">追加列が50件を超えています。マッピングする場合は範囲を狭めて再プレビューしてください。</p> : null}
      {trusted && fieldCandidates.length > 0 ? (
        <section aria-label="作品の追加列（任意）" data-legacy-field-mapping>
          <h3>作品の追加列（任意）</h3>
          <p>未対応列は既定で無視してプレビューできます。カスタム質問へ保存したい列だけ指定して再プレビューしてください。</p>
          <button type="button" disabled={busy || recoveryPending} onClick={ignoreAllFields}>表示中の列をすべて無視として再プレビュー</button>
          {fieldCandidates.map((candidate, index) => {
            const draft = fieldDrafts.get(candidate.source_key);
            const name = `${mappingId}-field-${index}`;
            return (
              <fieldset key={candidate.source_key} disabled={busy || recoveryPending}>
                <legend>{candidate.source_key}</legend>
                <p>値が入っている作品: {candidate.non_empty_rows.toLocaleString()}件</p>
                <label><input type="radio" name={name} value="custom_question"
                  checked={draft?.action === "custom_question"}
                  onChange={() => changeFieldDecision(candidate.source_key, "custom_question")} />カスタム質問にする</label>
                <label><input type="radio" name={name} value="ignore" checked={draft?.action === "ignore"}
                  onChange={() => changeFieldDecision(candidate.source_key, "ignore")} />無視する</label>
                {draft?.action === "custom_question" ? (
                  <label>質問文Q
                    <input type="text" name={`${name}-question`} value={draft.question_label} maxLength={120}
                      aria-invalid={!draft.question_label.trim()}
                      onChange={event => changeFieldDecision(candidate.source_key, "custom_question", event.currentTarget.value)} />
                  </label>
                ) : null}
              </fieldset>
            );
          })}
          {invalidMapping ? <p role="alert">質問文Qを1〜120文字で入力し、重複や指定数・容量の上限を確認してください。</p> : null}
        </section>
      ) : null}
      <button type="button" data-legacy-preview disabled={busy || !trusted || recoveryPending || invalidRange || invalidMapping || fileEnvelopeError !== null}
        onClick={() => void runPreview()}>サーバーでプレビュー</button>
      {currentPreview ? (
        <section aria-label="旧形式プレビュー結果">
          <p>プレビュー済み（期限: {new Date(currentPreview.expires_at * 1000).toLocaleString("ja-JP")}）</p>
          {currentPreview.warnings?.length ? <ul>{currentPreview.warnings.map((warning, i) =>
            <li key={i}>{warning}</li>)}</ul> : null}
          <LegacyImportPreviewDetails data={currentPreview} />
          {currentPreview.requires_field_mapping ? <p role="alert">列マッピングが必要です。反映できません。</p> : null}
        </section>
      ) : null}
      {recoveryPending ? <h3>ステップ保存済み（進捗復旧中）</h3> : null}
      {progress ? (
        <p role="status">反映進捗: {progress.completed}/{progress.total}</p>
      ) : null}
      {trusted && message ? <p role="status">{message}</p> : null}
      <button type="button" data-legacy-apply disabled={!canApply}
        onClick={() => void runApply()}>
        {continuationRequired ? "続きの1ステップを承認して実行" : "確認して1ステップ反映"}
      </button>
      {!allowApply ? <p>書き込み操作は移行ゲート未完了のため無効です。</p> : null}
    </section>
  );
}
