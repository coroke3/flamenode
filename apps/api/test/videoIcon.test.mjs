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

test("SA-086/089 existing media icon validates the complete bounded candidate receipt", async () => {
  const icon = "/api/media/xicons/x_owner/current.png";
  const other = "/api/media/xicons/x_owner/other.png";
  const unavailable = {
    ok: false, status: 503,
    message: "投稿処理中に一時的なエラーが発生しました。入力内容を確認して、もう一度お試しください。",
  };
  const denied = { ok: false, status: 400, message: "選択できないアイコンです。" };
  const selected = { ok: true, iconUrl: icon, uploadedKey: null, bucket: null, queryCount: 1 };
  const makeRequest = async (receipt, activeXId = "x_owner", raw = icon) => {
    const calls = [];
    const c = { env: { DB: {
      prepare(sql) {
        calls.push(["prepare", sql]);
        return { bind(...values) {
          calls.push(["bind", ...values]);
          return { async first() { calls.push(["first"]); return receipt; } };
        } };
      },
    } } };
    const result = await resolveHonoVideoCreatorIcon({
      ...base, c, activeXId, existingIconUrl: null,
      parsed: { icon_mode: "existing", icon_url: raw },
    });
    if (activeXId && raw.startsWith("/api/media/")) {
      assert.equal(calls.length, 3);
      assert.match(calls[0][1], /LIMIT 80/);
      assert.deepEqual(calls[1], ["bind", activeXId, activeXId]);
      assert.deepEqual(calls[2], ["first"]);
    } else assert.deepEqual(calls, []);
    return result;
  };
  const valid = (x_icon, icons) => ({ x_icon, video_icons_json: JSON.stringify(icons) });
  assert.deepEqual(await makeRequest(valid(icon, [])), selected);
  assert.deepEqual(await makeRequest(valid(null, [other, icon, icon])), selected);
  assert.deepEqual(await makeRequest(valid(null, [])), denied);
  assert.deepEqual(await makeRequest(valid(other, [other])), denied);
  const forty = Array.from({ length: 40 }, (_, i) => other + i);
  assert.deepEqual(await makeRequest(valid(null, [...forty.slice(0, 39), icon])), selected);
  assert.deepEqual(await makeRequest(valid(null, [...forty, icon])), denied);
  assert.deepEqual(await makeRequest(valid(icon, Array(80).fill(other))), selected);
  for (const receipt of [
    null, {}, { x_icon: icon }, { x_icon: icon, video_icons_json: null },
    { x_icon: icon, video_icons_json: "not JSON" },
    { x_icon: icon, video_icons_json: "{}" },
    { x_icon: icon, video_icons_json: '"not array"' },
    valid(icon, [null]), valid(icon, [other, 1]), valid(icon, [{ value: other }]),
    valid(icon, Array(81).fill(other)), valid(42, [icon]),
    { video_icons_json: JSON.stringify([icon]) },
  ]) assert.deepEqual(await makeRequest(receipt), unavailable);
  // The helper receives the creator ID, not the session's Active X.
  // CURRENT refuses a blank creator without accessing D1.
  assert.deepEqual(await makeRequest(valid(icon, [icon]), ""), denied);
  const external = await makeRequest(null, "", "https://example.test/avatar.png");
  assert.deepEqual(external, { ...selected, iconUrl: "https://example.test/avatar.png", queryCount: 0 });
  const noBinding = await resolveHonoVideoCreatorIcon({
    ...base, activeXId: "", existingIconUrl: null,
    c: { get env() { throw new Error("must not acquire DB"); } },
    parsed: { icon_mode: "existing", icon_url: icon },
  });
  assert.deepEqual(noBinding, denied);
});
