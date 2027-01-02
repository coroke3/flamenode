import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MANAGE_VIDEOS_STATE,
  VIDEO_VISIBILITY_VALUES,
  SLOT_ASSIGNMENT_VALUES,
  MODERATION_STATUS_VALUES,
  VIDEO_SORT_BY_VALUES,
  SORT_DIR_VALUES,
  ALLOWED_PAGE_SIZES,
  MIN_PAGE_SIZE,
  MAX_PAGE_SIZE,
  isSlottedVideo,
  normalizeManageVideosState,
  parseManageVideosQuery,
  serializeManageVideosQuery,
  patchManageVideosState,
  resetManageVideosFilters,
  buildManageVideosFilterChips,
  countManageVideosFacets,
  matchesManageVideosFilter,
  compareManageVideos,
  projectManageVideos,
} from '../.test-dist/apps/ops/src/lib/manage-videos-filter-state.js';

function makeVideo(overrides = {}) {
  return {
    id: 'vid-1',
    title: 'Sample Highlight',
    author: 'Alice',
    youtubeId: 'dQw4w9WgXcQ',
    visibility: 'public',
    moderationStatus: 'approved',
    slotOrder: 1,
    submittedAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    ...overrides,
  };
}

const SAMPLE_VIDEOS = [
  makeVideo({
    id: 'v-01',
    title: 'スキー滑走ダイジェスト 2026',
    author: '田中太郎',
    youtubeId: 'YT_SKI_001',
    visibility: 'public',
    moderationStatus: 'approved',
    slotOrder: 2,
    submittedAt: '2026-12-10T09:00:00Z',
    updatedAt: '2026-12-11T09:00:00Z',
  }),
  makeVideo({
    id: 'v-02',
    title: 'Alpha Opening Movie',
    author: 'Bob Smith',
    youtubeId: 'AbCdEf12345',
    visibility: 'unlisted',
    moderationStatus: 'pending',
    slotOrder: 1,
    submittedAt: '2026-12-12T12:00:00Z',
    updatedAt: '2026-12-12T15:00:00Z',
  }),
  makeVideo({
    id: 'v-03',
    title: '雪山ドローン空撮テスト',
    author: '佐藤花子',
    youtubeId: 'DRONE_99XYZ',
    visibility: 'private',
    moderationStatus: 'flagged',
    slotOrder: null,
    submittedAt: '2026-12-08T08:00:00Z',
    updatedAt: '2026-12-15T18:00:00Z',
  }),
  makeVideo({
    id: 'v-04',
    title: 'removed-clip-backup',
    author: 'Charlie',
    youtubeId: 'REM_0000004',
    visibility: 'removed',
    moderationStatus: 'flagged',
    slotOrder: undefined,
    submittedAt: '2026-12-05T07:00:00Z',
    updatedAt: '2026-12-06T07:00:00Z',
  }),
  makeVideo({
    id: 'v-05',
    title: 'Beta Interview Cut',
    author: '田中太郎',
    youtubeId: 'INTERVIEW05',
    visibility: 'public',
    moderationStatus: 'pending',
    slotOrder: 10,
    submittedAt: '2026-12-14T11:00:00Z',
    updatedAt: '2026-12-14T11:30:00Z',
  }),
  makeVideo({
    id: 'v-06',
    title: 'Gamma Closing Credits',
    author: 'Diana',
    youtubeId: 'CLOSE_00006',
    visibility: 'unlisted',
    moderationStatus: 'approved',
    slotOrder: 3,
    submittedAt: '2026-12-13T10:00:00Z',
    updatedAt: '2026-12-13T10:00:00Z',
  }),
  makeVideo({
    id: 'v-07',
    title: '夜のナイター練習ログ',
    author: '鈴木一郎',
    youtubeId: 'NIGHT_00007',
    visibility: 'public',
    moderationStatus: 'approved',
    slotOrder: null,
    submittedAt: '2026-12-15T20:00:00Z',
    updatedAt: '2026-12-15T21:00:00Z',
  }),
];

describe('constants and defaults', () => {
  it('defines expected visibility values', () => {
    assert.deepEqual(VIDEO_VISIBILITY_VALUES, [
      'all',
      'public',
      'unlisted',
      'private',
      'removed',
    ]);
  });

  it('defines expected slot assignment values', () => {
    assert.deepEqual(SLOT_ASSIGNMENT_VALUES, ['all', 'slotted', 'unslotted']);
  });

  it('defines expected moderation status values', () => {
    assert.deepEqual(MODERATION_STATUS_VALUES, [
      'all',
      'pending',
      'approved',
      'flagged',
    ]);
  });

  it('defines expected sortBy values', () => {
    assert.deepEqual(VIDEO_SORT_BY_VALUES, [
      'submittedAt',
      'title',
      'slotOrder',
      'updatedAt',
    ]);
  });

  it('defines expected sortDir values', () => {
    assert.deepEqual(SORT_DIR_VALUES, ['asc', 'desc']);
  });

  it('defines expected page size bounds and presets', () => {
    assert.deepEqual(ALLOWED_PAGE_SIZES, [10, 20, 50, 100]);
    assert.equal(MIN_PAGE_SIZE, 1);
    assert.equal(MAX_PAGE_SIZE, 100);
  });

  it('freezes DEFAULT_MANAGE_VIDEOS_STATE', () => {
    assert.equal(Object.isFrozen(DEFAULT_MANAGE_VIDEOS_STATE), true);
    assert.deepEqual(DEFAULT_MANAGE_VIDEOS_STATE, {
      query: '',
      visibility: 'all',
      slotAssignment: 'all',
      moderationStatus: 'all',
      sortBy: 'submittedAt',
      sortDir: 'desc',
      page: 1,
      pageSize: 20,
    });
  });
});

describe('isSlottedVideo', () => {
  it('returns true for positive slotOrder', () => {
    assert.equal(isSlottedVideo({ slotOrder: 1 }), true);
  });

  it('returns true for zero slotOrder', () => {
    assert.equal(isSlottedVideo({ slotOrder: 0 }), true);
  });

  it('returns false for null slotOrder', () => {
    assert.equal(isSlottedVideo({ slotOrder: null }), false);
  });

  it('returns false for undefined slotOrder', () => {
    assert.equal(isSlottedVideo({ slotOrder: undefined }), false);
  });

  it('returns false for NaN slotOrder', () => {
    assert.equal(isSlottedVideo({ slotOrder: Number.NaN }), false);
  });

  it('returns false for Infinity slotOrder', () => {
    assert.equal(isSlottedVideo({ slotOrder: Number.POSITIVE_INFINITY }), false);
  });
});

describe('normalizeManageVideosState', () => {
  it('returns default copy when called without args', () => {
    const res = normalizeManageVideosState();
    assert.deepEqual(res, DEFAULT_MANAGE_VIDEOS_STATE);
    assert.notEqual(res, DEFAULT_MANAGE_VIDEOS_STATE);
  });

  it('trims query whitespace', () => {
    const res = normalizeManageVideosState({ query: '  スキー  ' });
    assert.equal(res.query, 'スキー');
  });

  it('falls back to empty string for non-string query', () => {
    const res = normalizeManageVideosState({ query: 123 });
    assert.equal(res.query, '');
  });

  it('accepts uppercase visibility and normalizes to lowercase', () => {
    const res = normalizeManageVideosState({ visibility: 'UNLISTED' });
    assert.equal(res.visibility, 'unlisted');
  });

  it('falls back to all for unknown visibility', () => {
    const res = normalizeManageVideosState({ visibility: 'deleted' });
    assert.equal(res.visibility, 'all');
  });

  it('accepts case-insensitive slotAssignment', () => {
    const res = normalizeManageVideosState({ slotAssignment: 'UnSlOtTeD' });
    assert.equal(res.slotAssignment, 'unslotted');
  });

  it('falls back to all for invalid slotAssignment', () => {
    const res = normalizeManageVideosState({ slotAssignment: 'assigned' });
    assert.equal(res.slotAssignment, 'all');
  });

  it('accepts case-insensitive moderationStatus', () => {
    const res = normalizeManageVideosState({ moderationStatus: 'FLAGGED' });
    assert.equal(res.moderationStatus, 'flagged');
  });

  it('falls back to all for invalid moderationStatus', () => {
    const res = normalizeManageVideosState({ moderationStatus: 'rejected' });
    assert.equal(res.moderationStatus, 'all');
  });

  it('normalizes lowercased sortBy back to camelCase', () => {
    assert.equal(
      normalizeManageVideosState({ sortBy: 'slotorder' }).sortBy,
      'slotOrder',
    );
    assert.equal(
      normalizeManageVideosState({ sortBy: 'updatedat' }).sortBy,
      'updatedAt',
    );
    assert.equal(
      normalizeManageVideosState({ sortBy: 'submittedat' }).sortBy,
      'submittedAt',
    );
  });

  it('falls back to submittedAt for unknown sortBy', () => {
    assert.equal(
      normalizeManageVideosState({ sortBy: 'views' }).sortBy,
      'submittedAt',
    );
  });

  it('normalizes sortDir case-insensitively and falls back to desc', () => {
    assert.equal(normalizeManageVideosState({ sortDir: 'ASC' }).sortDir, 'asc');
    assert.equal(normalizeManageVideosState({ sortDir: 'up' }).sortDir, 'desc');
  });

  it('clamps page < 1 to 1 and falls back on non-integers', () => {
    assert.equal(normalizeManageVideosState({ page: 0 }).page, 1);
    assert.equal(normalizeManageVideosState({ page: -5 }).page, 1);
    assert.equal(normalizeManageVideosState({ page: 3.9 }).page, 3);
    assert.equal(normalizeManageVideosState({ page: Number.NaN }).page, 1);
  });

  it('clamps pageSize above MAX_PAGE_SIZE and falls back on <= 0 or NaN', () => {
    assert.equal(normalizeManageVideosState({ pageSize: 500 }).pageSize, 100);
    assert.equal(normalizeManageVideosState({ pageSize: 0 }).pageSize, 20);
    assert.equal(normalizeManageVideosState({ pageSize: -10 }).pageSize, 20);
    assert.equal(normalizeManageVideosState({ pageSize: Number.NaN }).pageSize, 20);
    assert.equal(normalizeManageVideosState({ pageSize: 1 }).pageSize, 1);
  });
});

describe('parseManageVideosQuery', () => {
  it('returns defaults for undefined, null, empty, and lone ?', () => {
    assert.deepEqual(parseManageVideosQuery(undefined), DEFAULT_MANAGE_VIDEOS_STATE);
    assert.deepEqual(parseManageVideosQuery(null), DEFAULT_MANAGE_VIDEOS_STATE);
    assert.deepEqual(parseManageVideosQuery(''), DEFAULT_MANAGE_VIDEOS_STATE);
    assert.deepEqual(parseManageVideosQuery('   '), DEFAULT_MANAGE_VIDEOS_STATE);
    assert.deepEqual(parseManageVideosQuery('?'), DEFAULT_MANAGE_VIDEOS_STATE);
  });

  it('parses full query string with leading ?', () => {
    const state = parseManageVideosQuery(
      '?q=alpha&visibility=unlisted&slot=slotted&moderation=pending&sort=slotOrder&dir=asc&page=3&pageSize=50',
    );
    assert.deepEqual(state, {
      query: 'alpha',
      visibility: 'unlisted',
      slotAssignment: 'slotted',
      moderationStatus: 'pending',
      sortBy: 'slotOrder',
      sortDir: 'asc',
      page: 3,
      pageSize: 50,
    });
  });

  it('parses query string without leading ?', () => {
    const state = parseManageVideosQuery('visibility=private&page=2');
    assert.equal(state.visibility, 'private');
    assert.equal(state.page, 2);
    assert.equal(state.sortBy, 'submittedAt');
  });

  it('accepts URLSearchParams instance directly', () => {
    const params = new URLSearchParams({
      q: '田中',
      moderation: 'flagged',
      sort: 'updatedAt',
      dir: 'asc',
      page: '4',
      pageSize: '10',
    });
    const state = parseManageVideosQuery(params);
    assert.equal(state.query, '田中');
    assert.equal(state.moderationStatus, 'flagged');
    assert.equal(state.sortBy, 'updatedAt');
    assert.equal(state.sortDir, 'asc');
    assert.equal(state.page, 4);
    assert.equal(state.pageSize, 10);
  });

  it('decodes percent-encoded Japanese query cleanly', () => {
    const encoded = encodeURIComponent('スキー滑走ダイジェスト');
    const state = parseManageVideosQuery(`?q=${encoded}`);
    assert.equal(state.query, 'スキー滑走ダイジェスト');
  });

  it('falls back gracefully on invalid enum params', () => {
    const state = parseManageVideosQuery(
      '?visibility=bogus&slot=maybe&moderation=unknown&sort=random&dir=sideways',
    );
    assert.equal(state.visibility, 'all');
    assert.equal(state.slotAssignment, 'all');
    assert.equal(state.moderationStatus, 'all');
    assert.equal(state.sortBy, 'submittedAt');
    assert.equal(state.sortDir, 'desc');
  });

  it('clamps invalid page strings', () => {
    assert.equal(parseManageVideosQuery('?page=0').page, 1);
    assert.equal(parseManageVideosQuery('?page=-99').page, 1);
    assert.equal(parseManageVideosQuery('?page=abc').page, 1);
    assert.equal(parseManageVideosQuery('?page=2.5').page, 1);
    assert.equal(parseManageVideosQuery('?page=1e2').page, 1);
  });

  it('clamps invalid pageSize strings', () => {
    assert.equal(parseManageVideosQuery('?pageSize=0').pageSize, 20);
    assert.equal(parseManageVideosQuery('?pageSize=-5').pageSize, 20);
    assert.equal(parseManageVideosQuery('?pageSize=abc').pageSize, 20);
    assert.equal(parseManageVideosQuery('?pageSize=999').pageSize, 100);
    assert.equal(parseManageVideosQuery('?pageSize=12.5').pageSize, 20);
  });

  it('ignores unknown query keys', () => {
    const state = parseManageVideosQuery('?foo=bar&baz=1&visibility=removed');
    assert.equal(state.visibility, 'removed');
    assert.equal(state.query, '');
  });

  it('trims encoded whitespace in q', () => {
    const state = parseManageVideosQuery('?q=%20%20hello%20world%20%20');
    assert.equal(state.query, 'hello world');
  });

  it('handles lowercased camelCase sort parameter', () => {
    assert.equal(parseManageVideosQuery('?sort=slotorder').sortBy, 'slotOrder');
    assert.equal(parseManageVideosQuery('?sort=updatedat').sortBy, 'updatedAt');
  });
});

describe('serializeManageVideosQuery and round-trips', () => {
  it('returns empty string for default state', () => {
    assert.equal(serializeManageVideosQuery(DEFAULT_MANAGE_VIDEOS_STATE), '');
    assert.equal(serializeManageVideosQuery(), '');
    assert.equal(serializeManageVideosQuery({}), '');
  });

  it('omits each field that matches default', () => {
    const qs = serializeManageVideosQuery({
      query: '',
      visibility: 'public',
      slotAssignment: 'all',
      moderationStatus: 'all',
      sortBy: 'submittedAt',
      sortDir: 'desc',
      page: 1,
      pageSize: 20,
    });
    assert.equal(qs, 'visibility=public');
  });

  it('serializes non-default fields in canonical key order', () => {
    const qs = serializeManageVideosQuery({
      pageSize: 50,
      page: 2,
      sortDir: 'asc',
      sortBy: 'title',
      moderationStatus: 'approved',
      slotAssignment: 'unslotted',
      visibility: 'removed',
      query: 'clip',
    });
    assert.equal(
      qs,
      'q=clip&visibility=removed&slot=unslotted&moderation=approved&sort=title&dir=asc&page=2&pageSize=50',
    );
  });

  it('omits whitespace-only query string', () => {
    assert.equal(serializeManageVideosQuery({ query: '   ' }), '');
  });

  it('normalizes invalid values during serialization', () => {
    const qs = serializeManageVideosQuery({
      page: -3,
      pageSize: 250,
      visibility: 'invalid',
    });
    assert.equal(qs, 'pageSize=100');
  });

  it('round-trips complex state including Japanese query', () => {
    const original = {
      query: '雪山 ドローン',
      visibility: 'private',
      slotAssignment: 'unslotted',
      moderationStatus: 'flagged',
      sortBy: 'updatedAt',
      sortDir: 'asc',
      page: 5,
      pageSize: 10,
    };
    const qs = serializeManageVideosQuery(original);
    const parsed = parseManageVideosQuery(`?${qs}`);
    assert.deepEqual(parsed, original);
  });

  it('round-trips default state to empty string and back', () => {
    const qs = serializeManageVideosQuery(DEFAULT_MANAGE_VIDEOS_STATE);
    assert.equal(qs, '');
    assert.deepEqual(parseManageVideosQuery(qs), DEFAULT_MANAGE_VIDEOS_STATE);
  });

  it('round-trips every visibility value', () => {
    for (const visibility of VIDEO_VISIBILITY_VALUES) {
      const qs = serializeManageVideosQuery({ visibility });
      assert.equal(parseManageVideosQuery(qs).visibility, visibility);
    }
  });

  it('round-trips every moderation value', () => {
    for (const moderationStatus of MODERATION_STATUS_VALUES) {
      const qs = serializeManageVideosQuery({ moderationStatus });
      assert.equal(parseManageVideosQuery(qs).moderationStatus, moderationStatus);
    }
  });

  it('round-trips every sortBy and sortDir combination', () => {
    for (const sortBy of VIDEO_SORT_BY_VALUES) {
      for (const sortDir of SORT_DIR_VALUES) {
        const qs = serializeManageVideosQuery({ sortBy, sortDir });
        const parsed = parseManageVideosQuery(qs);
        assert.equal(parsed.sortBy, sortBy);
        assert.equal(parsed.sortDir, sortDir);
      }
    }
  });
});

describe('patchManageVideosState & resetManageVideosFilters', () => {
  it('resets page to 1 when query changes', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 4 };
    const next = patchManageVideosState(cur, { query: 'alpha' });
    assert.equal(next.page, 1);
    assert.equal(next.query, 'alpha');
  });

  it('resets page to 1 when visibility changes', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 3 };
    const next = patchManageVideosState(cur, { visibility: 'public' });
    assert.equal(next.page, 1);
  });

  it('resets page to 1 when slotAssignment changes', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 2 };
    const next = patchManageVideosState(cur, { slotAssignment: 'slotted' });
    assert.equal(next.page, 1);
  });

  it('resets page to 1 when moderationStatus changes', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 5 };
    const next = patchManageVideosState(cur, { moderationStatus: 'pending' });
    assert.equal(next.page, 1);
  });

  it('resets page to 1 when sortBy, sortDir, or pageSize changes', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 5 };
    assert.equal(patchManageVideosState(cur, { sortBy: 'title' }).page, 1);
    assert.equal(patchManageVideosState(cur, { sortDir: 'asc' }).page, 1);
    assert.equal(patchManageVideosState(cur, { pageSize: 50 }).page, 1);
  });

  it('preserves explicit page when both filter and page are patched', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 1 };
    const next = patchManageVideosState(cur, { visibility: 'public', page: 3 });
    assert.equal(next.page, 3);
    assert.equal(next.visibility, 'public');
  });

  it('preserves page when patch is a no-op', () => {
    const cur = { ...DEFAULT_MANAGE_VIDEOS_STATE, page: 4, visibility: 'public' };
    const next = patchManageVideosState(cur, { visibility: 'public' });
    assert.equal(next.page, 4);
  });

  it('resets only filter fields and page while preserving sort & pageSize', () => {
    const cur = {
      query: 'abc',
      visibility: 'unlisted',
      slotAssignment: 'slotted',
      moderationStatus: 'flagged',
      sortBy: 'slotOrder',
      sortDir: 'asc',
      page: 6,
      pageSize: 50,
    };
    const next = resetManageVideosFilters(cur);
    assert.deepEqual(next, {
      query: '',
      visibility: 'all',
      slotAssignment: 'all',
      moderationStatus: 'all',
      sortBy: 'slotOrder',
      sortDir: 'asc',
      page: 1,
      pageSize: 50,
    });
  });

  it('returns defaults when resetManageVideosFilters called without args', () => {
    assert.deepEqual(resetManageVideosFilters(), DEFAULT_MANAGE_VIDEOS_STATE);
  });
});

describe('countManageVideosFacets', () => {
  it('returns all zeros for empty array', () => {
    assert.deepEqual(countManageVideosFacets([]), {
      visibility: { all: 0, public: 0, unlisted: 0, private: 0, removed: 0 },
      moderationStatus: { all: 0, pending: 0, approved: 0, flagged: 0 },
      slotAssignment: { all: 0, slotted: 0, unslotted: 0 },
    });
  });

  it('counts every visibility bucket accurately', () => {
    const facets = countManageVideosFacets(SAMPLE_VIDEOS);
    assert.deepEqual(facets.visibility, {
      all: 7,
      public: 3,
      unlisted: 2,
      private: 1,
      removed: 1,
    });
  });

  it('counts every moderation bucket accurately', () => {
    const facets = countManageVideosFacets(SAMPLE_VIDEOS);
    assert.deepEqual(facets.moderationStatus, {
      all: 7,
      pending: 2,
      approved: 3,
      flagged: 2,
    });
  });

  it('counts slotted and unslotted videos accurately', () => {
    const facets = countManageVideosFacets(SAMPLE_VIDEOS);
    assert.deepEqual(facets.slotAssignment, {
      all: 7,
      slotted: 4,
      unslotted: 3,
    });
  });
});

describe('buildManageVideosFilterChips', () => {
  it('returns empty array for default state', () => {
    assert.deepEqual(buildManageVideosFilterChips(), []);
    assert.deepEqual(buildManageVideosFilterChips(DEFAULT_MANAGE_VIDEOS_STATE), []);
  });

  it('creates chip for query filter with removePatch', () => {
    const chips = buildManageVideosFilterChips({ query: 'スキー' });
    assert.equal(chips.length, 1);
    assert.equal(chips[0].key, 'query');
    assert.equal(chips[0].value, 'スキー');
    assert.equal(chips[0].label, '検索: スキー');
    assert.deepEqual(chips[0].removePatch, { query: '', page: 1 });
  });

  it('creates chip for each active facet in deterministic order', () => {
    const chips = buildManageVideosFilterChips({
      query: 'abc',
      visibility: 'unlisted',
      slotAssignment: 'slotted',
      moderationStatus: 'flagged',
    });
    assert.deepEqual(
      chips.map((c) => c.key),
      ['query', 'visibility', 'slotAssignment', 'moderationStatus'],
    );
  });

  it('produces localized Japanese labels for visibility buckets', () => {
    assert.equal(
      buildManageVideosFilterChips({ visibility: 'public' })[0].label,
      '公開設定: 公開',
    );
    assert.equal(
      buildManageVideosFilterChips({ visibility: 'unlisted' })[0].label,
      '公開設定: 限定公開',
    );
    assert.equal(
      buildManageVideosFilterChips({ visibility: 'private' })[0].label,
      '公開設定: 非公開',
    );
    assert.equal(
      buildManageVideosFilterChips({ visibility: 'removed' })[0].label,
      '公開設定: 削除済み',
    );
  });

  it('produces localized Japanese labels for slot and moderation buckets', () => {
    assert.equal(
      buildManageVideosFilterChips({ slotAssignment: 'slotted' })[0].label,
      '枠割り当て: 枠あり',
    );
    assert.equal(
      buildManageVideosFilterChips({ slotAssignment: 'unslotted' })[0].label,
      '枠割り当て: 枠なし',
    );
    assert.equal(
      buildManageVideosFilterChips({ moderationStatus: 'pending' })[0].label,
      'モデレーション: 確認待ち',
    );
    assert.equal(
      buildManageVideosFilterChips({ moderationStatus: 'approved' })[0].label,
      'モデレーション: 承認済み',
    );
    assert.equal(
      buildManageVideosFilterChips({ moderationStatus: 'flagged' })[0].label,
      'モデレーション: 要確認',
    );
  });

  it('applying a chip removePatch removes that chip from state', () => {
    const state = {
      ...DEFAULT_MANAGE_VIDEOS_STATE,
      visibility: 'private',
      moderationStatus: 'flagged',
      page: 3,
    };
    const [firstChip] = buildManageVideosFilterChips(state);
    const updated = patchManageVideosState(state, firstChip.removePatch);
    assert.equal(updated.visibility, 'all');
    assert.equal(updated.moderationStatus, 'flagged');
    assert.equal(updated.page, 1);
  });
});

describe('matchesManageVideosFilter', () => {
  it('matches everything with default state', () => {
    for (const video of SAMPLE_VIDEOS) {
      assert.equal(
        matchesManageVideosFilter(video, DEFAULT_MANAGE_VIDEOS_STATE),
        true,
      );
    }
  });

  it('filters by visibility', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, visibility: 'public' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-01', 'v-05', 'v-07'],
    );
  });

  it('filters by moderationStatus', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, moderationStatus: 'flagged' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-03', 'v-04'],
    );
  });

  it('filters by slotAssignment = slotted', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, slotAssignment: 'slotted' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-01', 'v-02', 'v-05', 'v-06'],
    );
  });

  it('filters by slotAssignment = unslotted', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, slotAssignment: 'unslotted' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-03', 'v-04', 'v-07'],
    );
  });

  it('searches title case-insensitively', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, query: 'alpha opening' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-02'],
    );
  });

  it('searches author in Japanese', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, query: '田中太郎' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-01', 'v-05'],
    );
  });

  it('searches YouTube ID case-insensitively', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, query: 'drone_99xyz' };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-03'],
    );
  });

  it('combines multiple facets with AND semantics', () => {
    const state = {
      ...DEFAULT_MANAGE_VIDEOS_STATE,
      query: '田中',
      visibility: 'public',
      slotAssignment: 'slotted',
      moderationStatus: 'pending',
    };
    const matched = SAMPLE_VIDEOS.filter((v) =>
      matchesManageVideosFilter(v, state),
    );
    assert.deepEqual(
      matched.map((v) => v.id),
      ['v-05'],
    );
  });

  it('returns false when query matches no fields', () => {
    const state = { ...DEFAULT_MANAGE_VIDEOS_STATE, query: 'nonexistent-xyz' };
    assert.equal(matchesManageVideosFilter(SAMPLE_VIDEOS[0], state), false);
  });
});

describe('compareManageVideos', () => {
  it('sorts by submittedAt desc', () => {
    const sorted = SAMPLE_VIDEOS.slice().sort((a, b) =>
      compareManageVideos(a, b, 'submittedAt', 'desc'),
    );
    assert.equal(sorted[0].id, 'v-07');
    assert.equal(sorted[sorted.length - 1].id, 'v-04');
  });

  it('sorts by submittedAt asc', () => {
    const sorted = SAMPLE_VIDEOS.slice().sort((a, b) =>
      compareManageVideos(a, b, 'submittedAt', 'asc'),
    );
    assert.equal(sorted[0].id, 'v-04');
    assert.equal(sorted[sorted.length - 1].id, 'v-07');
  });

  it('sorts by updatedAt desc', () => {
    const sorted = SAMPLE_VIDEOS.slice().sort((a, b) =>
      compareManageVideos(a, b, 'updatedAt', 'desc'),
    );
    assert.equal(sorted[0].id, 'v-07');
    assert.equal(sorted[1].id, 'v-03');
  });

  it('sorts invalid timestamps last regardless of sortDir', () => {
    const a = makeVideo({ id: 'a', submittedAt: 'not-a-date' });
    const b = makeVideo({ id: 'b', submittedAt: '2026-12-01T00:00:00Z' });
    assert.equal(compareManageVideos(a, b, 'submittedAt', 'asc') > 0, true);
    assert.equal(compareManageVideos(a, b, 'submittedAt', 'desc') > 0, true);
  });

  it('sorts slotOrder asc with unslotted last', () => {
    const sorted = SAMPLE_VIDEOS.slice().sort((a, b) =>
      compareManageVideos(a, b, 'slotOrder', 'asc'),
    );
    assert.deepEqual(
      sorted.map((v) => v.id),
      ['v-02', 'v-01', 'v-06', 'v-05', 'v-03', 'v-04', 'v-07'],
    );
  });

  it('sorts slotOrder desc with unslotted STILL last', () => {
    const sorted = SAMPLE_VIDEOS.slice().sort((a, b) =>
      compareManageVideos(a, b, 'slotOrder', 'desc'),
    );
    assert.deepEqual(
      sorted.map((v) => v.id),
      ['v-05', 'v-06', 'v-01', 'v-02', 'v-03', 'v-04', 'v-07'],
    );
  });

  it('sorts title case-insensitively and numerically', () => {
    const items = [
      makeVideo({ id: '1', title: 'Video 10' }),
      makeVideo({ id: '2', title: 'video 2' }),
      makeVideo({ id: '3', title: 'Video 1' }),
    ];
    const sorted = items.sort((a, b) => compareManageVideos(a, b, 'title', 'asc'));
    assert.deepEqual(
      sorted.map((v) => v.id),
      ['3', '2', '1'],
    );
  });

  it('breaks ties deterministically by id ascending', () => {
    const a = makeVideo({ id: 'b', submittedAt: '2026-12-01T00:00:00Z' });
    const b = makeVideo({ id: 'a', submittedAt: '2026-12-01T00:00:00Z' });
    assert.equal(compareManageVideos(a, b, 'submittedAt', 'desc') > 0, true);
    assert.equal(compareManageVideos(a, b, 'submittedAt', 'asc') > 0, true);
  });

  it('breaks slotOrder ties among unslotted items by id ascending', () => {
    const a = makeVideo({ id: 'z', slotOrder: null });
    const b = makeVideo({ id: 'a', slotOrder: undefined });
    assert.equal(compareManageVideos(a, b, 'slotOrder', 'asc') > 0, true);
    assert.equal(compareManageVideos(a, b, 'slotOrder', 'desc') > 0, true);
  });
});

describe('projectManageVideos', () => {
  it('returns empty projection safely for empty input', () => {
    const proj = projectManageVideos([]);
    assert.deepEqual(proj.items, []);
    assert.equal(proj.filteredCount, 0);
    assert.equal(proj.totalCount, 0);
    assert.equal(proj.page, 1);
    assert.equal(proj.totalPages, 1);
    assert.equal(proj.hasPrevPage, false);
    assert.equal(proj.hasNextPage, false);
    assert.equal(proj.startIndex, 0);
    assert.equal(proj.endIndex, 0);
    assert.equal(proj.activeFilterCount, 0);
  });

  it('does not mutate the input array', () => {
    const input = SAMPLE_VIDEOS.slice();
    const originalIds = input.map((v) => v.id);
    projectManageVideos(input, { sortBy: 'title', sortDir: 'asc' });
    assert.deepEqual(
      input.map((v) => v.id),
      originalIds,
    );
  });

  it('paginates page 1 accurately', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, { page: 1, pageSize: 3 });
    assert.equal(proj.items.length, 3);
    assert.equal(proj.filteredCount, 7);
    assert.equal(proj.totalCount, 7);
    assert.equal(proj.page, 1);
    assert.equal(proj.totalPages, 3);
    assert.equal(proj.hasPrevPage, false);
    assert.equal(proj.hasNextPage, true);
    assert.equal(proj.startIndex, 1);
    assert.equal(proj.endIndex, 3);
  });

  it('paginates middle page accurately', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, { page: 2, pageSize: 3 });
    assert.equal(proj.items.length, 3);
    assert.equal(proj.page, 2);
    assert.equal(proj.hasPrevPage, true);
    assert.equal(proj.hasNextPage, true);
    assert.equal(proj.startIndex, 4);
    assert.equal(proj.endIndex, 6);
  });

  it('paginates last partial page accurately', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, { page: 3, pageSize: 3 });
    assert.equal(proj.items.length, 1);
    assert.equal(proj.page, 3);
    assert.equal(proj.hasPrevPage, true);
    assert.equal(proj.hasNextPage, false);
    assert.equal(proj.startIndex, 7);
    assert.equal(proj.endIndex, 7);
  });

  it('clamps out-of-range page to last available page', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, { page: 99, pageSize: 3 });
    assert.equal(proj.page, 3);
    assert.equal(proj.items.length, 1);
    assert.equal(proj.startIndex, 7);
    assert.equal(proj.endIndex, 7);
  });

  it('computes facets over total records even when filtered', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, {
      visibility: 'public',
      moderationStatus: 'pending',
    });
    assert.equal(proj.filteredCount, 1);
    assert.equal(proj.totalCount, 7);
    assert.equal(proj.facets.visibility.all, 7);
    assert.equal(proj.facets.visibility.public, 3);
    assert.equal(proj.facets.moderationStatus.pending, 2);
    assert.equal(proj.facets.slotAssignment.slotted, 4);
  });

  it('includes active chips and activeFilterCount', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, {
      query: '田中',
      visibility: 'public',
    });
    assert.equal(proj.activeFilterCount, 2);
    assert.deepEqual(
      proj.chips.map((c) => c.key),
      ['query', 'visibility'],
    );
  });

  it('returns zero items and startIndex/endIndex 0 when filter matches none', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, {
      visibility: 'removed',
      slotAssignment: 'slotted',
    });
    assert.deepEqual(proj.items, []);
    assert.equal(proj.filteredCount, 0);
    assert.equal(proj.totalCount, 7);
    assert.equal(proj.page, 1);
    assert.equal(proj.totalPages, 1);
    assert.equal(proj.startIndex, 0);
    assert.equal(proj.endIndex, 0);
    assert.equal(proj.hasPrevPage, false);
    assert.equal(proj.hasNextPage, false);
  });

  it('preserves generic record extra properties on returned items', () => {
    const extended = SAMPLE_VIDEOS.map((v) => ({ ...v, customTag: `tag-${v.id}` }));
    const proj = projectManageVideos(extended, { query: 'YT_SKI_001' });
    assert.equal(proj.items[0].customTag, 'tag-v-01');
  });

  it('normalizes invalid state passed directly to projectManageVideos', () => {
    const proj = projectManageVideos(SAMPLE_VIDEOS, {
      page: -10,
      pageSize: 500,
      visibility: 'INVALID',
    });
    assert.equal(proj.page, 1);
    assert.equal(proj.pageSize, 100);
    assert.equal(proj.filteredCount, 7);
  });
});
