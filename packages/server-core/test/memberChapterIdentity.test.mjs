import test from "node:test";
import assert from "node:assert/strict";
import { remapMemberChaptersByIdentity } from "@flamenode/server-core/video/memberChapterIdentity";
import {
  remapMemberChaptersByIdentity as legacyRemapMemberChaptersByIdentity,
} from "../../../src/lib/video/memberChapterIdentity.ts";

test("MIG-0651 SA-089: CURRENT Next compatibility module re-exports the server-core identity remapper", () => {
  assert.strictEqual(
    legacyRemapMemberChaptersByIdentity,
    remapMemberChaptersByIdentity,
  );
});
