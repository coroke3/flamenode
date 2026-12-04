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

const DIST_ROOT = fileURLToPath(new URL("../../dist/", import.meta.url));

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
  const tag = tags.find((item) => /\brel\s*=\s*(["'])canonical\1/i.test(item));
  assert.ok(tag, label + " has no canonical link");
  const attribute = tag.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
  assert.ok(attribute, label + " canonical link has no href");
  return decodeMarkup(attribute[2]);
}

function openGraphType(html) {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  const tag = tags.find((item) => /\bproperty\s*=\s*(["'])og:type\1/i.test(item));
  if (!tag) return null;
  return decodeMarkup(tag.match(/\bcontent\s*=\s*(["'])(.*?)\1/i)?.[2] ?? "");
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
    if (openGraphType(html) === "video.other") sitemapVideoCanonicals.add(canonical.href);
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
