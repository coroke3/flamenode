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

test("SA-086/089 failed or unacknowledged icon PUT compensates only the fresh key", async () => {
  // Structurally valid PNG fixture, same bounded signature/geometry as the
  // existing route parity fixture (not a browser image-decode test).
  const bytes = [137, 80, 78, 71, 13, 10, 26, 10];
  const chunk = (kind, data) => {
    bytes.push(0, 0, 0, data.length, ...Array.from(kind, (c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0);
  };
  chunk("IHDR", [0, 0, 0, 64, 0, 0, 0, 64, 8, 2, 0, 0, 0]);
  chunk("IDAT", [0x78, 0x01, 0x01, 0x00, 0x00, 0xff, 0xff]);
  chunk("IEND", []);
  const formData = new FormData();
  formData.set("icon_file", new File([new Uint8Array(bytes)], "icon.png", { type: "image/png" }));
  const prior = "video-icons/x_owner/v_video/prior.png";
  const other = "video-icons/other/unrelated/keep.png";
  const failure = { ok: false, status: 503, message: "ストレージが利用できません。" };
  for (const existingIconUrl of [null, "/api/media/" + prior]) {
    for (const outcome of ["success", "reject-before", "reject-after", "null-before", "null-after"]) {
      for (const cleanup of ["ok", "reject", "reject-and-log"]) {
        const objects = new Map([[prior, "old"], [other, "other"]]);
        const puts = [];
        const deletes = [];
        const logs = [];
        const original = console.error;
        const bucket = {
          async put(key, buffer, options) {
            puts.push(key);
            assert.match(key, /^video-icons\/x_owner\/v_video\/[a-f0-9-]+\.png$/);
            assert.notEqual(key, prior);
            assert.equal(buffer.byteLength, bytes.length);
            assert.deepEqual(options, { httpMetadata: { contentType: "image/png" } });
            if (outcome.endsWith("-before")) {
              if (outcome === "null-before") return null;
              throw new Error("private-put-detail");
            }
            objects.set(key, "fresh");
            if (outcome === "reject-after") throw new Error("private-put-detail");
            if (outcome === "null-after") return null;
            return { key, size: buffer.byteLength };
          },
          async delete(key) {
            deletes.push(key);
            if (cleanup !== "ok") throw new Error("private-delete-detail");
            objects.delete(key);
          },
        };
        try {
          console.error = (...args) => {
            logs.push(args);
            if (cleanup === "reject-and-log") throw new Error("private-log-detail");
          };
          const result = await resolveHonoVideoCreatorIcon({
            ...base,
            c: { env: { BUCKET: bucket } },
            formData,
            existingIconUrl,
            parsed: { icon_mode: "upload", icon_url: null },
          });
          assert.equal(puts.length, 1);
          const key = puts[0];
          if (outcome === "success") {
            assert.deepEqual(result, {
              ok: true,
              iconUrl: "/api/media/" + key,
              uploadedKey: key,
              bucket,
              queryCount: 0,
            });
            assert.deepEqual(deletes, []);
            assert.equal(objects.get(key), "fresh");
            assert.deepEqual(logs, []);
          } else {
            assert.deepEqual(result, failure);
            assert.deepEqual(deletes, [key]);
            assert.equal(objects.has(key), outcome.endsWith("-after") && cleanup !== "ok");
            assert.deepEqual(logs, cleanup === "ok" ? [] : [["video_icon_orphan_cleanup_failed"]]);
          }
          assert.equal(objects.get(prior), "old");
          assert.equal(objects.get(other), "other");
        } finally {
          console.error = original;
        }
      }
    }
  }
});
