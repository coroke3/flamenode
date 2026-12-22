import assert from "node:assert/strict";
import test from "node:test";
import { resolveHonoVideoCreatorIcon } from "../src/routes/videos/videoIcon.ts";

test("resolveHonoVideoCreatorIcon upload mode rejects empty activeXId or videoId before touching R2", async () => {
  let putCalled = 0;
  const formData = new FormData();
  formData.set("icon_file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "icon.png", { type: "image/png" }));
  const c = {
    env: {
      BUCKET: {
        async put() {
          putCalled += 1;
          return {};
        },
        async delete() {},
      },
    },
  };

  for (const [activeXId, videoId] of [["", "v1"], ["x1", ""]]) {
    const result = await resolveHonoVideoCreatorIcon({
      c,
      formData,
      parsed: { icon_mode: "upload", icon_url: null },
      activeXId,
      videoId,
      existingIconUrl: null,
    });
    assert.deepEqual(result, { ok: false, status: 400, message: "選択できないアイコンです。" });
  }
  assert.equal(putCalled, 0);
});
