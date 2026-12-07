// MIG-0502 characterization: /event, /event/[id], /event/[id]/slots, /event/[id]/release on Astro against the
// CURRENT Next pages (query keys, texts, links, head, Event JSON-LD, zero-slot redirect, private fences) and the
// browser Islands (query filter, live slots, degraded read, hash mode).
// Run `npm run build -w @flamenode/ui && npm run build -w @flamenode/site` first (HTML tests read apps/site/dist).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { afterEach } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://flamenode.net/event" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom.window : dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);

const React = (await import("react")).default;
const client = await import("react-dom/client");
const liveRoots = [];
const createRoot = (...a) => { const r = client.createRoot(...a); liveRoots.push(r); return r; };
const hydrateRoot = (...a) => { const r = client.hydrateRoot(...a); liveRoots.push(r); return r; };
// A failed assertion must not leave a mounted Island (its refresh timer would keep the process alive).
afterEach(async () => {
  for (const r of liveRoots.splice(0)) {
    try {
      await React.act(async () => r.unmount());
    } catch {
      /* already unmounted */
    }
  }
});
const { renderToString } = await import("react-dom/server");
const { act } = React;
const h = React.createElement;

const { loadEventBuildData, buildEventDataFromPayloads } = await import("../apps/site/src/lib/eventData.ts");
const { parseEventsQuery, buildEventsIndexModel } = await import("../apps/site/src/lib/eventIndex.ts");
const { buildEventDetailData, buildEventJsonLd, eventIslandDetail, getDayMetric, formatEventRange } = await import("../apps/site/src/lib/eventDetail.ts");
// Test-only reference for CURRENT EventRecruitCard projection; never imported into the browser Island.
const { toRecruit: topRecruitReference } = await import("../apps/site/src/lib/topData.ts");
const { buildEventSlotsModel } = await import("../apps/site/src/lib/eventSlots.ts");
const { buildEventReleaseModel, formatDateKey, formatTime } = await import("../apps/site/src/lib/eventRelease.ts");
const { parseLiveSlots, fetchLiveSlots } = await import("../apps/site/src/lib/liveSlots.ts");
const { eventSlotsRedirectLines, mergeEventRedirects } = await import("../apps/site/src/integrations/eventRedirects.ts");
const { buildPageHead } = await import("../apps/site/src/lib/pageHead.ts");
// test:unit runs before the ui build, so the Islands (which import @flamenode/ui) load only when packages/ui/dist exists;
// the CI REQUIRE_BUILT step fails instead of skipping.
const uiBuilt = fs.existsSync(path.resolve("packages/ui/dist/index.js"));
const skipUi = uiBuilt ? false : "packages/ui/dist missing: build @flamenode/ui first";
const { EventsIndexIsland } = uiBuilt ? await import("../apps/site/src/components/EventsIndexIsland.ts") : {};
const { EventDetailIsland } = uiBuilt ? await import("../apps/site/src/components/EventDetailIsland.ts") : {};
const { EventSlotsIsland } = uiBuilt ? await import("../apps/site/src/components/EventSlotsIsland.ts") : {};
const { EventSlotsView } = uiBuilt ? await import("@flamenode/ui") : {};
const { EventReleaseIsland, modeFromHash } = uiBuilt ? await import("../apps/site/src/components/EventReleaseIsland.ts") : {};

const DIST = path.resolve("apps/site/dist");
const built = fs.existsSync(path.join(DIST, "event/index.html")) && fs.existsSync(path.join(DIST, "event/autumn-collab-2026/index.html"));
const skip = built ? false : "apps/site/dist missing: build @flamenode/site first";
if (process.env.REQUIRE_BUILT && (skip || skipUi)) throw new Error("REQUIRE_BUILT is set but " + (skip || skipUi));
const load = (rel) => new JSDOM(fs.readFileSync(path.join(DIST, rel), "utf-8")).window.document;
const meta = (doc, sel) => doc.querySelector(sel)?.getAttribute("content");
const text = (el) => el.textContent.replace(/\s+/g, " ").trim();
const read = (p) => fs.readFileSync(p, "utf-8");

const data = await loadEventBuildData({});
const NOW = 1_800_000_000; // 2027-01-15: every fixture event is either ended (2020) or scheduled (2100).
const T2100 = 4_102_444_800;
const detailOf = (id) => data.details.get(id);

const indexSrc = read("app/(public)/event/EventIndexView.tsx");
const detailSrc = read("app/(public)/event/[id]/page.tsx");
const slotsSrc = read("app/(public)/event/[id]/slots/page.tsx");
const releaseSrc = read("app/(public)/event/[id]/release/ReleaseView.tsx");

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  return container;
}
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

// ---------- data fences (T03) ----------
test("data: private and unknown events produce no page object; fixtures normalize through CURRENT cores", () => {
  assert.deepEqual([...data.details.keys()].sort(), ["autumn-collab-2026", "no-slot-event-2100", "past-event-2020"]);
  assert.ok(!data.details.has("draft-secret-event"));
  assert.ok(!data.index.events.some((e) => e.id === "draft-secret-event"));
  assert.ok(!data.index.groupSections.flatMap((g) => g.events).some((e) => e.id === "draft-secret-event"));
  assert.deepEqual([...data.releases.keys()].sort(), ["autumn-collab-2026", "past-event-2020"]);
  // a release whose key and payload id disagree is not a page
  const mismatch = buildEventDataFromPayloads({
    source: "snapshot",
    index: null,
    details: { other: { event: { id: "x", title: "t", visibility_status: "public" } } },
    releases: {},
  });
  assert.equal(mismatch.details.size, 0);
  assert.equal(mismatch.index, null);
});

// ---------- U01 /event: query keys (G03) ----------
test("U01 query keys: value, empty and unknown for q / status / sort (CURRENT reads only these three)", () => {
  assert.deepEqual(parseEventsQuery("?q=%20abc%20&status=open&sort=deadline"), { q: "abc", status: "open", sort: "deadline" });
  assert.deepEqual(parseEventsQuery("?q=&status=&sort="), { q: "", status: "all", sort: "priority" });
  assert.deepEqual(parseEventsQuery("?status=zzz&sort=zzz&foo=1"), { q: "", status: "all", sort: "priority" });
  assert.deepEqual(parseEventsQuery(""), { q: "", status: "all", sort: "priority" });
  // D-13-32: CURRENT throws on duplicate array query keys; TARGET consistently takes the first.
  assert.deepEqual(parseEventsQuery("?q=a&q=b&status=open&status=ended"), { q: "a", status: "open", sort: "priority" });
  assert.deepEqual(parseEventsQuery("?status=ended&sort=new"), { q: "", status: "ended", sort: "new" });
  assert.deepEqual(parseEventsQuery("?status=upcoming&sort=start"), { q: "", status: "upcoming", sort: "start" });
  // CURRENT parse functions accept exactly these values
  for (const v of ["all", "open", "upcoming", "ended", "deadline", "start", "new"]) assert.ok(indexSrc.includes(`"${v}"`), v);
});

test("U01 result set for each key equals CURRENT's rules (hand-derived from the fixtures at a fixed clock)", () => {
  const titles = (model) => model.sections.flatMap((s) => s.events.map((e) => e.title));
  const base = buildEventsIndexModel(data.index, parseEventsQuery(""), NOW);
  assert.equal(base.hasActiveFilter, false);
  assert.deepEqual(base.sections.map((s) => [s.title, s.events.map((e) => e.id)]), [
    ["合作", ["autumn-collab-2026", "past-event-2020"]],
    ["その他のイベント", ["no-slot-event-2100"]],
  ]);
  assert.equal(base.sections[0].anchorId, "event-group-autumn");
  assert.equal(base.sections[0].subtitle, "ジャンル");
  assert.equal(base.total, 3);

  const ended = buildEventsIndexModel(data.index, parseEventsQuery("?status=ended"), NOW);
  assert.deepEqual(ended.sections.map((s) => [s.title, s.count, s.events.map((e) => e.id)]), [["検索結果", "01", ["past-event-2020"]]]);
  const upcoming = buildEventsIndexModel(data.index, parseEventsQuery("?status=upcoming"), NOW);
  assert.deepEqual(upcoming.sections[0].events.map((e) => e.id), ["no-slot-event-2100", "autumn-collab-2026"], "priority = start time ascending");
  const open = buildEventsIndexModel(data.index, parseEventsQuery("?status=open"), NOW);
  assert.deepEqual(open.sections[0].events.map((e) => e.id), ["autumn-collab-2026"]);

  // q matches operator names (not shown on cards), explanation, and group name/description
  assert.deepEqual(titles(buildEventsIndexModel(data.index, parseEventsQuery("?q=新概念"), NOW)), ["FlameNode Autumn Festival 2026"]);
  assert.deepEqual(titles(buildEventsIndexModel(data.index, parseEventsQuery("?q=%E7%B5%82%E4%BA%86%E6%B8%88%E3%81%BF"), NOW)), ["年越し合作 2020"]);
  assert.deepEqual(titles(buildEventsIndexModel(data.index, parseEventsQuery("?q=合作イベントのまとめ"), NOW)), ["FlameNode Autumn Festival 2026", "年越し合作 2020"]);
  assert.deepEqual(titles(buildEventsIndexModel(data.index, parseEventsQuery("?q=AUTUMN"), NOW)), ["FlameNode Autumn Festival 2026"]);

  // sort: new = start desc; start = start asc; deadline = entry end asc with missing last
  const order = (s) => buildEventsIndexModel(data.index, parseEventsQuery(`?sort=${s}`), NOW).sections[0].events.map((e) => e.id);
  assert.deepEqual(order("new"), ["autumn-collab-2026", "no-slot-event-2100", "past-event-2020"]);
  assert.deepEqual(order("start"), ["past-event-2020", "no-slot-event-2100", "autumn-collab-2026"]);
  // CURRENT quirk kept: normalizeUnix(null) is 0 (Number(null)), so events without an entry deadline sort first.
  assert.deepEqual(order("deadline"), ["no-slot-event-2100", "past-event-2020", "autumn-collab-2026"]);
  // empty value / unknown value = the default view
  assert.equal(buildEventsIndexModel(data.index, parseEventsQuery("?q=&sort=bogus&status=bogus"), NOW).hasActiveFilter, false);

  // empty / unavailable messages (CURRENT literals)
  const none = buildEventsIndexModel(data.index, parseEventsQuery("?q=zzzzzz"), NOW);
  assert.equal(none.emptyMessage, "条件に合うイベントが見つかりませんでした。");
  assert.equal(buildEventsIndexModel(null, parseEventsQuery(""), NOW).emptyMessage, "公開イベント一覧を一時的に表示できません。");
  assert.equal(buildEventsIndexModel({ events: [], groupSections: [], generatedAt: null }, parseEventsQuery(""), NOW).emptyMessage, "表示できるイベントがまだありません。");
  for (const literal of ["条件に合うイベントが見つかりませんでした。", "公開イベント一覧を一時的に表示できません。", "表示できるイベントがまだありません。", "検索結果", "その他のイベント", "募集中", "開催前", "開催済み", "このグループに表示できるイベントはまだありません。", "イベントを探す", "イベント名・説明・公開運営者を検索", "応募締切順", "おすすめ順", "開始日順", "新着順"]) {
    assert.ok(indexSrc.includes(literal), `CURRENT has ${literal}`);
  }
});

test("U01 status chips keep the other keys in their href (CURRENT chip hrefs)", () => {
  const model = buildEventsIndexModel(data.index, parseEventsQuery("?q=abc&sort=new"), NOW);
  assert.deepEqual(model.chips.map((c) => [c.label, c.href, c.active]), [
    ["すべて", "/event?q=abc&sort=new", true],
    ["受付中", "/event?q=abc&status=open&sort=new", false],
    ["開催前", "/event?q=abc&status=upcoming&sort=new", false],
    ["終了済み", "/event?q=abc&status=ended&sort=new", false],
  ]);
  assert.equal(model.showReset, true);
  assert.equal(buildEventsIndexModel(data.index, parseEventsQuery(""), NOW).chips[0].href, "/event");
});

test("U01 /event built HTML: default view, GET form, anchors, no private event", { skip }, () => {
  const doc = load("event/index.html");
  assert.equal(doc.title, "イベント | FlameNode");
  assert.equal(meta(doc, 'meta[name="description"]'), "FlameNodeで開催中・開催予定・アーカイブ済みの映像イベントを探せます。");
  assert.equal(doc.querySelector('link[rel="canonical"]').getAttribute("href"), "https://flamenode.net/event");
  const form = doc.querySelector("main form[role=search]");
  assert.equal(form.getAttribute("method"), "get");
  assert.equal(form.getAttribute("action"), "/event");
  assert.match(read("packages/ui/src/screens/EventsIndexView.tsx"), /<ImeSafeGetForm role="search" method="get" action="\/event"/, "IME-safe form keeps native GET contract");
  assert.deepEqual([...form.querySelectorAll("[name]")].map((e) => e.getAttribute("name")), ["q", "status", "sort"]);
  assert.ok(doc.getElementById("event-group-autumn"), "group anchor for /groups/:slug redirects");
  const main = text(doc.querySelector("main"));
  assert.ok(main.includes("イベントを探す") && main.includes("3 events"));
  for (const t of ["FlameNode Autumn Festival 2026", "年越し合作 2020", "枠なしイベント", "その他のイベント"]) assert.ok(main.includes(t), t);
  assert.ok(!main.includes("下書きイベント"));
  const hrefs = [...doc.querySelectorAll("main a.ev-visual")].map((a) => a.getAttribute("href")).sort();
  assert.deepEqual(hrefs, ["/event/autumn-collab-2026", "/event/no-slot-event-2100", "/event/past-event-2020"]);
  assert.deepEqual([...doc.querySelectorAll(".seg a")].map((a) => a.getAttribute("href")), ["/event", "/event?status=open", "/event?status=upcoming", "/event?status=ended"]);
});

test("T04 /event search: ImeSafeGetForm data-fn-ime-composing contract and the native GET URL (D-13-39)", { skip: skipUi }, async (t) => {
  const { EventsIndexView, AdapterProvider, IME_COMPOSING_ATTR } = await import("@flamenode/ui");
  assert.equal(IME_COMPOSING_ATTR, "data-fn-ime-composing");
  const pushed = [];
  const navigator = { push: (href) => pushed.push(href), replace() {}, back() {} };
  // navigateGetForm reads the form with the global FormData: use jsdom's, as a browser would.
  const nodeFormData = globalThis.FormData;
  globalThis.FormData = dom.window.FormData;
  t.after(() => { globalThis.FormData = nodeFormData; });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const model = buildEventsIndexModel(data.index, parseEventsQuery(""), NOW);
  await act(async () => root.render(h(AdapterProvider, { navigator }, h(EventsIndexView, { model }))));
  const form = container.querySelector("main form[role=search]");
  assert.equal(form.getAttribute("method"), "get");
  assert.equal(form.getAttribute("action"), "/event");
  const input = form.querySelector('input[name="q"]');
  input.value = "秋";
  const submit = () => act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
  await act(async () => input.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true })));
  assert.ok(form.hasAttribute("data-fn-ime-composing"), "composing marker set on compositionstart");
  await submit();
  assert.deepEqual(pushed, [], "no search while the IME is composing");
  await act(async () => {
    // compositionend and the confirming Enter's submit arrive in the same task: still blocked
    input.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true }));
    form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(pushed, []);
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  assert.equal(form.hasAttribute("data-fn-ime-composing"), false, "marker cleared after compositionend");
  await submit();
  // Same URL a native GET submit of this form produces (action + its named controls in document order).
  const native = "/event?" + new dom.window.URLSearchParams(new dom.window.FormData(form)).toString();
  assert.deepEqual(pushed, [native]);
  assert.match(native, /^\/event\?q=%E7%A7%8B&status=all&sort=priority$/);
  await act(async () => root.unmount());
  container.remove();
});

test("T03 private events leave no trace in any built file", { skip }, () => {
  for (const file of walk(DIST)) {
    if (!/\.(html|txt|json|js|css)$|_redirects$/.test(file)) continue;
    const body = read(file);
    for (const needle of ["draft-secret-event", "下書きイベント", "vid-private", "非公開の作品"]) {
      assert.ok(!body.includes(needle), `${needle} in ${path.relative(DIST, file)}`);
    }
  }
  assert.ok(!fs.existsSync(path.join(DIST, "event/draft-secret-event")));
});

// ---------- U02 /event/[id] ----------
test("U02 head: title/description/canonical/OGP follow CURRENT buildPageMetadata (image = img_url)", { skip }, () => {
  const doc = load("event/autumn-collab-2026/index.html");
  assert.equal(doc.title, "FlameNode Autumn Festival 2026 | FlameNode");
  assert.equal(meta(doc, 'meta[name="description"]'), "秋の音楽・動画クリエイター合同コラボレーションイベント。 1枠5分で連続上映します。");
  assert.equal(doc.querySelector('link[rel="canonical"]').getAttribute("href"), "https://flamenode.net/event/autumn-collab-2026");
  assert.equal(meta(doc, 'meta[property="og:type"]'), "website");
  assert.equal(meta(doc, 'meta[property="og:image"]'), "https://flamenode.net/brand/banner.png");
  assert.equal(meta(doc, 'meta[property="og:image:alt"]'), "FlameNode Autumn Festival 2026");
  assert.equal(doc.querySelector('meta[property="og:image:width"]'), null, "custom image has no width/height (CURRENT)");
  assert.equal(meta(doc, 'meta[name="twitter:image"]'), "https://flamenode.net/brand/banner.png");
  assert.equal(meta(doc, 'meta[name="robots"]'), "index, follow");
  assert.ok(detailSrc.includes("image: event.img_url ?? event.icon_url"));
  // no image -> brand card with size
  const plain = load("event/past-event-2020/index.html");
  assert.equal(meta(plain, 'meta[property="og:image"]'), "https://flamenode.net/brand/flamenode-social-card.png");
  assert.equal(meta(plain, 'meta[property="og:image:width"]'), "1200");
  assert.equal(buildPageHead({ path: "/x", title: "t", image: "/a.png" }).ogImage, "https://flamenode.net/a.png");
});

test("U07 G06 Event JSON-LD deep-equals CURRENT's eventJsonLd", { skip }, () => {
  const doc = load("event/autumn-collab-2026/index.html");
  const scripts = [...doc.querySelectorAll('script[type="application/ld+json"]')].filter((s) => !s.id);
  assert.equal(scripts.length, 1);
  const actual = JSON.parse(scripts[0].textContent);
  const event = data.details.get("autumn-collab-2026").event;
  const expected = JSON.parse(
    JSON.stringify({
      "@context": "https://schema.org",
      "@type": "Event",
      name: "FlameNode Autumn Festival 2026",
      description: "秋の音楽・動画クリエイター合同コラボレーションイベント。 1枠5分で連続上映します。",
      url: "https://flamenode.net/event/autumn-collab-2026",
      image: ["https://flamenode.net/brand/banner.png"],
      startDate: new Date(event.start_time * 1000).toISOString(),
      endDate: new Date(event.end_time * 1000).toISOString(),
      eventAttendanceMode: "https://schema.org/OnlineEventAttendanceMode",
      location: { "@type": "VirtualLocation", url: "https://flamenode.net/event/autumn-collab-2026" },
      organizer: { "@type": "Organization", name: "FlameNode", url: "https://flamenode.net/" },
    }),
  );
  assert.deepEqual(actual, expected);
  assert.deepEqual(JSON.parse(JSON.stringify(buildEventJsonLd(event))), expected);
  // every key of CURRENT's literal is present
  for (const key of ["eventAttendanceMode", "VirtualLocation", "organizer", "startDate", "endDate", "OnlineEventAttendanceMode"]) assert.ok(detailSrc.includes(key), key);
  // an event with no times / no image drops those keys, as JSON.stringify drops undefined
  const bare = JSON.parse(JSON.stringify(buildEventJsonLd(data.details.get("no-slot-event-2100").event)));
  assert.equal("image" in bare, false);
  assert.ok(bare.startDate);
});

test("U02 detail body: CURRENT texts, links and no slot state in the static HTML", { skip }, () => {
  const doc = load("event/autumn-collab-2026/index.html");
  const main = text(doc.querySelector("main"));
  for (const t of ["枠を確保する", "YouTube再生リスト", "ガイドライン", "イベント概要", "上映枠", "投稿", "日程", "運営", "募集期間", "投稿期間", "【文字PV】スチールワンダー", "模範囚"]) assert.ok(main.includes(t), t);
  assert.ok(!main.includes("非公開の作品"));
  // Astro serializes client:load props in its HTML: layout-only, not just hidden from visible text.
  const islandProps = [...doc.querySelectorAll("astro-island")].find((el) => el.getAttribute("component-url")?.includes("EventDetailIsland"))?.getAttribute("props");
  assert.ok(islandProps, "detail Island serialized props must exist");
  for (const secret of ["slotSummary", "reserved", "submitted"]) assert.ok(!islandProps.includes(secret), `${secret} leaked into static detail Island props`);
  const hrefs = [...doc.querySelectorAll("main a")].map((a) => a.getAttribute("href"));
  assert.ok(hrefs.includes("/event/autumn-collab-2026/slots"));
  assert.ok(hrefs.includes("/rules"));
  assert.ok(hrefs.includes("https://www.youtube.com/playlist?list=PLabcdefghijklmnop"));
  assert.ok(hrefs.includes("/dKw1xV41f8s?playlist=autumn-collab-2026"), "youtube id link");
  assert.ok(hrefs.includes("/vid-bbb?playlist=autumn-collab-2026"), "internal id link");
  assert.ok(hrefs.includes("/list?event=autumn-collab-2026"), "total 12 > 2 shown");
  // The fixture marks the staff profile public but has no emitted user page.
  // Keep the credit and external X link, not a broken internal profile link.
  assert.equal(fs.existsSync(path.join(DIST, "user/shingainen/index.html")), false);
  assert.ok(!hrefs.includes("/user/shingainen"), "missing staff profile route must not be linked");
  assert.ok(main.includes("新概念"), "staff credit remains visible");
  assert.ok(!hrefs.includes("/user/stick_nori"));
  assert.ok(hrefs.includes("https://x.com/shingainen"));
  // The active public event has CURRENT recruit CTA and accent; ended event has neither.
  assert.match(doc.querySelector(".p-root").getAttribute("style"), /--event-accent:/);
  assert.ok(doc.querySelector(".tp-rec[data-kind=entry]"));
  assert.equal(doc.querySelector(".tp-rec .fn-btn--primary")?.getAttribute("href"), "/event/autumn-collab-2026/slots");
  assert.ok(main.includes("募集締切まで"));
  const pastDoc = load("event/past-event-2020/index.html");
  assert.equal(pastDoc.querySelector(".p-root").getAttribute("style"), null);
  assert.equal(pastDoc.querySelector(".tp-rec"), null);
  // slot state is not baked: counts are placeholders until the live read
  assert.ok(main.includes("– / 4"));
  assert.equal(doc.querySelectorAll('[role="meter"]').length, 0);
  assert.ok(detailSrc.includes("EVENT_VIDEO_DISPLAY_LIMIT = 8"));
  const plain = text(load("event/past-event-2020/index.html").querySelector("main"));
  assert.ok(!plain.includes("枠を確保する") && plain.includes("終了済"));
  const noSlots = load("event/no-slot-event-2100/index.html");
  assert.ok(!text(noSlots.querySelector("main")).includes("上映枠"), "CURRENT hides the slot summary when there are no slots");
});

test("U02 model: status, entry action, day metric, slot parts follow CURRENT", () => {
  const detail = detailOf("autumn-collab-2026");
  assert.equal(detail.slots[0].status, "reserved", "source fixture has a reservation state to protect");
  const safeDetail = eventIslandDetail(detail);
  assert.equal("slotSummary" in safeDetail, false);
  assert.deepEqual(safeDetail.slots[0], { id: "s1", start_time: detail.slots[0].start_time, sort_order: 0 });
  assert.equal("status" in safeDetail.slots[0], false);
  const open = buildEventDetailData(safeDetail, NOW);
  assert.equal(open.statusLabel, "募集期間中");
  assert.equal(open.entryAction, "reserve");
  assert.equal(open.recruit?.ctaLabel, "枠を確保する");
  const parityFields = ["statusLabel", "kind", "countdownHeading", "countdownRange", "countdownValue", "countdownUnit", "slotFilled", "slotTotal"];
  const reference = topRecruitReference(detail.event, undefined, NOW);
  for (const field of parityFields) assert.deepEqual(open.recruit?.[field], reference[field], "CURRENT recruit parity: " + field);
  assert.equal(open.recruit?.slotTotal, null, "SSG must not include live slot totals");
  assert.equal(open.recruit?.slotFilled, null, "SSG must not include live fill");
  assert.ok(open.accentStyle?.["--event-accent"]);
  const allFilled = { slots: detail.slots.map((slot) => ({ id: slot.id, status: "reserved" })) };
  const fullRecruit = buildEventDetailData(detail, NOW, allFilled).recruit;
  assert.equal(fullRecruit?.statusLabel, "満枠");
  const fullReference = topRecruitReference(detail.event, { available: 0, total: detail.slots.length }, NOW);
  for (const field of parityFields) assert.deepEqual(fullRecruit?.[field], fullReference[field], "RH-020 full recruit parity: " + field);
  assert.deepEqual(open.dayMetric, { label: "投稿期間まで", days: Math.ceil((detail.event.start_time - NOW) / 86400) });
  assert.deepEqual(open.slotParts.map((p) => [p.label, p.total, p.filled]), [["第1部", 2, null], ["第2部", 2, null]]);
  assert.equal(open.slotFilled, null);
  assert.deepEqual(open.schedule.map((r) => r.label), ["募集期間", "投稿期間"]);
  const live = { slots: [{ id: "s1", status: "reserved" }, { id: "s2", status: "available" }, { id: "s3", status: "submitted" }] };
  const withLive = buildEventDetailData(detail, NOW, live);
  assert.deepEqual(withLive.slotParts.map((p) => p.filled), [1, 1]);
  assert.equal(withLive.slotFilled, 2);
  // post period (entry closed, not started) -> submit
  const post = { ...detail, event: { ...detail.event, entry_end_time: NOW - 10 } };
  assert.equal(buildEventDetailData(post, NOW).entryAction, "submit");
  assert.equal(buildEventDetailData(post, NOW).recruit?.ctaHref, "/entry");
  assert.equal(buildEventDetailData(post, NOW).recruit?.ctaLabel, "作品を提出する");
  assert.equal(buildEventDetailData(post, NOW).statusLabel, "開始前");
  assert.equal(buildEventDetailData(detailOf("past-event-2020"), NOW).statusLabel, "終了済");
  assert.equal(buildEventDetailData(detailOf("past-event-2020"), NOW).entryAction, null);
  assert.equal(buildEventDetailData(detailOf("past-event-2020"), NOW).recruit, null);
  assert.equal(buildEventDetailData(detailOf("past-event-2020"), NOW).accentStyle, undefined);
  assert.deepEqual(getDayMetric(detailOf("past-event-2020").event, NOW), { label: "終了", days: 0 });
  assert.equal(formatEventRange(null, null), "-");
  assert.equal(buildEventDetailData(detail, NOW).videos.length, 2);
  assert.match(buildEventDetailData(detail, NOW).videos[0].metaLabel, /公開$/, "publication time on scheduled events");
  assert.equal(buildEventDetailData(detailOf("past-event-2020"), NOW).videos.length, 0);
});

// Differential T02: the browser-safe `detailRecruit` copy in eventDetail.ts against the CURRENT component itself.
// CURRENT `src/components/layout/EventRecruitCard.tsx` is bundled with esbuild (next/link -> plain <a>; `@/` -> src/,
// `@/lib/utils/eventStatus` -> its pure `eventStatusCore` re-export so drizzle is not loaded) and rendered at a
// fixed clock. The CTA props are CURRENT `app/(public)/event/[id]/page.tsx:269-277` (guarded by a source match).
async function loadCurrentRecruitCard() {
  const { build } = await import("esbuild");
  const { pathToFileURL } = await import("node:url");
  const os = await import("node:os");
  const root = path.resolve(".");
  const reactPath = (await import("node:module")).createRequire(import.meta.url).resolve("react");
  const out = await build({
    stdin: { contents: `export { EventRecruitCard } from ${JSON.stringify(path.join(root, "src/components/layout/EventRecruitCard.tsx"))};`, resolveDir: root, loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "node", jsx: "transform", logLevel: "silent",
    plugins: [{
      name: "current-aliases",
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: pathToFileURL(reactPath).href, external: true }));
        b.onResolve({ filter: /^next\/link$/ }, () => ({ path: "next-link", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `import * as React from "react"; export default function Link({ href, children, prefetch: _p, ...rest }) { return React.createElement("a", { href, ...rest }, children); }`,
          resolveDir: root, loader: "js",
        }));
        b.onResolve({ filter: /^@\/lib\/utils\/eventStatus$/ }, () => ({ path: path.join(root, "src/lib/utils/eventStatusCore.ts") }));
        b.onResolve({ filter: /^@\// }, (a) => {
          const base = path.join(root, "src", a.path.slice(2));
          for (const ext of ["", ".ts", ".tsx"]) if (fs.existsSync(base + ext) && fs.statSync(base + ext).isFile()) return { path: base + ext };
          return undefined;
        });
      },
    }],
  });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mig0502-current-")), "EventRecruitCard.mjs");
  fs.writeFileSync(file, out.outputFiles[0].text);
  return (await import(pathToFileURL(file).href)).EventRecruitCard;
}

test("T02 differential: detail recruit model equals CURRENT EventRecruitCard for every state", async () => {
  assert.ok(detailSrc.includes('actionHref={inPostPeriod ? "/entry" : slotTotal > 0 ? `/event/${event.id}/slots` : undefined}'), "CURRENT CTA href expression moved");
  assert.ok(detailSrc.includes('actionLabel={inPostPeriod ? "作品を提出する" : accepting ? "枠を確保する" : slotTotal > 0 ? "枠表へ" : undefined}'), "CURRENT CTA label expression moved");
  assert.ok(detailSrc.includes('{status !== "ended" ? ('), "CURRENT shows the card only when status is not ended");
  const EventRecruitCard = await loadCurrentRecruitCard();
  const { computeEventStatus, isAcceptingEntries } = await import("../src/lib/utils/eventStatusCore.ts");
  const D = 86400;
  const base = detailOf("autumn-collab-2026");
  const at = (o) => ({ ...base.event, entry_start_time: null, entry_end_time: null, start_time: null, end_time: null, ...o });
  const scenarios = {
    before_entry: at({ entry_start_time: NOW + 5 * D, entry_end_time: NOW + 9 * D, start_time: NOW + 20 * D, end_time: NOW + 21 * D }),
    accepting: at({ entry_start_time: NOW - D, entry_end_time: NOW + 5 * D, start_time: NOW + 20 * D, end_time: NOW + 21 * D }),
    accepting_hours: at({ entry_start_time: NOW - D, entry_end_time: NOW + 5 * 3600, start_time: NOW + 20 * D, end_time: NOW + 21 * D }),
    after_entry: at({ entry_start_time: NOW - 9 * D, entry_end_time: NOW - D, start_time: NOW + 10 * D, end_time: NOW + 11 * D }),
    soon: at({ entry_start_time: NOW - 9 * D, entry_end_time: NOW - D, start_time: NOW + 2 * D, end_time: NOW + 3 * D }),
    ongoing: at({ start_time: NOW - D, end_time: NOW + D }),
    ended: at({ start_time: NOW - 3 * D, end_time: NOW - D }),
    undated: at({}),
  };
  const liveCases = {
    open: (slots) => ({ slots: slots.map((s, i) => ({ id: s.id, status: i === 0 ? "reserved" : "available" })) }),
    full: (slots) => ({ slots: slots.map((s) => ({ id: s.id, status: "reserved" })) }),
  };
  const realDateNow = Date.now;
  Date.now = () => NOW * 1000;
  try {
    let compared = 0;
    for (const [name, event] of Object.entries(scenarios)) {
      for (const slots of [base.slots, []]) {
        for (const [liveName, mkLive] of Object.entries(liveCases)) {
          const label = `${name}/${slots.length} slots/${liveName}`;
          const live = mkLive(slots);
          const model = buildEventDetailData(eventIslandDetail({ ...base, event, slots }), NOW, live).recruit;
          const status = computeEventStatus(event, NOW);
          if (status === "ended") { assert.equal(model, null, label); continue; }
          // CURRENT page inputs (page.tsx:181-195, 269-277).
          const accepting = isAcceptingEntries(event, NOW);
          const inPostPeriod = !accepting && event.entry_end_time != null && NOW >= event.entry_end_time && event.start_time != null && NOW < event.start_time;
          const slotTotal = slots.length;
          const available = live.slots.filter((s) => s.status === "available").length;
          const html = renderToString(h(EventRecruitCard, {
            event, available, total: slotTotal,
            actionHref: inPostPeriod ? "/entry" : slotTotal > 0 ? `/event/${event.id}/slots` : undefined,
            actionLabel: inPostPeriod ? "作品を提出する" : accepting ? "枠を確保する" : slotTotal > 0 ? "枠表へ" : undefined,
          }));
          const doc = new JSDOM(html).window.document;
          const q = (sel) => doc.querySelector(sel)?.textContent.trim() ?? null;
          assert.ok(model, label + ": card expected");
          assert.equal(doc.querySelector("img"), null, "CURRENT card has no image");
          assert.equal(model.imageUrl, null, label + " no card visual (CURRENT has none)");
          assert.equal(model.statusLabel, q(".fn-rec-status"), label + " status");
          assert.equal(model.kind, doc.querySelector("article").getAttribute("data-kind"), label + " kind");
          assert.equal(model.ctaHref, doc.querySelector(".fn-rec-cta").getAttribute("href"), label + " cta href");
          assert.equal(model.ctaLabel, q(".fn-rec-cta span"), label + " cta label");
          assert.equal(model.countdownHeading, q(".fn-rec-info-label"), label + " countdown heading");
          assert.equal(model.countdownRange, q(".fn-rec-info-range"), label + " countdown range");
          assert.equal(model.countdownValue ?? "—", q(".fn-rec-info-num"), label + " countdown value");
          assert.equal(model.countdownUnit, q(".fn-rec-info-unit"), label + " countdown unit");
          assert.equal(`${model.slotFilled ?? "-"}${model.slotTotal != null ? "/" + model.slotTotal : ""}`, q(".fn-rec-foot-v"), label + " slot counts");
          compared++;
        }
      }
      // Static HTML (no RH-020 yet): same card except counts are unknown, which CURRENT renders for available=null.
      const ssg = buildEventDetailData(eventIslandDetail({ ...base, event }), NOW, null).recruit;
      if (computeEventStatus(event, NOW) === "ended") continue;
      const doc = new JSDOM(renderToString(h(EventRecruitCard, { event, available: null, total: null }))).window.document;
      assert.equal(ssg.statusLabel, doc.querySelector(".fn-rec-status").textContent.trim(), name + " SSG status");
      assert.equal(ssg.countdownHeading, doc.querySelector(".fn-rec-info-label").textContent.trim(), name + " SSG heading");
      assert.deepEqual([ssg.slotFilled, ssg.slotTotal], [null, null], name + " SSG has no live counts");
    }
    assert.ok(compared >= 28, "compared " + compared);
  } finally {
    Date.now = realDateNow;
  }
});

// ---------- U03 slots + U06 zero-slot redirect (G19) ----------
test("U06 G19 zero-slot event: no slots page, `_redirects` 307 to /event/{id}; events with slots get a 200 page", { skip }, () => {
  assert.ok(!fs.existsSync(path.join(DIST, "event/no-slot-event-2100/slots")));
  assert.ok(fs.existsSync(path.join(DIST, "event/autumn-collab-2026/slots/index.html")));
  const redirects = read(path.join(DIST, "_redirects"));
  assert.ok(redirects.includes("/event/no-slot-event-2100/slots /event/no-slot-event-2100 307\n"));
  assert.ok(!redirects.includes("autumn-collab-2026"), "no redirect for an event that has slots");
  assert.ok(slotsSrc.includes("if (slotsForUi.length === 0) redirect(`/event/${event.id}`)"), "CURRENT: next/navigation redirect() = 307");
  // helper behaviour
  assert.deepEqual(eventSlotsRedirectLines([...data.details.values()]), ["/event/no-slot-event-2100/slots /event/no-slot-event-2100 307"]);
  const merged = mergeEventRedirects("/groups /event 307\n", ["/event/a/slots /event/a 307"]);
  assert.ok(merged.startsWith("/groups /event 307\n"));
  assert.equal(mergeEventRedirects(merged, ["/event/a/slots /event/a 307"]), merged, "idempotent");
  assert.equal(mergeEventRedirects(merged, []), "/groups /event 307\n", "block removed when no zero-slot events");
});

test("U03 slots built HTML: noindex, header, time grid with no slot state", { skip }, () => {
  const doc = load("event/autumn-collab-2026/slots/index.html");
  assert.equal(doc.title, "FlameNode Autumn Festival 2026 枠確保 | FlameNode");
  assert.equal(meta(doc, 'meta[name="robots"]'), "noindex, nofollow");
  const main = text(doc.querySelector("main"));
  assert.ok(main.includes("FlameNode Autumn Festival 2026 の枠確保") && main.includes("イベント詳細へ") && main.includes("埋まり枠"));
  assert.ok(main.includes("募集: "));
  assert.equal(doc.querySelectorAll(".srow2 .sl").length, 4);
  assert.equal([...doc.querySelectorAll(".srow2 .sl")].filter((e) => !e.classList.contains("pending")).length, 0, "every slot is pending: no state baked");
  assert.equal(doc.querySelectorAll(".sl.taken, .sl.open").length, 0);
  const islandProps = [...doc.querySelectorAll("astro-island")].find((el) => el.getAttribute("component-url")?.includes("EventSlotsIsland"))?.getAttribute("props");
  assert.ok(islandProps, "slots Island serialized props must exist");
  for (const secret of ["slotSummary", "reserved", "submitted"]) assert.ok(!islandProps.includes(secret), `${secret} leaked into static slots Island props`);
  assert.match(doc.querySelector(".p-root").getAttribute("style"), /--event-accent:/);
  assert.equal(doc.querySelectorAll("main button").length, 0, "no do-nothing buttons: reservation belongs to MIG-0604/0606");
  assert.deepEqual([...doc.querySelectorAll(".plabel")].map(text), ["第1部", "第2部"]);
  assert.equal(doc.querySelectorAll(".pgap").length, 1);
  assert.ok(slotsSrc.includes("noIndex: true") && slotsSrc.includes("枠確保"));
});

test("U03af slots model preserves reserved/submitted states and suppresses incomplete counts", () => {
  const detail = detailOf("autumn-collab-2026");
  const live = parseLiveSlots({ slots: [
    { id: "s1", status: "reserved", display_name: "おたこ" },
    { id: "s2", status: "available" },
    { id: "s3", status: "submitted", display_name: "提出者" },
    { id: "s4", status: "available" },
  ], truncated: false });
  const ready = buildEventSlotsModel(detail, NOW, "ready", live);
  assert.ok(ready.accentStyle?.["--event-accent"]);
  assert.equal(buildEventSlotsModel(detailOf("past-event-2020"), NOW, "loading", null).accentStyle, undefined);
  assert.deepEqual(ready.stats, { filled: 2, total: 4, ratio: 50 });
  const cells = ready.days.flatMap((d) => d.blocks).filter((b) => b.kind === "slot");
  assert.deepEqual(cells.map((c) => [c.id, c.state, c.name]), [
    ["s1", "reserved", "おたこ"], ["s2", "open", null],
    ["s3", "submitted", "提出者"], ["s4", "open", null],
  ]);
  assert.equal(ready.days[0].filled, "2 / 4");
  assert.equal(ready.statusBoard?.eventTitle, detail.event.title);
  assert.equal(ready.statusBoard?.slotFormatLabel, "時間枠");
  assert.equal(ready.statusBoard?.parts.reduce((sum, part) => sum + part.total, 0), 4);
  assert.equal(ready.statusBoard?.parts.reduce((sum, part) => sum + (part.filled ?? 0), 0), 2);

  // Non-contiguous CURRENT sort_order values must be used consistently by the
  // grid and status board for timeless/count slots (not array position).
  const sparseDetail = {
    ...detail,
    slots: detail.slots.map((slot, index) => ({
      ...slot,
      start_time: null,
      sort_order: 10 + index * 10,
    })),
  };
  const sparseLive = parseLiveSlots({
    slots: sparseDetail.slots.map((slot) => ({ id: slot.id, status: "available" })),
    truncated: false,
  });
  const sparse = buildEventSlotsModel(sparseDetail, NOW, "ready", sparseLive);
  const sparseGridLabels = sparse.days.flatMap((day) => day.blocks)
    .filter((block) => block.kind === "slot").map((block) => block.time);
  assert.deepEqual(sparseGridLabels, ["#10", "#20", "#30", "#40"]);
  assert.deepEqual(sparse.statusBoard?.slots.map((slot) => slot.time), sparseGridLabels);

  assert.equal(ready.entryBadge.label, "受付中");
  assert.equal(ready.statusLabel, "開始前");
  assert.equal(buildEventSlotsModel(detailOf("past-event-2020"), NOW, "ready", { slots: [], truncated: false }).entryBadge, null);

  const partialLive = parseLiveSlots({ slots: live.slots.slice(0, 3), truncated: false });
  const partial = buildEventSlotsModel(detail, NOW, "ready", partialLive);
  assert.equal(partial.stats, null, "missing RH-020 rows are not inferred to be empty");
  assert.ok(partial.days.every((day) => day.filled === null));
  assert.equal(partial.statusBoard?.slots[3].status, "unknown");
  assert.ok(partial.statusBoard?.parts.every((part) => part.filled === null));

  const truncated = buildEventSlotsModel(detail, NOW, "ready", { ...live, truncated: true });
  assert.equal(truncated.stats, null, "truncated RH-020 reads cannot produce a complete count");
  assert.ok(truncated.statusBoard?.parts.every((part) => part.filled === null));

  const failed = buildEventSlotsModel(detail, NOW, "unavailable", null);
  assert.equal(failed.stats, null);
  assert.ok(failed.days.flatMap((d) => d.blocks).filter((b) => b.kind === "slot").every((c) => c.state === "unknown"));
  const before = buildEventSlotsModel({ ...detail, event: { ...detail.event, entry_start_time: NOW + 100 } }, NOW, "loading", null);
  assert.equal(before.entryBadge.label, "募集開始前");
  const closed = buildEventSlotsModel({ ...detail, event: { ...detail.event, entry_end_time: NOW - 100 } }, NOW, "loading", null);
  assert.equal(closed.entryBadge.label, "募集終了");
  assert.equal(parseLiveSlots({ slots: [{ id: 1 }] }), null);
  assert.equal(parseLiveSlots(null), null);
});

test("fetchLiveSlots: ok, non-ok and thrown reads", async () => {
  const ok = await fetchLiveSlots("a b", undefined, async (url, init) => {
    assert.equal(url, "/api/live/events/a%20b/slots");
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    return { ok: true, status: 200, json: async () => ({ event_id: "a b", truncated: false, slots: [{ id: "x", status: "available" }] }) };
  });
  assert.equal(ok.slots.length, 1);
  assert.equal(await fetchLiveSlots("a", undefined, async () => ({ ok: false })), null);
  assert.equal(await fetchLiveSlots("a", undefined, async () => { throw new Error("net"); }), null);
});

test("U03af SlotStatusBoard shows exact statuses and supports keyboard slot preview after hydration", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const live = parseLiveSlots({ slots: [
    { id: "s1", status: "reserved", display_name: "おたこ" },
    { id: "s2", status: "available" },
    { id: "s3", status: "submitted", display_name: "提出者" },
    { id: "s4", status: "available" },
  ], truncated: false });
  const model = buildEventSlotsModel(detail, NOW, "ready", live);
  // CURRENT RH-014 account_other may reveal an X ID without a display name.
  const modelWithAccountOther = {
    ...model,
    statusBoard: {
      ...model.statusBoard,
      slots: model.statusBoard.slots.map((slot) => slot.id === "s1"
        ? { ...slot, displayName: "  別X名  ", reservedXId: "other-x", profileXUserId: "other-profile", ownedByViewer: false }
        : slot),
    },
  };
  const html = renderToString(h(EventSlotsView, { model: modelWithAccountOther }));
  const staticDom = new JSDOM(html);
  assert.equal(staticDom.window.document.querySelectorAll("[data-slot-preview][role='button']").length, 0,
    "JS-disabled static HTML must not expose inert preview controls");
  assert.equal(staticDom.window.document.querySelectorAll(".ev-slots-board").length, 1);
  assert.equal(staticDom.window.document.querySelectorAll("[data-slot-preview].submitted").length, 1);
  staticDom.window.close();

  const container = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(h(EventSlotsView, { model: modelWithAccountOther })));
    const cells = [...container.querySelectorAll("[data-slot-preview]")];
    assert.equal(cells.length, 4);
    assert.equal(cells[1].getAttribute("aria-pressed"), "true", "first available slot is the initial preview");
    assert.ok(cells[0].classList.contains("reserved"));
    assert.ok(cells[2].classList.contains("submitted"));
    await act(async () => {
      cells[2].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(cells[2].getAttribute("aria-pressed"), "true");
    assert.match(text(container.querySelector(".ev-slots-board-slot-details")), /提出済み/);
    await act(async () => {
      cells[0].dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(cells[0].getAttribute("aria-pressed"), "true");
    assert.equal(cells[1].getAttribute("aria-pressed"), "false");
    assert.match(text(container.querySelector(".ev-slots-board-eyebrow")), /選択中の枠/);
    assert.match(text(container.querySelector(".ev-slots-board-slot-details")), /確保済み/);
    assert.match(text(container.querySelector(".ev-slots-board-slot-details")), /@other-x/);
    const profile = container.querySelector(".ev-slots-board-slot-details a");
    assert.equal(profile?.getAttribute("href"), "/user/other-profile");
    assert.equal(profile?.getAttribute("target"), "_blank", "CURRENT opens the profile without leaving the selected slot");
    assert.equal(profile?.getAttribute("rel"), "noopener noreferrer");
    const name = [...container.querySelectorAll(".ev-slots-board-slot-details dd")].find(el => el.textContent.includes("別X名"));
    assert.equal(name?.textContent, "別X名");

    // A valid group can arrive in a different snapshot order than the
    // chronologically sorted grid. Use grid order for group position, without
    // changing the board's default selection or exposing write controls.
    const groupDetail = {
      ...detail,
      slots: [detail.slots[1], detail.slots[0], ...detail.slots.slice(2)],
    };
    const groupLive = parseLiveSlots({ slots: [
      { id: "s1", status: "reserved" }, { id: "s2", status: "reserved" },
      { id: "s3", status: "available" }, { id: "s4", status: "available" },
    ], truncated: false });
    const groupModel = buildEventSlotsModel(groupDetail, NOW, "ready", groupLive);
    const groupView = {
      ...groupModel,
      statusBoard: {
        ...groupModel.statusBoard,
        slots: groupModel.statusBoard.slots.map(slot =>
          slot.id === "s1" || slot.id === "s2" ? { ...slot, groupKey: "viewer-group-1" } : slot),
      },
    };
    const groupPosition = () => [...container.querySelectorAll(".ev-slots-board-slot-details dt")]
      .find(el => el.textContent === "連続枠")?.nextElementSibling?.textContent;
    await act(async () => root.render(h(EventSlotsView, { model: groupView })));
    assert.equal(groupPosition(), "1 / 2", "first chronological slot, not first snapshot row");
    await act(async () => {
      container.querySelector('[data-slot-preview="s2"]').dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(groupPosition(), "2 / 2");
    const incompleteGroup = {
      ...groupView,
      days: groupView.days.map(day => ({
        ...day, blocks: day.blocks.filter(block => block.kind !== "slot" || block.id !== "s1"),
      })),
    };
    await act(async () => root.render(h(EventSlotsView, { model: incompleteGroup })));
    assert.equal(groupPosition(), undefined, "incomplete grid cannot certify group position");
    await act(async () => root.render(h(EventSlotsView, { model: modelWithAccountOther })));
    await act(async () => {
      container.querySelector('[data-slot-preview="s1"]').dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    // CURRENT retires selection when the row disappears, even if the exact
    // same ID subsequently reappears. No stale selection across event A-B-A.
    const withoutSelected = {
      ...modelWithAccountOther,
      days: modelWithAccountOther.days.map(day => ({
        ...day, blocks: day.blocks.filter(block => block.kind !== "slot" || block.id !== "s1"),
      })),
      statusBoard: {
        ...modelWithAccountOther.statusBoard,
        slots: modelWithAccountOther.statusBoard.slots.filter(slot => slot.id !== "s1"),
      },
    };
    await act(async () => root.render(h(EventSlotsView, { model: withoutSelected })));
    assert.equal(container.querySelector('[data-slot-preview="s2"]')?.getAttribute("aria-pressed"), "true");
    await act(async () => root.render(h(EventSlotsView, { model: modelWithAccountOther })));
    assert.equal(container.querySelector('[data-slot-preview="s1"]')?.getAttribute("aria-pressed"), "false");
    await act(async () => {
      container.querySelector('[data-slot-preview="s1"]').dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(container.querySelector('[data-slot-preview="s1"]')?.getAttribute("aria-pressed"), "true");
    await act(async () => root.render(h(EventSlotsView, { model: { ...modelWithAccountOther, eventId: "other-event" } })));
    assert.equal(container.querySelector('[data-slot-preview="s2"]')?.getAttribute("aria-pressed"), "true");
    await act(async () => root.render(h(EventSlotsView, { model: modelWithAccountOther })));
    assert.equal(container.querySelector('[data-slot-preview="s1"]')?.getAttribute("aria-pressed"), "false");
    const withoutName = {
      ...modelWithAccountOther,
      statusBoard: {
        ...modelWithAccountOther.statusBoard,
        slots: modelWithAccountOther.statusBoard.slots.map(slot => slot.id === "s1"
          ? { ...slot, displayName: "   ", ownedByViewer: true } : slot),
      },
    };
    await act(async () => root.render(h(EventSlotsView, { model: withoutName })));
    await act(async () => {
      container.querySelector('[data-slot-preview="s1"]').dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const details = container.querySelector(".ev-slots-board-slot-details");
    assert.ok(![...details.querySelectorAll("dt")].some(el => el.textContent === "表示名"),
      "a blank owner name never creates an empty name row");
    assert.match(text(details), /@other-x/, "a valid owned slot still shows its X identity");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("RH-020 parser normalizes CURRENT public_video_id and Hono video_id without accepting conflicts", () => {
  const current = parseLiveSlots({ slots: [{ id: "s1", status: "submitted", public_video_id: "video-current" }], truncated: false });
  const hono = parseLiveSlots({ slots: [{ id: "s1", status: "submitted", video_id: "video-hono" }], truncated: false });
  assert.equal(current?.slots[0].public_video_id, "video-current");
  assert.equal(hono?.slots[0].public_video_id, "video-hono");
  assert.equal(parseLiveSlots({
    slots: [{ id: "s1", status: "submitted", public_video_id: "video-a", video_id: "video-b" }],
    truncated: false,
  }), null);
});


// ---------- U04 release ----------
test("U04 release built HTML: order, JST date groups, links, member line", { skip }, () => {
  const doc = load("event/autumn-collab-2026/release/index.html");
  assert.equal(doc.title, "FlameNode Autumn Festival 2026 | Release | FlameNode");
  assert.equal(meta(doc, 'meta[name="description"]'), "イベントの公開作品一覧");
  const main = text(doc.querySelector("main"));
  assert.ok(main.includes("投稿予定のご案内") && main.includes("FlameNode Autumn Festival 2026"));
  assert.deepEqual([...doc.querySelectorAll(".rl-hd")].map(text), ["2100/01/02"]);
  assert.deepEqual([...doc.querySelectorAll(".rl-title")].map(text), ["【文字PV】スチールワンダー", "模範囚"]);
  assert.deepEqual([...doc.querySelectorAll(".rl-time")].map(text), ["12:46", "12:52"]);
  assert.ok(!main.includes("非公開"));
  const hrefs = [...doc.querySelectorAll("main a")].map((a) => a.getAttribute("href"));
  assert.ok(hrefs.includes("https://www.youtube.com/watch?v=dKw1xV41f8s"));
  assert.ok(hrefs.includes("/dKw1xV41f8s") && hrefs.includes("/vid-bbb"));
  assert.ok(main.includes("メンバー:") && main.includes("hato (動画)") && main.includes("あいこ — 音"));
  assert.ok(main.includes("個人") && main.includes("複数人"));
  assert.equal(doc.querySelectorAll('button[aria-pressed]').length, 3);
  for (const literal of ["投稿予定のご案内", "複数人", "個人", "視聴", "詳細", "メンバー:", "個人参加", "グループ参加", "公開中の作品はありません。", "先頭500作品を表示"]) assert.ok(releaseSrc.includes(literal) || read("app/(public)/event/[id]/release/page.tsx").includes(literal), literal);
  assert.ok(!fs.existsSync(path.join(DIST, "event/no-slot-event-2100/release")), "no release object -> no page (CURRENT: 404)");
});

test("U04 release model: CURRENT ordering and date key", () => {
  const model = buildEventReleaseModel(data.releases.get("autumn-collab-2026"));
  assert.deepEqual(model.videos.map((v) => v.id), ["vid-aaa", "vid-bbb"]);
  assert.equal(model.groups.length, 1);
  assert.equal(formatDateKey(null), "日時未定");
  assert.equal(formatDateKey(0), "1970/01/01");
  assert.equal(formatTime(null), "--:--");
  assert.equal(formatTime(15 * 3600), "00:00", "JST (UTC+9) midnight");
  assert.equal(model.videos[1].collab, true);
  assert.equal(model.videos[0].detailHref, "/dKw1xV41f8s");
  assert.equal(buildEventReleaseModel(data.releases.get("past-event-2020")).videos.length, 0);
  if (uiBuilt) {
    assert.equal(modeFromHash("#GRID"), "grid");
    assert.equal(modeFromHash("#creator"), "creator");
    assert.equal(modeFromHash("#nope"), "list");
    assert.equal(modeFromHash(""), "list");
  }
});

test("snapshot env: all unset means fixtures, a partly set configuration fails the build (never silently falls back to fixtures)", async () => {
  assert.equal((await loadEventBuildData({})).source, "fixture");
  assert.equal((await loadEventBuildData({ FLAMENODE_SNAPSHOT_DIR: " ", FLAMENODE_SNAPSHOT_MANIFEST_FILE: "", FLAMENODE_SNAPSHOT_GENERATION: undefined })).source, "fixture");
  const full = { FLAMENODE_SNAPSHOT_DIR: "/x", FLAMENODE_SNAPSHOT_MANIFEST_FILE: "/x/manifest.json", FLAMENODE_SNAPSHOT_GENERATION: "g1" };
  for (const missing of Object.keys(full)) {
    await assert.rejects(loadEventBuildData({ ...full, [missing]: undefined }), /Snapshot env incomplete/, `${missing} missing`);
  }
  // A complete configuration with an unreadable manifest throws too.
  await assert.rejects(loadEventBuildData(full));
});

test("snapshot objects: NOT_PUBLIC / SNAPSHOT_MISSING skip the page; hash, generation, envelope, json and source failures fail the build", async () => {
  const { createHash } = await import("node:crypto");
  const { SnapshotBuildError, EVENT_INDEX_KEY, eventDetailKey, eventReleaseKey } = await import("../apps/site/src/lib/publicDataLoader.ts");
  const { FIXTURE_EVENTS_INDEX_PAYLOAD, FIXTURE_EVENT_DETAIL_PAYLOADS, FIXTURE_EVENT_RELEASE_PAYLOADS } = await import("../apps/site/src/lib/eventFixtures.ts");
  const ID = "autumn-collab-2026";
  const envelope = (key, payload, over = {}) => JSON.stringify({ schemaVersion: 1, generation: "g1", key, visibility: "public", sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload, ...over });
  const valid = () => ({
    [EVENT_INDEX_KEY]: envelope(EVENT_INDEX_KEY, FIXTURE_EVENTS_INDEX_PAYLOAD),
    [eventDetailKey(ID)]: envelope(eventDetailKey(ID), FIXTURE_EVENT_DETAIL_PAYLOADS[ID]),
    [eventReleaseKey(ID)]: envelope(eventReleaseKey(ID), FIXTURE_EVENT_RELEASE_PAYLOADS[ID]),
  });
  const load = (objects, { allowed = Object.keys(valid()), read } = {}) => {
    const files = new Map(Object.entries(objects).map(([k, v]) => [k, new TextEncoder().encode(v)]));
    return loadEventBuildData({}, {
      source: { read: read ?? (async (k) => files.get(k) ?? null) },
      manifest: { schemaVersion: 1, generation: "g1", allowedKeys: allowed, blockedKeys: [] },
      generation: "g1",
    });
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const ok = await load(valid());
    assert.equal(ok.source, "snapshot");
    assert.ok(ok.index && ok.details.has(ID) && ok.releases.has(ID));

    const keys = { index: EVENT_INDEX_KEY, detail: eventDetailKey(ID), release: eventReleaseKey(ID) };
    for (const [what, key] of Object.entries(keys)) {
      const payload = { index: FIXTURE_EVENTS_INDEX_PAYLOAD, detail: FIXTURE_EVENT_DETAIL_PAYLOADS[ID], release: FIXTURE_EVENT_RELEASE_PAYLOADS[ID] }[what];
      const fails = {
        HASH_MISMATCH: envelope(key, payload, { sha256: "0".repeat(64) }),
        GENERATION_MISMATCH: envelope(key, payload, { generation: "g2" }),
        INVALID_ENVELOPE: "[]",
        INVALID_JSON: "{",
      };
      for (const [code, body] of Object.entries(fails)) {
        await assert.rejects(load({ ...valid(), [key]: body }), (e) => e instanceof SnapshotBuildError && e.code === code, `${what} ${code}`);
      }
      const files = new Map(Object.entries(valid()).map(([k, v]) => [k, new TextEncoder().encode(v)]));
      await assert.rejects(
        load(valid(), { read: async (k) => { if (k === key) throw new Error("down"); return files.get(k) ?? null; } }),
        (e) => e instanceof SnapshotBuildError && e.code === "SOURCE_UNAVAILABLE",
        `${what} SOURCE_UNAVAILABLE`,
      );
    }

    // Skippable: not allowed by the manifest (NOT_PUBLIC) or absent (SNAPSHOT_MISSING) = no page, the build goes on.
    const noDetail = await load(valid(), { allowed: [EVENT_INDEX_KEY, eventReleaseKey(ID)] });
    assert.ok(!noDetail.details.has(ID) && noDetail.releases.has(ID));
    const { [eventDetailKey(ID)]: _d, [eventReleaseKey(ID)]: _r, ...onlyIndex } = valid();
    const missing = await load(onlyIndex);
    assert.equal(missing.details.size, 0);
    assert.equal(missing.releases.size, 0);
    const { [EVENT_INDEX_KEY]: _i, ...noIndexObjects } = valid();
    assert.equal((await load(noIndexObjects)).index, null, "a missing index renders CURRENT's unavailable notice");
    assert.equal((await load(valid(), { allowed: [eventDetailKey(ID), eventReleaseKey(ID)] })).index, null, "an index denied by the manifest is also unavailable");
  } finally {
    console.warn = warn;
  }
});

// ---------- Islands (jsdom) ----------
test("Island /event: server HTML hydrates; query keys filter after mount (G03 reload/back)", { skip: skipUi }, async () => {
  dom.reconfigure({ url: "https://flamenode.net/event" });
  document.body.innerHTML = "";
  const props = { index: data.index, builtAt: NOW };
  const container = mount();
  container.innerHTML = renderToString(h(EventsIndexIsland, props));
  const errors = [];
  let root;
  await act(async () => {
    root = hydrateRoot(container, h(EventsIndexIsland, props), { onRecoverableError: (e) => errors.push(e) });
  });
  assert.deepEqual(errors, []);
  assert.equal(container.querySelectorAll("a.ev-visual").length, 3);
  await act(async () => root.unmount());

  for (const [search, ids] of [
    ["?status=ended", ["past-event-2020"]],
    ["?q=%E6%96%B0%E6%A6%82%E5%BF%B5", ["autumn-collab-2026"]],
    ["?q=&status=&sort=", ["autumn-collab-2026", "past-event-2020", "no-slot-event-2100"]],
    ["?q=zzzz", []],
  ]) {
    dom.reconfigure({ url: `https://flamenode.net/event${search}` });
    document.body.innerHTML = "";
    const c = mount();
    let r;
    await act(async () => {
      r = createRoot(c);
      r.render(h(EventsIndexIsland, props));
    });
    await settle();
    const found = [...c.querySelectorAll("a.ev-visual")].map((a) => a.getAttribute("href").replace("/event/", ""));
    assert.deepEqual(found.sort(), [...ids].sort(), search);
    if (search === "?q=zzzz") assert.ok(text(c).includes("条件に合うイベントが見つかりませんでした。"));
    if (search === "?status=ended") assert.equal(c.querySelector('.seg a[aria-current="page"]').textContent, "終了済み");
    await act(async () => r.unmount());
  }
  dom.reconfigure({ url: "https://flamenode.net/event" });
});

test("Island /event/[id]: live slots fill the counts; a failed read keeps the static body (T05)", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const run = async (fetchImpl) => {
    globalThis.fetch = fetchImpl;
    document.body.innerHTML = "";
    const c = mount();
    c.innerHTML = renderToString(h(EventDetailIsland, props));
    const errors = [];
    let r;
    await act(async () => {
      r = hydrateRoot(c, h(EventDetailIsland, props), { onRecoverableError: (e) => errors.push(e) });
    });
    await settle();
    assert.deepEqual(errors, []);
    const out = text(c);
    await act(async () => r.unmount());
    return out;
  };
  const ok = await run(async () => ({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [{ id: "s1", status: "reserved" }, { id: "s2", status: "available" }, { id: "s3", status: "submitted" }, { id: "s4", status: "available" }] }) }));
  assert.ok(ok.includes("2 / 4"), ok);
  assert.ok(ok.includes("模範囚"));
  const bad = await run(async () => ({ ok: false, status: 503 }));
  assert.ok(bad.includes("– / 4") && bad.includes("模範囚") && bad.includes("YouTube再生リスト"));
  const thrown = await run(async () => { throw new Error("offline"); });
  assert.ok(thrown.includes("– / 4") && thrown.includes("【文字PV】スチールワンダー"));
  // zero-slot event: no request at all
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: false }; };
  document.body.innerHTML = "";
  const c = mount();
  let r;
  await act(async () => {
    r = createRoot(c);
    r.render(h(EventDetailIsland, { detail: detailOf("no-slot-event-2100"), builtAt: NOW }));
  });
  await settle();
  assert.equal(calls, 0);
  await act(async () => r.unmount());
});

test("Island /event/[id]/slots: pending -> live names; failure notice; read-only recovery", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [{ id: "s1", status: "reserved", display_name: "おたこ" }, { id: "s2", status: "available" }, { id: "s3", status: "available" }, { id: "s4", status: "available" }] }) });
  document.body.innerHTML = "";
  let c = mount();
  c.innerHTML = renderToString(h(EventSlotsIsland, props));
  assert.equal(c.querySelectorAll(".sl.pending").length, 4);
  const errors = [];
  let r;
  await act(async () => {
    r = hydrateRoot(c, h(EventSlotsIsland, props), { onRecoverableError: (e) => errors.push(e) });
  });
  await settle();
  assert.deepEqual(errors, []);
  assert.equal(c.querySelectorAll(".sl.pending").length, 0);
  assert.equal(c.querySelectorAll(".sl.taken").length, 1);
  assert.ok(text(c).includes("おたこ") && text(c).includes("1 / 4"));
  assert.ok(text(c).includes("25% 埋まり"));
  assert.deepEqual([...c.querySelectorAll("button")].map(el => el.textContent), ["ログイン状態を再取得"],
    "the fixture lacks RH-014 flags, so only read-only recovery is available");
  await act(async () => r.unmount());

  globalThis.fetch = async () => ({ ok: false });
  document.body.innerHTML = "";
  c = mount();
  await act(async () => {
    r = createRoot(c);
    r.render(h(EventSlotsIsland, props));
  });
  await settle();
  assert.ok(text(c).includes("枠の最新状況を取得できませんでした。"));
  assert.equal(c.querySelectorAll(".srow2").length, 4, "grid stays");
  await act(async () => r.unmount());
});

test("MIG-0514 U03a read-only viewer notice hydrates privately and never replaces public names", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const calls = [];
  const privateNotice = "X IDの連携を確認してください";
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).endsWith("/viewer-overlay")) return { ok: true, status: 200, json: async () => ({
      loggedIn: true, authUnavailable: false, isBanned: false,
      needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
      operatorOverrideAllowed: false, viewerXId: "x-private", viewerXIdNotice: privateNotice,
      slots: [
        { id: "s1", display_name: "非公開本人枠", is_owned_by_viewer: true,
          viewer_relation: "active", group_key: "private-group", x_user_id: "x-private" },
        { id: "s2", display_name: "stale-private-reservation", is_owned_by_viewer: true,
          viewer_relation: "active", group_key: null, x_user_id: "x-private" },
      ],
    }) };
    assert.ok(String(url).startsWith("/api/live/events/"), "public slots use RH-020");
    assert.equal(init.credentials, "omit");
    return { ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
      { id: "s1", status: "reserved", display_name: "公開枠の名前" },
      { id: "s2", status: "available" }, { id: "s3", status: "available" },
      { id: "s4", status: "available" },
    ] }) };
  };
  document.body.innerHTML = "";
  const c = mount();
  c.innerHTML = renderToString(h(EventSlotsIsland, props));
  assert.equal(c.querySelectorAll(".sl.pending").length, 4);
  assert.ok(!text(c).includes(privateNotice) && !text(c).includes("非公開本人枠"),
    "SSR must contain no identity-specific data");
  const errors = [];
  let root;
  await act(async () => { root = hydrateRoot(c, h(EventSlotsIsland, props), {
    onRecoverableError: (err) => errors.push(err),
  }); });
  await settle();
  assert.deepEqual(errors, [], "SSR hydration must be compatible");
  const reads = calls.filter(c => String(c.url).endsWith("/viewer-overlay"));
  assert.equal(reads.length, 1, "no RH-014 refetch loop");
  assert.equal(reads[0].init.credentials, "same-origin");
  assert.equal(reads[0].init.cache, "no-store");
  assert.ok(text(c).includes(privateNotice), "notice appears only after hydration");
  assert.ok(text(c).includes("公開枠の名前"), "RH-020 public grid remains canonical");
  assert.equal(c.querySelectorAll(".sl.mine").length, 1,
    "only an authorized and publicly taken slot has the private ownership badge");
  assert.match(c.querySelector(".sl.mine").getAttribute("aria-label"), /自分の枠/,
    "ownership is visible to assistive technology, without exposing private X IDs");
  assert.ok(text(c).includes("自分の枠"));
  assert.ok(!text(c).includes("stale-private-reservation"),
    "stale private state cannot override the public available slot");
  assert.ok(!text(c).includes("非公開本人枠"), "private slot names not mounted in U03a");
  assert.equal(c.querySelectorAll("button").length, 0, "no write controls");
  await act(async () => root.unmount());
});

test("MIG-0514 U03a RH-014 outage preserves public grid and denies actions", { skip: skipUi }, async () => {
  const fixture = detailOf("autumn-collab-2026");
  // Force a currently accepting *synthetic* event so the outage notice is not
  // legitimately hidden by the "reception not started" precedence branch.
  const detail = { ...fixture, event: { ...fixture.event, entry_start_time: 0, entry_end_time: 4_102_444_800 } };
  globalThis.fetch = async (url) => String(url).endsWith("/viewer-overlay")
    ? { ok: false, status: 503 }
    : { ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
        { id: "s1", status: "reserved", display_name: "公開枠の名前" },
        { id: "s2", status: "available" }, { id: "s3", status: "available" },
        { id: "s4", status: "available" },
      ] }) };
  document.body.innerHTML = "";
  const c = mount();
  let root;
  await act(async () => { root = createRoot(c); root.render(h(EventSlotsIsland, { detail, builtAt: NOW })); });
  await settle();
  assert.ok(text(c).includes("ログイン状態を一時的に確認できません"));
  assert.ok(text(c).includes("公開枠の名前"));
  assert.equal(c.querySelectorAll(".sl.mine").length, 0,
    "RH-014 outage must not retain ownership or authenticated badge");
  assert.ok(!text(c).includes("自分の枠"));
  assert.deepEqual([...c.querySelectorAll("button")].map(el => el.textContent), ["ログイン状態を再取得"]);
  assert.equal(c.querySelector("form"), null, "no reservation write form");
  await act(async () => root.unmount());
});

test("MIG-0514 U03a contradictory RH-014 actor relation cannot paint a public owned badge", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).endsWith("/viewer-overlay")
    ? { ok: true, status: 200, json: async () => ({
        loggedIn: true, authUnavailable: false, isBanned: false,
        needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
        operatorOverrideAllowed: false, viewerXId: "current-x", viewerXIdNotice: null,
        slots: [{ id: "s1", viewer_relation: "account_other", is_owned_by_viewer: true,
          display_name: "秘密の予約名", group_key: "secret", x_user_id: "other-x" }],
      }) }
    : { ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
        { id: "s1", status: "reserved", display_name: "正しい公開名" },
        { id: "s2", status: "available" }, { id: "s3", status: "available" },
        { id: "s4", status: "available" },
      ] }) };
  const container = mount();
  let root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, { detail, builtAt: NOW }));
    });
    await settle();
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.ok(text(container).includes("正しい公開名"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0,
      "account_other cannot claim current ownership even with a malformed true flag");
    assert.ok(!text(container).includes("秘密の予約名"));
    assert.equal(container.querySelectorAll("button").length, 0);
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    container.remove();
  }
});

test("MIG-0514 U03b9: an unresponsive RH-020 read times out, recovers and ignores its late result", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = dom.window.setTimeout;
  const originalClearTimeout = dom.window.clearTimeout;
  const originalSetInterval = dom.window.setInterval;
  const originalClearInterval = dom.window.clearInterval;
  const deadlineTimer = 89_001;
  const pollTimer = 89_002;
  let fireDeadline = null;
  let refresh = null;
  let resolveOld = null;
  let originalSignal = null;
  let publicCalls = 0;
  dom.window.setTimeout = function (callback, delay, ...args) {
    if (delay === 5_000) {
      fireDeadline = () => callback(...args);
      return deadlineTimer;
    }
    return originalSetTimeout.call(this, callback, delay, ...args);
  };
  dom.window.clearTimeout = function (id) {
    if (id === deadlineTimer) return;
    return originalClearTimeout.call(this, id);
  };
  dom.window.setInterval = function (callback, delay, ...args) {
    if (delay === 30_000) {
      refresh = () => callback(...args);
      return pollTimer;
    }
    return originalSetInterval.call(this, callback, delay, ...args);
  };
  dom.window.clearInterval = function (id) {
    if (id === pollTimer) return;
    return originalClearInterval.call(this, id);
  };
  globalThis.fetch = (url, init) => {
    if (String(url).endsWith("/viewer-overlay")) return Promise.resolve({ ok: false, status: 503 });
    publicCalls += 1;
    if (publicCalls === 1) {
      originalSignal = init.signal;
      // A misbehaving fetch does not settle on abort. The timeout itself must
      // resolve the grid's read to unavailable, independently of fetch.
      return new Promise((resolve) => { resolveOld = resolve; });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
      { id: "s1", status: "available" },
      { id: "s2", status: "available" },
      { id: "s3", status: "available" },
      { id: "s4", status: "available" },
    ] }) });
  };
  const container = mount();
  let root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, { detail, builtAt: NOW }));
    });
    await settle();
    assert.equal(typeof fireDeadline, "function");
    assert.equal(typeof refresh, "function");
    assert.equal(container.querySelectorAll(".sl.pending").length, 4);

    await act(async () => { fireDeadline(); });
    await settle();
    assert.equal(originalSignal.aborted, true, "timeout aborts the stuck request");
    assert.equal(container.querySelectorAll(".sl.open").length, 0);
    assert.ok(text(container).includes("枠の最新状況を取得できませんでした。"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.equal(container.querySelectorAll("button").length, 0);

    // A later successful poll recovers, while the initial hung request remains
    // unsettled. This also preserves the existing out-of-order response fence.
    await act(async () => { refresh(); });
    await settle();
    assert.equal(publicCalls, 2);
    assert.equal(container.querySelectorAll(".sl.open").length, 4);
    assert.ok(!text(container).includes("枠の最新状況を取得できませんでした。"));

    await act(async () => {
      resolveOld({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
        { id: "s1", status: "reserved", display_name: "古い失効レスポンス" },
      ] }) });
    });
    await settle();
    assert.equal(container.querySelectorAll(".sl.open").length, 4);
    assert.ok(!text(container).includes("古い失効レスポンス"));
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.setTimeout = originalSetTimeout;
    dom.window.clearTimeout = originalClearTimeout;
    dom.window.setInterval = originalSetInterval;
    dom.window.clearInterval = originalClearInterval;
    container.remove();
  }
});

test("MIG-0514 U03b: RH-020 refresh outage shows a stale-data notice without dropping last public grid", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const originalFetch = globalThis.fetch;
  const originalSetInterval = dom.window.setInterval;
  const originalClearInterval = dom.window.clearInterval;
  let publicFail = false;
  let publicStatus = "reserved";
  let refresh = null;
  const timerId = 79_515;
  dom.window.setInterval = function (callback, delay, ...args) {
    if (delay === 30_000) {
      refresh = () => callback(...args);
      return timerId;
    }
    return originalSetInterval.call(this, callback, delay, ...args);
  };
  dom.window.clearInterval = function (id) {
    if (id === timerId) return;
    return originalClearInterval.call(this, id);
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/viewer-overlay")) return { ok: false, status: 503 };
    assert.ok(String(url).startsWith("/api/live/events/"), "only RH-020 public status is refreshed");
    if (publicFail) return { ok: false, status: 503 };
    return { ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
      { id: "s1", status: publicStatus, display_name: "前回の公開枠" },
      { id: "s2", status: "available" }, { id: "s3", status: "available" },
      { id: "s4", status: "available" },
    ] }) };
  };
  const container = mount();
  let root;
  const notice = "前回取得した枠情報を表示しています";
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, props));
    });
    await settle();
    assert.equal(typeof refresh, "function");
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.ok(!text(container).includes(notice), "a fresh RH-020 read is not stale");
    assert.ok(text(container).includes("前回の公開枠"));

    // The second RH-020 read fails. Preserve the cached public grid, but say
    // explicitly that it is not current. A prior ready phase otherwise hid it.
    publicFail = true;
    await act(async () => refresh());
    await settle();
    assert.equal(container.querySelectorAll(".sl.taken").length, 1,
      "a failed refresh retains the most recent public snapshot");
    assert.ok(text(container).includes("前回の公開枠"));
    assert.ok(text(container).includes(notice), "refresh failure must be visible");
    const staleNoticeNodes = [...container.querySelectorAll('main.ev-scope.ev-slots > .notice.ev-slots-notice[role="status"]')]
      .filter(el => el.textContent.includes(notice));
    assert.equal(staleNoticeNodes.length, 1,
      "exactly one stale notice must be inside the styled public slot screen");
    assert.ok(staleNoticeNodes[0].closest(".p-root"),
      "notice must inherit the same theme variables as the event slot grid");

    // The next successful read clears the warning and applies fresh state.
    publicFail = false;
    publicStatus = "available";
    await act(async () => refresh());
    await settle();
    assert.equal(container.querySelectorAll(".sl.open").length, 4);
    assert.ok(!text(container).includes(notice), "successful refresh clears the warning");
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.deepEqual([...container.querySelectorAll("button")].map(el => el.textContent), ["ログイン状態を再取得"],
      "RH-014 503 permits only the read-only recovery control");
    assert.equal(container.querySelector("form"), null);
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.setInterval = originalSetInterval;
    dom.window.clearInterval = originalClearInterval;
    container.remove();
  }
});

test("MIG-0514 U03b: RH-014 mounts only after the first successful RH-020 baseline", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const oldFetch = globalThis.fetch;
  const oldInterval = dom.window.setInterval;
  const oldClear = dom.window.clearInterval;
  const timerId = 79_517;
  let poll = null;
  let publicCalls = 0;
  let privateCalls = 0;
  dom.window.setInterval = function (fn, delay, ...args) {
    if (delay === 30_000) {
      poll = () => fn(...args);
      return timerId;
    }
    return oldInterval.call(this, fn, delay, ...args);
  };
  dom.window.clearInterval = function (id) {
    if (id === timerId) return;
    return oldClear.call(this, id);
  };
  const overlay = (mine) => ({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "x-a", viewerXIdNotice: null,
    slots: [{ id: "s1", is_owned_by_viewer: mine,
      viewer_relation: mine ? "active" : "none" }],
  });
  globalThis.fetch = (url) => {
    if (String(url).endsWith("/viewer-overlay")) {
      privateCalls++;
      return Promise.resolve({ ok: true, status: 200, json: async () => overlay(false) });
    }
    publicCalls++;
    if (publicCalls === 1) return Promise.resolve({ ok: false, status: 503 });
    if (publicCalls === 2) return Promise.resolve({ ok: true, status: 200, json: async () => ({
      event_id: "other-event", truncated: false, slots: [
        { id: "s1", status: "reserved", display_name: "別イベントの名前" },
        { id: "s2", status: "available" }, { id: "s3", status: "available" },
        { id: "s4", status: "available" },
      ],
    }) });
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
      { id: "s1", status: "reserved", display_name: "別利用者の公開予約" },
      { id: "s2", status: "available" },
      { id: "s3", status: "available" },
      { id: "s4", status: "available" },
    ] }) });
  };
  const container = mount();
  let root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, props));
    });
    await settle();
    assert.equal(privateCalls, 0,
      "RH-014 must not start while the first RH-020 read is unavailable");
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.ok(text(container).includes("枠の最新状況を取得できませんでした。"));

    await act(async () => poll());
    await settle();
    assert.equal(privateCalls, 0, "wrong-event HTTP 200 must not admit RH-014");
    assert.ok(!text(container).includes("別イベントの名前"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.ok(text(container).includes("枠の最新状況を取得できませんでした。"));

    await act(async () => poll());
    await settle();
    assert.equal(privateCalls, 1,
      "the first successful RH-020 response mounts exactly one RH-014 read");
    assert.ok(text(container).includes("別利用者の公開予約"));
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0,
      "ownership is based on an RH-014 response started after the public baseline");
    assert.equal(container.querySelectorAll("button").length, 0);
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = oldFetch;
    dom.window.setInterval = oldInterval;
    dom.window.clearInterval = oldClear;
    container.remove();
  }
});

test("MIG-0514 U03b: RH-020 revalidation clears previous viewer ownership for the same slot ID", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const originalFetch = globalThis.fetch;
  const originalInterval = dom.window.setInterval;
  const originalClear = dom.window.clearInterval;
  const timerId = 79_516;
  let refresh = null;
  let publicReads = 0;
  let privateReads = 0;
  const pendingPrivate = [];
  dom.window.setInterval = function (fn, delay, ...args) {
    if (delay === 30_000) {
      refresh = () => fn(...args);
      return timerId;
    }
    return originalInterval.call(this, fn, delay, ...args);
  };
  dom.window.clearInterval = function (id) {
    if (id === timerId) return;
    return originalClear.call(this, id);
  };
  const overlay = (owned) => ({
    loggedIn: true, authUnavailable: false, isBanned: false,
    needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
    operatorOverrideAllowed: false, viewerXId: "previous-x", viewerXIdNotice: null,
    slots: [{ id: "s1", viewer_relation: owned ? "active" : "none",
      is_owned_by_viewer: owned, x_user_id: owned ? "previous-x" : null }],
  });
  globalThis.fetch = (url) => {
    const path = String(url);
    if (path.endsWith("/viewer-overlay")) {
      privateReads++;
      if (privateReads === 1) return Promise.resolve({
        ok: true, status: 200, json: async () => overlay(true),
      });
      return new Promise((resolve) => pendingPrivate.push(resolve));
    }
    assert.ok(path.startsWith("/api/live/events/"), "only RH-020 can update the public grid");
    publicReads++;
    if (publicReads === 2) return Promise.resolve({ ok: false, status: 503 });
    const name = publicReads === 1 ? "旧利用者の公開枠" : "新利用者の公開枠";
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
      { id: "s1", status: "reserved", display_name: name },
      { id: "s2", status: "available" }, { id: "s3", status: "available" },
      { id: "s4", status: "available" },
    ] }) });
  };
  const container = mount();
  let root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, props));
    });
    await settle();
    assert.equal(privateReads, 1, "initial public read does not duplicate RH-014");
    assert.equal(container.querySelectorAll(".sl.mine").length, 1,
      "initial public taken slot may show a freshly authorized owned badge");

    // The public refresh fails: last-known grid stays visible with an explicit
    // stale warning, but its old private ownership badge is not trusted.
    await act(async () => refresh());
    await settle();
    assert.ok(text(container).includes("前回取得した枠情報"));
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0,
      "stale public data must not imply ongoing slot ownership");
    assert.equal(privateReads, 1, "a failed RH-020 read does not trigger another private read");

    // The same s1 slot is still publicly reserved but by a different account.
    // A successful public poll must invalidate the earlier RH-014 immediately,
    // before the replacement private overlay has completed.
    await act(async () => refresh());
    assert.equal(privateReads, 2, "later public success revalidates RH-014");
    assert.equal(pendingPrivate.length, 1);
    assert.ok(text(container).includes("新利用者の公開枠"));
    assert.ok(!text(container).includes("旧利用者の公開枠"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0,
      "old private owner cannot be painted on the new public reservation");

    await act(async () => pendingPrivate.shift()({
      ok: true, status: 200, json: async () => overlay(false),
    }));
    await settle();
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.equal(container.querySelectorAll("button").length, 0,
      "U03b remains read-only until MIG-0657 is approved");
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    dom.window.setInterval = originalInterval;
    dom.window.clearInterval = originalClear;
    container.remove();
  }
});

test("MIG-0514 U03b: out-of-order RH-020 refresh cannot roll back newer public slot state", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const pendingPublic = [];
  let refresh = null;
  const formerFetch = globalThis.fetch;
  const formerInterval = dom.window.setInterval;
  const formerClear = dom.window.clearInterval;
  const manualTimerId = 79_514;
  dom.window.setInterval = function (fn, delay, ...args) {
    if (delay === 30_000) {
      assert.equal(refresh, null, "only one RH-020 polling interval is mounted");
      refresh = () => fn(...args);
      return manualTimerId;
    }
    return formerInterval.call(this, fn, delay, ...args);
  };
  dom.window.clearInterval = function (timerId) {
    if (timerId === manualTimerId) return;
    return formerClear.call(this, timerId);
  };
  globalThis.fetch = (url) => {
    if (String(url).endsWith("/viewer-overlay")) return Promise.resolve({ ok: false, status: 503 });
    assert.ok(String(url).startsWith("/api/live/events/"), "only RH-020 public polling may be deferred");
    return new Promise((resolve) => pendingPublic.push(resolve));
  };
  const container = mount();
  let root;
  const payload = (status, name) => ({
    event_id: "autumn-collab-2026", truncated: false,
    slots: [{ id: "s1", status, display_name: name },
      { id: "s2", status: "available" },
      { id: "s3", status: "available" },
      { id: "s4", status: "available" }],
  });
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, props));
    });
    assert.equal(typeof refresh, "function");
    assert.equal(pendingPublic.length, 1, "first public RH-020 read is outstanding");
    await act(async () => refresh());
    assert.equal(pendingPublic.length, 2, "second poll overlaps the first");

    // Newer response arrives first: its occupied slot is now canonical.
    await act(async () => pendingPublic[1]({
      ok: true, status: 200, json: async () => payload("reserved", "最新の確保"),
    }));
    await settle();
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.ok(text(container).includes("最新の確保"));

    // The older request ignores cancellation and replies after the newest.
    // It must not change the visible public slot back to available.
    await act(async () => pendingPublic[0]({
      ok: true, status: 200, json: async () => payload("available", null),
    }));
    await settle();
    assert.equal(container.querySelectorAll(".sl.taken").length, 1,
      "stale RH-020 read must not replace the more recent slot status");
    assert.ok(text(container).includes("最新の確保"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0,
      "private ownership is never inferred from public polling");
    assert.deepEqual([...container.querySelectorAll("button")].map(el => el.textContent), ["ログイン状態を再取得"],
      "RH-014 503 permits only the read-only recovery control");
    assert.equal(container.querySelector("form"), null);
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = formerFetch;
    dom.window.setInterval = formerInterval;
    dom.window.clearInterval = formerClear;
    container.remove();
  }
});

test("MIG-0514 U03b: reused Island never leaks previous event slots or private ownership", { skip: skipUi }, async () => {
  const eventA = detailOf("autumn-collab-2026");
  const eventB = { ...eventA, event: { ...eventA.event, id: "different-event", title: "別のイベント" } };
  const props = (detail) => ({ detail, builtAt: NOW });
  // Deliberately use the same public slot IDs across both event identities.
  // A new event must show loading state instead of the old "taken" snapshot.
  const pendingNewPublic = [];
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url) => {
    const u = String(url);
    requests.push(u);
    if (u.endsWith("/viewer-overlay")) {
      if (u.includes("different-event")) return Promise.resolve({ ok: false, status: 503 });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({
        loggedIn: true, authUnavailable: false, isBanned: false,
        needsTermsAcceptance: false, canReserveSlot: true, canPost: true,
        operatorOverrideAllowed: false, viewerXId: "owner-a",
        viewerXIdNotice: null,
        slots: [{ id: "s1", display_name: "秘密の所有者名",
          is_owned_by_viewer: true, viewer_relation: "active", x_user_id: "owner-a" }],
      }) });
    }
    assert.ok(u.startsWith("/api/live/events/"), "public RH-020 read only");
    if (u.includes("different-event")) {
      return new Promise((resolve) => pendingNewPublic.push(resolve));
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
      { id: "s1", status: "reserved", display_name: "旧イベントの公開名" },
      { id: "s2", status: "available" }, { id: "s3", status: "available" },
      { id: "s4", status: "available" },
    ] }) });
  };
  const container = mount();
  let root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(h(EventSlotsIsland, props(eventA)));
    });
    await settle();
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.equal(container.querySelectorAll(".sl.mine").length, 1);
    assert.ok(text(container).includes("旧イベントの公開名"));

    await act(async () => root.render(h(EventSlotsIsland, props(eventB))));
    assert.ok(text(container).includes("別のイベント"));
    assert.equal(pendingNewPublic.length, 1, "new event must start a new RH-020 request");
    assert.equal(container.querySelectorAll(".sl.pending").length, 4,
      "the new event cannot reuse a ready snapshot with overlapping slot IDs");
    assert.equal(container.querySelectorAll(".sl.taken").length, 0);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0,
      "old event's RH-014 ownership must not cross the event boundary");
    assert.ok(!text(container).includes("旧イベントの公開名"));
    assert.ok(!text(container).includes("秘密の所有者名"));

    await act(async () => pendingNewPublic[0]({ ok: true, status: 200, json: async () => ({ event_id: "different-event", truncated: false, slots: [{ id: "s1", status: "available" },
        { id: "s2", status: "available" }, { id: "s3", status: "available" },
        { id: "s4", status: "available" }],
    }) }));
    await settle();
    assert.equal(container.querySelectorAll(".sl.open").length, 4);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.deepEqual([...container.querySelectorAll("button")].map(button => button.textContent.trim()), ["ログイン状態を再取得"],
      "unavailable new-event viewer exposes only the read-only recovery control");
    assert.ok(requests.some(u => u.includes("/different-event/slots/viewer-overlay")));
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    container.remove();
  }
});


test("MIG-0514 U03n: BFCache parent requires a fresh public baseline before remounting RH-014", { skip: skipUi }, async () => {
  const detail = detailOf("autumn-collab-2026");
  const props = { detail, builtAt: NOW };
  const oldFetch = globalThis.fetch, oldInterval = dom.window.setInterval, oldClear = dom.window.clearInterval;
  const timerId = 79_518;
  let poll = null;
  dom.window.setInterval = function (fn, delay, ...args) {
    if (delay === 30_000) { poll = () => fn(...args); return timerId; }
    return oldInterval.call(this, fn, delay, ...args);
  };
  dom.window.clearInterval = function (id) {
    if (id === timerId) return;
    return oldClear.call(this, id);
  };
  const publicReads = [], privateReads = [];
  globalThis.fetch = (url, init) => new Promise(resolve => {
    (String(url).endsWith("/viewer-overlay") ? privateReads : publicReads).push({resolve, signal:init.signal});
  });
  const transition = (type, persisted) => {
    const event = new dom.window.Event(type);
    Object.defineProperty(event, "persisted", {value:persisted});
    dom.window.dispatchEvent(event);
  };
  const resolvePublic = (request, name) => request.resolve({ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
    {id:"s1",status:"reserved",display_name:name},
    {id:"s2",status:"available"},{id:"s3",status:"available"},{id:"s4",status:"available"}
  ]})});
  const resolvePrivate = (request, owned, notice) => request.resolve({ok:true,status:200,json:async()=>({
    loggedIn:true,authUnavailable:false,isBanned:false,needsTermsAcceptance:false,
    canReserveSlot:true,canPost:true,operatorOverrideAllowed:false,viewerXId:null,viewerXIdNotice:notice,
    slots:[{id:"s1",viewer_relation:owned?"unassigned":"none",is_owned_by_viewer:owned}]
  })});
  const container = mount();
  let root;
  try {
    await act(async()=>{root=createRoot(container);root.render(h(EventSlotsIsland,props));});
    assert.equal(publicReads.length,1);
    assert.equal(privateReads.length,0);
    // No child exists yet: pagehide must still fence the first public response.
    await act(async()=>{transition("pagehide",true);assert.equal(publicReads[0].signal.aborted,true);});
    await act(async()=>resolvePublic(publicReads[0],"期限切れの公開枠"));
    await settle();
    await act(async()=>poll());
    assert.equal(publicReads.length,1);
    assert.equal(privateReads.length,0);
    assert.ok(!text(container).includes("期限切れの公開枠"));
    await act(async()=>transition("pageshow",true));
    assert.equal(publicReads.length,2);
    assert.equal(privateReads.length,0);
    await act(async()=>resolvePublic(publicReads[1],"旧公開枠"));
    await settle();
    assert.equal(privateReads.length,1);
    await act(async()=>resolvePrivate(privateReads[0],true,"旧利用者通知"));
    await settle();
    assert.equal(container.querySelectorAll(".sl.mine").length,1);
    assert.ok(text(container).includes("旧利用者通知"));
    await act(async()=>{transition("pagehide",false);transition("pageshow",false);});
    assert.equal(publicReads.length,2);
    assert.equal(privateReads.length,1);
    assert.equal(container.querySelectorAll(".sl.mine").length,1);
    // With a mounted child, suspend the public poll as well as the private UI.
    await act(async()=>poll());
    assert.equal(publicReads.length,3);
    await act(async()=>{
      transition("pagehide",true);
      assert.equal(publicReads[2].signal.aborted,true);
      assert.equal(container.querySelectorAll(".sl.mine").length,0);
      assert.ok(!text(container).includes("旧利用者通知"));
      assert.ok(text(container).includes("前回取得した枠情報"));
    });
    await act(async()=>resolvePublic(publicReads[2],"遅延した公開枠"));
    await settle();
    await act(async()=>poll());
    assert.equal(publicReads.length,3);
    assert.equal(privateReads.length,1);
    assert.ok(!text(container).includes("遅延した公開枠"));
    await act(async()=>transition("pageshow",true));
    assert.equal(publicReads.length,4);
    assert.equal(privateReads.length,1);
    await act(async()=>publicReads[3].resolve({ok:false,status:503}));
    await settle();
    assert.equal(privateReads.length,1,"failed restored baseline cannot remount private viewer");
    assert.equal(container.querySelectorAll(".sl.mine").length,0);
    assert.ok(text(container).includes("旧公開枠"));
    assert.ok(text(container).includes("前回取得した枠情報"));
    await act(async()=>poll());
    assert.equal(publicReads.length,5);
    await act(async()=>resolvePublic(publicReads[4],"新公開枠"));
    await settle();
    assert.equal(privateReads.length,2);
    assert.ok(text(container).includes("新公開枠"));
    assert.ok(!text(container).includes("旧公開枠"));
    assert.equal(container.querySelectorAll(".sl.mine").length,0);
    await act(async()=>resolvePrivate(privateReads[1],false,"新利用者通知"));
    await settle();
    assert.ok(text(container).includes("新利用者通知"));
    assert.equal(container.querySelectorAll(".sl.mine").length,0);
    assert.equal(container.querySelectorAll("button").length,0);
    await act(async()=>root.render(null));
    transition("pageshow",true);
    assert.equal(publicReads.length,5);
  } finally {
    if(root) await act(async()=>root.unmount());
    globalThis.fetch=oldFetch;dom.window.setInterval=oldInterval;dom.window.clearInterval=oldClear;
    container.remove();
  }
});

test("MIG-0514 U03z: same-event visibility replacement masks old public and private baselines", { skip: skipUi }, async () => {
  const base = detailOf("autumn-collab-2026");
  const detailA = { ...base, event: { ...base.event, visibility_status: "public_name" } };
  const detailB = { ...base, event: { ...base.event, visibility_status: "anonymous" } };
  const detailC = { ...base, event: { ...base.event, visibility_status: "hidden" } };
  const detailD = { ...base, event: { ...base.event, visibility_status: "anonymous" } };
  const props = detail => ({ detail, builtAt: NOW });
  const oldFetch = globalThis.fetch;
  const publicReads = [], privateReads = [];
  globalThis.fetch = (url, init) => new Promise(resolve => {
    const request = { resolve, signal: init.signal };
    (String(url).endsWith("/viewer-overlay") ? privateReads : publicReads).push(request);
  });
  const publicResult = (request, name) => request.resolve({ ok: true, status: 200, json: async () => ({ event_id: "autumn-collab-2026", truncated: false, slots: [
    { id: "s1", status: "reserved", display_name: name },
    { id: "s2", status: "available" }, { id: "s3", status: "available" }, { id: "s4", status: "available" },
  ] }) });
  const privateResult = (request, owned, notice) => request.resolve({ ok: true, status: 200, json: async () => ({
    loggedIn: true, authUnavailable: false, isBanned: false, needsTermsAcceptance: false,
    canReserveSlot: true, canPost: true, operatorOverrideAllowed: false, viewerXId: null, viewerXIdNotice: notice,
    slots: [{ id: "s1", viewer_relation: owned ? "unassigned" : "none", is_owned_by_viewer: owned }],
  }) });
  const container = mount();
  let root;
  try {
    await act(async () => { root = createRoot(container); root.render(h(EventSlotsIsland, props(detailA))); });
    assert.equal(publicReads.length, 1);
    assert.equal(privateReads.length, 0);
    await act(async () => publicResult(publicReads[0], "old public name"));
    await settle();
    assert.equal(privateReads.length, 1, "private read follows the first public baseline");
    assert.ok(text(container).includes("old public name"));

    // public_name -> anonymous: mask the old public grid/name and retire RH-014
    // on the first same-event replacement render, before the new RH-020 settles.
    await act(async () => root.render(h(EventSlotsIsland, props(detailB))));
    assert.equal(publicReads.length, 2);
    assert.equal(privateReads.length, 1, "replacement cannot reuse the old RH-014 child");
    assert.equal(privateReads[0].signal.aborted, true);
    assert.equal(container.querySelectorAll(".sl.taken").length, 0);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.ok(!text(container).includes("old public name"));
    await act(async () => privateResult(privateReads[0], true, "late old viewer notice"));
    await settle();
    assert.ok(!text(container).includes("late old viewer notice"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);

    // anonymous -> hidden before B's RH-020 settles. Its late named response
    // cannot paint the new detail even when the fetch ignores AbortSignal.
    await act(async () => root.render(h(EventSlotsIsland, props(detailC))));
    assert.equal(publicReads.length, 3);
    assert.equal(publicReads[1].signal.aborted, true);
    assert.equal(privateReads.length, 1);
    await act(async () => publicResult(publicReads[1], "late anonymous public name"));
    await settle();
    assert.ok(!text(container).includes("late anonymous public name"));
    assert.ok(!text(container).includes("old public name"));
    assert.equal(container.querySelectorAll(".sl.taken").length, 0);

    // A fresh hidden-mode response may expose occupancy but not identity.
    await act(async () => publicResult(publicReads[2], null));
    await settle();
    assert.equal(privateReads.length, 2);
    assert.equal(container.querySelectorAll(".sl.taken").length, 1);
    assert.ok(!text(container).includes("old public name"));

    // hidden -> anonymous with a failed new read cannot fall back to the
    // previous redacted public baseline or its private viewer.
    await act(async () => root.render(h(EventSlotsIsland, props(detailD))));
    assert.equal(publicReads.length, 4);
    assert.equal(privateReads.length, 2);
    assert.equal(privateReads[1].signal.aborted, true);
    assert.equal(container.querySelectorAll(".sl.taken").length, 0);
    await act(async () => publicReads[3].resolve({ ok: false, status: 503 }));
    await settle();
    assert.equal(privateReads.length, 2);
    assert.equal(container.querySelectorAll(".sl.taken").length, 0);
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.ok(!text(container).includes("old public name"));

    // A-B-A using the exact original detail object is a new generation, not
    // permission to resurrect the historical public/private snapshot.
    await act(async () => root.render(h(EventSlotsIsland, props(detailA))));
    assert.equal(publicReads.length, 5);
    assert.equal(privateReads.length, 2);
    assert.equal(container.querySelectorAll(".sl.taken").length, 0);
    await act(async () => privateResult(privateReads[1], true, "late hidden viewer notice"));
    await settle();
    assert.ok(!text(container).includes("late hidden viewer notice"));
    await act(async () => publicResult(publicReads[4], "fresh public name"));
    await settle();
    assert.equal(privateReads.length, 3);
    assert.ok(text(container).includes("fresh public name"));
    assert.ok(!text(container).includes("old public name"));
    await act(async () => privateResult(privateReads[2], false, "fresh viewer notice"));
    await settle();
    assert.ok(text(container).includes("fresh viewer notice"));
    assert.equal(container.querySelectorAll(".sl.mine").length, 0);
    assert.equal(container.querySelectorAll("button").length, 0);
  } finally {
    if (root) await act(async () => root.unmount());
    globalThis.fetch = oldFetch;
    container.remove();
  }
});

test("Island /event/[id]/release: list on the server, mode follows the URL hash like CURRENT", { skip: skipUi }, async () => {
  const model = buildEventReleaseModel(data.releases.get("autumn-collab-2026"));
  dom.reconfigure({ url: "https://flamenode.net/event/autumn-collab-2026/release" });
  document.body.innerHTML = "";
  let c = mount();
  c.innerHTML = renderToString(h(EventReleaseIsland, { model }));
  assert.equal(c.querySelectorAll(".rl-item").length, 2);
  const errors = [];
  let r;
  await act(async () => {
    r = hydrateRoot(c, h(EventReleaseIsland, { model }), { onRecoverableError: (e) => errors.push(e) });
  });
  await settle();
  assert.deepEqual(errors, []);
  assert.equal(dom.window.location.hash, "#list", "CURRENT syncs the hash to the mode");
  await act(async () => {
    c.querySelector('button[aria-label="カード表示"]').click();
  });
  assert.equal(c.querySelectorAll(".rl-tile").length, 2);
  assert.equal(dom.window.location.hash, "#grid");
  await act(async () => {
    c.querySelector('button[aria-label="作者別表示"]').click();
  });
  assert.ok(text(c).includes("個人参加") && text(c).includes("グループ参加"));
  assert.equal(c.querySelector('button[aria-label="作者別表示"]').getAttribute("aria-pressed"), "true");
  await act(async () => r.unmount());
  dom.reconfigure({ url: "https://flamenode.net/event/autumn-collab-2026/release#creator" });
  document.body.innerHTML = "";
  c = mount();
  await act(async () => {
    r = createRoot(c);
    r.render(h(EventReleaseIsland, { model }));
  });
  await settle();
  assert.ok(text(c).includes("グループ参加"));
  await act(async () => r.unmount());
});

// Source contract only (jsdom has no layout): at <=640px the 52px fixed public header must not cover the /slots and
// /release back links. Geometry was measured with playwright at 390/1440 (work-items/MIG-0502.md, 2026-10-30 lead fix).
test("mobile fixed-header offset for /slots and /release back links is in events.css", () => {
  const css = read("packages/ui/src/styles/events.css");
  assert.match(css, /@media \(max-width:640px\)\{\.ev-slots\{padding-top:calc\(52px \+ 40px\)\}\.ev-release\{padding-top:calc\(52px \+ 48px\)\}\}/);
});

test("MIG-0514 RH-020 requires a matching explicit public receipt before admitting private viewer data", async () => {
  const slots = [{ id: "same-slot", status: "reserved", display_name: "public" }];
  const good = { event_id: "event-a", truncated: false, slots };
  const cases = [
    [good, {}, true, 1],
    [{ ...good, truncated: true }, {}, true, 1],
    [{ ...good, slots: [] }, {}, true, 1],
    [{ ...good, event_id: "event-b" }, {}, false, 1],
    [{ truncated: false, slots }, {}, false, 1],
    [{ event_id: "event-a", slots }, {}, false, 1],
    [{ ...good, truncated: "false" }, {}, false, 1],
    [{ ...good, truncated: null }, {}, false, 1],
    [{ ...good, slots: [...slots, { ...slots[0], status: "available" }] }, {}, false, 1],
    [{ ...good, slots: [{ id: "", status: "available" }] }, {}, false, 1],
    [{ ...good, slots: [{ id: "same-slot", status: "archived" }] }, {}, false, 1],
    [good, { status: 206 }, false, 0],
    [good, { status: 202 }, false, 0],
    [good, { redirected: true }, false, 0],
    [good, { type: "opaque" }, false, 0],
    [good, { type: "opaqueredirect" }, false, 0],
    [good, { ok: false, status: 503 }, false, 0],
  ];
  for (const [payload, overrides, accepted, expectedJsonReads] of cases) {
    let calls = 0, jsonReads = 0;
    const result = await fetchLiveSlots("event-a", undefined, async (url, init) => {
      calls++;
      assert.equal(url, "/api/live/events/event-a/slots");
      assert.equal(init.credentials, "omit");
      assert.equal(init.cache, "no-store");
      assert.equal(init.redirect, "error");
      return { status: 200, ok: true, ...overrides,
        json: async () => { jsonReads++; return payload; } };
    });
    assert.equal(calls, 1);
    assert.equal(jsonReads, expectedJsonReads);
    assert.equal(result !== null, accepted);
    if (accepted) assert.equal(result.truncated, payload.truncated);
  }
  for (const id of ["", ".", "..", " event-a", "event-a ", "x".repeat(129), "\ud800"]) {
    let calls = 0;
    assert.equal(await fetchLiveSlots(id, undefined, async () => { calls++; throw new Error("unexpected"); }), null);
    assert.equal(calls, 0);
  }
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  assert.equal(await fetchLiveSlots("event-a", controller.signal, async () => { calls++; }), null);
  assert.equal(calls, 0);
  for (const during of ["fetch", "json"]) {
    const ctrl = new AbortController();
    let jsonReads = 0;
    const result = await fetchLiveSlots("event-a", ctrl.signal, async () => {
      if (during === "fetch") ctrl.abort();
      return { status: 200, ok: true, json: async () => {
        jsonReads++; ctrl.abort(); return good;
      } };
    });
    assert.equal(result, null);
    assert.equal(jsonReads, during === "fetch" ? 0 : 1);
  }
});
