import { createHash } from "node:crypto";

// A receipt of the locally dispatched query, not a provider attestation.
// Do not include the token or raw account identifier in exported evidence.
export function analyticsRequestScope(query, variables) {
  const sha256 = value => createHash("sha256").update(value, "utf8").digest("hex");
  return Object.freeze({
    basis: "LOCAL_GRAPHQL_REQUEST_NOT_PROVIDER_ATTESTATION",
    accountTagSha256: sha256(variables.accountTag),
    querySha256: sha256(query),
    start: variables.start ?? variables.startDate,
    end: variables.end ?? variables.endDate,
    ...(variables.startTime !== undefined ? { startTime: variables.startTime, endTime: variables.endTime } : {}),
  });
}

// Local diagnostic resource bounds, NOT Cloudflare billing or API quotas.
// The analytics datasets each request at most 10,000 rows. Count
// decoded response bytes before JSON parsing, independently of Content-Length.
export const MAX_ANALYTICS_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_ANALYTICS_RESPONSE_CHUNKS = 65_536;

const analyticsTypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const analyticsByteChunkTag = Object.getOwnPropertyDescriptor(
  analyticsTypedArrayPrototype, Symbol.toStringTag,
).get;
const analyticsByteChunkLength = Object.getOwnPropertyDescriptor(
  analyticsTypedArrayPrototype, "byteLength",
).get;

// These queried GraphQL scalars are interpreted as nonnegative integral
// counts by the report builders. JSON.parse rounds number tokens before
// Number.isSafeInteger sees them (including underflow to zero).
const INTEGRAL_ANALYTICS_FIELDS = new Set([
  "requests", "responseStatusCode", "payloadSize", "metadataSize",
  "objectCount", "uploadCount", "byteCount", "keyCount",
  "rowsRead", "rowsWritten", "databaseSizeBytes", "billableOperations",
]);

// Node 22 exposes the exact primitive token in the JSON reviver context.
// Check the decimal significand and exponent without allocating expanded
// exponent-sized strings or converting arbitrary-length tokens to BigInt.
// This accepts exact integral decimal/exponential spellings, not rounded
// fractions. Negative zero is mathematically zero.
function exactNonNegativeIntegerToken(source, value) {
  if (typeof source !== "string") return false;
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!m) return false;
  const fraction = m[3] ?? "";
  const digits = (m[2] + fraction).replace(/^0+/, "");
  if (!digits) return value === 0;
  if (m[1] === "-") return false;
  // A long run of internal zeroes followed by a nonzero digit must
  // not cause repeated suffix-regex searches on a bounded large response.
  let end = digits.length;
  while (digits.charCodeAt(end - 1) === 48) end--;
  const significant = digits.slice(0, end);
  const exponent = Number(m[4] ?? "0");
  if (!Number.isSafeInteger(exponent)) return false;
  const zeros = exponent - fraction.length + digits.length - significant.length;
  if (!Number.isSafeInteger(zeros) || zeros < 0 || significant.length + zeros > 16) return false;
  return significant + "0".repeat(zeros) === String(value);
}

// JSON.parse (including its reviver) only exposes the last value of a
// repeated member. Validate member identity on the original, already
// syntax-validated text; sibling objects may reuse the same names.
// Scan iteratively and skip string escapes so neither escaped quotes nor
// punctuation inside strings can change the object/array nesting.
function hasDuplicateAnalyticsMembers(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? new Set() : null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === '"') {
      const start = i++;
      let escaped = false;
      while (text[i] !== '"') {
        if (text[i] === "\\") { escaped = true; i++; }
        i++;
      }
      let next = i + 1;
      while (next < text.length &&
          (text[next] === " " || text[next] === "\t" ||
           text[next] === "\r" || text[next] === "\n")) next++;
      if (text[next] !== ":") continue;
      const members = stack[stack.length - 1];
      // Only objects can have a key after the native syntax validation.
      const key = escaped ? JSON.parse(text.slice(start, i + 1))
        : text.slice(start + 1, i);
      if (members.has(key)) return true;
      members.add(key);
    }
  }
  return false;
}

function parseAnalyticsJson(text) {
  let precisionInvalid = false;
  const payload = JSON.parse(text, function (key, value, context) {
    // Leave ordinary malformed/unsafe counts to the existing dataset
    // validators. Reject the narrower case that would otherwise pass them.
    // Queue operation sum.bytes is integral; avg.bytes is not. The sum
    // object requests billableOperations alongside bytes.
    const integral = INTEGRAL_ANALYTICS_FIELDS.has(key) ||
      (key === "bytes" && Object.hasOwn(this, "billableOperations"));
    // Queue averages may legitimately be fractional, but a nonzero token
    // rounded to zero (including negative underflow) is not a zero sample.
    const queueAverage = (key === "messages" || key === "bytes" ||
      key === "concurrency" || key === "sampleInterval") &&
      Object.hasOwn(this, "sampleInterval");
    if (queueAverage && typeof value === "number" && value === 0 &&
        !exactNonNegativeIntegerToken(context?.source, value)) {
      precisionInvalid = true;
    }
    if (integral && typeof value === "number" &&
        Number.isSafeInteger(value) && value >= 0 &&
        !exactNonNegativeIntegerToken(context?.source, value)) {
      precisionInvalid = true;
    }
    return value;
  });
  if (hasDuplicateAnalyticsMembers(text)) return { error: "analytics_duplicate_json_member" };
  return precisionInvalid ? { error: "analytics_numeric_precision_invalid" } : { payload };
}

const RESPONSE_TIMEOUT = { error: "analytics_response_timeout" };
const REQUEST_TIMEOUT = Symbol("analytics-request-timeout");

function disposeAnalyticsResponse(response) {
  try { void Promise.resolve(response?.body?.cancel?.()).catch(() => {}); } catch { /* best effort */ }
}

export async function readBoundedAnalyticsJson(response, signal) {
  let reader;
  let complete = false;
  let onAbort;
  try {
    if (signal?.aborted) return RESPONSE_TIMEOUT;
    reader = response.body?.getReader();
    if (!reader) return { error: "analytics_response_not_json" };
    const bodyReader = reader;
    const readAll = async () => {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const parts = [];
      let bytes = 0;
      // Bound fragment count too: a stream of empty chunks is not progress.
      for (let count = 0; count <= MAX_ANALYTICS_RESPONSE_CHUNKS; count++) {
        const receipt = await bodyReader.read();
        // A late read must not restart the loop or yield accepted evidence.
        if (signal?.aborted) return RESPONSE_TIMEOUT;
        if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
          return { error: "analytics_response_not_json" };
        }
        const { done, value } = receipt;
        if (typeof done !== "boolean" || (done && value !== undefined)) {
          return { error: "analytics_response_not_json" };
        }
        if (done) {
          complete = true;
          parts.push(decoder.decode());
          return parseAnalyticsJson(parts.join(""));
        }
        if (count === MAX_ANALYTICS_RESPONSE_CHUNKS) {
          return { error: "analytics_response_fragment_limit" };
        }
        // Use native typed-array internal slots: an own byteLength getter can
        // under-report (or throw) without changing the actual visible bytes.
        let byteTag;
        let byteLength;
        try {
          byteTag = Reflect.apply(analyticsByteChunkTag, value, []);
          byteLength = Reflect.apply(analyticsByteChunkLength, value, []);
        } catch {
          return { error: "analytics_response_not_json" };
        }
        if (byteTag !== "Uint8Array" || !Number.isSafeInteger(byteLength) || byteLength < 0) {
          return { error: "analytics_response_not_json" };
        }
        if (byteLength > MAX_ANALYTICS_RESPONSE_BYTES - bytes) {
          return { error: "analytics_response_too_large" };
        }
        bytes += byteLength;
        parts.push(decoder.decode(value, { stream: true }));
      }
    };
    if (!signal) return await readAll();
    // Race once for the whole stream, not once per fragment.
    const deadline = new Promise(resolve => {
      onAbort = () => resolve(RESPONSE_TIMEOUT);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    if (signal.aborted) return RESPONSE_TIMEOUT;
    return await Promise.race([readAll(), deadline]);
  } catch {
    return signal?.aborted ? RESPONSE_TIMEOUT : { error: "analytics_response_not_json" };
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    if (reader) {
      if (!complete) {
        try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ }
      }
      try { reader.releaseLock(); } catch { /* best effort */ }
    } else {
      disposeAnalyticsResponse(response);
    }
  }
}

// One referenced local timer bounds both the HTTP request and the complete
// body, even for adapters that ignore abort. It is not a provider SLA.
export async function fetchAnalyticsJson(url, init, fetchImpl, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(REQUEST_TIMEOUT);
    }, timeoutMs);
  });
  try {
    const request = Promise.resolve(fetchImpl(url, { ...init, signal: controller.signal }));
    const response = await Promise.race([request, deadline]);
    if (response === REQUEST_TIMEOUT || controller.signal.aborted) {
      // A late success owns a response body, but is not a second opportunity
      // to produce observations. Consume both late success and rejection.
      void request.then(disposeAnalyticsResponse, () => {});
      return { error: "analytics_request_failed" };
    }
    // A parseable prefix is not a complete receipt. Require explicit direct
    // HTTP metadata; unknown/throwing adapters must not become observations.
    let error;
    let httpStatus = null;
    try {
      const status = response?.status;
      httpStatus = Number.isInteger(status) ? status : null;
      const redirected = response?.redirected;
      if (redirected === true) error = "analytics_redirected_response";
      else if (response?.ok !== true || status !== 200) error = "analytics_http_error";
      else if (redirected !== false || typeof response.headers?.has !== "function") {
        error = "analytics_incomplete_http_receipt";
      } else {
        const partial = response.headers.has("content-range");
        if (partial === true) error = "analytics_partial_response";
        else if (partial !== false) error = "analytics_incomplete_http_receipt";
      }
    } catch {
      error = "analytics_incomplete_http_receipt";
    }
    if (error) {
      disposeAnalyticsResponse(response);
      return { error, details: error === "analytics_http_error" ? { httpStatus } : {} };
    }
    return await readBoundedAnalyticsJson(response, controller.signal);
  } catch {
    return { error: "analytics_request_failed" };
  } finally {
    clearTimeout(timer);
  }
}
