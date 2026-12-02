import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveHonoVideoCreatorIcon } from "../src/routes/videos/videoIcon.ts";

const base = {
  c: { env: {} },
  formData: new FormData(),
  activeXId: "x_owner",
  videoId: "v_video",
};

test("SA-089 Hono icon adapter keeps the existing icon when mode is omitted", async () => {
  const result = await resolveHonoVideoCreatorIcon({
    ...base,
    parsed: { icon_mode: undefined, icon_url: null },
    existingIconUrl: "/api/media/video-icons/x_owner/v_video/old.png",
  });
  assert.deepEqual(result, {
    ok: true,
    iconUrl: "/api/media/video-icons/x_owner/v_video/old.png",
    uploadedKey: null,
    bucket: null,
    queryCount: 0,
  });
});

test("SA-089 Hono icon adapter keeps the existing icon for explicit keep mode", async () => {
  const result = await resolveHonoVideoCreatorIcon({
    ...base,
    parsed: { icon_mode: "keep", icon_url: null },
    existingIconUrl: "https://example.test/avatar.png",
  });
  assert.deepEqual(result, {
    ok: true,
    iconUrl: "https://example.test/avatar.png",
    uploadedKey: null,
    bucket: null,
    queryCount: 0,
  });
});

test("Hono icon adapter clears the existing icon for explicit none mode", async () => {
  const result = await resolveHonoVideoCreatorIcon({
    ...base,
    parsed: { icon_mode: "none", icon_url: null },
    existingIconUrl: "/api/media/old.png",
  });
  assert.deepEqual(result, {
    ok: true,
    iconUrl: null,
    uploadedKey: null,
    bucket: null,
    queryCount: 0,
  });
});

test("SA-086 create without an existing icon retains the existing-mode default", async () => {
  const result = await resolveHonoVideoCreatorIcon({
    ...base,
    parsed: { icon_mode: undefined, icon_url: null },
    existingIconUrl: null,
  });
  assert.deepEqual(result, {
    ok: false,
    status: 400,
    message: "アイコン URL が不正です。",
  });
});
