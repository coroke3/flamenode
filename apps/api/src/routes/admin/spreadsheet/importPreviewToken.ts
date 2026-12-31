/** MIG-0638 U02: unmounted CURRENT preview-token parity. No D1 nonce redemption. */

/** Stable UTF-16-code-unit key ordering; CURRENT src/lib/utils/stableToken.ts. */
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, child]) => [key, stableValue(child)]),
    );
  }
  return value;
}
async function buildStableSha256Token(value: unknown): Promise<string> {
  const body = JSON.stringify(stableValue(value));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}



export const SPREADSHEET_IMPORT_PREVIEW_TTL_SECONDS = 5 * 60;
export const SPREADSHEET_IMPORT_PREVIEW_TOKEN_VERSION = 1;
const TOKEN_PREFIX = "fn-spreadsheet-preview.v1";
const SIGNING_DOMAIN = "flamenode/spreadsheet-import-preview/v1\0";
const CLOCK_SKEW_SECONDS = 30;
const MAX_TOKEN_LENGTH = 16_384;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const NONCE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type SpreadsheetPreviewImportMode = "insert" | "upsert";

export type SpreadsheetPreviewSchemaColumn = {
  name: string;
  type: string;
  notNull: boolean;
  pk: number;
  defaultValue?: string | null;
  generated?: boolean;
  enumValues?: readonly string[];
};

export type SpreadsheetImportPreviewBindingInput = {
  operatorUserId: string;
  table: string;
  mode: SpreadsheetPreviewImportMode;
  columns: string[];
  primaryKeys: string[];
  schemaColumns: SpreadsheetPreviewSchemaColumn[];
  rows: Record<string, string | null>[];
};

export type SpreadsheetImportPreviewBinding = {
  operatorUserId: string;
  table: string;
  mode: SpreadsheetPreviewImportMode;
  columns: string[];
  primaryKeys: string[];
  payloadHash: string;
  schemaFingerprint: string;
};

export type SpreadsheetImportPreviewClaims = SpreadsheetImportPreviewBinding & {
  version: typeof SPREADSHEET_IMPORT_PREVIEW_TOKEN_VERSION;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
};

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const padded =
      value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (value.length % 4)) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function sign(secret: string, encodedClaims: string): Promise<Uint8Array> {
  const key = await importHmacKey(secret);
  return new Uint8Array(
    await globalThis.crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${SIGNING_DOMAIN}${encodedClaims}`),
    ),
  );
}

async function verifySignature(
  secret: string,
  encodedClaims: string,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await importHmacKey(secret);
  return globalThis.crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(signature).buffer,
    new TextEncoder().encode(`${SIGNING_DOMAIN}${encodedClaims}`),
  );
}

export function requireSpreadsheetImportPreviewSecret(
  value: string | undefined,
): string {
  const secret = value?.trim() ?? "";
  if (secret.length < 32) throw new Error("preview_unavailable");
  return secret;
}

// Request-local proof: only the exact captured row array and digest domain
// can reuse the earlier payload hash. No module/global cache or raw hash
// override. The class is not exported and its fields cannot be forged.
class VerifiedSpreadsheetImportPayload {
  #rows: Record<string, string | null>[];
  #table: string;
  #mode: SpreadsheetPreviewImportMode;
  #hash: string;

  constructor(rows: Record<string, string | null>[], table: string,
    mode: SpreadsheetPreviewImportMode, hash: string) {
    this.#rows = rows;
    this.#table = table;
    this.#mode = mode;
    this.#hash = hash;
    Object.freeze(this);
  }

  get rows() { return this.#rows; }

  static hashFor(proof: VerifiedSpreadsheetImportPayload | null | undefined,
    input: Pick<SpreadsheetImportPreviewBindingInput, "rows" | "table" | "mode">): string | null {
    if (typeof proof !== "object" || proof === null || !(#rows in proof)) return null;
    return proof.#rows === input.rows && proof.#table === input.table &&
      proof.#mode === input.mode ? proof.#hash : null;
  }
}

export async function buildSpreadsheetImportPreviewBinding(
  input: SpreadsheetImportPreviewBindingInput,
  verifiedPayload?: VerifiedSpreadsheetImportPayload | null,
): Promise<SpreadsheetImportPreviewBinding> {
  // Use one captured identity/domain for both digest inputs, proof lookup,
  // and the binding returned after asynchronous WebCrypto completion.
  const { operatorUserId, table, mode, rows } = input;
  const columns = [...input.columns];
  const primaryKeys = [...input.primaryKeys];
  const [payloadHash, schemaFingerprint] = await Promise.all([
    VerifiedSpreadsheetImportPayload.hashFor(verifiedPayload, { rows, table, mode }) ?? buildStableSha256Token({
      table,
      mode,
      rows,
    }),
    buildStableSha256Token({
      table,
      columns: input.schemaColumns.map((column) => ({
        name: column.name,
        type: column.type,
        notNull: column.notNull,
        pk: column.pk,
        defaultValue: column.defaultValue ?? null,
        generated: column.generated ?? false,
        enumValues: column.enumValues ? [...column.enumValues] : [],
      })),
      primaryKeys,
    }),
  ]);
  return {
    operatorUserId,
    table,
    mode,
    columns,
    primaryKeys,
    payloadHash,
    schemaFingerprint,
  };
}

export async function issueSpreadsheetImportPreviewToken(
  binding: SpreadsheetImportPreviewBinding,
  secret: string,
  options: { now?: number; nonce?: string } = {},
): Promise<{ token: string; claims: SpreadsheetImportPreviewClaims }> {
  const signingSecret = requireSpreadsheetImportPreviewSecret(secret);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const nonce = options.nonce ?? globalThis.crypto.randomUUID();
  if (!NONCE_PATTERN.test(nonce)) throw new Error("preview_unavailable");
  const claims: SpreadsheetImportPreviewClaims = {
    version: SPREADSHEET_IMPORT_PREVIEW_TOKEN_VERSION,
    ...binding,
    nonce,
    issuedAt: now,
    expiresAt: now + SPREADSHEET_IMPORT_PREVIEW_TTL_SECONDS,
  };
  // Do not issue a token that either verifier will reject solely because
  // of its length. Check before base64 allocation and HMAC signing; the
  // caller can then fail before persisting an unusable preview nonce.
  let claimText: string;
  let wireClaims: unknown;
  try {
    claimText = JSON.stringify(claims);
    if (typeof claimText !== "string" || claimText.length > MAX_TOKEN_LENGTH) {
      throw new Error("preview_unavailable");
    }
    // Validate the actual signed representation. JSON serialization can
    // turn sparse arrays into null elements and nonfinite times into null.
    // Retain an independent snapshot for the nonce receipt returned after
    // asynchronous signing, instead of sharing the caller's mutable arrays.
    wireClaims = JSON.parse(claimText);
  } catch {
    throw new Error("preview_unavailable");
  }
  if (!isClaims(wireClaims) || !Number.isSafeInteger(now) ||
      wireClaims.nonce !== nonce || wireClaims.issuedAt !== now ||
      wireClaims.expiresAt !== now + SPREADSHEET_IMPORT_PREVIEW_TTL_SECONDS ||
      wireClaims.expiresAt - wireClaims.issuedAt !== SPREADSHEET_IMPORT_PREVIEW_TTL_SECONDS) {
    throw new Error("preview_unavailable");
  }
  const claimBytes = new TextEncoder().encode(claimText);
  const encodedClaimsLength = Math.ceil(claimBytes.byteLength * 4 / 3);
  // Unpadded base64url of the fixed 32-byte HMAC-SHA256 is 43 characters.
  if (TOKEN_PREFIX.length + 2 + encodedClaimsLength + 43 > MAX_TOKEN_LENGTH) {
    throw new Error("preview_unavailable");
  }
  const encodedClaims = toBase64Url(claimBytes);
  const signature = toBase64Url(await sign(signingSecret, encodedClaims));
  return { token: `${TOKEN_PREFIX}.${encodedClaims}.${signature}`, claims: wireClaims };
}

function stringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 200 &&
    value.every((item) => typeof item === "string" && item.length > 0)
  );
}

function isClaims(value: unknown): value is SpreadsheetImportPreviewClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const claim = value as Record<string, unknown>;
  return (
    claim.version === SPREADSHEET_IMPORT_PREVIEW_TOKEN_VERSION &&
    typeof claim.operatorUserId === "string" && claim.operatorUserId.length > 0 &&
    typeof claim.table === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(claim.table) &&
    (claim.mode === "insert" || claim.mode === "upsert") &&
    stringArray(claim.columns) &&
    stringArray(claim.primaryKeys) &&
    typeof claim.payloadHash === "string" && SHA256_HEX.test(claim.payloadHash) &&
    typeof claim.schemaFingerprint === "string" && SHA256_HEX.test(claim.schemaFingerprint) &&
    typeof claim.nonce === "string" && NONCE_PATTERN.test(claim.nonce) &&
    typeof claim.issuedAt === "number" && Number.isSafeInteger(claim.issuedAt) &&
    typeof claim.expiresAt === "number" && Number.isSafeInteger(claim.expiresAt)
  );
}

/** Time validation for already authenticated, shape-checked preview claims.
 * The live-binding checkpoint must sample the clock again after async reads.
 * This does not authenticate claims or replace the atomic nonce CAS.
 */
export function isAuthenticatedSpreadsheetImportPreviewTimeValid(
  claims: SpreadsheetImportPreviewClaims,
  now = Math.floor(Date.now() / 1000),
): boolean {
  return Number.isSafeInteger(now) &&
    claims.issuedAt <= now + CLOCK_SKEW_SECONDS &&
    claims.expiresAt > now &&
    claims.expiresAt - claims.issuedAt === SPREADSHEET_IMPORT_PREVIEW_TTL_SECONDS;
}

/** Compare all live binding fields only; callers MUST already have authenticated
 * the claims with the same secret and request identity. Check the live clock
 * separately when reusing an envelope after asynchronous preparation.
 * This is not a token verifier or a substitute for nonce/CAS admission. */
export function matchesAuthenticatedSpreadsheetImportPreviewBinding(
  claims: SpreadsheetImportPreviewClaims,
  expected: SpreadsheetImportPreviewBinding,
): boolean {
  return (
    claims.operatorUserId === expected.operatorUserId &&
    claims.table === expected.table &&
    claims.mode === expected.mode &&
    claims.payloadHash === expected.payloadHash &&
    claims.schemaFingerprint === expected.schemaFingerprint &&
    JSON.stringify(claims.columns) === JSON.stringify(expected.columns) &&
    JSON.stringify(claims.primaryKeys) === JSON.stringify(expected.primaryKeys)
  );
}

/**
 * Verify the signed claim envelope and request identity before any row snapshot
 * read. The caller still verifies the current schema fingerprint after loading
 * the live catalog; this early step only authorizes safe parsing and key planning.
 */
export async function verifySpreadsheetImportPreviewTokenEnvelope(
  token: string,
  secret: string,
  expected: {
    operatorUserId: string;
    table: string;
    mode: SpreadsheetPreviewImportMode;
  },
  options: { now?: number } = {},
): Promise<SpreadsheetImportPreviewClaims | null> {
  const signingSecret = requireSpreadsheetImportPreviewSecret(secret);
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const [prefix, version, encodedClaims, encodedSignature, ...rest] = token.split(".");
  if (
    prefix !== "fn-spreadsheet-preview" ||
    version !== "v1" ||
    !encodedClaims ||
    !encodedSignature ||
    rest.length > 0
  ) {
    return null;
  }
  const signature = fromBase64Url(encodedSignature);
  // HMAC-SHA256 always produces 32 bytes. Preserve the legacy base64url
  // decoder (including equivalent encodings), but avoid key import, HMAC
  // verification and claims decoding for impossible signature lengths.
  if (!signature || signature.byteLength !== 32) return null;
  const claimBytes = fromBase64Url(encodedClaims);
  if (!claimBytes) return null;
  if (!(await verifySignature(signingSecret, encodedClaims, signature))) return null;
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(claimBytes)) as unknown;
    if (!isClaims(value)) return null;
    const claims = value;
    const now = options.now ?? Math.floor(Date.now() / 1000);
    if (claims.operatorUserId !== expected.operatorUserId ||
        claims.table !== expected.table || claims.mode !== expected.mode ||
        !isAuthenticatedSpreadsheetImportPreviewTimeValid(claims, now)) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

/** Verify the payload digest from authenticated claims without a D1 read. */
export async function verifySpreadsheetImportPreviewTokenPayload(
  claims: SpreadsheetImportPreviewClaims,
  rows: readonly Record<string, string | null>[],
): Promise<boolean> {
  const payloadHash = await buildStableSha256Token({
    table: claims.table,
    mode: claims.mode,
    rows,
  });
  return payloadHash === claims.payloadHash;
}

/** Only the already authenticated envelope is eligible. Capture ordinary
 * own string/null cells before hashing, and freeze the exact array and each
 * row before any async lookup. Later binding may reuse only this snapshot.
 * Even a forged proof-shaped plain object cannot bypass the hash builder. */
export async function verifySpreadsheetImportPreviewPayloadForBinding(
  claims: SpreadsheetImportPreviewClaims,
  rows: readonly Record<string, string | null>[],
): Promise<VerifiedSpreadsheetImportPayload | null> {
  const captured: Record<string, string | null>[] = [];
  for (const row of rows) {
    const entries = Object.entries(row);
    if (entries.some(([, value]) => typeof value !== "string" && value !== null)) return null;
    captured.push(Object.freeze(Object.fromEntries(entries)));
  }
  Object.freeze(captured);
  // Snapshot the digest domain/expected hash before awaiting WebCrypto.
  const { table, mode, payloadHash } = claims;
  if (!(await verifySpreadsheetImportPreviewTokenPayload({ ...claims, table, mode, payloadHash }, captured))) return null;
  return new VerifiedSpreadsheetImportPayload(captured, table, mode, payloadHash);
}

export async function verifySpreadsheetImportPreviewToken(
  token: string,
  secret: string,
  expected: SpreadsheetImportPreviewBinding,
  options: { now?: number } = {},
): Promise<SpreadsheetImportPreviewClaims | null> {
  const signingSecret = requireSpreadsheetImportPreviewSecret(secret);
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  const [prefix, version, encodedClaims, encodedSignature, ...rest] = token.split(".");
  if (
    prefix !== "fn-spreadsheet-preview" ||
    version !== "v1" ||
    !encodedClaims ||
    !encodedSignature ||
    rest.length > 0
  ) {
    return null;
  }
  const signature = fromBase64Url(encodedSignature);
  // HMAC-SHA256 always produces 32 bytes. Preserve the legacy base64url
  // decoder (including equivalent encodings), but avoid key import, HMAC
  // verification and claims decoding for impossible signature lengths.
  if (!signature || signature.byteLength !== 32) return null;
  const claimBytes = fromBase64Url(encodedClaims);
  if (!claimBytes) return null;
  if (!(await verifySignature(signingSecret, encodedClaims, signature))) return null;
  try {
    const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(claimBytes)) as unknown;
    if (!isClaims(claims) || !matchesAuthenticatedSpreadsheetImportPreviewBinding(claims, expected)) return null;
    const now = options.now ?? Math.floor(Date.now() / 1000);
    if (!isAuthenticatedSpreadsheetImportPreviewTimeValid(claims, now)) return null;
    return claims;
  } catch {
    return null;
  }
}
