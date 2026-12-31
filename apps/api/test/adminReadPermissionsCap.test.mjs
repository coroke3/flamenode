import assert from "node:assert/strict";
import test from "node:test";
import { resolveStaffPermissionKeys } from "../src/routes/adminRead/permissions.ts";

test("resolveStaffPermissionKeys bounds oversized ASCII and multibyte UTF-8 custom_permission_keys_json before JSON.parse", () => {
  const valid = resolveStaffPermissionKeys({
    permission_preset: "custom",
    custom_permission_keys_json: JSON.stringify(["event.basic"]),
  });
  assert.deepEqual([...valid], ["event.basic"]);

  const hugeAscii = resolveStaffPermissionKeys({
    permission_preset: "custom",
    custom_permission_keys_json: JSON.stringify(["event.basic", "x".repeat(65536)]),
  });
  assert.deepEqual([...hugeAscii], []);

  // 22,000 Japanese chars = 66,000 UTF-8 bytes (> 64 KiB) while JS string length is < 65,536.
  const hugeMultibyte = resolveStaffPermissionKeys({
    permission_preset: "custom",
    custom_permission_keys_json: JSON.stringify(["event.basic", "あ".repeat(22000)]),
  });
  assert.deepEqual([...hugeMultibyte], []);
});
