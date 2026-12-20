import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  buildVideoEditPermissionGrantedNotification as build,
  getVideoPermissionNotificationUrlEnv,
  notificationUrlEnvFromBuild,
} from "../.test-dist/apps/app/src/lib/videoPermissionNotification.js";

const production = { NEXT_PUBLIC_SITE_URL: "https://canonical.example", NODE_ENV: "production" };
const args = { videoId: "v1", videoTitle: "作品" };

test("MIG-0715 U03 notification template keeps exact CURRENT copy and metadata", () => {
  const url = "https://canonical.example/dashboard/edit/v1";
  assert.deepEqual(build(args, production), {
    content: [
      "【FlameNode】作品の編集権限が付与されました",
      "作品「作品」を共同編集できるようになりました。\nタイトル・紹介文・メンバー情報など、許可された範囲を編集できます。",
      "■ 次に行うこと",
      `編集画面を開き、担当範囲の修正を行ってください。\n編集画面を開く\n${url}`,
    ].join("\n\n"),
    video_id: "v1", url,
  });
});

test("MIG-0715 U03 uses supplied canonical origin, not browser or process origin", () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://preview.example" } } });
    const result = build(args, { ...production, NEXT_PUBLIC_SITE_URL: " https://CANONICAL.example:443/ " });
    assert.equal(result.url, "https://canonical.example/dashboard/edit/v1");
    assert.ok(result.content.endsWith(result.url));
    assert.doesNotMatch(result.content, /preview\.example/);
    assert.throws(() => build(args, { NODE_ENV: "production" }), /NEXT_PUBLIC_SITE_URL_MISSING/);
  } finally {
    if (before) Object.defineProperty(globalThis, "window", before);
    else delete globalThis.window;
  }
});

test("MIG-0715 U03 neutralizes mentions and uses the exact Hono edit resource segment", () => {
  const title = "@everyone <@123> @here";
  for (const videoId of [
    "v1", "vid 1", "a/b", "a%2Fb", "%2e", "%2e%2e", "a?b#c", "a\\b",
    "a/../b", "a\n\tb", "日本語😀", " a ", "...", "/", "?", "#", "a%", "a\0b", "a+b", "a&b",
  ]) {
    const result = build({ videoId, videoTitle: title }, production);
    const url = new URL(result.url);
    assert.equal(result.url, "https://canonical.example/dashboard/edit/" + encodeURIComponent(videoId));
    assert.ok(result.content.endsWith("\n" + result.url));
    assert.ok(result.content.includes("@\u200beveryone \\<@\u200b123\\> @\u200bhere"));
    assert.equal(result.video_id, videoId);
    assert.equal(url.search, "");
    assert.equal(url.hash, "");
    assert.equal(url.pathname.split("/").length, 4);
    assert.equal(decodeURIComponent(url.pathname.slice("/dashboard/edit/".length)), videoId);
  }
  for (const videoId of ["", ".", "..", "\ud800", "\udfff", "a\ud800b", "\udc00a"]) {
    assert.throws(() => build({ videoId, videoTitle: title }, production), { message: "NOTIFICATION_VIDEO_ID_INVALID" });
  }
});

test("MIG-0715 U03 production notification previews require HTTPS, not merely a non-loopback origin", () => {
  for (const origin of ["http://canonical.example", "http://canonical.example:8080", "http://192.0.2.1"]) {
    assert.throws(() => build(args, { ...production, NEXT_PUBLIC_SITE_URL: origin }), { message: "NEXT_PUBLIC_SITE_URL_HTTPS_REQUIRED" });
    for (const NODE_ENV of ["development", "test"]) {
      assert.equal(build(args, { NEXT_PUBLIC_SITE_URL: origin, NODE_ENV }).url, origin + "/dashboard/edit/v1");
    }
  }
});

test("MIG-0715 U03 rejects missing, malformed, credential-bearing and non-origin configuration", () => {
  for (const origin of [undefined, "", "  "]) {
    assert.throws(() => build(args, { ...production, NEXT_PUBLIC_SITE_URL: origin }), { message: "NEXT_PUBLIC_SITE_URL_MISSING" });
  }
  for (const origin of ["not a URL", "//canonical.example", "ftp://canonical.example", "https://user:pass@canonical.example", "https://canonical.example/base", "https://canonical.example/?a=1", "https://canonical.example/#fragment"]) {
    assert.throws(() => build(args, { ...production, NEXT_PUBLIC_SITE_URL: origin }), { message: "NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN" });
  }
});

test("MIG-0715 U03 forbids production loopback and permits CURRENT development origin", () => {
  for (const origin of ["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
    assert.throws(() => build(args, { ...production, NEXT_PUBLIC_SITE_URL: origin }), { message: "NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN" });
    assert.equal(build(args, { NEXT_PUBLIC_SITE_URL: origin, NODE_ENV: "development" }).url, `${origin}/dashboard/edit/v1`);
  }
});

test("MIG-0715 U03 forbids production loopback variants and unspecified hosts while allowing public domains", () => {
  for (const host of ["localhost.", "foo.localhost", "127.0.0.2", "0.0.0.0", "[::]", "[::ffff:127.0.0.1]"]) {
    const origin = `https://${host}`;
    assert.throws(() => build(args, { ...production, NEXT_PUBLIC_SITE_URL: origin }), { message: "NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN" });
  }
  for (const host of ["mylocalhost.example", "127.canonical.example"]) {
    const origin = `https://${host}`;
    assert.equal(build(args, { ...production, NEXT_PUBLIC_SITE_URL: origin }).url, `${origin}/dashboard/edit/v1`);
  }
});


test("MIG-0715 U03 Personal build maps only the configured public origin and explicit runtime mode", () => {
  const viteConfig = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.ok(viteConfig.includes('__FLAMENODE_PUBLIC_SITE_URL__: JSON.stringify(process.env.NEXT_PUBLIC_SITE_URL ?? "")'));
  assert.ok(viteConfig.includes('__FLAMENODE_RUNTIME_MODE__: JSON.stringify(command === "build" ? "production" : "development")'));
  assert.equal(viteConfig.includes("window.location"), false);
  assert.equal(viteConfig.includes("request.url"), false);
});

test("MIG-0715 U03 build-origin adapter preserves production/dev mode and fails closed when origin is missing", () => {
  assert.deepEqual(notificationUrlEnvFromBuild({
    publicSiteUrl: "https://canonical.example",
    runtimeMode: "production",
  }), production);

  const development = notificationUrlEnvFromBuild({
    publicSiteUrl: "http://localhost:5173",
    runtimeMode: "development",
  });
  assert.deepEqual(development, {
    NEXT_PUBLIC_SITE_URL: "http://localhost:5173",
    NODE_ENV: "development",
  });

  const missing = notificationUrlEnvFromBuild({ runtimeMode: "production" });
  assert.equal(missing.NEXT_PUBLIC_SITE_URL, undefined);
  assert.throws(() => build(args, missing), { message: "NEXT_PUBLIC_SITE_URL_MISSING" });
  assert.throws(() => notificationUrlEnvFromBuild({ runtimeMode: "preview" }), {
    message: "NOTIFICATION_RUNTIME_MODE_MISSING",
  });
});

test("MIG-0715 U03 build env accessor is safe and fail-closed in Node tests without Vite constants", () => {
  assert.deepEqual(getVideoPermissionNotificationUrlEnv(), {
    NEXT_PUBLIC_SITE_URL: undefined,
    NODE_ENV: "test",
  });
});

test("MIG-0715 U03 Vite resolveConfig smoke test injects build/serve defines and fails closed when origin is missing", async () => {
  const { resolveConfig } = await import("vite");
  const configFile = fileURLToPath(new URL("../vite.config.ts", import.meta.url));
  const prev = process.env.NEXT_PUBLIC_SITE_URL;
  try {
    process.env.NEXT_PUBLIC_SITE_URL = "https://canonical.example";
    const buildCfg = await resolveConfig({ configFile }, "build", "production");
    assert.equal(buildCfg.define?.__FLAMENODE_PUBLIC_SITE_URL__, JSON.stringify("https://canonical.example"));
    assert.equal(buildCfg.define?.__FLAMENODE_RUNTIME_MODE__, JSON.stringify("production"));

    delete process.env.NEXT_PUBLIC_SITE_URL;
    const serveCfg = await resolveConfig({ configFile }, "serve", "development");
    assert.equal(serveCfg.define?.__FLAMENODE_PUBLIC_SITE_URL__, JSON.stringify(""));
    assert.equal(serveCfg.define?.__FLAMENODE_RUNTIME_MODE__, JSON.stringify("development"));
  } finally {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = prev;
  }
});
