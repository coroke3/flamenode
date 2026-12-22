import test from "node:test";
import assert from "node:assert/strict";
import {
  googleDriveImageCacheUrl,
  extractGoogleDriveImageId,
  cachedGoogleImageUrl,
} from "../src/video/googleImages.ts";
import {
  normalizeHttpUrl,
  safeDecodeURIComponent,
} from "../src/video/normalizeHttpUrl.ts";
import {
  YOUTUBE_THUMB_SIZES,
  extractYoutubeId,
} from "../src/video/youtubeId.ts";
import {
  SOCIAL_LINK_TYPE_OPTIONS,
  parseSocialLinks,
  serializeSocialLinks,
  validateSocialLinksJson,
  normalizeSocialLinksForStorage,
  socialLinkIconName,
  formatSocialLinkLabel,
  profileHeaderSocialLinks,
} from "../src/video/socialLinks.ts";

test("googleImages: validates IDs, extracts Drive/lh3 URLs, and rejects non-HTTP schemes", () => {
  assert.equal(googleDriveImageCacheUrl("AbCdEf123456"), "/api/google-drive-image/AbCdEf123456");
  assert.equal(googleDriveImageCacheUrl("  AbCd_12-34  "), "/api/google-drive-image/AbCd_12-34");
  assert.equal(googleDriveImageCacheUrl("short"), "");
  assert.equal(googleDriveImageCacheUrl("../etc/passwd"), "");

  assert.equal(
    extractGoogleDriveImageId("https://drive.google.com/open?id=AbCdEf_12345"),
    "AbCdEf_12345",
  );
  assert.equal(
    extractGoogleDriveImageId("https://www.drive.google.com/file/d/ZyXwVu-98765/view?usp=sharing"),
    "ZyXwVu-98765",
  );
  assert.equal(
    extractGoogleDriveImageId("https://lh3.googleusercontent.com/d/Lh3Img_123456=w800"),
    null,
  );
  assert.equal(
    extractGoogleDriveImageId("https://lh3.googleusercontent.com/d/Lh3Img_123456"),
    "Lh3Img_123456",
  );

  // Reject non-http(s) schemes and spoofed hosts
  assert.equal(extractGoogleDriveImageId("ftp://drive.google.com/file/d/AbCdEf123456/view"), null);
  assert.equal(extractGoogleDriveImageId("file://drive.google.com/file/d/AbCdEf123456"), null);
  assert.equal(extractGoogleDriveImageId("javascript:alert(1)"), null);
  assert.equal(extractGoogleDriveImageId("https://evil.drive.google.com/file/d/AbCdEf123456"), null);
  assert.equal(extractGoogleDriveImageId("https://drive.google.com/open?id=abc"), null);
  assert.equal(extractGoogleDriveImageId(null), null);
  assert.equal(extractGoogleDriveImageId("   "), null);

  assert.equal(
    cachedGoogleImageUrl("https://drive.google.com/file/d/AbCdEf123456/view"),
    "/api/google-drive-image/AbCdEf123456",
  );
  assert.equal(
    cachedGoogleImageUrl("/api/google-drive-image/AlreadyCached1"),
    "/api/google-drive-image/AlreadyCached1",
  );
  assert.equal(
    cachedGoogleImageUrl("https://example.com/avatar.png"),
    "https://example.com/avatar.png",
  );
  assert.equal(cachedGoogleImageUrl(""), null);
  assert.equal(cachedGoogleImageUrl(undefined), null);
});

test("normalizeHttpUrl & safeDecodeURIComponent: enforces scheme, userinfo, and serialized length", () => {
  assert.equal(normalizeHttpUrl("  https://example.com/path?a=1  "), "https://example.com/path?a=1");
  assert.equal(normalizeHttpUrl("http://example.com"), "http://example.com/");

  // Reject empty, non-http(s), userinfo, malformed
  assert.equal(normalizeHttpUrl(null), null);
  assert.equal(normalizeHttpUrl("   "), null);
  assert.equal(normalizeHttpUrl("javascript:alert(1)"), null);
  assert.equal(normalizeHttpUrl("data:text/html,hi"), null);
  assert.equal(normalizeHttpUrl("ftp://example.com/file"), null);
  assert.equal(normalizeHttpUrl("mailto:user@example.com"), null);
  assert.equal(normalizeHttpUrl("https://user:pass@example.com/"), null);
  assert.equal(normalizeHttpUrl("https://user@example.com/"), null);
  assert.equal(normalizeHttpUrl("not a url"), null);

  // Raw length cap and post-serialization percent-encoding expansion cap
  assert.equal(normalizeHttpUrl("https://example.com/abcd", { maxLength: 20 }), null);
  const unicodeUrl = "https://example.com/あいう";
  assert.equal(normalizeHttpUrl(unicodeUrl, { maxLength: 30 }), null);
  assert.ok(normalizeHttpUrl(unicodeUrl, { maxLength: 80 })?.startsWith("https://example.com/"));

  assert.equal(safeDecodeURIComponent("hello%20world"), "hello world");
  assert.equal(safeDecodeURIComponent("%E3%81%82"), "あ");
  assert.equal(safeDecodeURIComponent("%E0%A4%A"), null);
});

test("youtubeId: extracts 11-char IDs across valid formats and rejects spoofed hosts/schemes", () => {
  assert.deepEqual(YOUTUBE_THUMB_SIZES, [
    "default",
    "hqdefault",
    "mqdefault",
    "sddefault",
    "maxresdefault",
  ]);

  assert.equal(extractYoutubeId("dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("  dQw4w9WgXcQ  "), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://youtu.be/dQw4w9WgXcQ?t=42"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://m.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://music.youtube.com/embed/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("https://youtube.com/live/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(extractYoutubeId("http://youtube.com/v/dQw4w9WgXcQ"), "dQw4w9WgXcQ");

  // Reject invalid IDs, spoofed hosts, and non-http(s) schemes
  assert.equal(extractYoutubeId(null), null);
  assert.equal(extractYoutubeId(""), null);
  assert.equal(extractYoutubeId("short10chr"), null);
  assert.equal(extractYoutubeId("toolong12chr"), null);
  assert.equal(extractYoutubeId("https://notyoutube.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(extractYoutubeId("https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(extractYoutubeId("ftp://youtu.be/dQw4w9WgXcQ"), null);
  assert.equal(extractYoutubeId("javascript:youtu.be/dQw4w9WgXcQ"), null);
  assert.equal(extractYoutubeId("https://youtu.be/invalid!id!"), null);
});

test("socialLinks: parses JSON/legacy formats, validates strict rules, and dedupes primary X handle", () => {
  assert.ok(SOCIAL_LINK_TYPE_OPTIONS.includes("X"));
  assert.ok(SOCIAL_LINK_TYPE_OPTIONS.includes("Email"));

  // JSON parsing with type aliases & cap at 8 links
  const tenEntries = Array.from({ length: 10 }, (_, i) => ({
    type: i === 0 ? "twitter" : i === 1 ? "insta" : i === 2 ? "bsky" : i === 3 ? "ニコニコ" : i === 4 ? "tumbler" : i === 5 ? "site" : "Other",
    url: `https://example.com/${i}`,
  }));
  const parsed = parseSocialLinks(JSON.stringify(tenEntries));
  assert.equal(parsed.length, 8);
  assert.deepEqual(
    parsed.slice(0, 6).map((x) => x.type),
    ["X", "Instagram", "Bluesky", "Niconico", "Tumblr", "Website"],
  );

  // Surrogate-pair safe type truncation at 40 UTF-16 code units
  const emojiType = `${"a".repeat(39)}😀`;
  const [emojiLink] = parseSocialLinks(JSON.stringify([{ type: emojiType, url: "https://example.com" }]));
  assert.equal(emojiLink.type, "a".repeat(39));

  // Legacy free-text parsing (colon pair + equals pair + loose URL + loose email)
  const legacy = parseSocialLinks(
    "twitter: https://x.com/alice\nmail: alice@example.com, site=https://example.org/p, visit https://example.net/q now",
  );
  assert.deepEqual(legacy, [
    { type: "X", url: "https://x.com/alice" },
    { type: "Email", url: "mailto:alice@example.com" },
    { type: "Website", url: "https://example.org/p" },
    { type: "Other", url: "https://example.net/q" },
  ]);

  // serializeSocialLinks & normalizeSocialLinksForStorage
  assert.equal(serializeSocialLinks([]), null);
  assert.equal(serializeSocialLinks([{ type: "Website", url: "javascript:alert(1)" }]), null);
  assert.equal(
    normalizeSocialLinksForStorage("mail: user@example.com?subject=hi"),
    JSON.stringify([{ type: "Email", url: "mailto:user@example.com" }]),
  );

  // validateSocialLinksJson boundaries
  assert.deepEqual(validateSocialLinksJson("   "), { ok: true, value: null });
  assert.equal(validateSocialLinksJson("x".repeat(5001)).ok, false);
  assert.equal(validateSocialLinksJson("{}").ok, false);
  assert.equal(validateSocialLinksJson("[bad json").ok, false);
  assert.equal(
    validateSocialLinksJson(JSON.stringify([{ type: "Website", url: "mailto:a@example.com" }])).ok,
    false,
  );
  assert.equal(
    validateSocialLinksJson(JSON.stringify([{ type: "Website", url: "a@example.com" }])).ok,
    false,
  );
  assert.equal(
    validateSocialLinksJson(JSON.stringify([{ type: "Email", url: "not-an-email" }])).ok,
    false,
  );
  assert.deepEqual(
    validateSocialLinksJson(JSON.stringify([{ type: "mail", url: "mailto:dev@example.com?subject=x" }])),
    { ok: true, value: JSON.stringify([{ type: "Email", url: "mailto:dev@example.com" }]) },
  );

  // socialLinkIconName & formatSocialLinkLabel
  assert.equal(socialLinkIconName("twitter"), "x");
  assert.equal(socialLinkIconName("Discord"), "discord");
  assert.equal(socialLinkIconName("mail"), "mail");
  assert.equal(socialLinkIconName("Bluesky"), "external");
  assert.equal(formatSocialLinkLabel("Email", "mailto:dev@example.com?subject=1"), "dev@example.com");
  assert.equal(formatSocialLinkLabel("Website", "https://www.example.com/%E3%81%82/"), "example.com/あ");
  assert.equal(formatSocialLinkLabel("Website", "https://example.com"), "example.com");

  // profileHeaderSocialLinks: dedupes primary X handle including percent-encoded handle
  const headerLinks = [
    { type: "X", url: "https://x.com/FlameNode" },
    { type: "X", url: "https://www.twitter.com/%66lamenode/" },
    { type: "X", url: "https://x.com/other_account" },
    { type: "X", url: "https://x.com/%E0%A4%A" },
    { type: "Website", url: "https://x.com/flamenode" },
  ];
  assert.deepEqual(profileHeaderSocialLinks(headerLinks, "@FlameNode"), [
    { type: "X", url: "https://x.com/other_account" },
    { type: "X", url: "https://x.com/%E0%A4%A" },
    { type: "Website", url: "https://x.com/flamenode" },
  ]);
  assert.equal(profileHeaderSocialLinks(headerLinks, "  ").length, headerLinks.length);
});
