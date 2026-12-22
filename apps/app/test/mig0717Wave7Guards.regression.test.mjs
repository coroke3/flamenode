import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  validEditCustomAnswers,
  validEditStageAnswers,
  validEditPickerOptions,
} from "../.test-dist/apps/app/src/api/videoEdit.js";
import { VideoEditPermissionSummary } from "../.test-dist/apps/app/src/components/permission/VideoEditPermissionSummary.js";
import { VideoEditPermissionOverview } from "../.test-dist/apps/app/src/components/permission/VideoEditPermissionOverview.js";

test("MIG-0717 Wave 7: validEditCustomAnswers and validEditPickerOptions reject sparse arrays", () => {
  const sparse = ["ok"];
  sparse.length = 2;
  assert.equal(validEditCustomAnswers({ q1: sparse }), false);

  const sparseIcons = ["icon1"];
  sparseIcons.length = 2;
  assert.equal(
    validEditPickerOptions({ softwareSuggestions: [], iconCandidates: sparseIcons, channelCandidates: [] }, "x1"),
    false,
  );
});

test("MIG-0717 Wave 7: validEditStageAnswers rejects prototype-inherited fields", () => {
  assert.equal(validEditStageAnswers(JSON.stringify({ version: 1, answers: [{ id: "stage_1", label: "L", value: "V" }] })), true);
  assert.equal(validEditStageAnswers(JSON.stringify({ version: 1 })), false);
});

test("MIG-0717 Wave 7: VideoEditPermissionSummary encodes dot segments, handles lone surrogates, and allowlists privilegeMode", () => {
  const summary = {
    total: 0,
    editableCount: 0,
    readOnlyCount: 0,
    hiddenCount: 0,
    warnings: [
      { tone: "warning", title: "Dup", message: "M1" },
      { tone: "warning", title: "Dup", message: "M2" },
    ],
  };
  const dotHtml = renderToStaticMarkup(
    React.createElement(VideoEditPermissionSummary, {
      videoId: "..",
      summary,
      privilegeMode: "unexpected",
    }),
  );
  assert.match(dotHtml, /\/dashboard\/edit\/%2E%2E\/permissions"/);

  const surrogateHtml = renderToStaticMarkup(
    React.createElement(VideoEditPermissionSummary, {
      videoId: "bad\uD800id",
      summary,
      privilegeMode: "admin",
    }),
  );
  assert.match(surrogateHtml, /\?privileged=admin"/);
});

test("MIG-0717 Wave 7: VideoEditPermissionOverview ignores prototype-inherited sectionEventSources", () => {
  const proto = { identity: { eventId: "p", eventTitle: "ProtoTitle" } };
  const sectionEventSources = Object.create(proto);
  const access = {
    privilegeMode: "event",
    ownership: { isCreatorOwner: false, isCollaboratorOwner: false, isOwner: false },
    canOfferAdminMode: false,
    canOfferEventMode: true,
    membershipHint: "none",
    sectionEventSources,
    eventId: null,
    eventTitleForMode: "FallbackEvent",
    sections: {
      identity: true,
      basics: false,
      youtube: false,
      credits: false,
      descriptions: false,
      members: false,
      memberChapters: false,
      primaryEvent: false,
      visibility: false,
      permissions: false,
    },
  };
  const html = renderToStaticMarkup(
    React.createElement(VideoEditPermissionOverview, { access }),
  );
  assert.match(html, /FallbackEvent/);
  assert.doesNotMatch(html, /ProtoTitle/);
});
