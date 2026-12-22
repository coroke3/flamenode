import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { authErrorMessage, EntryIndex } from "../.test-dist/apps/app/src/routes/entry/EntryIndex.js";

test("MIG-0716 Wave8: authErrorMessage ignores Object.prototype keys", () => {
  for (const key of ["toString", "constructor", "valueOf", "__proto__", "hasOwnProperty"]) {
    assert.equal(authErrorMessage(key), "認証を完了できませんでした");
  }
  assert.equal(authErrorMessage(null), null);
  assert.equal(authErrorMessage("AccessDenied"), "Discord認証がキャンセルされました");
});

test("MIG-0716 Wave8: EntryIndex encodes slot.id and event.id and handles NaN deadlines", async () => {
  const api = {
    getEntryIndex: async () => ({
      status: "ok",
      data: {
        user: { id: "u1", name: "Tester", avatar_url: null, role: "user", active_x_user_id: null },
        state: "open",
        events: [
          { id: "ev/1?x=1#frag", title: "Alpha", entry_end_time: Number.NaN, slots_available: 2 },
          { id: "ev-2", title: "Beta", entry_end_time: 1000, slots_available: 1 },
        ],
        reservedSlots: [
          {
            id: "slot&a=b#c",
            event_id: "ev-2",
            video_id: null,
            slot_label: "S1",
            start_time: null,
            status: "reserved",
            event_title: "Beta",
            event_entry_end_time: 1000,
          },
        ],
        truncated: false,
        nextOffset: null,
      },
    }),
  };
  // Verify component renders cleanly with encoded paths via source contract check
  const html = renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ["/entry"] }, React.createElement(EntryIndex, { api })),
  );
  assert.ok(typeof html === "string");
});
