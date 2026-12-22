/**
 * GA4 Data API runReport: 4 dateRanges を 1 POST で取得し VideoViewPeriods へ集約。
 */
import {
  cancelResponseBody,
  ExternalRequestBudget,
  fetchWithTimeout,
  type FetchLike,
} from "../shared/externalApi.ts";
import { getGa4AccessToken, type Ga4AuthEnv } from "./auth.ts";

export const GA4_VIDEO_VIEW_EVENT = "flamenode_video_view";
export const GA4_DATA_API_FETCH_TIMEOUT_MS = 12_000;
export const GA4_REPORT_PAGE_SIZE = 10_000;
/**
 * Recent-list candidates are capped at 5,000 videos. Four named ranges should
 * therefore normally stay well below 50,000 expanded rows. Fail closed before
 * an anomalous property can consume the whole Worker invocation paging GA4.
 */
export const GA4_REPORT_MAX_PAGES = 5;

export const GA4_DATE_RANGE_NAMES = [
  "last_2_days",
  "last_5",
  "last_7",
  "last_30",
] as const;

export type Ga4DateRangeName = (typeof GA4_DATE_RANGE_NAMES)[number];

export interface VideoViewPeriods {
  video_id: string;
  views_2d: number;
  views_5d: number;
  views_7d: number;
  views_30d: number;
}

export interface Ga4DataApiEnv extends Ga4AuthEnv {
  GA4_PROPERTY_ID?: string;
}

type Ga4ReportRow = {
  dimensionValues?: Array<{ value?: string }>;
  metricValues?: Array<{ value?: string }>;
};

type Ga4QuotaTokenBucket = {
  consumed?: unknown;
  remaining?: unknown;
};

export type Ga4PropertyQuota = {
  tokensPerHour?: Ga4QuotaTokenBucket;
  tokensPerDay?: Ga4QuotaTokenBucket;
  concurrentRequests?: Ga4QuotaTokenBucket;
  serverErrorsPerProjectPerHour?: Ga4QuotaTokenBucket;
  potentiallyThresholdedRequestsPerHour?: Ga4QuotaTokenBucket;
};

export type Ga4PropertyQuotaLogFields = {
  quota_tokens_per_hour_remaining?: number;
  quota_tokens_per_day_remaining?: number;
  quota_concurrent_requests_remaining?: number;
};

type Ga4RunReportResponse = {
  dimensionHeaders?: Array<{ name?: string }>;
  metricHeaders?: Array<{ name?: string }>;
  rows?: Ga4ReportRow[];
  rowCount?: number;
  propertyQuota?: Ga4PropertyQuota;
};

const DATE_RANGE_FIELD_MAP: Record<
  Ga4DateRangeName,
  "views_2d" | "views_5d" | "views_7d" | "views_30d"
> = {
  last_2_days: "views_2d",
  last_5: "views_5d",
  last_7: "views_7d",
  last_30: "views_30d",
};

function isGa4DateRangeName(value: string): value is Ga4DateRangeName {
  return (GA4_DATE_RANGE_NAMES as readonly string[]).includes(value);
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseQuotaTokenBucket(value: unknown): Ga4QuotaTokenBucket | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  const consumed = parseNonNegativeInt(row.consumed);
  const remaining = parseNonNegativeInt(row.remaining);
  if (consumed === undefined && remaining === undefined) return undefined;
  return {
    ...(consumed !== undefined ? { consumed } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
  };
}

export function extractGa4PropertyQuota(
  response: unknown,
): Ga4PropertyQuota | null {
  if (!response || typeof response !== "object") return null;
  const propertyQuota = (response as Ga4RunReportResponse).propertyQuota;
  if (!propertyQuota || typeof propertyQuota !== "object") return null;

  const tokensPerHour = parseQuotaTokenBucket(propertyQuota.tokensPerHour);
  const tokensPerDay = parseQuotaTokenBucket(propertyQuota.tokensPerDay);
  const concurrentRequests = parseQuotaTokenBucket(
    propertyQuota.concurrentRequests,
  );
  const serverErrorsPerProjectPerHour = parseQuotaTokenBucket(
    propertyQuota.serverErrorsPerProjectPerHour,
  );
  const potentiallyThresholdedRequestsPerHour = parseQuotaTokenBucket(
    propertyQuota.potentiallyThresholdedRequestsPerHour,
  );

  if (
    !tokensPerHour &&
    !tokensPerDay &&
    !concurrentRequests &&
    !serverErrorsPerProjectPerHour &&
    !potentiallyThresholdedRequestsPerHour
  ) {
    return null;
  }

  return {
    ...(tokensPerHour ? { tokensPerHour } : {}),
    ...(tokensPerDay ? { tokensPerDay } : {}),
    ...(concurrentRequests ? { concurrentRequests } : {}),
    ...(serverErrorsPerProjectPerHour
      ? { serverErrorsPerProjectPerHour }
      : {}),
    ...(potentiallyThresholdedRequestsPerHour
      ? { potentiallyThresholdedRequestsPerHour }
      : {}),
  };
}

export function formatGa4QuotaLogFields(
  quota: Ga4PropertyQuota | null | undefined,
): Ga4PropertyQuotaLogFields {
  if (!quota) return {};
  const fields: Ga4PropertyQuotaLogFields = {};
  const hourRemaining = quota.tokensPerHour?.remaining;
  if (hourRemaining !== undefined) {
    fields.quota_tokens_per_hour_remaining = hourRemaining;
  }
  const dayRemaining = quota.tokensPerDay?.remaining;
  if (dayRemaining !== undefined) {
    fields.quota_tokens_per_day_remaining = dayRemaining;
  }
  const concurrentRemaining = quota.concurrentRequests?.remaining;
  if (concurrentRemaining !== undefined) {
    fields.quota_concurrent_requests_remaining = concurrentRemaining;
  }
  return fields;
}

function resolveDimensionIndices(
  headers: Array<{ name?: string }>,
): { dateRange: number; videoId: number } {
  const dateRange = headers.findIndex((header) => header.name === "dateRange");
  const videoId = headers.findIndex(
    (header) => header.name === "customEvent:video_id",
  );
  if (dateRange < 0 || videoId < 0) {
    throw new Error("ga4_report_dimension_header_missing");
  }
  return { dateRange, videoId };
}

export function aggregateGa4ReportRows(
  rows: readonly Ga4ReportRow[],
  dimensionIndices: { dateRange: number; videoId: number },
): VideoViewPeriods[] {
  const byVideo = new Map<string, VideoViewPeriods>();

  for (const row of rows) {
    const dimensions = row.dimensionValues ?? [];
    const metrics = row.metricValues ?? [];
    const dateRangeRaw = dimensions[dimensionIndices.dateRange]?.value?.trim();
    const videoId = dimensions[dimensionIndices.videoId]?.value?.trim();
    if (!dateRangeRaw || !videoId || !isGa4DateRangeName(dateRangeRaw)) continue;

    const eventCount = parsePositiveInt(metrics[0]?.value);
    if (eventCount == null) continue;

    const field = DATE_RANGE_FIELD_MAP[dateRangeRaw];
    const existing = byVideo.get(videoId);
    if (existing) {
      const sum = existing[field] + eventCount;
      // A per-row metric may be safe while duplicate rows/pages overflow
      // JavaScript's exact integer range. Never publish rounded view counts.
      if (!Number.isSafeInteger(sum)) {
        throw new Error("ga4_report_event_count_overflow");
      }
      existing[field] = sum;
    } else {
      byVideo.set(videoId, {
        video_id: videoId,
        views_2d: 0,
        views_5d: 0,
        views_7d: 0,
        views_30d: 0,
        [field]: eventCount,
      });
    }
  }

  return [...byVideo.values()];
}

function buildRunReportBody(offset: number): Record<string, unknown> {
  return {
    dateRanges: [
      { name: "last_2_days", startDate: "1daysAgo", endDate: "today" },
      { name: "last_5", startDate: "4daysAgo", endDate: "today" },
      { name: "last_7", startDate: "6daysAgo", endDate: "today" },
      { name: "last_30", startDate: "29daysAgo", endDate: "today" },
    ],
    // GA4 automatically appends the synthetic dateRange dimension when a
    // request contains multiple named ranges. Listing it here is rejected by
    // the Data API with INVALID_ARGUMENT.
    dimensions: [{ name: "customEvent:video_id" }],
    metrics: [{ name: "eventCount" }],
    dimensionFilter: {
      filter: {
        fieldName: "eventName",
        stringFilter: {
          matchType: "EXACT",
          value: GA4_VIDEO_VIEW_EVENT,
        },
      },
    },
    returnPropertyQuota: true,
    limit: GA4_REPORT_PAGE_SIZE,
    offset,
  };
}

async function runGa4ReportPage(
  env: Ga4DataApiEnv,
  propertyId: string,
  accessToken: string,
  offset: number,
  budget: ExternalRequestBudget,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<Ga4RunReportResponse> {
  signal?.throwIfAborted();
  if (!propertyId || !/^\d+$/.test(propertyId)) throw new Error("ga4_property_id_invalid");
  const url = `https://analyticsdata.googleapis.com/v1beta/properties/${propertyId}:runReport`;
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(buildRunReportBody(offset)),
      signal,
    },
    {
      timeoutMs: GA4_DATA_API_FETCH_TIMEOUT_MS,
      budget,
      budgetErrorCode: "ga4_report_request_budget_exhausted",
      timeoutErrorCode: "ga4_report_timeout",
      networkErrorCode: "ga4_report_network_error",
    },
    fetchImpl,
  );
  if (signal?.aborted) {
    await cancelResponseBody(response);
    signal.throwIfAborted();
  }
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new Error(`ga4_report_http_${response.status}`);
  }
  let body: Ga4RunReportResponse;
  try {
    body = (await response.json()) as Ga4RunReportResponse;
  } catch {
    await cancelResponseBody(response);
    signal?.throwIfAborted();
    throw new Error("ga4_report_invalid_json");
  }
  signal?.throwIfAborted();
  // HTTP 200 does not guarantee a valid GA4 response shape. A malformed
  // payload must fail closed before its fields are used for pagination.
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    (body.dimensionHeaders !== undefined &&
      (!Array.isArray(body.dimensionHeaders) ||
        !body.dimensionHeaders.every(
          (header) => header !== null && typeof header === "object" &&
            typeof header.name === "string",
        ))) ||
    (body.rows !== undefined &&
      (!Array.isArray(body.rows) ||
        !body.rows.every(
          (row) => row !== null && typeof row === "object" && !Array.isArray(row) &&
            (row.dimensionValues === undefined ||
              (Array.isArray(row.dimensionValues) &&
                row.dimensionValues.every(
                  (v) => v !== null && typeof v === "object" &&
                    !Array.isArray(v) &&
                    (v.value === undefined || typeof v.value === "string"),
                ))) &&
            (row.metricValues === undefined ||
              (Array.isArray(row.metricValues) &&
                row.metricValues.every(
                  (v) => v !== null && typeof v === "object" &&
                    !Array.isArray(v) &&
                    (v.value === undefined || typeof v.value === "string"),
                ))),
        )))
  ) {
    throw new Error("ga4_report_invalid_shape");
  }
  return body;
}

export interface FetchVideoViewPeriodsResult {
  periods: VideoViewPeriods[];
  quota: Ga4PropertyQuota | null;
}

export async function fetchVideoViewPeriods(
  env: Ga4DataApiEnv,
  budget: ExternalRequestBudget,
  fetchImpl: FetchLike = fetch,
  signal?: AbortSignal,
): Promise<FetchVideoViewPeriodsResult> {
  signal?.throwIfAborted();
  const propertyId = env.GA4_PROPERTY_ID?.trim();
  if (!propertyId) throw new Error("ga4_property_id_missing");

  const accessToken = await getGa4AccessToken(env, budget, fetchImpl, signal);
  signal?.throwIfAborted();
  const collectedRows: Ga4ReportRow[] = [];
  let dimensionIndices: { dateRange: number; videoId: number } | null = null;
  let latestQuota: Ga4PropertyQuota | null = null;
  let offset = 0;
  let pageCount = 0;

  // Multiple named dateRanges make GA4 append a synthetic `dateRange` dimension.
  // In that shape, `rowCount` is often the unique primary-dimension cardinality
  // (e.g. distinct video_id), while `rows` expands to video_id × dateRange.
  // Paginate by page fullness only — never treat rowCount as rows.length.
  while (true) {
    if (pageCount >= GA4_REPORT_MAX_PAGES) {
      throw new Error("ga4_report_too_large");
    }
    const page = await runGa4ReportPage(
      env,
      propertyId,
      accessToken,
      offset,
      budget,
      fetchImpl,
      signal,
    );
    signal?.throwIfAborted();
    pageCount += 1;
    const pageQuota = extractGa4PropertyQuota(page);
    if (pageQuota) latestQuota = pageQuota;
    // GA4 pages are independent responses. Never interpret a later page
    // using column positions learned from another response.
    const pageIndices = resolveDimensionIndices(page.dimensionHeaders ?? []);
    if (page.metricHeaders?.[0]?.name !== "eventCount") {
      throw new Error("ga4_report_metric_header_mismatch");
    }
    if (dimensionIndices &&
      (pageIndices.dateRange !== dimensionIndices.dateRange ||
        pageIndices.videoId !== dimensionIndices.videoId)) {
      throw new Error("ga4_report_dimension_header_mismatch");
    }
    dimensionIndices = pageIndices;
    const rows = page.rows ?? [];
    if (rows.length > GA4_REPORT_PAGE_SIZE) {
      throw new Error("ga4_report_page_too_large");
    }
    collectedRows.push(...rows);
    if (rows.length < GA4_REPORT_PAGE_SIZE) break;
    offset += rows.length;
  }

  signal?.throwIfAborted();
  if (!dimensionIndices) {
    throw new Error("ga4_report_dimension_header_missing");
  }

  return {
    periods: aggregateGa4ReportRows(collectedRows, dimensionIndices),
    quota: latestQuota,
  };
}
