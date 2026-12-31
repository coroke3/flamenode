import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_VIDEO_URL_LENGTH,
  MAX_ID_LENGTH,
  MAX_DUPLICATE_CHECK_VIDEOS,
  SUPPORTED_VIDEO_PLATFORMS,
  DEFAULT_IGNORED_STATUSES,
  VideoSubmitDuplicateUrlError,
  canonicalizeVideoMediaUrl,
  evaluateVideoSubmitDuplicateUrl,
  assertVideoSubmitUrlUnique,
} from "../src/video/video-submit-duplicate-url-guard.ts";

const YT_ID = "dQw4w9WgXcQ";
const YT_ID_2 = "jNQXAC9IVRw";
const NICO_ID = "sm98765432";
const NICO_ID_2 = "sm12345";
const BILI_ID = "BV1xx411c7mD";
const BILI_ID_2 = "BV17x411w7KC";

function assertDeeplyFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) {
    return;
  }
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, `Expected object to be frozen`);
  for (const key of Object.keys(value)) {
    assertDeeplyFrozen(value[key], seen);
  }
}

describe("video-submit-duplicate-url-guard constants", () => {
  it("01: exports expected numeric limits", () => {
    assert.equal(MAX_VIDEO_URL_LENGTH, 2048);
    assert.equal(MAX_ID_LENGTH, 128);
    assert.equal(MAX_DUPLICATE_CHECK_VIDEOS, 500);
  });

  it("02: SUPPORTED_VIDEO_PLATFORMS is frozen and contains youtube, niconico, bilibili", () => {
    assert.deepEqual(SUPPORTED_VIDEO_PLATFORMS, ["youtube", "niconico", "bilibili"]);
    assert.equal(Object.isFrozen(SUPPORTED_VIDEO_PLATFORMS), true);
  });

  it("03: DEFAULT_IGNORED_STATUSES is frozen and contains withdrawn, rejected", () => {
    assert.deepEqual(DEFAULT_IGNORED_STATUSES, ["withdrawn", "rejected"]);
    assert.equal(Object.isFrozen(DEFAULT_IGNORED_STATUSES), true);
  });
});

describe("canonicalizeVideoMediaUrl - YouTube variants", () => {
  it("04: canonicalizes standard www.youtube.com/watch?v=", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com/watch?v=${YT_ID}`);
    assert.equal(res.ok, true);
    assert.equal(res.platform, "youtube");
    assert.equal(res.mediaId, YT_ID);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
    assert.equal(res.canonicalUrl, `https://www.youtube.com/watch?v=${YT_ID}`);
    assertDeeplyFrozen(res);
  });

  it("05: canonicalizes bare youtube.com/watch?v=", () => {
    const res = canonicalizeVideoMediaUrl(`https://youtube.com/watch?v=${YT_ID}`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("06: canonicalizes m.youtube.com/watch?v=", () => {
    const res = canonicalizeVideoMediaUrl(`https://m.youtube.com/watch?v=${YT_ID}&feature=mweb`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
    assert.equal(res.canonicalUrl, `https://www.youtube.com/watch?v=${YT_ID}`);
  });

  it("07: canonicalizes music.youtube.com/watch?v=", () => {
    const res = canonicalizeVideoMediaUrl(`https://music.youtube.com/watch?v=${YT_ID}&list=RD123`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("08: canonicalizes youtu.be/<id>", () => {
    const res = canonicalizeVideoMediaUrl(`https://youtu.be/${YT_ID}?si=abc123&t=42`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("09: canonicalizes www.youtu.be/<id>", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtu.be/${YT_ID}/`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("10: canonicalizes youtube.com/shorts/<id>", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com/shorts/${YT_ID}?feature=share`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("11: canonicalizes youtube.com/embed/<id>", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com/embed/${YT_ID}?autoplay=1&start=10`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("12: canonicalizes youtube.com/live/<id>", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com/live/${YT_ID}?si=xyz`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("13: canonicalizes m.youtube.com/shorts/<id> and strips fragment", () => {
    const res = canonicalizeVideoMediaUrl(`https://m.youtube.com/shorts/${YT_ID}#top`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalUrl, `https://www.youtube.com/watch?v=${YT_ID}`);
  });

  it("14: strips utm_*, fbclid, gclid, pp, index, and fragments from watch URL", () => {
    const res = canonicalizeVideoMediaUrl(
      `https://www.youtube.com/watch?utm_source=x&utm_medium=y&v=${YT_ID}&fbclid=1&gclid=2&pp=3&index=4&t=99s#comments`
    );
    assert.equal(res.ok, true);
    assert.equal(res.canonicalUrl, `https://www.youtube.com/watch?v=${YT_ID}`);
  });

  it("15: normalizes uppercase hostname and explicit :443 port", () => {
    const res = canonicalizeVideoMediaUrl(`https://WWW.YOUTUBE.COM:443/watch?v=${YT_ID}`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });

  it("16: trims surrounding whitespace around valid URL", () => {
    const res = canonicalizeVideoMediaUrl(`  https://youtu.be/${YT_ID}  `);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `youtube:${YT_ID}`);
  });
});

describe("canonicalizeVideoMediaUrl - Niconico variants", () => {
  it("17: canonicalizes www.nicovideo.jp/watch/sm...", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.nicovideo.jp/watch/${NICO_ID}`);
    assert.equal(res.ok, true);
    assert.equal(res.platform, "niconico");
    assert.equal(res.mediaId, NICO_ID);
    assert.equal(res.canonicalKey, `niconico:${NICO_ID}`);
    assert.equal(res.canonicalUrl, `https://www.nicovideo.jp/watch/${NICO_ID}`);
  });

  it("18: canonicalizes bare nicovideo.jp/watch/sm...", () => {
    const res = canonicalizeVideoMediaUrl(`https://nicovideo.jp/watch/${NICO_ID}?ref=twitter`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `niconico:${NICO_ID}`);
  });

  it("19: canonicalizes sp.nicovideo.jp/watch/sm... and strips fragment", () => {
    const res = canonicalizeVideoMediaUrl(`https://sp.nicovideo.jp/watch/${NICO_ID}?from=10#details`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalUrl, `https://www.nicovideo.jp/watch/${NICO_ID}`);
  });

  it("20: canonicalizes nico.ms/sm...", () => {
    const res = canonicalizeVideoMediaUrl(`https://nico.ms/${NICO_ID}?utm_campaign=share`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `niconico:${NICO_ID}`);
    assert.equal(res.canonicalUrl, `https://www.nicovideo.jp/watch/${NICO_ID}`);
  });

  it("21: canonicalizes www.nico.ms/sm... with trailing slash", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.nico.ms/${NICO_ID_2}/`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `niconico:${NICO_ID_2}`);
  });
});

describe("canonicalizeVideoMediaUrl - Bilibili variants", () => {
  it("22: canonicalizes www.bilibili.com/video/BV...", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.bilibili.com/video/${BILI_ID}`);
    assert.equal(res.ok, true);
    assert.equal(res.platform, "bilibili");
    assert.equal(res.mediaId, BILI_ID);
    assert.equal(res.canonicalKey, `bilibili:${BILI_ID}`);
    assert.equal(res.canonicalUrl, `https://www.bilibili.com/video/${BILI_ID}`);
  });

  it("23: canonicalizes bare bilibili.com/video/BV... and strips tracking params", () => {
    const res = canonicalizeVideoMediaUrl(
      `https://bilibili.com/video/${BILI_ID}/?spm_id_from=333.999&vd_source=deadbeef&t=12#reply`
    );
    assert.equal(res.ok, true);
    assert.equal(res.canonicalUrl, `https://www.bilibili.com/video/${BILI_ID}`);
  });

  it("24: canonicalizes m.bilibili.com/video/BV...", () => {
    const res = canonicalizeVideoMediaUrl(`https://m.bilibili.com/video/${BILI_ID_2}?p=1`);
    assert.equal(res.ok, true);
    assert.equal(res.canonicalKey, `bilibili:${BILI_ID_2}`);
  });
});

describe("canonicalizeVideoMediaUrl - rejections & malformed inputs", () => {
  it("25: rejects non-string input (null, number, object)", () => {
    for (const bad of [null, undefined, 123, {}]) {
      const res = canonicalizeVideoMediaUrl(bad);
      assert.equal(res.ok, false);
      assert.equal(res.code, "INVALID_URL");
      assertDeeplyFrozen(res);
    }
  });

  it("26: rejects empty string", () => {
    const res = canonicalizeVideoMediaUrl("");
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_URL");
  });

  it("27: rejects whitespace-only string", () => {
    const res = canonicalizeVideoMediaUrl("   ");
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_URL");
  });

  it("28: rejects http:// non-https YouTube URL", () => {
    const res = canonicalizeVideoMediaUrl(`http://www.youtube.com/watch?v=${YT_ID}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "DISALLOWED_SCHEME");
  });

  it("29: rejects http:// non-https Niconico URL", () => {
    const res = canonicalizeVideoMediaUrl(`http://www.nicovideo.jp/watch/${NICO_ID}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "DISALLOWED_SCHEME");
  });

  it("30: rejects javascript: scheme", () => {
    const res = canonicalizeVideoMediaUrl("javascript:alert(1)");
    assert.equal(res.ok, false);
    assert.equal(res.code, "DISALLOWED_SCHEME");
  });

  it("31: rejects data: scheme", () => {
    const res = canonicalizeVideoMediaUrl("data:text/html,<script>alert(1)</script>");
    assert.equal(res.ok, false);
    assert.equal(res.code, "DISALLOWED_SCHEME");
  });

  it("32: rejects vbscript:, file:, blob: schemes", () => {
    for (const url of ["vbscript:msgbox(1)", "file:///etc/passwd", "blob:https://youtube.com/123"]) {
      const res = canonicalizeVideoMediaUrl(url);
      assert.equal(res.ok, false);
      assert.equal(res.code, "DISALLOWED_SCHEME");
    }
  });

  it("33: rejects control characters (newline, tab, NUL, DEL)", () => {
    for (const ch of ["\n", "\r", "\t", "\u0000", "\u007F"]) {
      const res = canonicalizeVideoMediaUrl(`https://youtu.be/${YT_ID}${ch}`);
      assert.equal(res.ok, false);
      assert.equal(res.code, "CONTROL_CHAR_DETECTED");
    }
  });

  it("34: rejects URL exceeding MAX_VIDEO_URL_LENGTH", () => {
    const padding = "a".repeat(MAX_VIDEO_URL_LENGTH);
    const res = canonicalizeVideoMediaUrl(`https://youtu.be/${YT_ID}?x=${padding}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "URL_TOO_LONG");
  });

  it("35: rejects malformed non-URL string", () => {
    const res = canonicalizeVideoMediaUrl("not-a-valid-url");
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_URL");
  });

  it("36: rejects embedded credentials in URL", () => {
    const res = canonicalizeVideoMediaUrl(`https://user:pass@www.youtube.com/watch?v=${YT_ID}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_URL");
  });

  it("37: rejects non-default port", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com:8443/watch?v=${YT_ID}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_URL");
  });

  it("38: rejects unsupported platform host", () => {
    const res = canonicalizeVideoMediaUrl("https://vimeo.com/123456789");
    assert.equal(res.ok, false);
    assert.equal(res.code, "UNSUPPORTED_PLATFORM");
  });

  it("39: rejects subdomain spoofing host", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com.evil.example/watch?v=${YT_ID}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "UNSUPPORTED_PLATFORM");
  });

  it("40: rejects YouTube watch URL missing v parameter", () => {
    const res = canonicalizeVideoMediaUrl("https://www.youtube.com/watch?list=PL123");
    assert.equal(res.ok, false);
    assert.equal(res.code, "MALFORMED_MEDIA_ID");
  });

  it("41: rejects YouTube watch URL with duplicate v parameters", () => {
    const res = canonicalizeVideoMediaUrl(`https://www.youtube.com/watch?v=${YT_ID}&v=${YT_ID_2}`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "MALFORMED_MEDIA_ID");
  });

  it("42: rejects YouTube ID with wrong length or invalid chars", () => {
    for (const badId of ["short", "toolongid1234", "bad!char123"]) {
      const res = canonicalizeVideoMediaUrl(`https://youtu.be/${badId}`);
      assert.equal(res.ok, false);
      assert.equal(res.code, "MALFORMED_MEDIA_ID");
    }
  });

  it("43: rejects youtu.be with extra path segments", () => {
    const res = canonicalizeVideoMediaUrl(`https://youtu.be/${YT_ID}/extra`);
    assert.equal(res.ok, false);
    assert.equal(res.code, "MALFORMED_MEDIA_ID");
  });

  it("44: rejects malformed Niconico media ID", () => {
    for (const url of [
      "https://www.nicovideo.jp/watch/sm",
      "https://www.nicovideo.jp/watch/smabc",
      "https://www.nicovideo.jp/watch/av12345",
      "https://nico.ms/nm12345",
      "https://www.nicovideo.jp/watch/sm1234567890123",
    ]) {
      const res = canonicalizeVideoMediaUrl(url);
      assert.equal(res.ok, false);
      assert.equal(res.code, "MALFORMED_MEDIA_ID");
    }
  });

  it("45: rejects malformed Bilibili media ID", () => {
    for (const url of [
      "https://www.bilibili.com/video/BV123",
      "https://www.bilibili.com/video/av170001",
      "https://www.bilibili.com/video/bv1xx411c7mD",
      "https://www.bilibili.com/video/BV1xx411c7mD/extra",
    ]) {
      const res = canonicalizeVideoMediaUrl(url);
      assert.equal(res.ok, false);
      assert.equal(res.code, "MALFORMED_MEDIA_ID");
    }
  });
});

describe("evaluateVideoSubmitDuplicateUrl", () => {
  it("46: allows unique URL in empty event", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [],
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.code, "OK");
    assert.equal(decision.checkedCount, 0);
    assert.deepEqual(decision.duplicateVideoIds, []);
    assert.equal(decision.canonicalMedia.canonicalKey, `youtube:${YT_ID}`);
    assertDeeplyFrozen(decision);
  });

  it("47: detects duplicate across different YouTube URL formats", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://www.youtube.com/shorts/${YT_ID}?feature=share`,
      existingVideos: [
        { videoId: "vid-1", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}`, status: "published" },
      ],
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "DUPLICATE_CANONICAL_URL");
    assert.deepEqual(decision.duplicateVideoIds, ["vid-1"]);
    assert.equal(decision.checkedCount, 1);
    assertDeeplyFrozen(decision);
  });

  it("48: detects duplicate across Niconico nicovideo.jp and nico.ms", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://nico.ms/${NICO_ID}`,
      existingVideos: [
        { videoId: "vid-n1", eventId: "evt-1", url: `https://www.nicovideo.jp/watch/${NICO_ID}` },
      ],
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "DUPLICATE_CANONICAL_URL");
    assert.deepEqual(decision.duplicateVideoIds, ["vid-n1"]);
  });

  it("49: detects duplicate across Bilibili www and m domains", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://m.bilibili.com/video/${BILI_ID}`,
      existingVideos: [
        { videoId: "vid-b1", eventId: "evt-1", url: `https://www.bilibili.com/video/${BILI_ID}?spm_id_from=1` },
      ],
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "DUPLICATE_CANONICAL_URL");
    assert.deepEqual(decision.duplicateVideoIds, ["vid-b1"]);
  });

  it("50: exempts self-update when videoId matches candidateVideoId", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateVideoId: "vid-1",
      candidateUrl: `https://youtu.be/${YT_ID}?t=30`,
      existingVideos: [
        { videoId: "vid-1", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
      ],
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.ignoredSelfCount, 1);
    assert.equal(decision.checkedCount, 0);
  });

  it("51: denies update when URL collides with a different videoId in same event", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateVideoId: "vid-2",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-1", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
        { videoId: "vid-2", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID_2}` },
      ],
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "DUPLICATE_CANONICAL_URL");
    assert.deepEqual(decision.duplicateVideoIds, ["vid-1"]);
    assert.equal(decision.ignoredSelfCount, 1);
    assert.equal(decision.checkedCount, 1);
  });

  it("52: ignores withdrawn and rejected records by default", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-w", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}`, status: "withdrawn" },
        { videoId: "vid-r", eventId: "evt-1", url: `https://www.youtube.com/embed/${YT_ID}`, status: "REJECTED" },
      ],
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.ignoredStatusCount, 2);
    assert.equal(decision.checkedCount, 0);
  });

  it("53: detects withdrawn/rejected when policy.ignoreStatuses is empty", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-w", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}`, status: "withdrawn" },
        { videoId: "vid-r", eventId: "evt-1", url: `https://www.youtube.com/embed/${YT_ID}`, status: "rejected" },
      ],
      policy: { ignoreStatuses: [] },
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "DUPLICATE_CANONICAL_URL");
    assert.deepEqual(decision.duplicateVideoIds, ["vid-r", "vid-w"]);
  });

  it("54: honors custom policy.ignoreStatuses", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-a", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}`, status: "archived" },
      ],
      policy: { ignoreStatuses: ["archived"] },
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.ignoredStatusCount, 1);
  });

  it("55: isolates duplicates across different events", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-2",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-other", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
      ],
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.ignoredOtherEventCount, 1);
    assert.equal(decision.checkedCount, 0);
  });

  it("56: returns sorted duplicateVideoIds deterministically", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-z", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
        { videoId: "vid-a", eventId: "evt-1", url: `https://youtu.be/${YT_ID}` },
        { videoId: "vid-m", eventId: "evt-1", url: `https://www.youtube.com/live/${YT_ID}` },
      ],
    });
    assert.equal(decision.allowed, false);
    assert.deepEqual(decision.duplicateVideoIds, ["vid-a", "vid-m", "vid-z"]);
  });

  it("57: allows duplicate when enforceUniqueCanonical is false", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-1", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
      ],
      policy: { enforceUniqueCanonical: false },
    });
    assert.equal(decision.allowed, true);
    assert.equal(decision.checkedCount, 1);
  });

  it("58: fails closed on null/non-object input", () => {
    for (const bad of [null, undefined, "str", []]) {
      const decision = evaluateVideoSubmitDuplicateUrl(bad);
      assert.equal(decision.allowed, false);
      assert.equal(decision.code, "INVALID_INPUT");
      assertDeeplyFrozen(decision);
    }
  });

  it("59: fails closed on invalid eventId", () => {
    for (const badEventId of ["", "  ", "evt-1\n", " evt-1", "a".repeat(MAX_ID_LENGTH + 1)]) {
      const decision = evaluateVideoSubmitDuplicateUrl({
        eventId: badEventId,
        candidateUrl: `https://youtu.be/${YT_ID}`,
        existingVideos: [],
      });
      assert.equal(decision.allowed, false);
      assert.equal(decision.code, "INVALID_EVENT_ID");
    }
  });

  it("60: fails closed on invalid candidateVideoId", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateVideoId: "bad\nid",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [],
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "INVALID_VIDEO_ID");
  });

  it("61: fails closed on invalid candidateUrl", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: "javascript:alert(1)",
      existingVideos: [],
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "DISALLOWED_SCHEME");
  });

  it("62: fails closed when existingVideos is not an array", () => {
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: {},
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "INVALID_RECORDS");
  });

  it("63: fails closed on malformed record entry in existingVideos", () => {
    for (const badRecord of [
      null,
      { videoId: "", eventId: "evt-1", url: `https://youtu.be/${YT_ID_2}` },
      { videoId: "vid-1", eventId: "evt-1", url: "http://www.youtube.com/watch?v=dQw4w9WgXcQ" },
      { videoId: "vid-1", eventId: "evt-1", url: `https://youtu.be/${YT_ID_2}`, status: 42 },
    ]) {
      const decision = evaluateVideoSubmitDuplicateUrl({
        eventId: "evt-1",
        candidateUrl: `https://youtu.be/${YT_ID}`,
        existingVideos: [badRecord],
      });
      assert.equal(decision.allowed, false);
      assert.equal(decision.code, "INVALID_RECORD_ENTRY");
    }
  });

  it("64: enforces custom maxExistingVideos batch cap", () => {
    const records = [
      { videoId: "v1", eventId: "evt-1", url: `https://youtu.be/${YT_ID_2}` },
      { videoId: "v2", eventId: "evt-1", url: `https://nico.ms/${NICO_ID}` },
    ];
    const okDecision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: records,
      policy: { maxExistingVideos: 2 },
    });
    assert.equal(okDecision.allowed, true);

    const failDecision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: records,
      policy: { maxExistingVideos: 1 },
    });
    assert.equal(failDecision.allowed, false);
    assert.equal(failDecision.code, "RECORD_LIMIT_EXCEEDED");
  });

  it("65: enforces default MAX_DUPLICATE_CHECK_VIDEOS cap", () => {
    const records = Array.from({ length: MAX_DUPLICATE_CHECK_VIDEOS + 1 }, (_, i) => ({
      videoId: `vid-${i}`,
      eventId: "evt-other",
      url: `https://youtu.be/${YT_ID_2}`,
    }));
    const decision = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: records,
    });
    assert.equal(decision.allowed, false);
    assert.equal(decision.code, "RECORD_LIMIT_EXCEEDED");
  });

  it("66: fails closed on invalid policy fields", () => {
    const badMax = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [],
      policy: { maxExistingVideos: -1 },
    });
    assert.equal(badMax.allowed, false);
    assert.equal(badMax.code, "INVALID_INPUT");

    const badStatuses = evaluateVideoSubmitDuplicateUrl({
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [],
      policy: { ignoreStatuses: [123] },
    });
    assert.equal(badStatuses.allowed, false);
    assert.equal(badStatuses.code, "INVALID_INPUT");
  });
});

describe("assertVideoSubmitUrlUnique, determinism & immutability", () => {
  it("67: returns deeply frozen allow decision on unique URL", () => {
    const decision = assertVideoSubmitUrlUnique({
      eventId: "evt-1",
      candidateUrl: `https://www.youtube.com/watch?v=${YT_ID}`,
      existingVideos: [],
    });
    assert.equal(decision.allowed, true);
    assertDeeplyFrozen(decision);
  });

  it("68: throws VideoSubmitDuplicateUrlError with frozen decision on duplicate", () => {
    let caught = null;
    try {
      assertVideoSubmitUrlUnique({
        eventId: "evt-1",
        candidateUrl: `https://youtu.be/${YT_ID}`,
        existingVideos: [
          { videoId: "vid-1", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
        ],
      });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof VideoSubmitDuplicateUrlError);
    assert.equal(caught.name, "VideoSubmitDuplicateUrlError");
    assert.equal(caught.code, "DUPLICATE_CANONICAL_URL");
    assert.equal(Object.isFrozen(caught), true);
    assertDeeplyFrozen(caught.decision);
  });

  it("69: produces deterministic identical outputs across repeated calls", () => {
    const input = {
      eventId: "evt-1",
      candidateUrl: `https://www.youtube.com/live/${YT_ID}?si=123#frag`,
      existingVideos: [
        { videoId: "vid-2", eventId: "evt-1", url: `https://youtu.be/${YT_ID}` },
        { videoId: "vid-1", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
      ],
    };
    const first = evaluateVideoSubmitDuplicateUrl(input);
    const second = evaluateVideoSubmitDuplicateUrl(input);
    assert.deepEqual(first, second);
  });

  it("70: does not mutate caller input objects or arrays", () => {
    const input = {
      eventId: "evt-1",
      candidateUrl: `https://youtu.be/${YT_ID}`,
      existingVideos: [
        { videoId: "vid-b", eventId: "evt-1", url: `https://www.youtube.com/watch?v=${YT_ID}` },
        { videoId: "vid-a", eventId: "evt-1", url: `https://www.youtube.com/embed/${YT_ID}` },
      ],
      policy: { ignoreStatuses: ["withdrawn"] },
    };
    const snapshot = JSON.stringify(input);
    evaluateVideoSubmitDuplicateUrl(input);
    assert.equal(JSON.stringify(input), snapshot);
  });
});
