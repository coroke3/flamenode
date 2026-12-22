/**
 * Worker のログには secret や外部レスポンス本文を流さない。
 * Cron の集計ログはこのモジュール経由に限定する。
 */

const MAX_ERROR_SUMMARY_LENGTH = 320;

const REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9._~+/=-]+/gi, "Basic [REDACTED]"],
  [/\b((?:set-)?cookie)\s*([:=])\s*[^\s"',;)}\]\r\n]+(?:\s*;\s*[^\s"',;)}\]\r\n]+)*/gi, "$1$2[REDACTED]"],
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    "[REDACTED_PRIVATE_KEY]",
  ],
  [
    /\b((?:(?:refresh|access|id|client|oauth|bot)[_-]?(?:token|secret|key|id)|authorization|token|secret|api[_-]?key|password|cookie|set-cookie|session(?:[_-]?id)?|private[_-]?key|webhook(?:[_-]?url)?))(["']?)\s*([:=])\s*(["']?)[^\s"',;)}\]]+/gi,
    "$1$2$3$4[REDACTED]",
  ],
  [/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_API_KEY]"],
  [
    /(https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/)[^\s/]+/gi,
    "$1[REDACTED]",
  ],
  [/https?:\/\/[^\s/@]+:[^@\s]+@/gi, "https://[REDACTED]@"],
  // Error messages from fetch/R2/D1 adapters may include a full endpoint,
  // including opaque path or query values.  Keep the summary useful without
  // allowing an unrecognised URL parameter to become a log exfiltration path.
  [/https?:\/\/[^\s]+/gi, "[REDACTED_URL]"],
];

export function redactWorkerLogValue(value: string): string {
  let redacted = value;
  for (const [pattern, replacement] of REDACTION_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

/** Error object / stack をそのまま出さず、安全な短い要約だけを残す。 */
export function safeErrorSummary(error: unknown): string {
  let raw = "worker task failed";
  try {
    // Provider Error.message may be a throwing accessor or a non-string value.
    // Even instanceof can throw for a Proxy with a hostile getPrototypeOf trap.
    if (error instanceof Error) {
      const message: unknown = error.message;
      if (typeof message === "string") raw = message;
    } else if (typeof error === "string") {
      raw = error;
    }
  } catch {
    // Queue/Cron failure handling must not fail while describing a provider error.
    return "worker task failed";
  }
  const normalized = redactWorkerLogValue(raw.replace(/[\r\n\t]+/g, " ").trim());
  return (normalized || "worker task failed").slice(0, MAX_ERROR_SUMMARY_LENGTH);
}

export interface WorkerJobLog {
  worker: string;
  job: string;
  run_id: string;
  started_at: string;
  processed: number;
  skipped: number;
  failed: number;
  duration_ms: number;
  result: "ok" | "failed" | "skipped";
  error?: string;
  external_api_calls?: number;
  d1_changes?: number;
  d1_statements?: number;
  d1_rows_read?: number;
  d1_rows_written?: number;
  r2_scanned?: number;
  r2_deleted?: number;
  r2_bytes_deleted?: number;
  retry_count?: number;
  quota_stopped?: boolean;
  quota_stop_reason?: string;
  commit_sha?: string;
}

const QUOTA_REASONS = new Set([
  "external_api",
  "d1",
  "retry",
  "budget",
  "rate_limit",
  "daily_limit",
  "monthly_limit",
  "concurrency",
  "manual",
  "youtube_quota_cooldown",
  "youtube_quota_reservation_denied",
  "youtube_api_error",
  "youtube_quota_deferred",
  "unknown",
]);

/** Keep quota reasons to a small, non-sensitive internal vocabulary. */
export function normalizeQuotaStopReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const reason = value.trim().toLowerCase();
  return QUOTA_REASONS.has(reason) ? reason : "unknown";
}

/** 1 job あたり1行だけの構造化ログを出す。 */
export function logWorkerJob(event: WorkerJobLog): void {
  console.log(JSON.stringify(event));
}

/** Queue consumer の catch 専用。秘密情報は safeErrorSummary で除去する。 */
export function logQueueConsumerFailure(input: {
  service: string;
  queueKind: string;
  messageCount: number;
  error: unknown;
  traceId?: string;
}): void {
  try {
    console.warn(
      JSON.stringify({
        service: input.service,
        job: "queue-consumer",
        queue_kind: input.queueKind,
        message_count: input.messageCount,
        trace_id: input.traceId ?? null,
        result: "failed",
        error: safeErrorSummary(input.error),
      }),
    );
  } catch {
    // Diagnostics are best-effort; a broken sink must not skip retryAll(messages).
  }
}
