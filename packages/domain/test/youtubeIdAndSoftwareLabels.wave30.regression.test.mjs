import assert from "node:assert/strict";
import test from "node:test";
import { extractYoutubeId } from "../src/video/youtubeId.ts";
import {
  normalizeSoftwareCatalogName,
  normalizeSoftwareKey,
  normalizeSoftwareLabels,
} from "../src/software/labels.ts";

test("MIG-0651 wave30: extractYoutubeId returns null on non-string truthy inputs without throwing", () => {
  assert.equal(extractYoutubeId(12345678901), null);
  assert.equal(extractYoutubeId({}), null);
  assert.equal(extractYoutubeId(["dQw4w9WgXcQ"]), null);
  assert.equal(extractYoutubeId("dQw4w9WgXcQ"), "dQw4w9WgXcQ");
});

test("MIG-0651 wave30: normalizeSoftwareLabels ignores sparse holes, Array.prototype pollution, and non-string entries", () => {
  Object.defineProperty(Array.prototype, 0, {
    value: "PollutedTool",
    writable: true,
    configurable: true,
  });
  try {
    const sparse = new Array(3);
    sparse[1] = "AviUtl";
    sparse[2] = 42;
    assert.deepEqual(normalizeSoftwareLabels(sparse), ["AviUtl"]);
  } finally {
    delete Array.prototype[0];
  }

  assert.deepEqual(normalizeSoftwareLabels(123), []);
  assert.deepEqual(normalizeSoftwareLabels({}), []);
  assert.deepEqual(normalizeSoftwareLabels([null, undefined, "After Effects", {}]), ["After Effects"]);
  assert.equal(normalizeSoftwareCatalogName(null), "");
  assert.equal(normalizeSoftwareKey(123), "");
});
