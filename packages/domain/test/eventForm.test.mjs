import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildVideoFormSettingsJson,
  parseEventForm,
  resolveSubmittedEventVisibility,
} from "@flamenode/domain/event/form";

function makeForm(entries) {
  const form = new FormData();
  for (const [k, v] of Object.entries(entries)) {
    if (Array.isArray(v)) {
      for (const item of v) form.append(k, item);
    } else {
      form.set(k, v);
    }
  }
  return form;
}

test("eventForm: parseEventForm normalizes youtube_description_template CRLF and rejects >10000 chars", () => {
  const ok = parseEventForm(makeForm({
    title: "Valid Event",
    youtube_description_template: "line1\r\nline2\rline3",
  }));
  assert.equal(ok.ok, true);
  assert.equal(ok.data.youtube_description_template, "line1\nline2\nline3");

  const atLimit = parseEventForm(makeForm({
    title: "Valid Event",
    youtube_description_template: "a".repeat(10000),
  }));
  assert.equal(atLimit.ok, true);

  const tooLong = parseEventForm(makeForm({
    title: "Valid Event",
    youtube_description_template: "a".repeat(10001),
  }));
  assert.equal(tooLong.ok, false);
});

test("eventForm: parseEventForm validates icon_url and img_url via normalizeHttpUrl", () => {
  const valid = parseEventForm(makeForm({
    title: "URL Event",
    icon_url: " https://example.com/icon.png ",
    img_url: "http://example.com/banner.jpg",
  }));
  assert.equal(valid.ok, true);
  assert.equal(valid.data.icon_url, "https://example.com/icon.png");
  assert.equal(valid.data.img_url, "http://example.com/banner.jpg");

  const blank = parseEventForm(makeForm({
    title: "Blank URL Event",
    icon_url: "   ",
    img_url: "",
  }));
  assert.equal(blank.ok, true);
  assert.equal(blank.data.icon_url, null);
  assert.equal(blank.data.img_url, null);

  for (const bad of ["javascript:alert(1)", "ftp://example.com/a.png", "not-a-url"]) {
    const res = parseEventForm(makeForm({ title: "Bad URL", icon_url: bad }));
    assert.equal(res.ok, true, "normalizeHttpUrl coerces invalid non-http URLs to null");
    assert.equal(res.data.icon_url, null);
  }
});

test("eventForm: binary flags enforce 0/1 bounds and default to 0", () => {
  const defaults = parseEventForm(makeForm({ title: "Defaults" }));
  assert.equal(defaults.ok, true);
  assert.equal(defaults.data.allow_user_video_event_links, 0);
  assert.equal(defaults.data.allow_unslotted_posts, 0);
  assert.equal(defaults.data.allow_user_video_edits, 0);

  const enabled = parseEventForm(makeForm({
    title: "Enabled",
    allow_user_video_event_links: "1",
    allow_unslotted_posts: "1",
    allow_user_video_edits: "1",
  }));
  assert.equal(enabled.ok, true);
  assert.equal(enabled.data.allow_user_video_event_links, 1);
  assert.equal(enabled.data.allow_unslotted_posts, 1);
  assert.equal(enabled.data.allow_user_video_edits, 1);

  for (const field of [
    "allow_user_video_event_links",
    "allow_unslotted_posts",
    "allow_user_video_edits",
  ]) {
    assert.equal(parseEventForm(makeForm({ title: "Out of range", [field]: "2" })).ok, false);
    assert.equal(parseEventForm(makeForm({ title: "Negative", [field]: "-1" })).ok, false);
  }
});

test("eventForm: max_slot_reservation_groups_per_xid enforces 0..100 integer range", () => {
  assert.equal(parseEventForm(makeForm({ title: "Min", max_slot_reservation_groups_per_xid: "0" })).ok, true);
  assert.equal(parseEventForm(makeForm({ title: "Max", max_slot_reservation_groups_per_xid: "100" })).ok, true);
  assert.equal(parseEventForm(makeForm({ title: "Over", max_slot_reservation_groups_per_xid: "101" })).ok, false);
  assert.equal(parseEventForm(makeForm({ title: "Neg", max_slot_reservation_groups_per_xid: "-1" })).ok, false);
  assert.equal(parseEventForm(makeForm({ title: "Float", max_slot_reservation_groups_per_xid: "1.5" })).ok, false);
});

test("eventForm: slot_interval_minutes maps blank string to null and enforces 1..1440", () => {
  const blank = parseEventForm(makeForm({ title: "Blank", slot_interval_minutes: "   " }));
  assert.equal(blank.ok, true);
  assert.equal(blank.data.slot_interval_minutes, null);

  const min = parseEventForm(makeForm({ title: "Min", slot_interval_minutes: "1" }));
  assert.equal(min.ok, true);
  assert.equal(min.data.slot_interval_minutes, 1);

  const max = parseEventForm(makeForm({ title: "Max", slot_interval_minutes: "1440" }));
  assert.equal(max.ok, true);
  assert.equal(max.data.slot_interval_minutes, 1440);

  assert.equal(parseEventForm(makeForm({ title: "Zero", slot_interval_minutes: "0" })).ok, false);
  assert.equal(parseEventForm(makeForm({ title: "Over", slot_interval_minutes: "1441" })).ok, false);
});

test("eventForm: slot_part_gap_minutes defaults to 15 and enforces 1..1440", () => {
  const def = parseEventForm(makeForm({ title: "Def" }));
  assert.equal(def.ok, true);
  assert.equal(def.data.slot_part_gap_minutes, 15);

  assert.equal(parseEventForm(makeForm({ title: "Min", slot_part_gap_minutes: "1" })).ok, true);
  assert.equal(parseEventForm(makeForm({ title: "Max", slot_part_gap_minutes: "1440" })).ok, true);
  assert.equal(parseEventForm(makeForm({ title: "Zero", slot_part_gap_minutes: "0" })).ok, false);
  assert.equal(parseEventForm(makeForm({ title: "Over", slot_part_gap_minutes: "1441" })).ok, false);
});

test("eventForm: resolveSubmittedEventVisibility normalizes undefined to private and preserves public/private", () => {
  assert.equal(resolveSubmittedEventVisibility({ visibility_status: undefined }), "private");
  assert.equal(resolveSubmittedEventVisibility({ visibility_status: "private" }), "private");
  assert.equal(resolveSubmittedEventVisibility({ visibility_status: "public" }), "public");
});

test("eventForm: buildVideoFormSettingsJson produces valid JSON with stage_permissions array", () => {
  const emptyJson = buildVideoFormSettingsJson(makeForm({ title: "Stage Settings" }));
  const emptyParsed = JSON.parse(emptyJson);
  assert.deepEqual(emptyParsed, { stage_permissions: [] });

  const withFieldJson = buildVideoFormSettingsJson(makeForm({
    title: "Stage Settings",
    custom_questions_present: "1",
    custom_question_id: ["stage_perm_1"],
    custom_question_enabled: ["1"],
    custom_question_label: ["Stage check"],
  }));
  const withField = JSON.parse(withFieldJson);
  assert.ok(Array.isArray(withField.stage_permissions));
  assert.equal(withField.stage_permissions.length, 1);
  assert.equal(withField.stage_permissions[0].label, "Stage check");
});
