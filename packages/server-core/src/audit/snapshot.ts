/**
 * 監査ログ用 JSON サニタイズ・差分計算ユーティリティ。
 * Node.js 専用 API を使わない純粋関数のみ。
 */

// ============================================================
// 定数
// ============================================================

/** ログに記録しないテーブル (認証・セッション系) */
export const BLOCKED_TABLES = new Set([
  "account",
  "session",
  "verificationToken",
]);

/** 値をリダクトするフィールド名 (完全一致・小文字化して照合) */
const REDACT_FIELDS = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "sessiontoken",
  "session_token",
  "session",
  "verification_token",
  "token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "credential",
  "credentials",
  "api_key",
  "apikey",
  "private_key",
  "webhook_url",
]);

export const REDACTED_MARKER = "[REDACTED]";

/** フィールド値の文字列化後の最大長 (デフォルト) */
export const DEFAULT_MAX_FIELD_LENGTH = 2000;

// ============================================================
// sanitizeForAudit
// ============================================================

/**
 * 監査ログ用に JSON オブジェクトをサニタイズする。
 * - undefined キーを削除
 * - 機密フィールドをリダクト
 * - 大きな文字列を切り詰め
 */
export function sanitizeForAudit(
  obj: Record<string, unknown> | null | undefined,
  maxFieldLength = DEFAULT_MAX_FIELD_LENGTH,
): Record<string, unknown> | null {
  if (obj == null) return null;
  return sanitizeObject(obj, maxFieldLength);
}

function mustRedact(key: string): boolean {
  const normalized = key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
  return (
    REDACT_FIELDS.has(normalized) ||
    /(?:^|[_-])(?:token|secret|password|credential|authorization|cookie|api[_-]?key|private[_-]?key|webhook[_-]?url)(?:$|[_-])/i.test(
      normalized,
    )
  );
}

function sanitizeValue(value: unknown, maxFieldLength: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxFieldLength) return value;
    const clipped = value.slice(0, maxFieldLength);
    const safe = /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
    return safe + "…[truncated]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, maxFieldLength));
  }
  if (value !== null && typeof value === "object") {
    return sanitizeObject(value as Record<string, unknown>, maxFieldLength);
  }
  return value;
}

function sanitizeObject(
  obj: Record<string, unknown>,
  maxFieldLength: number,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    result[key] = mustRedact(key)
      ? REDACTED_MARKER
      : sanitizeValue(value, maxFieldLength);
  }
  return result;
}

// ============================================================
// computeChangedKeys
// ============================================================

/**
 * before と after を比較して変更されたキーの配列を返す。
 * どちらかが null の場合は全キーを返す。
 */
export function computeChangedKeys(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): string[] {
  if (before == null && after == null) return [];
  if (before == null) return Object.keys(after!);
  if (after == null) return Object.keys(before);

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed: string[] = [];
  for (const key of keys) {
    if (Object.is(before[key], after[key])) continue;
    // JSON を介して比較 (undefined / 型違いも吸収)
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      changed.push(key);
    }
  }
  return changed;
}

// ============================================================
// buildInversePatch
// ============================================================

/**
 * update_before 戦略用の逆パッチ。
 * after → before へ戻すための差分オブジェクトを返す。
 * キーは after にあって値が異なるもの、または after にないが before にあるもの。
 */
export function buildInversePatch(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  changedKeys?: readonly string[],
): Record<string, unknown> | null {
  if (before == null || after == null) return null;

  const patch: Record<string, unknown> = {};
  if (changedKeys) {
    for (const key of changedKeys) {
      patch[key] = before[key] ?? null;
    }
  } else {
    const allKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of allKeys) {
      if (Object.is(before[key], after[key])) continue;
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
        // before の値で上書きすれば戻る
        patch[key] = before[key] ?? null;
      }
    }
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

// ============================================================
// calculatePayloadSize
// ============================================================

/**
 * before_json / after_json の合計バイト数 (UTF-8 換算) を返す。
 * Cloudflare Workers でも動作する TextEncoder を使用。
 */
const AUDIT_UTF8_ENCODER = new TextEncoder();

export function calculatePayloadSize(
  beforeJson: string | null,
  afterJson: string | null,
): number {
  const bLen = beforeJson ? AUDIT_UTF8_ENCODER.encode(beforeJson).length : 0;
  const aLen = afterJson ? AUDIT_UTF8_ENCODER.encode(afterJson).length : 0;
  return bLen + aLen;
}
