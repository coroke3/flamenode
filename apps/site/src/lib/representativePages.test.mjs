// MIG-0403 Work Order tests T01-T04 on the built pages, plus the CURRENT `<head>`
// comparison. Run with `npm run test --workspace=@flamenode/site` (builds first).
// The CURRENT side is `src/lib/seo.ts` itself (buildPageMetadata, compactText) and
// `src/lib/youtube/id.ts`, loaded through the repo path-alias loader.
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register("../../../../scripts/ts-path-alias-loader.mjs", import.meta.url);
process.env.NEXT_PUBLIC_SITE_URL = "https://flamenode.net";

const current = await import("../../../../src/lib/seo.ts");
const { youtubeThumbUrl } = await import("../../../../src/lib/youtube/id.ts");
const site = await import("./pageMetadata.ts");
const { loadRepresentativeEvents, loadRepresentativeUsers, loadRepresentativeVideos } = await import("./representativeFixtures.ts");
const { videoPaths, videoMetadata, videoScreenData } = await import("./publicPages.ts");
/** The non-public fixtures of representativeFixtures.ts (private / voided / deleted). */
const NON_PUBLIC_REPRESENTATIVE_IDS = [
  "video:repvideo-private", "video:repvideo-voided", "video:repvideo-deleted",
  "event:rep-event-private", "event:rep-event-deleted",
  "user:rep_private_user", "user:rep_deleted_user",
];
const { RESERVED_ASSET_PATHS, RESERVED_ROOT_SLUGS } = await import("./routeMap.ts");

const siteRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dist = path.join(siteRoot, "dist");
const read = (route) => fs.readFileSync(path.join(dist, route, "index.html"), "utf8");
const decode = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const [videos, events, users] = await Promise.all([loadRepresentativeVideos(), loadRepresentativeEvents(), loadRepresentativeUsers()]);
const [video] = videos;
const [event] = events;
const [user] = users;
// MIG-0504 builds /user/[id] from the user fixtures (PublicLayout + CreatorProfileIsland); rep_creator has no page.
const { FIXTURE_USER_PROFILES } = await import("./userFixtures.ts");
const profileUser = FIXTURE_USER_PROFILES.miku_producer.user;
const PROFILE_ROUTE = "user/miku_producer";
// MIG-0502 builds /event/[id] from the event fixtures (PublicLayout + EventDetailIsland); rep-event-2026 has no page.
const { FIXTURE_EVENT_DETAIL_PAYLOADS } = await import("./eventFixtures.ts");
const builtEvent = FIXTURE_EVENT_DETAIL_PAYLOADS["autumn-collab-2026"].event;
const EVENT_ROUTE = "event/autumn-collab-2026";
// MIG-0507 builds /[id] from the video fixtures (PublicLayout + VideoPageIsland): vid-aaa has a YouTube id (pages at
// both slugs, canonical on the YouTube id), vid-bbb only the internal id. repvideo01 has no page.
const { FIXTURE_VIDEO_DETAIL_PAYLOADS } = await import("./videoFixtures.ts");
const builtVideo = FIXTURE_VIDEO_DETAIL_PAYLOADS["vid-aaa"].video;
const VIDEO_YT_ROUTE = builtVideo.youtube_video_id;
const VIDEO_ID_ROUTE = builtVideo.id;
const VIDEO_PLAIN_ROUTE = FIXTURE_VIDEO_DETAIL_PAYLOADS["vid-bbb"].video.id;

/** `<head>` as {title, canonical, tags: {"name|property": content}}. */
function head(html) {
  const h = html.slice(0, html.indexOf("</head>"));
  const tags = {};
  for (const m of h.matchAll(/<meta (name|property)="([^"]+)" content="([^"]*)">/g)) {
    assert.equal(tags[m[2]], undefined, `duplicate ${m[2]}`);
    tags[m[2]] = decode(m[3]);
  }
  return {
    title: decode(/<title>([^<]*)<\/title>/.exec(h)?.[1] ?? ""),
    canonical: decode(/<link rel="canonical" href="([^"]+)">/.exec(h)?.[1] ?? ""),
    tags,
  };
}

/** What Next renders for CURRENT `buildPageMetadata(...)` under the root layout (`%s | FlameNode`, robots, viewport). */
function currentHead(input) {
  const md = current.buildPageMetadata(input);
  const [image] = md.openGraph.images;
  const tags = {
    viewport: "width=device-width, initial-scale=1, viewport-fit=cover",
    description: md.description,
    robots: "index, follow",
    googlebot: "index, follow, max-video-preview:-1, max-image-preview:large, max-snippet:-1",
    "og:title": md.openGraph.title,
    "og:description": md.openGraph.description,
    "og:url": md.openGraph.url,
    "og:site_name": md.openGraph.siteName,
    "og:image": image.url,
    ...(image.width ? { "og:image:width": String(image.width), "og:image:height": String(image.height), "og:image:type": image.type } : {}),
    "og:image:alt": image.alt,
    "og:type": md.openGraph.type,
    "twitter:card": md.twitter.card,
    "twitter:title": md.twitter.title,
    "twitter:description": md.twitter.description,
    "twitter:image": md.twitter.images[0].url,
    "twitter:image:alt": md.twitter.images[0].alt,
  };
  return { title: `${md.title} | ${current.SITE_NAME}`, canonical: md.alternates.canonical, tags };
}

test("build output exists for the MIG-0507 video, MIG-0502 event and MIG-0504 creator pages", () => {
  assert.ok(fs.existsSync(dist), "run astro build first");
  assert.deepEqual(videos.map((v) => v.id), ["repvideo01"]);
  for (const route of [VIDEO_YT_ROUTE, VIDEO_ID_ROUTE, VIDEO_PLAIN_ROUTE, EVENT_ROUTE, PROFILE_ROUTE]) {
    assert.ok(fs.existsSync(path.join(dist, route, "index.html")), route);
  }
});

test("T01: private, voided and deleted fixtures produce no HTML and leak no text", () => {
  assert.equal(NON_PUBLIC_REPRESENTATIVE_IDS.length, 7);
  const htmlFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".html")) htmlFiles.push(full);
    }
  };
  walk(dist);
  for (const entry of NON_PUBLIC_REPRESENTATIVE_IDS) {
    const [kind, id] = entry.split(":");
    const route = kind === "video" ? id : `${kind}/${id}`;
    assert.equal(fs.existsSync(path.join(dist, route)), false, `${entry} must not be built`);
    for (const file of htmlFiles) assert.doesNotMatch(fs.readFileSync(file, "utf8"), new RegExp(id), `${entry} in ${file}`);
  }
  for (const file of htmlFiles) {
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /非公開作品|無効化作品|削除済み|非公開メモ|privateNote/, file);
  }
});

test("T02: the YouTube ID alias is the same page with the canonical of CURRENT (`/{youtube id}`)", () => {
  const byId = read(VIDEO_ID_ROUTE);
  const byAlias = read(VIDEO_YT_ROUTE);
  assert.deepEqual(head(byId), head(byAlias), "both URLs carry the same head");
  assert.equal(head(byId).canonical, `https://flamenode.net/${VIDEO_YT_ROUTE}`);
  assert.equal(head(byAlias).canonical, `https://flamenode.net/${VIDEO_YT_ROUTE}`);
  // a video without a YouTube id is canonical on its internal id
  assert.equal(head(read(VIDEO_PLAIN_ROUTE)).canonical, `https://flamenode.net/${VIDEO_PLAIN_ROUTE}`);
});

test("T03: video <head> equals CURRENT generateMetadata (app/(public)/[id]/page.tsx:78-108)", () => {
  const expected = currentHead({
    title: `${builtVideo.title} - ${builtVideo.creator_display_name ?? "unknown"}`,
    description: current.compactText(builtVideo.intro_comment || builtVideo.highlights || (builtVideo.music ? `使用楽曲: ${builtVideo.music}` : null)),
    path: `/${VIDEO_YT_ROUTE}`,
    image: youtubeThumbUrl(VIDEO_YT_ROUTE, "maxresdefault"),
    ogType: "video.other",
  });
  // The production page uses PublicLayout, whose <head> also carries the CURRENT root layout
  // metadata (app/layout.tsx); the page-level fields must equal CURRENT generateMetadata exactly.
  const actual = head(read(VIDEO_ID_ROUTE));
  assert.equal(actual.title, expected.title);
  assert.equal(actual.canonical, expected.canonical);
  for (const [key, value] of Object.entries(expected.tags)) assert.equal(actual.tags[key], value, key);
  const rootLayoutTags = [
    "application-name", "author", "creator", "publisher", "category", "mobile-web-app-capable",
    "apple-mobile-web-app-title", "apple-mobile-web-app-status-bar-style", "msapplication-TileColor", "og:locale",
  ];
  assert.deepEqual(
    Object.keys(actual.tags).filter((key) => !(key in expected.tags)).sort(),
    [...rootLayoutTags].sort(),
    "only the CURRENT root layout metadata is added on top of generateMetadata",
  );
});

test("T03: event <head> equals CURRENT generateMetadata (app/(public)/event/[id]/page.tsx:100-114)", () => {
  const expected = currentHead({
    title: builtEvent.title,
    description: builtEvent.explanation,
    path: `/event/${builtEvent.id}`,
    image: builtEvent.img_url ?? builtEvent.icon_url,
  });
  // The production page uses PublicLayout, whose <head> also carries the CURRENT root layout
  // metadata (app/layout.tsx); the page-level fields must equal CURRENT generateMetadata exactly.
  const actual = head(read(EVENT_ROUTE));
  assert.equal(actual.title, expected.title);
  assert.equal(actual.canonical, expected.canonical);
  for (const [key, value] of Object.entries(expected.tags)) assert.equal(actual.tags[key], value, key);
  const rootLayoutTags = [
    "application-name", "author", "creator", "publisher", "category", "mobile-web-app-capable",
    "apple-mobile-web-app-title", "apple-mobile-web-app-status-bar-style", "msapplication-TileColor", "og:locale",
  ];
  assert.deepEqual(
    Object.keys(actual.tags).filter((key) => !(key in expected.tags)).sort(),
    [...rootLayoutTags].sort(),
    "only the CURRENT root layout metadata is added on top of generateMetadata",
  );
});

test("T03: creator <head> equals CURRENT generateMetadata (app/(public)/user/[id]/UserProfilePage.tsx:114-137)", () => {
  const expected = currentHead({
    title: `${profileUser.x_name} - クリエイター`,
    description: profileUser.profile_text ?? `FlameNodeで公開されている${profileUser.x_name}の作品。`,
    path: `/user/${profileUser.id}`,
    image: profileUser.icon_url,
    ogType: "profile",
  });
  // The production page uses PublicLayout, whose <head> also carries the CURRENT root layout
  // metadata (app/layout.tsx); the page-level fields must equal CURRENT generateMetadata exactly.
  const actual = head(read(PROFILE_ROUTE));
  assert.equal(actual.title, expected.title);
  assert.equal(actual.canonical, expected.canonical);
  for (const [key, value] of Object.entries(expected.tags)) assert.equal(actual.tags[key], value, key);
  const rootLayoutTags = [
    "application-name", "author", "creator", "publisher", "category", "mobile-web-app-capable",
    "apple-mobile-web-app-title", "apple-mobile-web-app-status-bar-style", "msapplication-TileColor", "og:locale",
  ];
  assert.deepEqual(
    Object.keys(actual.tags).filter((key) => !(key in expected.tags)).sort(),
    [...rootLayoutTags].sort(),
    "only the CURRENT root layout metadata is added on top of generateMetadata",
  );
});

test("T03: site buildPageMetadata matches CURRENT for fallback, long, blank and absolute inputs", () => {
  const cases = [
    { title: "No image", description: null, path: "/event/x" },
    { title: "  Blank  ", description: "   ", path: "/user/y", ogType: "profile" },
    { title: "Long", description: `${"あ".repeat(170)}\n\n end`, path: "/v", image: "https://cdn.example.com/a.png", ogType: "video.other" },
    { title: "Rel", description: "a\tb", path: "/v2", image: "/brand/flamenode-icon-512.png" },
  ];
  for (const input of cases) {
    const md = current.buildPageMetadata(input);
    const mine = site.buildPageMetadata(input);
    const [image] = md.openGraph.images;
    assert.deepEqual(
      { title: mine.title, description: mine.description, canonical: mine.canonical, ogType: mine.ogType, image: mine.image },
      {
        title: md.title,
        description: md.description,
        canonical: md.alternates.canonical,
        ogType: md.openGraph.type,
        image: Object.fromEntries(Object.entries({ url: image.url, alt: image.alt, width: image.width, height: image.height, type: image.type }).filter(([, v]) => v !== undefined)),
      },
      input.title,
    );
  }
});

test("T04: video paths do not collide with fixed routes, reserved slugs or assets", () => {
  for (const id of [VIDEO_ID_ROUTE, VIDEO_YT_ROUTE, VIDEO_PLAIN_ROUTE]) {
    assert.equal(RESERVED_ROOT_SLUGS.has(id.toLowerCase()), false, id);
    assert.equal(RESERVED_ASSET_PATHS.has(id.toLowerCase()), false, id);
  }
  // The video pages exist at both slugs and no fixed-route folder was shadowed by them.
  for (const id of [VIDEO_ID_ROUTE, VIDEO_YT_ROUTE]) assert.ok(fs.existsSync(path.join(dist, id, "index.html")), id);
  // Fixed folders are served by their own route files, not by `[id].astro`.
  assert.match(read(EVENT_ROUTE), /class="[^"]*\bed-/);
  assert.match(read(PROFILE_ROUTE), /class="[^"]*\bpf-head\b/);
});

test("pages are static HTML with the shared CSS; the video, event and creator pages have only JSON-LD and Astro island hydration scripts", () => {
  for (const route of [VIDEO_YT_ROUTE, VIDEO_ID_ROUTE, VIDEO_PLAIN_ROUTE, EVENT_ROUTE, PROFILE_ROUTE]) {
    const html = read(route);
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]);
    assert.ok(scripts.some((a) => /application\/ld\+json/.test(a)), `${route}: JSON-LD`);
    assert.ok(scripts.every((a) => /application\/ld\+json/.test(a) || /\bsrc="\/_astro\//.test(a) || /\btype="module"/.test(a) || a.trim() === ""), `only JSON-LD and island hydration: ${scripts.join(" | ")}`);
    assert.match(html, /<astro-island\b/, route);
    const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
    assert.equal(links.length, 1, route);
    const css = fs.readFileSync(path.join(dist, links[0]), "utf8");
    // One rule from each of tokens.css, layout.css, components.css, screens.css.
    for (const marker of ["--lime-500:", ".hd2{", ".fn-row{", ".vd-layout"]) assert.ok(css.includes(marker), `${route} CSS lacks ${marker}`);
  }
});

test("every image has an alt attribute (decorative avatars/posters use alt=\"\" as CURRENT UserAvatar/YoutubePlayer)", () => {
  for (const route of [VIDEO_YT_ROUTE, VIDEO_ID_ROUTE, VIDEO_PLAIN_ROUTE, EVENT_ROUTE, PROFILE_ROUTE]) {
    for (const img of read(route).matchAll(/<img\b[^>]*>/g)) assert.match(img[0], /\balt="[^"]*"/, `${route}: ${img[0]}`);
  }
  assert.match(read(EVENT_ROUTE), /<img[^>]*alt="FlameNode Autumn Festival 2026 メインビジュアル"/);
});

test("creator pagination links keep CURRENT query names (worksPage / collabPage)", async () => {
  const { creatorScreenData } = await import("./publicPages.ts");
  const data = creatorScreenData(user);
  assert.equal(data.works.buildHref(1), "/user/rep_creator");
  assert.equal(data.works.buildHref(2), "/user/rep_creator?worksPage=2");
  assert.equal(data.collabs.buildHref(3), "/user/rep_creator?collabPage=3");
});

test("video author block follows CURRENT: JST date, public-profile link only when allowed", async () => {
  const { videoScreenData } = await import("./publicPages.ts");
  const data = videoScreenData(video);
  assert.equal(data.publishedLabel, "2026/10/17");
  assert.equal(data.creator.profileHref, "/user/rep_creator");
  assert.equal(videoScreenData({ ...video, creatorHasPublicProfile: undefined }).creator.profileHref, null);
  assert.equal(videoScreenData({ ...video, creatorName: "  " }).creator.name, "作者未設定");
});

test("event status badge follows CURRENT app/(public)/event/[id]/page.tsx:234-236, never the Badge default DRAFT", async () => {
  const { eventScreenData } = await import("./publicPages.ts");
  const { EventDetailView } = await import("@flamenode/ui");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const render = (snapshot) => renderToStaticMarkup(React.createElement(EventDetailView, { event: eventScreenData(snapshot) }));
  // Snapshot label as written by the build; the CURRENT pill has one accent style for every status.
  const html = render(event);
  assert.doesNotMatch(html, /DRAFT/);
  assert.match(html, /<span class="fn-status fn-status--public" data-status="public"><span>開始前<\/span><\/span>/);
  // No label in the snapshot: no dates to tell open / ended, so no pill rather than a guess or DRAFT.
  for (const statusLabel of [undefined, ""]) {
    const bare = render({ kind: "event", id: "e1", title: "T", statusLabel });
    assert.doesNotMatch(bare, /DRAFT/);
    assert.doesNotMatch(bare, /class="fn-status\b/);
  }
  // The MIG-0502 event page is built from the event fixture (entry window open until 2100): the same pill, 募集期間中.
  assert.match(read(EVENT_ROUTE), /<span class="fn-status fn-status--public" data-status="public"><span>募集期間中<\/span><\/span>/);
});

test("MIG-0510: representative page URLs and playback state reject malformed YouTube IDs", () => {
  const siteOrigin = "https://flamenode.net";
  for (const invalid of ["/outside.example", "//outside.example", "https://outside.example/watch?v=AAAAAAAAAAA", "javascript:alert(1)", "not-a-youtube-id"]) {
    const data = { ...video, youtubeVideoId: invalid };
    assert.deepEqual(videoPaths(data), [video.id], "invalid YouTube aliases must not create extra public paths");
    const metadata = videoMetadata(data);
    assert.equal(metadata.canonical, siteOrigin + "/" + video.id);
    assert.equal(new URL(metadata.canonical).origin, siteOrigin);
    assert.notEqual(metadata.image.url, siteOrigin + "/api/youtube-thumbnail/" + invalid + "/maxresdefault");
    const props = videoScreenData(data);
    assert.equal(props.hasYoutube, false);
    assert.equal(props.thumbnailUrl, null);
  }

  const fullUrl = { ...video, youtubeVideoId: "https://youtu.be/AAAAAAAAAAA?si=example" };
  assert.deepEqual(videoPaths(fullUrl), [video.id, "AAAAAAAAAAA"]);
  assert.equal(videoMetadata(fullUrl).canonical, siteOrigin + "/AAAAAAAAAAA");
  assert.equal(videoScreenData(fullUrl).thumbnailUrl, "/api/youtube-thumbnail/AAAAAAAAAAA/hqdefault");
  assert.equal(videoScreenData(fullUrl).hasYoutube, true);

  const missing = { ...video, youtubeVideoId: null };
  assert.deepEqual(videoPaths(missing), [video.id]);
  assert.equal(videoMetadata(missing).canonical, siteOrigin + "/" + video.id);
  assert.equal(videoScreenData(missing).hasYoutube, false);
});

test("MIG-0403 SEO metadata truncation preserves emoji and CURRENT parity", () => {
  const prefix = "A".repeat(156);
  for (const description of [
    prefix + "🚀" + "x".repeat(12),
    "A".repeat(155) + "🚀" + "x".repeat(12),
  ]) {
    const actual = site.buildPageMetadata({ title: "作品", description, path: "/about" }).description;
    const expected = current.compactText(description);
    assert.equal(actual, expected);
    assert.doesNotMatch(actual, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    assert.ok(actual.length <= 160);
  }
});

test("MIG-0511/MIG-0504: every built internal profile link targets an emitted route", () => {
  const htmlFiles = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name.endsWith(".html")) htmlFiles.push(file);
    }
  };
  visit(dist);
  assert.ok(htmlFiles.length > 0, "Astro build must emit HTML before route inventory checks");

  const assertTarget = (source, id, portfolio) => {
    const target = portfolio
      ? path.join(dist, "user", id, "portfolio", "index.html")
      : path.join(dist, "user", id, "index.html");
    assert.ok(fs.existsSync(target),
      path.relative(dist, source) + " references missing /user/" + id + (portfolio ? "/portfolio" : ""));
  };
  const hrefPattern = /href=["'](?:https:\/\/flamenode\.net)?\/user\/([a-z0-9_]{1,20})(\/portfolio)?\/?(?:[?#][^"']*)?["']/g;
  const jsonLdPattern = /"(?:url|href)"\s*:\s*"https:\/\/flamenode\.net\/user\/([a-z0-9_]{1,20})(\/portfolio)?\/?"/g;
  for (const file of htmlFiles) {
    const html = fs.readFileSync(file, "utf8");
    for (const match of html.matchAll(hrefPattern)) assertTarget(file, match[1], Boolean(match[2]));
    for (const match of html.matchAll(jsonLdPattern)) assertTarget(file, match[1], Boolean(match[2]));
  }
});

