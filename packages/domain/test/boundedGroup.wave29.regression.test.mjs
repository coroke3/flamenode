import assert from "node:assert/strict";
import test from "node:test";
import { assertBoundedSlotGroupIntegrity } from "../src/slots/boundedGroup.ts";

test("MIG-0657 wave29: assertBoundedSlotGroupIntegrity reads rows[i] and anchor fields once (no TOCTOU double-read)", () => {
  let anchorEventReads = 0;
  let row0Reads = 0;
  const anchor = {
    id: "slot-1",
    get event_id() {
      anchorEventReads += 1;
      return "evt-1";
    },
    reserved_by_user_id: "user-1",
    reserved_x_id_snapshot: "x_user",
  };
  const rows = [null];
  Object.defineProperty(rows, 0, {
    enumerable: true,
    configurable: true,
    get() {
      row0Reads += 1;
      return {
        id: "slot-1",
        event_id: row0Reads === 1 ? "evt-other" : "evt-1",
        reserved_by_user_id: "user-1",
        reserved_x_id_snapshot: "x_user",
      };
    },
  });

  assert.throws(
    () => assertBoundedSlotGroupIntegrity(rows, anchor, 5),
    /連続枠に別の利用者または状態が混在しています。/,
  );
  assert.equal(row0Reads, 1);
  assert.equal(anchorEventReads, 1);
});

test("MIG-0657 wave29: integrity error takes precedence over mixed-state error", () => {
  const anchor = {
    id: "slot-1",
    event_id: "evt-1",
    reserved_by_user_id: "user-1",
    reserved_x_id_snapshot: "x_user",
  };
  assert.throws(
    () =>
      assertBoundedSlotGroupIntegrity(
        [
          { id: "slot-2", event_id: "evt-other", reserved_by_user_id: "user-2", reserved_x_id_snapshot: "x2" },
        ],
        anchor,
        5,
      ),
    /連続枠の完全な状態を確認できませんでした。/,
  );
});
