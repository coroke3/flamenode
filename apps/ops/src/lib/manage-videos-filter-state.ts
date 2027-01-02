/**
 * Pure, zero-dependency filter, sort, pagination, and URL query sync state
 * for `/manage/events/:id/videos` and video detail review flows (SA-040..042).
 *
 * Browser/SPA safe (ES2022, NodeNext, no `node:*` imports, erasable TS syntax).
 */

export const VIDEO_VISIBILITY_VALUES = [
  'all',
  'public',
  'unlisted',
  'private',
  'removed',
] as const;

export type VideoVisibility = (typeof VIDEO_VISIBILITY_VALUES)[number];
export type VideoVisibilityBucket = Exclude<VideoVisibility, 'all'>;

export const SLOT_ASSIGNMENT_VALUES = ['all', 'slotted', 'unslotted'] as const;
export type SlotAssignmentFilter = (typeof SLOT_ASSIGNMENT_VALUES)[number];

export const MODERATION_STATUS_VALUES = [
  'all',
  'pending',
  'approved',
  'flagged',
] as const;

export type ModerationStatus = (typeof MODERATION_STATUS_VALUES)[number];
export type ModerationStatusBucket = Exclude<ModerationStatus, 'all'>;

export const VIDEO_SORT_BY_VALUES = [
  'submittedAt',
  'title',
  'slotOrder',
  'updatedAt',
] as const;

export type VideoSortBy = (typeof VIDEO_SORT_BY_VALUES)[number];

export const SORT_DIR_VALUES = ['asc', 'desc'] as const;
export type SortDir = (typeof SORT_DIR_VALUES)[number];

export const ALLOWED_PAGE_SIZES = [10, 20, 50, 100] as const;
export const MIN_PAGE_SIZE = 1;
export const MAX_PAGE_SIZE = 100;

export interface ManageVideosFilterState {
  query: string;
  visibility: VideoVisibility;
  slotAssignment: SlotAssignmentFilter;
  moderationStatus: ModerationStatus;
  sortBy: VideoSortBy;
  sortDir: SortDir;
  page: number;
  pageSize: number;
}

export const DEFAULT_MANAGE_VIDEOS_STATE: Readonly<ManageVideosFilterState> =
  Object.freeze({
    query: '',
    visibility: 'all',
    slotAssignment: 'all',
    moderationStatus: 'all',
    sortBy: 'submittedAt',
    sortDir: 'desc',
    page: 1,
    pageSize: 20,
  });

export interface ManageVideosRecord {
  id: string;
  title: string;
  author: string;
  youtubeId: string;
  visibility: VideoVisibilityBucket;
  moderationStatus: ModerationStatusBucket;
  slotOrder?: number | null;
  submittedAt: string;
  updatedAt: string;
}

export interface ManageVideosVisibilityFacets {
  all: number;
  public: number;
  unlisted: number;
  private: number;
  removed: number;
}

export interface ManageVideosModerationFacets {
  all: number;
  pending: number;
  approved: number;
  flagged: number;
}

export interface ManageVideosSlotFacets {
  all: number;
  slotted: number;
  unslotted: number;
}

export interface ManageVideosFacets {
  visibility: ManageVideosVisibilityFacets;
  moderationStatus: ManageVideosModerationFacets;
  slotAssignment: ManageVideosSlotFacets;
}

export type ManageVideosFilterChipKey =
  | 'query'
  | 'visibility'
  | 'slotAssignment'
  | 'moderationStatus';

export interface ManageVideosFilterChip {
  key: ManageVideosFilterChipKey;
  label: string;
  value: string;
  removePatch: Partial<ManageVideosFilterState>;
}

export interface ManageVideosProjection<
  T extends ManageVideosRecord = ManageVideosRecord,
> {
  items: T[];
  filteredCount: number;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
  startIndex: number;
  endIndex: number;
  facets: ManageVideosFacets;
  chips: ManageVideosFilterChip[];
  activeFilterCount: number;
}

const VISIBILITY_LOOKUP: ReadonlyMap<string, VideoVisibility> = new Map(
  VIDEO_VISIBILITY_VALUES.map((value) => [value.toLowerCase(), value]),
);

const SLOT_LOOKUP: ReadonlyMap<string, SlotAssignmentFilter> = new Map(
  SLOT_ASSIGNMENT_VALUES.map((value) => [value.toLowerCase(), value]),
);

const MODERATION_LOOKUP: ReadonlyMap<string, ModerationStatus> = new Map(
  MODERATION_STATUS_VALUES.map((value) => [value.toLowerCase(), value]),
);

const SORT_BY_LOOKUP: ReadonlyMap<string, VideoSortBy> = new Map(
  VIDEO_SORT_BY_VALUES.map((value) => [value.toLowerCase(), value]),
);

const SORT_DIR_LOOKUP: ReadonlyMap<string, SortDir> = new Map(
  SORT_DIR_VALUES.map((value) => [value.toLowerCase(), value]),
);

const VISIBILITY_LABELS: Readonly<Record<VideoVisibilityBucket, string>> =
  Object.freeze({
    public: '公開',
    unlisted: '限定公開',
    private: '非公開',
    removed: '削除済み',
  });

const SLOT_LABELS: Readonly<Record<Exclude<SlotAssignmentFilter, 'all'>, string>> =
  Object.freeze({
    slotted: '枠あり',
    unslotted: '枠なし',
  });

const MODERATION_LABELS: Readonly<Record<ModerationStatusBucket, string>> =
  Object.freeze({
    pending: '確認待ち',
    approved: '承認済み',
    flagged: '要確認',
  });

function parseEnum<T extends string>(
  raw: unknown,
  lookup: ReadonlyMap<string, T>,
  fallback: T,
): T {
  if (typeof raw !== 'string') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  return lookup.get(normalized) ?? fallback;
}

function parseQueryText(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  return raw.trim();
}

function parsePage(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^-?\d+$/.test(raw.trim())
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const intVal = Math.trunc(num);
  return intVal < 1 ? 1 : intVal;
}

function parsePageSize(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^-?\d+$/.test(raw.trim())
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const intVal = Math.trunc(num);
  if (intVal < MIN_PAGE_SIZE) {
    return fallback;
  }
  if (intVal > MAX_PAGE_SIZE) {
    return MAX_PAGE_SIZE;
  }
  return intVal;
}

function parseTimestampMs(raw: string): number {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return Number.NaN;
  }
  return Date.parse(raw);
}

/**
 * Returns true if the video has a finite numeric slot assignment.
 */
export function isSlottedVideo(
  video: Pick<ManageVideosRecord, 'slotOrder'>,
): boolean {
  return typeof video.slotOrder === 'number' && Number.isFinite(video.slotOrder);
}

/**
 * Normalizes a partial filter state against valid domains and bounds.
 */
export function normalizeManageVideosState(
  partial?: Partial<ManageVideosFilterState>,
): ManageVideosFilterState {
  if (!partial) {
    return { ...DEFAULT_MANAGE_VIDEOS_STATE };
  }
  return {
    query: parseQueryText(partial.query),
    visibility: parseEnum(
      partial.visibility,
      VISIBILITY_LOOKUP,
      DEFAULT_MANAGE_VIDEOS_STATE.visibility,
    ),
    slotAssignment: parseEnum(
      partial.slotAssignment,
      SLOT_LOOKUP,
      DEFAULT_MANAGE_VIDEOS_STATE.slotAssignment,
    ),
    moderationStatus: parseEnum(
      partial.moderationStatus,
      MODERATION_LOOKUP,
      DEFAULT_MANAGE_VIDEOS_STATE.moderationStatus,
    ),
    sortBy: parseEnum(
      partial.sortBy,
      SORT_BY_LOOKUP,
      DEFAULT_MANAGE_VIDEOS_STATE.sortBy,
    ),
    sortDir: parseEnum(
      partial.sortDir,
      SORT_DIR_LOOKUP,
      DEFAULT_MANAGE_VIDEOS_STATE.sortDir,
    ),
    page: parsePage(partial.page, DEFAULT_MANAGE_VIDEOS_STATE.page),
    pageSize: parsePageSize(
      partial.pageSize,
      DEFAULT_MANAGE_VIDEOS_STATE.pageSize,
    ),
  };
}

/**
 * Parses a URL query string (with or without leading `?`) or `URLSearchParams`
 * into a normalized `ManageVideosFilterState`.
 */
export function parseManageVideosQuery(
  input?: string | URLSearchParams | null,
): ManageVideosFilterState {
  if (!input) {
    return { ...DEFAULT_MANAGE_VIDEOS_STATE };
  }

  let params: URLSearchParams;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed || trimmed === '?') {
      return { ...DEFAULT_MANAGE_VIDEOS_STATE };
    }
    const query = trimmed.startsWith('?') ? trimmed.slice(1) : trimmed;
    params = new URLSearchParams(query);
  } else {
    params = input;
  }

  return normalizeManageVideosState({
    query: params.get('q') ?? undefined,
    visibility: (params.get('visibility') ?? undefined) as VideoVisibility,
    slotAssignment: (params.get('slot') ?? undefined) as SlotAssignmentFilter,
    moderationStatus: (params.get('moderation') ??
      undefined) as ModerationStatus,
    sortBy: (params.get('sort') ?? undefined) as VideoSortBy,
    sortDir: (params.get('dir') ?? undefined) as SortDir,
    page: params.get('page') as unknown as number,
    pageSize: params.get('pageSize') as unknown as number,
  });
}

/**
 * Serializes a filter state into a canonical query string (without leading `?`),
 * omitting all fields that match `DEFAULT_MANAGE_VIDEOS_STATE`.
 */
export function serializeManageVideosQuery(
  state?: Partial<ManageVideosFilterState>,
): string {
  const normalized = normalizeManageVideosState(state);
  const params = new URLSearchParams();

  if (normalized.query !== DEFAULT_MANAGE_VIDEOS_STATE.query) {
    params.set('q', normalized.query);
  }
  if (normalized.visibility !== DEFAULT_MANAGE_VIDEOS_STATE.visibility) {
    params.set('visibility', normalized.visibility);
  }
  if (
    normalized.slotAssignment !== DEFAULT_MANAGE_VIDEOS_STATE.slotAssignment
  ) {
    params.set('slot', normalized.slotAssignment);
  }
  if (
    normalized.moderationStatus !==
    DEFAULT_MANAGE_VIDEOS_STATE.moderationStatus
  ) {
    params.set('moderation', normalized.moderationStatus);
  }
  if (normalized.sortBy !== DEFAULT_MANAGE_VIDEOS_STATE.sortBy) {
    params.set('sort', normalized.sortBy);
  }
  if (normalized.sortDir !== DEFAULT_MANAGE_VIDEOS_STATE.sortDir) {
    params.set('dir', normalized.sortDir);
  }
  if (normalized.page !== DEFAULT_MANAGE_VIDEOS_STATE.page) {
    params.set('page', String(normalized.page));
  }
  if (normalized.pageSize !== DEFAULT_MANAGE_VIDEOS_STATE.pageSize) {
    params.set('pageSize', String(normalized.pageSize));
  }

  return params.toString();
}

/**
 * Applies a partial update to the current filter state, resetting `page` to 1
 * when filter, sort, or pageSize criteria change unless `patch.page` is passed.
 */
export function patchManageVideosState(
  current: ManageVideosFilterState,
  patch: Partial<ManageVideosFilterState>,
): ManageVideosFilterState {
  const base = normalizeManageVideosState(current);
  const next = normalizeManageVideosState({
    ...base,
    ...patch,
  });

  const hasExplicitPage = Object.prototype.hasOwnProperty.call(patch, 'page');
  const criteriaChanged =
    next.query !== base.query ||
    next.visibility !== base.visibility ||
    next.slotAssignment !== base.slotAssignment ||
    next.moderationStatus !== base.moderationStatus ||
    next.sortBy !== base.sortBy ||
    next.sortDir !== base.sortDir ||
    next.pageSize !== base.pageSize;

  if (criteriaChanged && !hasExplicitPage) {
    next.page = 1;
  }

  return next;
}

/**
 * Clears all active filter fields and resets `page` to 1 while preserving sort
 * and page size preferences from `current`.
 */
export function resetManageVideosFilters(
  current?: Partial<ManageVideosFilterState>,
): ManageVideosFilterState {
  const base = normalizeManageVideosState(current);
  return {
    ...DEFAULT_MANAGE_VIDEOS_STATE,
    sortBy: base.sortBy,
    sortDir: base.sortDir,
    pageSize: base.pageSize,
    page: 1,
  };
}

/**
 * Builds removable UI filter chips for each active non-default filter facet.
 */
export function buildManageVideosFilterChips(
  state?: Partial<ManageVideosFilterState>,
): ManageVideosFilterChip[] {
  const normalized = normalizeManageVideosState(state);
  const chips: ManageVideosFilterChip[] = [];

  if (normalized.query !== '') {
    chips.push({
      key: 'query',
      label: `検索: ${normalized.query}`,
      value: normalized.query,
      removePatch: { query: '', page: 1 },
    });
  }

  if (normalized.visibility !== 'all') {
    chips.push({
      key: 'visibility',
      label: `公開設定: ${VISIBILITY_LABELS[normalized.visibility]}`,
      value: normalized.visibility,
      removePatch: { visibility: 'all', page: 1 },
    });
  }

  if (normalized.slotAssignment !== 'all') {
    chips.push({
      key: 'slotAssignment',
      label: `枠割り当て: ${SLOT_LABELS[normalized.slotAssignment]}`,
      value: normalized.slotAssignment,
      removePatch: { slotAssignment: 'all', page: 1 },
    });
  }

  if (normalized.moderationStatus !== 'all') {
    chips.push({
      key: 'moderationStatus',
      label: `モデレーション: ${MODERATION_LABELS[normalized.moderationStatus]}`,
      value: normalized.moderationStatus,
      removePatch: { moderationStatus: 'all', page: 1 },
    });
  }

  return chips;
}

/**
 * Computes facet counts across visibility, moderation status, and slot
 * assignment buckets for the provided video records.
 */
export function countManageVideosFacets(
  records: readonly ManageVideosRecord[],
): ManageVideosFacets {
  const visibility: ManageVideosVisibilityFacets = {
    all: records.length,
    public: 0,
    unlisted: 0,
    private: 0,
    removed: 0,
  };

  const moderationStatus: ManageVideosModerationFacets = {
    all: records.length,
    pending: 0,
    approved: 0,
    flagged: 0,
  };

  const slotAssignment: ManageVideosSlotFacets = {
    all: records.length,
    slotted: 0,
    unslotted: 0,
  };

  for (const record of records) {
    if (record.visibility in visibility) {
      visibility[record.visibility] += 1;
    }
    if (record.moderationStatus in moderationStatus) {
      moderationStatus[record.moderationStatus] += 1;
    }
    if (isSlottedVideo(record)) {
      slotAssignment.slotted += 1;
    } else {
      slotAssignment.unslotted += 1;
    }
  }

  return { visibility, moderationStatus, slotAssignment };
}

/**
 * Evaluates whether a single video record matches the active filter criteria.
 */
export function matchesManageVideosFilter(
  record: ManageVideosRecord,
  state: ManageVideosFilterState,
): boolean {
  if (state.visibility !== 'all' && record.visibility !== state.visibility) {
    return false;
  }

  if (
    state.moderationStatus !== 'all' &&
    record.moderationStatus !== state.moderationStatus
  ) {
    return false;
  }

  if (state.slotAssignment !== 'all') {
    const slotted = isSlottedVideo(record);
    if (state.slotAssignment === 'slotted' && !slotted) {
      return false;
    }
    if (state.slotAssignment === 'unslotted' && slotted) {
      return false;
    }
  }

  if (state.query !== '') {
    const needle = state.query.toLowerCase();
    const titleMatch = record.title.toLowerCase().includes(needle);
    const authorMatch = record.author.toLowerCase().includes(needle);
    const youtubeMatch = record.youtubeId.toLowerCase().includes(needle);
    if (!titleMatch && !authorMatch && !youtubeMatch) {
      return false;
    }
  }

  return true;
}

/**
 * Deterministic comparator for sorting manage-videos records.
 * Missing/invalid timestamps and unslotted `slotOrder` values always sort last.
 */
export function compareManageVideos(
  a: ManageVideosRecord,
  b: ManageVideosRecord,
  sortBy: VideoSortBy,
  sortDir: SortDir,
): number {
  const dirMultiplier = sortDir === 'asc' ? 1 : -1;
  let primary = 0;

  if (sortBy === 'title') {
    primary =
      a.title
        .toLowerCase()
        .localeCompare(b.title.toLowerCase(), 'ja', { numeric: true }) *
      dirMultiplier;
  } else if (sortBy === 'slotOrder') {
    const aSlotted = isSlottedVideo(a);
    const bSlotted = isSlottedVideo(b);
    if (aSlotted && !bSlotted) {
      return -1;
    }
    if (!aSlotted && bSlotted) {
      return 1;
    }
    if (aSlotted && bSlotted) {
      primary = ((a.slotOrder as number) - (b.slotOrder as number)) * dirMultiplier;
    }
  } else {
    const aMs = parseTimestampMs(
      sortBy === 'submittedAt' ? a.submittedAt : a.updatedAt,
    );
    const bMs = parseTimestampMs(
      sortBy === 'submittedAt' ? b.submittedAt : b.updatedAt,
    );
    const aValid = Number.isFinite(aMs);
    const bValid = Number.isFinite(bMs);
    if (aValid && !bValid) {
      return -1;
    }
    if (!aValid && bValid) {
      return 1;
    }
    if (aValid && bValid) {
      primary = (aMs - bMs) * dirMultiplier;
    }
  }

  if (primary !== 0) {
    return primary;
  }

  return a.id.localeCompare(b.id, 'en');
}

/**
 * Pure client-side projector that computes facets (over all records),
 * filters, sorts, clamps pagination bounds, slices the active page, and
 * returns active filter chips.
 */
export function projectManageVideos<T extends ManageVideosRecord>(
  records: readonly T[],
  state?: Partial<ManageVideosFilterState>,
): ManageVideosProjection<T> {
  const normalized = normalizeManageVideosState(state);
  const facets = countManageVideosFacets(records);
  const chips = buildManageVideosFilterChips(normalized);

  const filtered = records.filter((record) =>
    matchesManageVideosFilter(record, normalized),
  );

  const sorted = filtered
    .slice()
    .sort((a, b) =>
      compareManageVideos(a, b, normalized.sortBy, normalized.sortDir),
    );

  const filteredCount = sorted.length;
  const totalPages = Math.max(
    1,
    Math.ceil(filteredCount / normalized.pageSize),
  );
  const page = Math.min(normalized.page, totalPages);
  const offset = (page - 1) * normalized.pageSize;
  const items = sorted.slice(offset, offset + normalized.pageSize);

  const startIndex = filteredCount === 0 ? 0 : offset + 1;
  const endIndex = filteredCount === 0 ? 0 : offset + items.length;

  return {
    items,
    filteredCount,
    totalCount: records.length,
    page,
    pageSize: normalized.pageSize,
    totalPages,
    hasPrevPage: page > 1,
    hasNextPage: page < totalPages,
    startIndex,
    endIndex,
    facets,
    chips,
    activeFilterCount: chips.length,
  };
}
