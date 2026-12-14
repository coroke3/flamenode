/**
 * MIG-0627 U02a build-output parity.
 * The @flamenode/site test script runs Astro build before this file.
 * Check the actual dist tree, not a second projection of the sitemap input.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { assertSitemapBuildSources } from "./sitemapBuildSource.ts";

const DIST_ROOT = fileURLToPath(new URL("../../dist/", import.meta.url));
const STATIC_WEBSITE_ROUTES = new Set([
  "/",
  "/recommend",
  "/list",
  "/event",
  "/user",
  "/about",
  "/rules",
]);

function decodeMarkup(value) {
  return value.replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)));
}

function canonicalHref(html, label) {
  const tags = html.match(/<link\b[^>]*>/gi) ?? [];
  const canonicalTags = tags.filter((item) => /\brel\s*=\s*(["'])canonical\1/i.test(item));
  assert.equal(canonicalTags.length, 1, label + " must have exactly one canonical link");
  const [tag] = canonicalTags;
  const attribute = tag.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
  assert.ok(attribute, label + " canonical link has no href");
  return decodeMarkup(attribute[2]);
}

function openGraphType(html) {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const typeTags = tags.filter((item) => /\bproperty\s*=\s*(["'])og:type\1/i.test(item));
  assert.ok(typeTags.length <= 1, "page must not repeat og:type");
  const [tag] = typeTags;
  if (!tag) return null;
  return decodeMarkup(tag.match(/\bcontent\s*=\s*(["'])(.*?)\1/i)?.[2] ?? "");
}

function expectedOpenGraphTypeForSitemapPath(pathname) {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return "website";
  const normalized = "/" + segments.join("/");
  if (STATIC_WEBSITE_ROUTES.has(normalized)) return "website";
  if (segments.length === 2 && segments[0] === "event") return "website";
  if (segments.length === 2 && segments[0] === "user") return "profile";
  if (segments.length === 1) return "video.other";
  assert.fail("unexpected sitemap route shape: " + pathname);
}

function htmlFileForUrl(url) {
  const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  for (const segment of segments) {
    assert.ok(segment !== "." && segment !== ".." &&
      !segment.includes("/") && !segment.includes("\\"),
    "sitemap path contains an unsafe segment");
  }
  return path.join(DIST_ROOT, ...segments, "index.html");
}

async function listHtmlFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await listHtmlFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".html")) files.push(fullPath);
  }
  return files;
}

test("MIG-0627 U02a: built sitemap video canonicals equal physically emitted Astro pages", async () => {
  const xml = await readFile(path.join(DIST_ROOT, "sitemap.xml"), "utf8");
  const locations = [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/g)]
    .map((match) => decodeMarkup(match[1].trim()));
  assert.ok(locations.length > 0, "Astro sitemap must contain at least one public page");

  const sitemapLocations = new Set();
  const sitemapVideoCanonicals = new Set();
  let origin;
  for (const location of locations) {
    const url = new URL(location);
    if (origin === undefined) origin = url.origin;
    assert.equal(url.origin, origin, "all sitemap locations must use one site origin");
    assert.equal(url.search, "", "sitemap location must not contain a query");
    assert.equal(url.hash, "", "sitemap location must not contain a fragment");
    assert.equal(sitemapLocations.has(url.href), false, "sitemap must not repeat a location");
    sitemapLocations.add(url.href);

    const html = await readFile(htmlFileForUrl(url), "utf8");
    const canonical = new URL(canonicalHref(html, url.pathname), origin);
    assert.equal(canonical.href, url.href,
      "sitemap location must resolve to a physically emitted page with the same canonical URL");
    const expectedOgType = expectedOpenGraphTypeForSitemapPath(url.pathname);
    assert.equal(openGraphType(html), expectedOgType,
      url.pathname + " must emit og:type=" + expectedOgType);
    if (expectedOgType === "video.other") sitemapVideoCanonicals.add(canonical.href);
  }

  const emittedVideoCanonicals = new Set();
  for (const file of await listHtmlFiles(DIST_ROOT)) {
    const html = await readFile(file, "utf8");
    if (openGraphType(html) !== "video.other") continue;
    emittedVideoCanonicals.add(new URL(canonicalHref(html, file), origin).href);
  }

  assert.ok(emittedVideoCanonicals.size > 0, "Astro build must emit at least one public video page");
  assert.ok(sitemapVideoCanonicals.size > 0, "Astro sitemap must include a public video canonical");
  for (const canonical of sitemapVideoCanonicals) {
    assert.ok(emittedVideoCanonicals.has(canonical),
      "every sitemap video canonical must match a physically emitted video page: " + canonical);
  }
});

// Keep the metadata extraction guard independent of the built fixtures.
test("MIG-0627 U02a: built sitemap metadata helpers reject duplicate canonical and OG type tags", () => {
  const canonical = '<link rel="canonical" href="https://example.test/v1">';
  const type = '<meta property="og:type" content="video.other">';
  assert.equal(canonicalHref(canonical, "fixture"), "https://example.test/v1");
  assert.equal(openGraphType(type), "video.other");
  assert.equal(openGraphType('<meta name="description" content="fixture">'), null);
  assert.throws(() => canonicalHref(canonical + canonical, "fixture"), /exactly one canonical/);
  assert.throws(() => canonicalHref(canonical + canonical.replace("/v1", "/v2"), "fixture"), /exactly one canonical/);
  assert.throws(() => openGraphType(type + type), /must not repeat og:type/);
  assert.throws(() => openGraphType(type + type.replace("video.other", "website")), /must not repeat og:type/);
});

test("MIG-0627 U02a: sitemap route-type og:type contract classifies valid routes and rejects unexpected shapes", () => {
  for (const route of ["/", "/recommend", "/list", "/event", "/user", "/about", "/rules", "/event/evt-1"]) {
    assert.equal(expectedOpenGraphTypeForSitemapPath(route), "website", route);
  }
  assert.equal(expectedOpenGraphTypeForSitemapPath("/user/alice"), "profile");
  assert.equal(expectedOpenGraphTypeForSitemapPath("/dQw4w9WgXcQ"), "video.other");
  assert.equal(expectedOpenGraphTypeForSitemapPath("/v_001"), "video.other");
  for (const invalid of [
    "/event/evt-1/slots",
    "/event/evt-1/release",
    "/user/alice/portfolio",
    "/unknown/nested",
    "/a/b/c",
  ]) {
    assert.throws(() => expectedOpenGraphTypeForSitemapPath(invalid), /unexpected sitemap route shape/);
  }
});

test("MIG-0627 U02a: sitemap composition refuses mixed fixture/snapshot source modes", () => {
  assert.doesNotThrow(() => assertSitemapBuildSources("fixture", [
    { name: "events", source: "fixture" },
    { name: "users", source: "fixture" },
  ]));
  assert.doesNotThrow(() => assertSitemapBuildSources("snapshot", [
    { name: "events", source: "snapshot" },
    { name: "users", source: "snapshot" },
  ]));
  assert.throws(() => assertSitemapBuildSources("snapshot", [
    { name: "events", source: "fixture" },
    { name: "users", source: "snapshot" },
  ]), /events build source/);
  assert.throws(() => assertSitemapBuildSources("fixture", [
    { name: "events", source: "fixture" },
    { name: "users", source: "snapshot" },
  ]), /users build source/);
});
