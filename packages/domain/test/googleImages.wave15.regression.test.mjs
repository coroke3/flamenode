import assert from "node:assert/strict";
import test from "node:test";
import {
  cachedGoogleImageUrl,
  extractGoogleDriveImageId,
} from "../src/video/googleImages.ts";

test("extractGoogleDriveImageId rejects userinfo and non-standard ports", () => {
  assert.equal(
    extractGoogleDriveImageId(
      "https://user:pass@drive.google.com/file/d/abc123def/view",
    ),
    null,
  );
  assert.equal(
    extractGoogleDriveImageId(
      "https://drive.google.com:8443/file/d/abc123def/view",
    ),
    null,
  );
  assert.equal(
    extractGoogleDriveImageId("http://drive.google.com:8080/uc?id=abc123def"),
    null,
  );
  assert.equal(
    extractGoogleDriveImageId(
      "https://lh3.googleusercontent.com:9000/d/abc123def",
    ),
    null,
  );
});

test("extractGoogleDriveImageId preserves valid Drive and googleusercontent URLs", () => {
  assert.equal(
    extractGoogleDriveImageId(
      "https://drive.google.com/file/d/abc123def/view",
    ),
    "abc123def",
  );
  assert.equal(
    extractGoogleDriveImageId(
      "https://drive.google.com:443/file/d/abc123def/view",
    ),
    "abc123def",
  );
  assert.equal(
    extractGoogleDriveImageId("http://drive.google.com:80/uc?id=abc123def"),
    "abc123def",
  );
  assert.equal(
    extractGoogleDriveImageId("https://lh3.googleusercontent.com/d/abc123def"),
    "abc123def",
  );
  assert.equal(
    extractGoogleDriveImageId(
      "https://drive.google.com./file/d/abc123def/view",
    ),
    null,
  );
});

test("cachedGoogleImageUrl validates /api/google-drive-image/ suffix", () => {
  assert.equal(
    cachedGoogleImageUrl("/api/google-drive-image/abc123def"),
    "/api/google-drive-image/abc123def",
  );
  assert.equal(
    cachedGoogleImageUrl("/api/google-drive-image/../../admin"),
    null,
  );
  assert.equal(
    cachedGoogleImageUrl("/api/google-drive-image/foo%2F..%2Fbar"),
    null,
  );
  assert.equal(cachedGoogleImageUrl("/api/google-drive-image/"), null);
  assert.equal(cachedGoogleImageUrl("/api/google-drive-image/abc"), null);
  assert.equal(
    cachedGoogleImageUrl("/api/google-drive-image/abc123def/extra?x=1"),
    null,
  );
});
