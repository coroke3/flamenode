import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ZERO_1102_LIMITS,
  VIDEO_SUBMIT_ERROR_CODES,
  utf8ByteLength,
  isPrototypePollutionKey,
  hasDisallowedControlChars,
  normalizeSingleLine,
  normalizeMultiline,
  parseYouTubeVideoReference,
  normalizeExternalUrl,
  validateVideoSubmitPayload,
  validateVideoUpdatePayload,
} from '../src/video/video-submit-payload-depth-guard.ts';

const VALID_YT_ID = 'dQw4w9WgXcQ';

function makeValidSubmit(overrides = {}) {
  return {
    title: '  Winter  Session   2027  ',
    description: 'Line 1  \r\n\r\n\r\n\r\nLine 2\tinfo',
    youtubeUrl: `https://www.youtube.com/watch?v=${VALID_YT_ID}&t=42s`,
    eventId: 'evt-2027_01',
    ...overrides,
  };
}

function errorCodes(result) {
  return result.errors.map((e) => e.code);
}

function errorsForField(result, field) {
  return result.errors.filter((e) => e.field === field);
}

// --- 1. YouTube URL variants & ID extraction (20 tests) ---

test('yt: parses raw 11-char video ID', () => {
  const r = parseYouTubeVideoReference(VALID_YT_ID);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
  assert.equal(r.value.sourceFormat, 'raw-id');
  assert.equal(r.value.canonicalUrl, `https://www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.value.shortUrl, `https://youtu.be/${VALID_YT_ID}`);
  assert.equal(r.value.embedUrl, `https://www.youtube-nocookie.com/embed/${VALID_YT_ID}`);
});

test('yt: trims whitespace around raw video ID', () => {
  const r = parseYouTubeVideoReference(`  ${VALID_YT_ID}  `);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses ID with hyphens and underscores', () => {
  const id = 'Ab1_Cd2-Ef3';
  const r = parseYouTubeVideoReference(id);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, id);
});

test('yt: parses standard www.youtube.com/watch?v=', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'watch');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses watch URL with extra query params and fragment', () => {
  const r = parseYouTubeVideoReference(
    `https://youtube.com/watch?list=PL123&v=${VALID_YT_ID}&t=120s#section`,
  );
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
  assert.equal(r.value.canonicalUrl, `https://www.youtube.com/watch?v=${VALID_YT_ID}`);
});

test('yt: parses m.youtube.com watch URL', () => {
  const r = parseYouTubeVideoReference(`https://m.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses music.youtube.com watch URL', () => {
  const r = parseYouTubeVideoReference(`https://music.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses http:// watch URL and upgrades canonical URL to https', () => {
  const r = parseYouTubeVideoReference(`http://www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.canonicalUrl, `https://www.youtube.com/watch?v=${VALID_YT_ID}`);
});

test('yt: parses youtu.be short URL', () => {
  const r = parseYouTubeVideoReference(`https://youtu.be/${VALID_YT_ID}?si=abc123`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'short-url');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses youtube shorts URL', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube.com/shorts/${VALID_YT_ID}?feature=share`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'shorts');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses youtube embed URL', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube.com/embed/${VALID_YT_ID}?rel=0`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'embed');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses youtube-nocookie.com embed URL', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube-nocookie.com/embed/${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'embed');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses youtube live URL', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube.com/live/${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'live');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses legacy /v/ URL', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube.com/v/${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.sourceFormat, 'legacy-v');
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses bare host without scheme (youtu.be)', () => {
  const r = parseYouTubeVideoReference(`youtu.be/${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: parses bare host without scheme (www.youtube.com/watch)', () => {
  const r = parseYouTubeVideoReference(`www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, true);
  assert.equal(r.value.videoId, VALID_YT_ID);
});

test('yt: rejects non-string input', () => {
  const r = parseYouTubeVideoReference(12345);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE);
});

test('yt: rejects empty/whitespace string', () => {
  const r = parseYouTubeVideoReference('   ');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM);
});

test('yt: rejects control characters in URL', () => {
  const r = parseYouTubeVideoReference(`https://youtu.be/${VALID_YT_ID}\u0000`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR);
});

test('yt: rejects excessively long input URL', () => {
  const long = `https://www.youtube.com/watch?v=${VALID_YT_ID}&x=${'a'.repeat(ZERO_1102_LIMITS.MAX_YOUTUBE_INPUT_CHARS)}`;
  const r = parseYouTubeVideoReference(long);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.TOO_LONG);
});

// --- 2. Invalid YouTube IDs & URLs (14 tests) ---

test('yt invalid: rejects 10-char ID', () => {
  const r = parseYouTubeVideoReference('dQw4w9WgXc');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_ID);
});

test('yt invalid: rejects 12-char ID', () => {
  const r = parseYouTubeVideoReference('dQw4w9WgXcQ1');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_ID);
});

test('yt invalid: rejects illegal chars in watch v param', () => {
  const r = parseYouTubeVideoReference('https://www.youtube.com/watch?v=abc$ef!1234');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_ID);
});

test('yt invalid: rejects missing v param on watch URL', () => {
  const r = parseYouTubeVideoReference('https://www.youtube.com/watch?list=PL123');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL);
});

test('yt invalid: rejects duplicate v params on watch URL', () => {
  const r = parseYouTubeVideoReference(
    `https://www.youtube.com/watch?v=${VALID_YT_ID}&v=abcdefghijk`,
  );
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL);
});

test('yt invalid: rejects extra path segments on youtu.be', () => {
  const r = parseYouTubeVideoReference(`https://youtu.be/${VALID_YT_ID}/extra`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL);
});

test('yt invalid: rejects extra path segments on shorts', () => {
  const r = parseYouTubeVideoReference(`https://www.youtube.com/shorts/${VALID_YT_ID}/extra`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL);
});

test('yt invalid: rejects unsupported host vimeo.com', () => {
  const r = parseYouTubeVideoReference('https://vimeo.com/123456789');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.UNSUPPORTED_YOUTUBE_HOST);
});

test('yt invalid: rejects lookalike host evil-youtube.com', () => {
  const r = parseYouTubeVideoReference(`https://evil-youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.UNSUPPORTED_YOUTUBE_HOST);
});

test('yt invalid: rejects javascript: scheme', () => {
  const r = parseYouTubeVideoReference('javascript:alert(1)');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME);
});

test('yt invalid: rejects ftp: scheme', () => {
  const r = parseYouTubeVideoReference(`ftp://www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME);
});

test('yt invalid: rejects embedded credentials', () => {
  const r = parseYouTubeVideoReference(`https://user:pass@www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.URL_CREDENTIALS_NOT_ALLOWED);
});

test('yt invalid: rejects malformed URL with scheme', () => {
  const r = parseYouTubeVideoReference('https://[invalid');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL);
});

test('yt invalid: rejects channel URL without video ID', () => {
  const r = parseYouTubeVideoReference('https://www.youtube.com/@somechannel');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL);
});

// --- 3. Helper utilities (10 tests) ---

test('helper: utf8ByteLength counts ASCII and Japanese accurately', () => {
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('あ'), 3);
  assert.equal(utf8ByteLength('日本語'), 9);
  assert.equal(utf8ByteLength('🎿'), 4);
});

test('helper: isPrototypePollutionKey identifies dangerous keys', () => {
  assert.equal(isPrototypePollutionKey('__proto__'), true);
  assert.equal(isPrototypePollutionKey('constructor'), true);
  assert.equal(isPrototypePollutionKey('prototype'), true);
  assert.equal(isPrototypePollutionKey('__defineGetter__'), true);
  assert.equal(isPrototypePollutionKey('__lookupSetter__'), true);
  assert.equal(isPrototypePollutionKey('title'), false);
});

test('helper: hasDisallowedControlChars enforces single-line vs multiline rules', () => {
  assert.equal(hasDisallowedControlChars('hello\nworld', false), true);
  assert.equal(hasDisallowedControlChars('hello\nworld', true), false);
  assert.equal(hasDisallowedControlChars('hello\tworld', true), false);
  assert.equal(hasDisallowedControlChars('hello\u0000world', true), true);
  assert.equal(hasDisallowedControlChars('hello\u007fworld', true), true);
  assert.equal(hasDisallowedControlChars('hello\u0085world', true), true);
});

test('helper: normalizeSingleLine collapses whitespace', () => {
  assert.equal(normalizeSingleLine('  foo\t\nbar   baz  '), 'foo bar baz');
});

test('helper: normalizeMultiline unifies line endings and caps blank lines', () => {
  assert.equal(normalizeMultiline('a  \r\n\r\n\r\nb\r\nc'), 'a\n\nb\nc');
});

test('helper: normalizeExternalUrl accepts valid https URL', () => {
  const r = normalizeExternalUrl('  https://example.com/profile?a=1  ');
  assert.equal(r.ok, true);
  assert.equal(r.url, 'https://example.com/profile?a=1');
});

test('helper: normalizeExternalUrl rejects javascript: URL', () => {
  const r = normalizeExternalUrl('javascript:void(0)');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME);
});

test('helper: normalizeExternalUrl rejects URL with credentials', () => {
  const r = normalizeExternalUrl('https://admin:secret@example.com/');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.URL_CREDENTIALS_NOT_ALLOWED);
});

test('helper: normalizeExternalUrl rejects URL exceeding length cap', () => {
  const r = normalizeExternalUrl(`https://example.com/${'a'.repeat(ZERO_1102_LIMITS.MAX_CREDIT_URL_CHARS)}`);
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.TOO_LONG);
});

test('helper: normalizeExternalUrl rejects control characters', () => {
  const r = normalizeExternalUrl('https://example.com/\u0007');
  assert.equal(r.ok, false);
  assert.equal(r.code, VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR);
});

// --- 4. Valid submit payloads (9 tests) ---

test('submit: accepts minimal valid payload and normalizes fields', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit());
  assert.equal(r.ok, true);
  assert.equal(r.errors.length, 0);
  assert.equal(r.data.title, 'Winter Session 2027');
  assert.equal(r.data.description, 'Line 1\n\nLine 2\tinfo');
  assert.equal(r.data.youtubeVideoId, VALID_YT_ID);
  assert.equal(r.data.youtubeUrl, `https://www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.data.youtubeShortUrl, `https://youtu.be/${VALID_YT_ID}`);
  assert.equal(r.data.youtubeEmbedUrl, `https://www.youtube-nocookie.com/embed/${VALID_YT_ID}`);
  assert.equal(r.data.eventId, 'evt-2027_01');
  assert.deepEqual(r.data.tags, []);
  assert.deepEqual(r.data.credits, []);
  assert.equal('slotId' in r.data, false);
  assert.ok(r.metrics.payloadBytes > 0);
  assert.ok(r.metrics.maxDepthObserved >= 1);
  assert.ok(r.metrics.nodeCount >= 1);
});

test('submit: accepts full payload with slotId, tags, credits', () => {
  const r = validateVideoSubmitPayload(
    makeValidSubmit({
      slotId: 'slot:main-1',
      tags: ['  #Ski  ', 'Japan', 'SKI', '#Powder'],
      credits: [
        {
          name: '  Taro   Yamada ',
          role: '  Director  ',
          handle: 'taro_y',
          url: 'https://example.com/taro',
        },
      ],
    }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.data.slotId, 'slot:main-1');
  assert.deepEqual(r.data.tags, ['ski', 'japan', 'powder']);
  assert.deepEqual(r.data.credits, [
    {
      name: 'Taro Yamada',
      role: 'Director',
      handle: '@taro_y',
      url: 'https://example.com/taro',
    },
  ]);
});

test('submit: accepts youtubeId alias', () => {
  const payload = makeValidSubmit();
  delete payload.youtubeUrl;
  payload.youtubeId = VALID_YT_ID;
  const r = validateVideoSubmitPayload(payload);
  assert.equal(r.ok, true);
  assert.equal(r.data.youtubeVideoId, VALID_YT_ID);
});

test('submit: accepts youtubeVideoId alias', () => {
  const payload = makeValidSubmit();
  delete payload.youtubeUrl;
  payload.youtubeVideoId = `https://youtu.be/${VALID_YT_ID}`;
  const r = validateVideoSubmitPayload(payload);
  assert.equal(r.ok, true);
  assert.equal(r.data.youtubeVideoId, VALID_YT_ID);
});

test('submit: accepts collaborators alias for credits', () => {
  const r = validateVideoSubmitPayload(
    makeValidSubmit({
      collaborators: [{ name: 'Hanako' }],
    }),
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.credits, [{ name: 'Hanako' }]);
});

test('submit: accepts valid raw JSON string input', () => {
  const json = JSON.stringify(makeValidSubmit());
  const r = validateVideoSubmitPayload(json);
  assert.equal(r.ok, true);
  assert.equal(r.data.youtubeVideoId, VALID_YT_ID);
});

test('submit: defaults omitted description to empty string', () => {
  const payload = makeValidSubmit();
  delete payload.description;
  const r = validateVideoSubmitPayload(payload);
  assert.equal(r.ok, true);
  assert.equal(r.data.description, '');
});

test('submit: omits slotId when null is passed on submit', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ slotId: null }));
  assert.equal(r.ok, true);
  assert.equal('slotId' in r.data, false);
});

test('submit: supports lowercaseTags=false and dedupeTags=false', () => {
  const r = validateVideoSubmitPayload(
    makeValidSubmit({ tags: ['Ski', 'ski', 'Ski'] }),
    { lowercaseTags: false, dedupeTags: false },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.tags, ['Ski', 'ski', 'Ski']);
});

// --- 5. Update payload mode (SA-088, SA-089) (7 tests) ---

test('update: accepts single-field title update', () => {
  const r = validateVideoUpdatePayload({ title: '  Updated   Title  ' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { title: 'Updated Title' });
});

test('update: accepts clearing slotId with null', () => {
  const r = validateVideoUpdatePayload({ slotId: null });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { slotId: null });
});

test('update: accepts youtubeUrl update and emits canonical URLs', () => {
  const r = validateVideoUpdatePayload({ youtubeUrl: `https://youtu.be/${VALID_YT_ID}` });
  assert.equal(r.ok, true);
  assert.equal(r.data.youtubeVideoId, VALID_YT_ID);
  assert.equal(r.data.youtubeUrl, `https://www.youtube.com/watch?v=${VALID_YT_ID}`);
  assert.equal(r.data.youtubeEmbedUrl, `https://www.youtube-nocookie.com/embed/${VALID_YT_ID}`);
});

test('update: rejects empty object with EMPTY_UPDATE', () => {
  const r = validateVideoUpdatePayload({});
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.EMPTY_UPDATE));
});

test('update: rejects unknown field in strict mode', () => {
  const r = validateVideoUpdatePayload({ unknownProp: 'nope' });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.UNKNOWN_FIELD));
});

test('update: allows unknown field when strictKeys=false if another valid field exists', () => {
  const r = validateVideoUpdatePayload({ title: 'Ok', extra: 1 }, { strictKeys: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, { title: 'Ok' });
});

test('update: rejects invalid tags on partial update', () => {
  const r = validateVideoUpdatePayload({ tags: ['valid', '###'] });
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'tags[1]')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_TAG);
});

// --- 6. UTF-8 byte caps with Japanese & emoji (9 tests) ---

test('utf8: accepts Japanese title within char and byte caps', () => {
  const jpTitle = 'あ'.repeat(120); // 120 chars, 360 bytes (exact cap)
  const r = validateVideoSubmitPayload(makeValidSubmit({ title: jpTitle }));
  assert.equal(r.ok, true);
  assert.equal(r.data.title, jpTitle);
});

test('utf8: rejects Japanese title exceeding 120 chars', () => {
  const jpTitle = 'あ'.repeat(121);
  const r = validateVideoSubmitPayload(makeValidSubmit({ title: jpTitle }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'title')[0].code, VIDEO_SUBMIT_ERROR_CODES.TOO_LONG);
});

test('utf8: rejects emoji title exceeding 360 UTF-8 bytes even under 120 code points', () => {
  const emojiTitle = '🎿'.repeat(91); // 91 code points, 364 bytes > 360
  const r = validateVideoSubmitPayload(makeValidSubmit({ title: emojiTitle }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'title')[0].code, VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED);
});

test('utf8: accepts Japanese description at exact 4000-char / 12000-byte boundary', () => {
  const jpDesc = '雪'.repeat(4000); // 12000 bytes
  const r = validateVideoSubmitPayload(makeValidSubmit({ description: jpDesc }));
  assert.equal(r.ok, true);
  assert.equal(utf8ByteLength(r.data.description), 12000);
});

test('utf8: rejects emoji description exceeding 12000 UTF-8 bytes even under 4000 code points', () => {
  const emojiDesc = '🏔'.repeat(3001); // 3001 code points, 12004 bytes > 12000
  const r = validateVideoSubmitPayload(makeValidSubmit({ description: emojiDesc }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'description')[0].code, VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED);
});

test('utf8: accepts Japanese tag at exact 32-char / 96-byte boundary', () => {
  const jpTag = '冬'.repeat(32); // 96 bytes
  const r = validateVideoSubmitPayload(makeValidSubmit({ tags: [jpTag] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.tags, [jpTag]);
});

test('utf8: rejects emoji tag exceeding 96 UTF-8 bytes under 32 code points', () => {
  const emojiTag = '❄'.repeat(24) + '🎿'; // 25 chars: 24*3 + 4 = 76; try 25 emoji = 100 bytes
  const tag25 = '🎿'.repeat(25);
  const r = validateVideoSubmitPayload(makeValidSubmit({ tags: [tag25] }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'tags[0]')[0].code, VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED);
  assert.ok(utf8ByteLength(emojiTag) <= 96);
});

test('utf8: rejects Japanese credit name exceeding 240 UTF-8 bytes under 80 code points', () => {
  const emojiName = '🎬'.repeat(61); // 61 code points, 244 bytes > 240
  const r = validateVideoSubmitPayload(makeValidSubmit({ credits: [{ name: emojiName }] }));
  assert.equal(r.ok, false);
  assert.equal(
    errorsForField(r, 'credits[0].name')[0].code,
    VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED,
  );
});

test('utf8: rejects whole JSON string payload exceeding maxPayloadBytes with Japanese text', () => {
  const payload = JSON.stringify(makeValidSubmit({ description: 'あ'.repeat(400) })); // > 1200 bytes
  const r = validateVideoSubmitPayload(payload, { maxPayloadBytes: 512 });
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'payload')[0].code, VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_BYTE_CAP_EXCEEDED);
});

// --- 7. Depth, byte, node, key, array & cycle guards (10 tests) ---

test('guard: rejects deeply nested payload exceeding default max depth (6)', () => {
  const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
  const r = validateVideoSubmitPayload(deep, { strictKeys: false });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.MAX_DEPTH_EXCEEDED));
});

test('guard: rejects custom maxDepth violation', () => {
  const payload = makeValidSubmit({ credits: [{ name: 'A' }] }); // depth 3
  const r = validateVideoSubmitPayload(payload, { maxDepth: 2 });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.MAX_DEPTH_EXCEEDED));
});

test('guard: rejects payload exceeding maxNodes budget', () => {
  const payload = makeValidSubmit({ tags: ['a', 'b', 'c', 'd', 'e', 'f'] });
  const r = validateVideoSubmitPayload(payload, { maxNodes: 5 });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.MAX_NODES_EXCEEDED));
});

test('guard: rejects object exceeding maxObjectKeys', () => {
  const wide = {};
  for (let i = 0; i < 10; i += 1) {
    wide[`k${i}`] = i;
  }
  const r = validateVideoSubmitPayload(wide, { maxObjectKeys: 5, strictKeys: false });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.MAX_OBJECT_KEYS_EXCEEDED));
});

test('guard: rejects circular reference safely without throwing', () => {
  const circular = makeValidSubmit();
  circular.self = circular;
  const r = validateVideoSubmitPayload(circular, { strictKeys: false });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.CIRCULAR_REFERENCE));
});

test('guard: rejects tags array exceeding maxTags', () => {
  const tags = Array.from({ length: ZERO_1102_LIMITS.MAX_TAGS + 1 }, (_, i) => `tag${i}`);
  const r = validateVideoSubmitPayload(makeValidSubmit({ tags }));
  assert.equal(r.ok, false);
  assert.ok(errorsForField(r, 'tags').some((e) => e.code === VIDEO_SUBMIT_ERROR_CODES.ARRAY_TOO_LONG));
});

test('guard: rejects credits array exceeding maxCredits', () => {
  const credits = Array.from({ length: ZERO_1102_LIMITS.MAX_CREDITS + 1 }, (_, i) => ({
    name: `Member ${i}`,
  }));
  const r = validateVideoSubmitPayload(makeValidSubmit({ credits }));
  assert.equal(r.ok, false);
  assert.ok(
    errorsForField(r, 'credits').some((e) => e.code === VIDEO_SUBMIT_ERROR_CODES.ARRAY_TOO_LONG),
  );
});

test('guard: rejects invalid JSON string', () => {
  const r = validateVideoSubmitPayload('{bad json');
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_INVALID_JSON);
});

test('guard: rejects non-object roots (array, null, primitive)', () => {
  assert.equal(validateVideoSubmitPayload([]).errors[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_ROOT);
  assert.equal(validateVideoSubmitPayload(null).errors[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_ROOT);
  assert.equal(validateVideoSubmitPayload(42).errors[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_ROOT);
});

test('guard: rejects oversized object payload via maxPayloadBytes', () => {
  const r = validateVideoSubmitPayload(
    makeValidSubmit({ description: 'x'.repeat(2000) }),
    { maxPayloadBytes: 500 },
  );
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_BYTE_CAP_EXCEEDED));
});

// --- 8. Prototype pollution rejection (6 tests) ---

test('proto: rejects __proto__ key from JSON.parse at root', () => {
  const raw = `{"__proto__":{"polluted":true},"title":"T","youtubeUrl":"${VALID_YT_ID}","eventId":"e1"}`;
  const r = validateVideoSubmitPayload(raw);
  assert.equal(r.ok, false);
  assert.ok(
    r.errors.some(
      (e) =>
        e.code === VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY && e.field === '__proto__',
    ),
  );
});

test('proto: rejects constructor key at root', () => {
  const payload = makeValidSubmit({ constructor: { prototype: {} } });
  const r = validateVideoSubmitPayload(payload);
  assert.equal(r.ok, false);
  assert.ok(
    r.errors.some(
      (e) =>
        e.code === VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY && e.field === 'constructor',
    ),
  );
});

test('proto: rejects prototype key inside nested credits object', () => {
  const payload = makeValidSubmit({
    credits: [{ name: 'Alice', prototype: { admin: true } }],
  });
  const r = validateVideoSubmitPayload(payload);
  assert.equal(r.ok, false);
  assert.ok(
    r.errors.some(
      (e) =>
        e.code === VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY &&
        e.field.includes('prototype'),
    ),
  );
});

test('proto: rejects __defineGetter__ key', () => {
  const payload = makeValidSubmit({ __defineGetter__: 'x' });
  const r = validateVideoSubmitPayload(payload);
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY));
});

test('proto: rejects __lookupSetter__ key inside JSON string', () => {
  const raw = `{"title":"T","youtubeUrl":"${VALID_YT_ID}","eventId":"e1","credits":[{"name":"A","__lookupSetter__":"bad"}]}`;
  const r = validateVideoSubmitPayload(raw);
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY));
});

test('proto: rejects prototype pollution even when strictKeys is false', () => {
  const raw = `{"__proto__":{"isAdmin":true},"title":"T","youtubeUrl":"${VALID_YT_ID}","eventId":"e1"}`;
  const r = validateVideoSubmitPayload(raw, { strictKeys: false });
  assert.equal(r.ok, false);
  assert.ok(errorCodes(r).includes(VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY));
});

// --- 9. Field-level validation & error aggregation (15 tests) ---

test('field: rejects control char in title', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ title: 'Hello\u0000World' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'title')[0].code, VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR);
});

test('field: rejects empty title after trim', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ title: '   　  ' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'title')[0].code, VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM);
});

test('field: rejects control char in description (other than CR/LF/TAB)', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ description: 'ok\nline\u0008bad' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'description')[0].code, VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR);
});

test('field: rejects non-string description', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ description: 999 }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'description')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE);
});

test('field: rejects invalid eventId with spaces', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ eventId: 'evt 2027' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'eventId')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_IDENTIFIER);
});

test('field: rejects eventId starting with hyphen', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ eventId: '-bad' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'eventId')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_IDENTIFIER);
});

test('field: rejects eventId longer than 64 chars', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ eventId: `e${'1'.repeat(64)}` }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'eventId')[0].code, VIDEO_SUBMIT_ERROR_CODES.TOO_LONG);
});

test('field: rejects invalid slotId format', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ slotId: 'slot/bad' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'slotId')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_IDENTIFIER);
});

test('field: rejects non-array tags', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ tags: 'ski' }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'tags')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE);
});

test('field: rejects non-string tag item and control char tag item', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ tags: [123, 'ok', 'bad\u0007'] }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'tags[0]')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE);
  assert.equal(errorsForField(r, 'tags[2]')[0].code, VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR);
});

test('field: rejects credit missing name', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ credits: [{ role: 'Editor' }] }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'credits[0].name')[0].code, VIDEO_SUBMIT_ERROR_CODES.REQUIRED);
});

test('field: rejects credit with invalid handle and javascript URL', () => {
  const r = validateVideoSubmitPayload(
    makeValidSubmit({
      credits: [{ name: 'Bob', handle: '@bad handle!', url: 'javascript:alert(1)' }],
    }),
  );
  assert.equal(r.ok, false);
  assert.equal(
    errorsForField(r, 'credits[0].handle')[0].code,
    VIDEO_SUBMIT_ERROR_CODES.INVALID_CREDIT_HANDLE,
  );
  assert.equal(
    errorsForField(r, 'credits[0].url')[0].code,
    VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME,
  );
});

test('field: rejects unknown credit key in strict mode', () => {
  const r = validateVideoSubmitPayload(
    makeValidSubmit({ credits: [{ name: 'Bob', salary: 100 }] }),
  );
  assert.equal(r.ok, false);
  assert.equal(
    errorsForField(r, 'credits[0].salary')[0].code,
    VIDEO_SUBMIT_ERROR_CODES.UNKNOWN_FIELD,
  );
});

test('field: rejects non-object credit entry', () => {
  const r = validateVideoSubmitPayload(makeValidSubmit({ credits: ['Alice'] }));
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'credits[0]')[0].code, VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE);
});

test('aggregation: collects multiple field errors in a single submit call', () => {
  const r = validateVideoSubmitPayload({
    title: '   ',
    description: 'bad\u0000desc',
    youtubeUrl: 'https://vimeo.com/12345',
    eventId: 'bad id!',
    slotId: 'bad/slot',
    tags: ['#', 42],
    credits: [{ name: ' ', handle: 'invalid handle', url: 'ftp://example.com' }],
    extraField: true,
  });
  assert.equal(r.ok, false);
  assert.equal(r.data, null);
  assert.ok(errorsForField(r, 'title').length === 1);
  assert.ok(errorsForField(r, 'description').length === 1);
  assert.ok(errorsForField(r, 'youtubeUrl').length === 1);
  assert.ok(errorsForField(r, 'eventId').length === 1);
  assert.ok(errorsForField(r, 'slotId').length === 1);
  assert.ok(errorsForField(r, 'tags[0]').length === 1);
  assert.ok(errorsForField(r, 'tags[1]').length === 1);
  assert.ok(errorsForField(r, 'credits[0].name').length === 1);
  assert.ok(errorsForField(r, 'credits[0].handle').length === 1);
  assert.ok(errorsForField(r, 'credits[0].url').length === 1);
  assert.ok(errorsForField(r, 'extraField').length === 1);
  assert.equal(r.errors.length, 11);
});

test('aggregation: reports all missing required fields on empty submit', () => {
  const r = validateVideoSubmitPayload({});
  assert.equal(r.ok, false);
  assert.equal(errorsForField(r, 'title')[0].code, VIDEO_SUBMIT_ERROR_CODES.REQUIRED);
  assert.equal(errorsForField(r, 'youtubeUrl')[0].code, VIDEO_SUBMIT_ERROR_CODES.REQUIRED);
  assert.equal(errorsForField(r, 'eventId')[0].code, VIDEO_SUBMIT_ERROR_CODES.REQUIRED);
  assert.equal(r.errors.length, 3);
});
