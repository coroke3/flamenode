// MIG-0511 U01: CURRENT public X icon priority and optional verified snapshot fallback.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  loadPublicXIconMapForBuild,
  portfolioIconUrl,
  projectEventDetailIcons,
  projectVideoMemberPresentation,
  projectPublicXIconMap,
} from "../apps/site/src/lib/publicIconMap.ts";
import { PUBLIC_X_ICON_MAP_KEY, SnapshotBuildError } from "../apps/site/src/lib/publicDataLoader.ts";
import { buildPortfolioHead } from "../apps/site/src/lib/userViews.ts";
import { loadEventBuildData } from "../apps/site/src/lib/eventData.ts";
import { buildEventDetailData, eventIslandDetail } from "../apps/site/src/lib/eventDetail.ts";

const entry = (source, icon_url) => ({ source, icon_url });
const user = (id, icon_url) => ({ x_id: id, x_name: id, icon_url });

test("T01: registered and none priorities are preserved, public index fills video and missing entries", () => {
  const primary = {
    schema_version: 1, generated_at: 100, entries: {
      registered_a: entry("registered", "https://example.com/old-reg.png"),
      none_a: entry("none", "https://example.com/old-none.png"),
      video_a: entry("video", "https://example.com/old-video.png"),
      video_missing: entry("video", "https://example.com/fallback.png"),
    },
  };
  const index = {
    generated_at: 200,
    items: [
      user("registered_a", "https://example.com/new-reg.png"),
      user("none_a", "https://example.com/new-none.png"),
      user("video_a", "https://example.com/new-video.png"),
      user("new_user", null),
      user("video_missing", null),
    ],
  };
  const result = projectPublicXIconMap(primary, index);
  assert.ok(result);
  assert.equal(result.generated_at, 100);
  assert.deepEqual(result.entries.registered_a, primary.entries.registered_a);
  assert.deepEqual(result.entries.none_a, primary.entries.none_a);
  assert.deepEqual(result.entries.video_a, entry("registered", "https://example.com/new-video.png"));
  assert.deepEqual(result.entries.video_missing, entry("none", "https://example.com/fallback.png"));
  assert.deepEqual(result.entries.new_user, entry("none", null));
  assert.deepEqual(
    JSON.parse(JSON.stringify(projectPublicXIconMap(primary, null))),
    primary,
    "external JSON payload remains identical even with a prototype-free internal dictionary",
  );
  assert.equal(projectPublicXIconMap(null, null), null);
  const fromIndex = projectPublicXIconMap(null, index);
  assert.equal(fromIndex.generated_at, 200);
  assert.deepEqual(fromIndex.entries.video_a, entry("registered", "https://example.com/new-video.png"));
});

test("T02: optional icon map accepts only a SHA-verified, manifest-allowed public snapshot", async () => {
  assert.equal((await loadPublicXIconMapForBuild({})).size, 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fn-icon-map-"));
  const keyFile = path.join(dir, PUBLIC_X_ICON_MAP_KEY);
  const manifestFile = path.join(dir, "manifest.json");
  const payload = {
    schema_version: 1, generated_at: 123,
    entries: { demo_user: entry("registered", "https://example.com/user.png") },
  };
  const sha256 = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const writeManifest = (allowedKeys) => fs.writeFileSync(manifestFile,
    JSON.stringify({ schemaVersion: 1, generation: "g1", allowedKeys, blockedKeys: [] }));
  const writeEnvelope = (digest = sha256) => fs.writeFileSync(keyFile,
    JSON.stringify({ schemaVersion: 1, generation: "g1", key: PUBLIC_X_ICON_MAP_KEY,
      visibility: "public", sha256: digest, payload }));
  const env = {
    FLAMENODE_SNAPSHOT_DIR: dir,
    FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
    FLAMENODE_SNAPSHOT_GENERATION: "g1",
  };
  const warnings = [];
  const originalWarn = console.warn;
  try {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    writeEnvelope();
    writeManifest([]);
    assert.equal((await loadPublicXIconMapForBuild(env)).size, 0, "missing optional manifest entry");
    assert.equal(warnings.length, 0);
    writeManifest([PUBLIC_X_ICON_MAP_KEY]);
    const good = await loadPublicXIconMapForBuild(env);
    assert.deepEqual(good.get("demo_user"), entry("registered", "https://example.com/user.png"));

    console.warn = (message) => warnings.push(message);
    writeEnvelope("a".repeat(64));
    assert.equal((await loadPublicXIconMapForBuild(env)).size, 0, "tampered digest never displayed");
    assert.equal(warnings.length, 1, "only one safe warning for bad digest");
    assert.match(warnings[0], /HASH_MISMATCH/);
    assert.doesNotMatch(warnings[0], /example.com/);
    fs.rmSync(keyFile);
    assert.equal((await loadPublicXIconMapForBuild(env)).size, 0, "optional missing map");
  } finally {
    console.warn = originalWarn;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T03: video member icon and profile projections preserve CURRENT fail-closed semantics", () => {
  const member = {
    x_user_id: "member_a",
    icon_url: "https://example.com/old.png",
    has_public_profile: false,
  };
  assert.deepEqual(projectVideoMemberPresentation(member, new Map()), {
    iconUrl: "https://example.com/old.png",
    profileHref: null,
  }, "missing optional icon map retains the legacy icon without adding a profile link");

  assert.deepEqual(projectVideoMemberPresentation({
    x_user_id: "member_a", has_public_profile: false,
  }, new Map()), { iconUrl: null, profileHref: null },
  "CURRENT static members may omit icon_url altogether");

  const registeredMap = new Map([["member_a", entry("registered", "https://example.com/new.png")]]);
  assert.deepEqual(projectVideoMemberPresentation(member, registeredMap), {
    iconUrl: "https://example.com/new.png",
    profileHref: "/user/member_a",
  });
  const noIconMap = new Map([["member_a", entry("none", null)]]);
  assert.deepEqual(projectVideoMemberPresentation(member, noIconMap), {
    iconUrl: null,
    profileHref: "/user/member_a",
  }, "known no-icon users suppress stale icons but retain public profile links");

  const videoMap = new Map([["member_a", entry("video", "https://example.com/video.png")]]);
  assert.equal(projectVideoMemberPresentation(member, videoMap).profileHref, null,
    "a video-only icon must not authorize a public profile");
  assert.equal(projectVideoMemberPresentation({ ...member, has_public_profile: true }, videoMap).profileHref,
    "/user/member_a", "existing CURRENT profile visibility is preserved");
  assert.deepEqual(projectVideoMemberPresentation({ ...member, x_user_id: null }, registeredMap), {
    iconUrl: "https://example.com/old.png",
    profileHref: null,
  }, "missing identity never creates a profile link");
});

test("T05: portfolio OGP projection stays browser-safe and matches the pure helper", () => {
  const iconMap = new Map([["portfolio", entry("registered", "https://example.com/portfolio.png")]]);
  const profile = { user: { id: "portfolio", x_name: "Creator", profile_text: null, icon_url: null } };
  const head = buildPortfolioHead(profile, iconMap);
  assert.equal(head.ogImage, portfolioIconUrl(profile.user, iconMap));
  const sharedViewModel = fs.readFileSync("apps/site/src/lib/userViews.ts", "utf8");
  assert.doesNotMatch(sharedViewModel, /from ["']\.\/publicIconMap\.ts["']/,
    "browser UsersIndexIsland must not import Node fs/crypto snapshot loader transitively");
});

test("T04/T05: event detail icons and portfolio fallback keep current public profile semantics", () => {
  const iconMap = new Map([
    ["staff_a", entry("none", "https://example.com/new-staff.png")],
    ["creator_a", entry("registered", "https://example.com/new-creator.png")],
    ["portfolio", entry("registered", "https://example.com/portfolio.png")],
  ]);
  const detail = {
    publicStaff: [
      { x_user_id: "staff_a", icon_url: "https://example.com/old-staff.png", has_public_profile: false },
      { x_user_id: "other", icon_url: "https://example.com/other.png", has_public_profile: false },
    ],
    publicVideos: [{ creator_x_user_id: "creator_a", creator_icon_url: "https://example.com/old-video.png" }],
  };
  const projected = projectEventDetailIcons(detail, iconMap);
  assert.equal(projected.publicStaff[0].icon_url, "https://example.com/new-staff.png");
  assert.equal(projected.publicStaff[0].has_public_profile, true);
  assert.equal(projected.publicStaff[1].icon_url, "https://example.com/other.png");
  assert.equal(projected.publicStaff[1].has_public_profile, false);
  assert.equal(projected.publicVideos[0].creator_icon_url, "https://example.com/new-creator.png");
  assert.equal(detail.publicStaff[0].icon_url, "https://example.com/old-staff.png", "input not mutated");
  assert.equal(portfolioIconUrl({ id: "portfolio", icon_url: "https://example.com/profile.png" }, iconMap),
    "https://example.com/profile.png", "explicit profile icon takes priority");
  assert.equal(portfolioIconUrl({ id: "portfolio", icon_url: null }, iconMap),
    "https://example.com/portfolio.png");
  assert.equal(portfolioIconUrl({ id: "unknown", icon_url: null }, iconMap), null);
});

// Work Order T03 calls buildVideoPages itself, so the creatorHref change and the iconMap pass-through are covered.
// videoPage.ts reaches CURRENT modules with extensionless relative imports, which Node strip-types cannot
// resolve; a resolve hook retries those as `.ts` for this test only (no CURRENT file is changed).
test("T03 (Work Order): buildVideoPages projects member icon/profile and creatorHref from the icon map", async () => {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (/^\.\.?\//.test(specifier) && !path.extname(specifier)) return next(specifier + ".ts", context);
        throw error;
      }
    },
  });
  const { buildVideoPages } = await import("../apps/site/src/lib/videoPage.ts");
  const { FIXTURE_VIDEO_DETAIL_PAYLOADS } = await import("../apps/site/src/lib/videoFixtures.ts");
  const base = FIXTURE_VIDEO_DETAIL_PAYLOADS["vid-bbb"];
  const withMember = {
    ...base,
    video: { ...base.video, creator_has_public_profile: false },
    public_members: [{
      id: "m1", display_name: "メンバーA", x_user_id: "member_a", role_label: "映像",
      icon_url: "https://example.com/old.png", has_public_profile: false,
    }],
  };
  const build = (iconMap) => {
    const pages = buildVideoPages(withMember, "fixture:vid-bbb", 1_760_000_000, iconMap);
    assert.equal(pages.length, 1);
    return pages[0].data;
  };
  const fromMap = build(new Map([
    ["member_a", entry("registered", "https://example.com/new.png")],
    ["hato", entry("none", null)],
  ]));
  assert.equal(fromMap.members[0].iconUrl, "https://example.com/new.png");
  assert.equal(fromMap.members[0].profileHref, "/user/member_a");
  assert.equal(fromMap.creator.profileHref, "/user/hato", "projected public profile links the creator (CURRENT [id]/page.tsx:228-233)");

  const empty = build(new Map());
  assert.equal(empty.members[0].iconUrl, "https://example.com/old.png");
  assert.equal(empty.members[0].profileHref, null);
  assert.equal(empty.creator.profileHref, null);

  const videoOnly = build(new Map([["hato", entry("video", "https://example.com/v.png")]]));
  assert.equal(videoOnly.creator.profileHref, null, "a video-only entry must not link the creator profile");
});



test("Issue #950: video creator and member links require emitted profile routes", async () => {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (/^\.\.?\//.test(specifier) && !path.extname(specifier)) return next(specifier + ".ts", context);
        throw error;
      }
    },
  });
  const { buildVideoPages } = await import("../apps/site/src/lib/videoPage.ts");
  const { FIXTURE_VIDEO_DETAIL_PAYLOADS } = await import("../apps/site/src/lib/videoFixtures.ts");
  const base = FIXTURE_VIDEO_DETAIL_PAYLOADS["vid-bbb"];
  const payload = {
    ...base,
    video: { ...base.video, creator_x_user_id: "orphan_creator", creator_has_public_profile: true },
    public_members: [{
      id: "m-orphan",
      display_name: "Orphan member",
      x_user_id: "orphan_member",
      role_label: "Video",
      icon_url: "https://example.com/old-member.png",
      has_public_profile: true,
    }],
  };
  const iconMap = new Map([
    ["orphan_creator", entry("registered", "https://example.com/creator.png")],
    ["orphan_member", entry("registered", "https://example.com/member.png")],
  ]);
  const build = (emittedProfiles, input = payload, icons = iconMap) =>
    buildVideoPages(input, "fixture:vid-bbb", 1_760_000_000, icons, null, null, emittedProfiles)[0];

  const missingRoute = build(new Map());
  assert.equal(missingRoute.data.creator.profileHref, null);
  assert.equal(missingRoute.jsonLd[0].author.url, undefined);
  assert.equal(missingRoute.data.members[0].profileHref, null);
  assert.equal(missingRoute.data.members[0].iconUrl, "https://example.com/member.png",
    "route gating must not change icon projection");

  const emitted = build(new Map([["orphan_creator", {}], ["orphan_member", {}]]));
  assert.equal(emitted.data.creator.profileHref, "/user/orphan_creator");
  assert.match(emitted.jsonLd[0].author.url, /\/user\/orphan_creator$/);
  assert.equal(emitted.data.members[0].profileHref, "/user/orphan_member");

  const ineligiblePayload = {
    ...payload,
    video: { ...payload.video, creator_has_public_profile: false },
    public_members: [{ ...payload.public_members[0], has_public_profile: false }],
  };
  const membershipAlone = build(
    new Map([["orphan_creator", {}], ["orphan_member", {}]]),
    ineligiblePayload,
    new Map(),
  );
  assert.equal(membershipAlone.data.creator.profileHref, null,
    "a generated route alone does not override CURRENT profile eligibility");
  assert.equal(membershipAlone.data.members[0].profileHref, null);
});

test("Issue #950: event staff links require emitted routes while icon fallback remains unchanged", async () => {
  const eventData = await loadEventBuildData({});
  const base = eventData.details.get("autumn-collab-2026");
  assert.ok(base, "fixture event detail must be available");
  const detail = {
    ...base,
    publicStaff: [{
      ...base.publicStaff[0],
      x_user_id: "orphan_staff",
      icon_url: "https://example.com/old-staff.png",
      has_public_profile: true,
    }],
  };
  const iconMap = new Map([["orphan_staff", entry("registered", "https://example.com/new-staff.png")]]);

  const missingRoute = projectEventDetailIcons(detail, iconMap, new Map());
  assert.equal(missingRoute.publicStaff[0].icon_url, "https://example.com/new-staff.png");
  assert.equal(missingRoute.publicStaff[0].has_public_profile, false);
  assert.equal(buildEventDetailData(eventIslandDetail(missingRoute), 1_760_000_000).staff[0].profileHref, null);

  const emitted = projectEventDetailIcons(detail, iconMap, new Map([["orphan_staff", {}]]));
  assert.equal(buildEventDetailData(eventIslandDetail(emitted), 1_760_000_000).staff[0].profileHref, "/user/orphan_staff");

  const ineligible = {
    ...detail,
    publicStaff: detail.publicStaff.map((member) => ({ ...member, has_public_profile: false })),
  };
  const membershipAlone = projectEventDetailIcons(ineligible, new Map(), new Map([["orphan_staff", {}]]));
  assert.equal(buildEventDetailData(eventIslandDetail(membershipAlone), 1_760_000_000).staff[0].profileHref, null,
    "route membership alone does not create a profile link");
});

test("Issue #950: supplemented index eligibility must intersect verified emitted profile receipts", async () => {
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (/^\.\.?\//.test(specifier) && !path.extname(specifier)) return next(specifier + ".ts", context);
        throw error;
      }
    },
  });
  try {
    const { buildVideoPages } = await import("../apps/site/src/lib/videoPage.ts");
    const { FIXTURE_VIDEO_DETAIL_PAYLOADS } = await import("../apps/site/src/lib/videoFixtures.ts");
    const { loadUserBuildDataFrom, snapshotPayloadSource } = await import("../apps/site/src/lib/userData.ts");
    const { USERS_INDEX_KEY, userProfileSnapshotKey } = await import("../apps/site/src/lib/publicDataLoader.ts");
    const generation = "issue-950-receipts";
    const url = "https://example.com/index-icon.png";
    const historical = "https://example.com/historical-icon.png";
    // Two distinct canonical handles for each receipt state. Use literal index
    // and prototype-like IDs as ordinary keys, not object properties.
    const cases = [
      ["matching", "index", "constructor"],
      ["missing", "__proto__", "missing_none"],
      ["blocked", "blocked_reg", "blocked_none"],
      ["nonpublic", "private_reg", "private_none"],
      ["mismatch", "mismatch_reg", "mismatch_none"],
      ["unlisted", "unlisted_reg", "unlisted_none"],
    ].flatMap(([state, registered, none], i) => [
      { state, id: registered, icon: url, prior: null, expectedSource: "registered", expectedIcon: url },
      { state, id: none, icon: null, prior: i % 2 ? historical : null, expectedSource: "none",
        expectedIcon: i % 2 ? historical : null },
    ]);
    const index = { generated_at: 200, items: cases.map(({ id, icon }) => user(id, icon)) };
    const primary = { schema_version: 1, generated_at: 100,
      entries: Object.fromEntries(cases.filter(c => c.prior !== null)
        .map(c => [c.id, entry("video", c.prior)])) };
    const supplemented = projectPublicXIconMap(primary, index);
    assert.ok(supplemented);
    const iconMap = new Map(Object.entries(supplemented.entries));

    const objects = new Map(), reads = [];
    const envelope = (key, payload, visibility = "public") => Buffer.from(JSON.stringify({
      schemaVersion: 1, generation, key, visibility,
      sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload,
    }));
    const profile = id => ({
      generated_at: 200, user: { id, x_name: id },
      works: { total: 0, items: [] }, collabs: { total: 0, items: [] },
    });
    objects.set(USERS_INDEX_KEY, envelope(USERS_INDEX_KEY, index));
    for (const c of cases) {
      if (c.state === "missing") continue;
      const key = userProfileSnapshotKey(c.id);
      objects.set(key, envelope(key, profile(c.state === "mismatch" ? "different_user" : c.id),
        c.state === "nonpublic" ? "private" : "public"));
    }
    const manifest = {
      schemaVersion: 1, generation,
      allowedKeys: [USERS_INDEX_KEY, ...cases.filter(c => c.state !== "unlisted")
        .map(c => userProfileSnapshotKey(c.id))],
      blockedKeys: cases.filter(c => c.state === "blocked").map(c => userProfileSnapshotKey(c.id)),
    };
    const source = { async read(key) { reads.push(key); return objects.get(key) ?? null; } };
    const inventory = await loadUserBuildDataFrom(snapshotPayloadSource(source, manifest, generation));
    assert.deepEqual([...inventory.users.keys()], ["index", "constructor"]);
    assert.deepEqual(inventory.index.map(row => row.x_id), ["index", "constructor"]);
    assert.deepEqual(reads, [USERS_INDEX_KEY, ...cases
      .filter(c => c.state !== "blocked" && c.state !== "unlisted")
      .map(c => userProfileSnapshotKey(c.id))],
      "manifest-denied objects are never read; missing and mismatched objects cannot create routes");

    const baseVideo = FIXTURE_VIDEO_DETAIL_PAYLOADS["vid-bbb"];
    const baseEvent = (await loadEventBuildData({})).details.get("autumn-collab-2026");
    assert.ok(baseEvent);
    for (const c of cases) {
      const label = c.state + "/" + c.expectedSource + "/" + c.id;
      const expectedHref = c.state === "matching" ? "/user/" + c.id : null;
      assert.deepEqual(iconMap.get(c.id), entry(c.expectedSource, c.expectedIcon), label);
      // Explicit false is the original #950 scenario: the OR predicate would
      // otherwise grant a link solely from a supplemented registered/none icon.
      const input = {
        ...baseVideo,
        video: { ...baseVideo.video, creator_x_user_id: c.id, creator_has_public_profile: false },
        public_members: [{
          id: "member-950", display_name: "Member", x_user_id: c.id,
          role_label: "Video", icon_url: historical, has_public_profile: false,
        }],
      };
      const page = buildVideoPages(input, "fixture:vid-bbb", 1_760_000_000,
        iconMap, null, null, inventory.users)[0];
      assert.equal(page.data.creator.profileHref, expectedHref, label + " creator");
      assert.equal(page.jsonLd[0].author.url,
        expectedHref ? new URL(expectedHref, page.jsonLd[0].url).toString() : undefined, label + " JSON-LD");
      assert.equal(page.data.members[0].profileHref, expectedHref, label + " member");
      assert.equal(page.data.members[0].iconUrl, c.expectedIcon, label + " member icon");
      const detail = { ...baseEvent, publicStaff: [{
        ...baseEvent.publicStaff[0], x_user_id: c.id, icon_url: historical, has_public_profile: false,
      }] };
      const projected = projectEventDetailIcons(detail, iconMap, inventory.users);
      assert.equal(projected.publicStaff[0].has_public_profile, expectedHref !== null, label + " staff flag");
      assert.equal(projected.publicStaff[0].icon_url, c.expectedIcon, label + " staff icon");
      assert.equal(buildEventDetailData(eventIslandDetail(projected), 1_760_000_000).staff[0].profileHref,
        expectedHref, label + " staff link");
      assert.equal(detail.publicStaff[0].has_public_profile, false, label + " input unchanged");
    }

    // Genuine loader integrity failure stays fatal; it is not a missing route.
    const key = userProfileSnapshotKey("index");
    const tampered = JSON.parse(objects.get(key).toString("utf8"));
    tampered.sha256 = "0".repeat(64);
    objects.set(key, Buffer.from(JSON.stringify(tampered)));
    await assert.rejects(loadUserBuildDataFrom(snapshotPayloadSource(source, manifest, generation)),
      { code: "HASH_MISMATCH" });
  } finally {
    hook.deregister();
  }
});

test("SEC-794: optional icon-map loader degrades under hostile errors and a throwing diagnostic sink", async () => {
  let codeReads = 0;
  let unsafeCoercions = 0;
  const poisoned = new SnapshotBuildError("HASH_MISMATCH", "SEC794_PRIVATE_PROVIDER_MESSAGE");
  Object.defineProperty(poisoned, "code", {
    get() { codeReads++; throw new Error("SEC794_POISONED_CODE_GETTER"); },
  });
  const malformed = new SnapshotBuildError("HASH_MISMATCH", "SEC794_PRIVATE_DETAILS");
  Object.defineProperty(malformed, "code", {
    value: { toString() { unsafeCoercions++; throw new Error("SEC794_STRING_COERCION"); } },
  });
  const trap = new Proxy(new Error("SEC794_PRIVATE_PROXY"), {
    getPrototypeOf() { throw new Error("SEC794_PROXY_TRAP"); },
  });
  const originalWarn = console.warn;
  const recorded = [];
  try {
    console.warn = (line) => { recorded.push(String(line)); };
    for (const failure of [poisoned, malformed, trap, new Error("SEC794_PRIVATE_SQL")]) {
      const env = new Proxy({}, { get() { throw failure; } });
      assert.equal((await loadPublicXIconMapForBuild(env)).size, 0);
    }
    assert.equal(codeReads, 1, "untrusted code accessor is inspected only under a guarded catch");
    assert.equal(unsafeCoercions, 0, "non-string codes are not stringified");
    assert.equal(recorded.length, 4);
    for (const line of recorded) {
      assert.match(line, /\(UNKNOWN\)/);
      assert.doesNotMatch(line, /SEC794_|PRIVATE_PROVIDER|PRIVATE_SQL/);
    }
    console.warn = () => { throw new Error("SEC794_CONSOLE_UNAVAILABLE"); };
    assert.equal((await loadPublicXIconMapForBuild(new Proxy({}, { get() { throw poisoned; } }))).size, 0,
      "logging failures must not abort an optional Astro build");
  } finally {
    console.warn = originalWarn;
  }
});


test("SEC: Astro users-index supplement preserves __proto__ and constructor X IDs and icon precedence", () => {
  const fromIndex = projectPublicXIconMap(null, {
    generated_at: 200,
    items: [
      user("__proto__", "https://example.test/user.png"),
      user("constructor", null),
    ],
  });
  assert.ok(fromIndex);
  assert.equal(Object.getPrototypeOf(fromIndex.entries), null);
  assert.equal(Object.hasOwn(fromIndex.entries, "__proto__"), true);
  assert.deepEqual(fromIndex.entries.__proto__, entry("registered", "https://example.test/user.png"));
  assert.equal(Object.hasOwn(fromIndex.entries, "constructor"), true);
  assert.deepEqual(fromIndex.entries.constructor, entry("none", null));

  const primary = JSON.parse(
    '{"schema_version":1,"generated_at":100,"entries":{' +
    '"__proto__":{"icon_url":"https://example.test/primary.png","source":"registered"},' +
    '"constructor":{"icon_url":"https://example.test/video.png","source":"video"}}}',
  );
  const projected = projectPublicXIconMap(primary, {
    generated_at: 200,
    items: [user("__proto__", "https://example.test/override.png"), user("constructor", null)],
  });
  assert.ok(projected);
  assert.deepEqual(projected.entries.__proto__, entry("registered", "https://example.test/primary.png"),
    "registered source must have precedence over a supplemental users-index row");
  assert.deepEqual(projected.entries.constructor, entry("none", "https://example.test/video.png"),
    "video-only source gains a public profile but retains the existing icon");
  assert.deepEqual(Object.keys(projected.entries).sort(), ["__proto__", "constructor"]);
  assert.equal(Object.getPrototypeOf(projected.entries), null);
  assert.match(JSON.stringify(projected), /"__proto__"/);
});

test("Issue #950: migrated SQLite creator projection and batched profiles agree with emitted link eligibility", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(specifier, context, next) {
      try { return next(specifier, context); }
      catch (error) {
        if (/^\.\.?\//.test(specifier) && !path.extname(specifier)) return next(specifier + ".ts", context);
        throw error;
      }
    },
  });
  const sqlite = new DatabaseSync(":memory:");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fn950-migrated-"));
  try {
    const { loadPublicCreatorProjectionSources, buildPublicUsersIndexItems } = await import("../src/lib/publicData/publicCreatorProjection.ts");
    const { buildPublicXIconMapPayloadFromProjection } = await import("../src/lib/publicData/publicIconProjection.ts");
    const { readUserObjects } = await import("../apps/site/scripts/batchedUserReader.ts");
    const { wrapSnapshot } = await import("../apps/site/scripts/produceSnapshots.ts");
    const { loadUserBuildDataFrom, userPayloadSourceFromEnv } = await import("../apps/site/src/lib/userData.ts");
    const { USERS_INDEX_KEY, userProfileSnapshotKey } = await import("../apps/site/src/lib/publicDataLoader.ts");
    const { buildVideoPages } = await import("../apps/site/src/lib/videoPage.ts");
    const { FIXTURE_VIDEO_DETAIL_PAYLOADS } = await import("../apps/site/src/lib/videoFixtures.ts");
    const now = 1_760_000_000, generation = "issue-950-migrated";
    const migrations = path.resolve("migrations");
    for (const name of fs.readdirSync(migrations).filter(n => n.endsWith(".sql")).sort((a, b) => a.localeCompare(b))) {
      const sql = fs.readFileSync(path.join(migrations, name), "utf8");
      if (name === "0043_db_canonical_migration.sql") {
        sqlite.exec("BEGIN IMMEDIATE"); sqlite.exec(sql); sqlite.exec("COMMIT");
      } else sqlite.exec(sql);
    }
    sqlite.exec("PRAGMA foreign_keys = ON");
    sqlite.prepare('INSERT INTO "user" (id) VALUES (?)').run("auth-950");
    const icon = "https://example.com/registered.png", historical = "https://example.com/historical.png";
    const cases = [
      { id: "reg_icon", status: "approved", registered: icon, legacy: historical, emitted: true },
      { id: "reg_none", status: "pending", registered: null, legacy: null, emitted: true },
      { id: "orphan_icon", status: null, registered: null, legacy: historical, emitted: false },
      { id: "orphan_none", status: null, registered: null, legacy: null, emitted: false },
      { id: "rejected_user", status: "rejected", registered: icon, legacy: historical, emitted: false },
    ];
    const putUser = sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status, profile_text, icon_url) VALUES (?, ?, ?, ?, ?)");
    for (const c of cases) if (c.status) putUser.run(c.id, c.id, c.status, "Profile", c.registered);
    const putVideo = sqlite.prepare("INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, creator_icon_url, submitted_by_user_id, visibility_status, scheduled_time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'auth-950', 'public', ?, ?, ?)");
    for (const [i, c] of cases.entries()) {
      // Legacy orphan rows cannot be created with current FK enforcement. Only
      // the disposable fixture models this historical state; restore FK immediately.
      if (!c.status) sqlite.exec("PRAGMA foreign_keys = OFF");
      try { putVideo.run("work-" + i, "Work " + i, "vid" + String(i).padStart(8, "0"), c.id, c.id, c.legacy, now, now, now); }
      finally { if (!c.status) sqlite.exec("PRAGMA foreign_keys = ON"); }
    }
    sqlite.exec("PRAGMA query_only = ON");
    const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const queries = [];
    const db = { prepare(sql) {
      assert.match(sql, /^\s*(SELECT|WITH)\b/i);
      queries.push(sql);
      const statement = sqlite.prepare(sql);
      let args = [];
      const st = { bind(...v) { args = v; return st; }, async all() { return { results: statement.all(...args) }; } };
      return st;
    } };
    const sources = await loadPublicCreatorProjectionSources(db, now);
    const index = { generated_at: now, items: buildPublicUsersIndexItems(sources, now) };
    const projected = projectPublicXIconMap(buildPublicXIconMapPayloadFromProjection(sources, now), index);
    assert.deepEqual(index.items.map(row => row.x_id).sort(), cases.filter(c => c.status !== "rejected").map(c => c.id).sort());
    assert.deepEqual(sources.orphans.map(row => row.x_id).sort(), ["orphan_icon", "orphan_none"]);
    const profiles = await readUserObjects(db, index.items.map(row => row.x_id), now);
    assert.deepEqual([...profiles.keys()].sort(), ["users/reg_icon.json", "users/reg_none.json"]);
    assert.equal(queries.length, 6, "three index reads, one profile and two ranked reads");
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, before);
    const snapshots = [wrapSnapshot(USERS_INDEX_KEY, generation, index), wrapSnapshot(PUBLIC_X_ICON_MAP_KEY, generation, projected)];
    for (const c of cases.filter(c => c.emitted)) snapshots.push(wrapSnapshot(userProfileSnapshotKey(c.id), generation, profiles.get("users/" + c.id + ".json")));
    for (const s of snapshots) {
      const file = path.join(dir, s.key);
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, s.json);
    }
    const manifestFile = path.join(dir, "manifest.json");
    fs.writeFileSync(manifestFile, JSON.stringify({ schemaVersion: 1, generation,
      allowedKeys: snapshots.map(s => s.key), blockedKeys: [userProfileSnapshotKey("rejected_user")] }));
    const env = { FLAMENODE_SNAPSHOT_DIR: dir, FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile, FLAMENODE_SNAPSHOT_GENERATION: generation };
    const [inventory, iconMap] = await Promise.all([
      loadUserBuildDataFrom(userPayloadSourceFromEnv(env)), loadPublicXIconMapForBuild(env),
    ]);
    assert.deepEqual([...inventory.users.keys()].sort(), ["reg_icon", "reg_none"]);
    assert.deepEqual(inventory.index.map(row => row.x_id).sort(), ["reg_icon", "reg_none"]);
    assert.equal(iconMap.get("orphan_icon").source, "registered");
    assert.equal(iconMap.get("orphan_none").source, "none");
    const baseVideo = FIXTURE_VIDEO_DETAIL_PAYLOADS["vid-bbb"];
    const baseEvent = (await loadEventBuildData({})).details.get("autumn-collab-2026");
    assert.ok(baseEvent);
    for (const c of cases) {
      const href = c.emitted ? "/user/" + c.id : null;
      const member = { id: "m-950", display_name: c.id, x_user_id: c.id, role_label: "Video", icon_url: c.legacy, has_public_profile: false };
      const input = { ...baseVideo, video: { ...baseVideo.video, creator_x_user_id: c.id, creator_has_public_profile: false }, public_members: [member] };
      const page = buildVideoPages(input, "fixture:vid-bbb", now, iconMap, null, null, inventory.users)[0];
      assert.equal(page.data.creator.profileHref, href, c.id);
      assert.equal(page.data.members[0].profileHref, href, c.id);
      assert.equal(page.jsonLd[0].author.url, href ? new URL(href, page.jsonLd[0].url).toString() : undefined, c.id);
      const expectedIcon = c.registered && c.emitted ? c.registered : c.legacy;
      assert.equal(page.data.members[0].iconUrl, expectedIcon, c.id);
      const detail = { ...baseEvent, publicStaff: [{ ...baseEvent.publicStaff[0], x_user_id: c.id, icon_url: c.legacy, has_public_profile: false }] };
      const staff = projectEventDetailIcons(detail, iconMap, inventory.users);
      assert.equal(staff.publicStaff[0].has_public_profile, c.emitted, c.id);
      assert.equal(staff.publicStaff[0].icon_url, expectedIcon, c.id);
      assert.equal(buildEventDetailData(eventIslandDetail(staff), now).staff[0].profileHref, href, c.id);
    }
  } finally {
    sqlite.close(); fs.rmSync(dir, { recursive: true, force: true }); hook.deregister();
  }
});
