import assert from "node:assert/strict";
import test from "node:test";
import { resolveManageXIconUrl } from "../src/routes/manage/icon.ts";

test("resolveManageXIconUrl reuses HMAC CryptoKey for same secret and rotates cleanly on secret change", async () => {
  let importCount = 0;
  const origImportKey = globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle);
  const origDescriptor = Object.getOwnPropertyDescriptor(globalThis.crypto.subtle, "importKey");
  globalThis.crypto.subtle.importKey = (...args) => {
    importCount += 1;
    return origImportKey(...args);
  };
  try {
    const base = {
      iconUrl: "/api/media/x-icons/u1/avatar.png",
      approvalStatus: "approved",
      now: 1735600000,
    };
    const [urlA1, urlA2] = await Promise.all([
      resolveManageXIconUrl({ ...base, authSecret: "secret-a-000000000000000000000000" }),
      resolveManageXIconUrl({ ...base, authSecret: "secret-a-000000000000000000000000" }),
    ]);
    assert.ok(urlA1 && urlA1.startsWith("/api/media/manage-x-icon/"));
    assert.equal(urlA1, urlA2);
    assert.equal(importCount, 1);

    const urlB = await resolveManageXIconUrl({ ...base, authSecret: "secret-b-000000000000000000000000" });
    assert.ok(urlB && urlB !== urlA1);
    assert.equal(importCount, 2);

    const urlA3 = await resolveManageXIconUrl({ ...base, authSecret: "secret-a-000000000000000000000000" });
    assert.equal(urlA3, urlA1);
    assert.equal(importCount, 3);
  } finally {
    if (origDescriptor) {
      Object.defineProperty(globalThis.crypto.subtle, "importKey", origDescriptor);
    } else {
      globalThis.crypto.subtle.importKey = origImportKey;
    }
  }
});
