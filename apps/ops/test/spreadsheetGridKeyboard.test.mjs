import assert from "node:assert/strict";
import { test } from "node:test";
import {
  moveSpreadsheetFocus,
  copySpreadsheetSelection,
  planSpreadsheetGridPaste,
  planSpreadsheetClipboardPaste,
  inspectSpreadsheetPasteDestinations,
  planSpreadsheetRangeMutation,
  captureSpreadsheetClipboard,
  captureSpreadsheetDataTransfer,
  planCapturedSpreadsheetPaste,
  diagnoseCapturedSpreadsheetPaste,
} from "../.test-dist/apps/ops/src/routes/admin/spreadsheetGridKeyboard.js";

test("MIG-0737 U01: arrow/home/end navigation clamps to visible grid", () => {
  const initial = { row: 1, col: 1 };
  assert.deepEqual(moveSpreadsheetFocus(initial, "ArrowUp", 3, 4), { row: 0, col: 1 });
  assert.deepEqual(moveSpreadsheetFocus(initial, "ArrowDown", 3, 4), { row: 2, col: 1 });
  assert.deepEqual(moveSpreadsheetFocus(initial, "ArrowLeft", 3, 4), { row: 1, col: 0 });
  assert.deepEqual(moveSpreadsheetFocus(initial, "ArrowRight", 3, 4), { row: 1, col: 2 });
  assert.deepEqual(moveSpreadsheetFocus(initial, "Home", 3, 4), { row: 1, col: 0 });
  assert.deepEqual(moveSpreadsheetFocus(initial, "End", 3, 4), { row: 1, col: 3 });
  assert.deepEqual(moveSpreadsheetFocus({row: 0, col: 0}, "ArrowUp", 3, 4), {row:0,col:0});
  assert.deepEqual(moveSpreadsheetFocus({row: 2, col: 3}, "ArrowRight", 3, 4), {row:2,col:3});
  assert.deepEqual(moveSpreadsheetFocus(initial, " ", 3, 4), initial);
});

test("MIG-0737 U01: invalid grid dimensions fail closed without navigation", () => {
  const focus = { row: 0, col: 0 };
  for (const [rows, cols] of [[0, 4], [2, 0], [Number.NaN, 2], [-1, 4]]) {
    assert.deepEqual(moveSpreadsheetFocus(focus, "ArrowRight", rows, cols), focus);
  }
});

test("MIG-0737 U01: reverse shift selection copies TSV in visual row/column order", () => {
  const rows = [{id:"x1", title:"Alpha", count:4}, {id:"x2", title:"Beta", count:2}];
  const columns = [{name:"id"}, {name:"title"}, {name:"count"}];
  assert.equal(copySpreadsheetSelection(rows, columns, {row:1,col:2}, {row:0,col:1}), "Alpha\t4\nBeta\t2");
  assert.equal(copySpreadsheetSelection(rows, columns, {row:0,col:0}, {row:0,col:0}), "x1");
});

test("MIG-0737 U01: multiline/tab/quoted cell copies preserve TSV boundaries", () => {
  const rows = [
    {title:'A\tB', note:'hello\nworld'},
    {title:'She said "yes"', note: null},
  ];
  const columns=[{name:"title"},{name:"note"}];
  assert.equal(copySpreadsheetSelection(rows,columns,{row:0,col:0},{row:1,col:1}),
    '"A\tB"\t"hello\nworld"\n"She said ""yes"""\t');
});

test("MIG-0737 U01: empty/out-of-range selection yields no unexpected rows", () => {
  assert.equal(copySpreadsheetSelection([],[{name:"id"}],{row:0,col:0},{row:0,col:0}),"");
  assert.equal(copySpreadsheetSelection([{id:"v1"}],[],{row:0,col:0},{row:0,col:0}),"");
  assert.equal(copySpreadsheetSelection([{id:"v1"}],[{name:"id"}],{row:500,col:0},{row:501,col:0}),"");
});

// Fixed CURRENT moveCell characterization cases; the tracked test has no scratch-file dependency.
const navigationParityCases = [
  {"name":"middle ArrowUp","key":"ArrowUp","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":11,"col":2}},
  {"name":"middle ArrowDown","key":"ArrowDown","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":13,"col":2}},
  {"name":"middle ArrowLeft","key":"ArrowLeft","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":1}},
  {"name":"middle ArrowRight","key":"ArrowRight","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":3}},
  {"name":"middle Home","key":"Home","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":0}},
  {"name":"middle End","key":"End","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":4}},
  {"name":"middle CtrlHome","key":"CtrlHome","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":0,"col":0}},
  {"name":"middle CtrlEnd","key":"CtrlEnd","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":24,"col":4}},
  {"name":"middle CtrlArrowUp","key":"CtrlArrowUp","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"middle CtrlArrowDown","key":"CtrlArrowDown","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":24,"col":2}},
  {"name":"middle CtrlArrowLeft","key":"CtrlArrowLeft","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":0}},
  {"name":"middle CtrlArrowRight","key":"CtrlArrowRight","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":4}},
  {"name":"middle PageUp","key":"PageUp","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":2,"col":2}},
  {"name":"middle PageDown","key":"PageDown","from":{"row":12,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":22,"col":2}},
  {"name":"top ArrowUp stays","key":"ArrowUp","from":{"row":0,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"bottom ArrowDown stays","key":"ArrowDown","from":{"row":24,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":24,"col":2}},
  {"name":"left ArrowLeft stays","key":"ArrowLeft","from":{"row":12,"col":0},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":0}},
  {"name":"right ArrowRight stays","key":"ArrowRight","from":{"row":12,"col":4},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":4}},
  {"name":"left Home stays","key":"Home","from":{"row":12,"col":0},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":0}},
  {"name":"right End stays","key":"End","from":{"row":12,"col":4},"rowCount":25,"columnCount":5,"expected":{"row":12,"col":4}},
  {"name":"first CtrlHome stays","key":"CtrlHome","from":{"row":0,"col":0},"rowCount":25,"columnCount":5,"expected":{"row":0,"col":0}},
  {"name":"last CtrlEnd stays","key":"CtrlEnd","from":{"row":24,"col":4},"rowCount":25,"columnCount":5,"expected":{"row":24,"col":4}},
  {"name":"top CtrlArrowUp stays","key":"CtrlArrowUp","from":{"row":0,"col":3},"rowCount":25,"columnCount":5,"expected":{"row":0,"col":3}},
  {"name":"bottom CtrlArrowDown stays","key":"CtrlArrowDown","from":{"row":24,"col":1},"rowCount":25,"columnCount":5,"expected":{"row":24,"col":1}},
  {"name":"left CtrlArrowLeft stays","key":"CtrlArrowLeft","from":{"row":10,"col":0},"rowCount":25,"columnCount":5,"expected":{"row":10,"col":0}},
  {"name":"right CtrlArrowRight stays","key":"CtrlArrowRight","from":{"row":10,"col":4},"rowCount":25,"columnCount":5,"expected":{"row":10,"col":4}},
  {"name":"near top PageUp clamps","key":"PageUp","from":{"row":3,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"near bottom PageDown clamps","key":"PageDown","from":{"row":22,"col":2},"rowCount":25,"columnCount":5,"expected":{"row":24,"col":2}},
  {"name":"one row ArrowUp","key":"ArrowUp","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"one row ArrowDown","key":"ArrowDown","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"one row PageUp","key":"PageUp","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"one row PageDown","key":"PageDown","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"one row CtrlArrowUp","key":"CtrlArrowUp","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"one row CtrlArrowDown","key":"CtrlArrowDown","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":2}},
  {"name":"one row Home","key":"Home","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":0}},
  {"name":"one row CtrlEnd","key":"CtrlEnd","from":{"row":0,"col":2},"rowCount":1,"columnCount":5,"expected":{"row":0,"col":4}},
  {"name":"one column ArrowLeft","key":"ArrowLeft","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":12,"col":0}},
  {"name":"one column ArrowRight","key":"ArrowRight","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":12,"col":0}},
  {"name":"one column Home","key":"Home","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":12,"col":0}},
  {"name":"one column End","key":"End","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":12,"col":0}},
  {"name":"one column CtrlArrowLeft","key":"CtrlArrowLeft","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":12,"col":0}},
  {"name":"one column CtrlArrowRight","key":"CtrlArrowRight","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":12,"col":0}},
  {"name":"one column CtrlHome","key":"CtrlHome","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":0,"col":0}},
  {"name":"one column CtrlEnd","key":"CtrlEnd","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":24,"col":0}},
  {"name":"one column PageUp","key":"PageUp","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":2,"col":0}},
  {"name":"one column PageDown","key":"PageDown","from":{"row":12,"col":0},"rowCount":25,"columnCount":1,"expected":{"row":22,"col":0}},
];

test("MIG-0737 U01 navigation pure: all 46 CURRENT movement vectors retain their exact coordinates", () => {
  const before = JSON.stringify(navigationParityCases);
  const actual = navigationParityCases.map(scenario => ({
    name: scenario.name,
    position: moveSpreadsheetFocus(scenario.from, scenario.key, scenario.rowCount, scenario.columnCount),
  }));
  assert.deepEqual(actual, navigationParityCases.map(scenario => ({
    name: scenario.name, position: scenario.expected,
  })));
  assert.equal(JSON.stringify(navigationParityCases), before, "navigation never mutates input positions");
});

test("MIG-0737 U01 navigation pure: new jump keys retain the existing invalid-dimension fence", () => {
  const position = { row: 2, col: 1 };
  for (const [rows, columns] of [[0, 5], [5, 0], [-1, 5], [NaN, 5], [Infinity, 5], [5, 1.5]]) {
    for (const key of ["CtrlHome", "CtrlEnd", "CtrlArrowUp", "CtrlArrowDown", "CtrlArrowLeft",
      "CtrlArrowRight", "PageUp", "PageDown"]) {
      assert.deepEqual(moveSpreadsheetFocus(position, key, rows, columns), position, key);
    }
  }
});

test("MIG-0737 U01 navigation pure: editing and unknown keys remain outside this helper scope", () => {
  const position = { row: 2, col: 1 };
  for (const key of ["F2", "a", "Dead", "Homebrew", "ArrowOther"]) {
    assert.deepEqual(moveSpreadsheetFocus(position, key, 25, 5), position, key);
  }
});

test("MIG-0737 U01 Tab navigation pure: moves one column, clamps without wrapping and keeps the row", () => {
  for (let rows = 1; rows <= 5; rows++) {
    for (let columns = 1; columns <= 5; columns++) {
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < columns; col++) {
          const from = Object.freeze({ row, col });
          assert.deepEqual(moveSpreadsheetFocus(from, "Tab", rows, columns),
            { row, col: Math.min(columns - 1, col + 1) });
          assert.deepEqual(moveSpreadsheetFocus(from, "ShiftTab", rows, columns),
            { row, col: Math.max(0, col - 1) });
        }
      }
    }
  }
});

test("MIG-0737 U01 Tab navigation pure: invalid dimensions retain the input", () => {
  const from = { row: 2, col: 1 };
  for (const [rows, columns] of [[0, 4], [4, 0], [-1, 4], [NaN, 4], [Infinity, 4], [4, 1.5]]) {
    for (const key of ["Tab", "ShiftTab"]) assert.equal(moveSpreadsheetFocus(from, key, rows, columns), from);
  }
});

test("MIG-0737 U01 Enter navigation pure: advances one row, clamps and retains column", () => {
  for (let rows = 1; rows <= 5; rows++) {
    for (let columns = 1; columns <= 5; columns++) {
      for (let row = 0; row < rows; row++) {
        for (let col = 0; col < columns; col++) {
          const from = Object.freeze({ row, col });
          assert.deepEqual(moveSpreadsheetFocus(from, "Enter", rows, columns),
            { row: Math.min(rows - 1, row + 1), col });
        }
      }
    }
  }
});

test("MIG-0737 U01 Enter navigation pure: invalid dimensions retain the input", () => {
  const from = { row: 2, col: 1 };
  for (const [rows, columns] of [[0, 4], [4, 0], [-1, 4], [NaN, 4], [Infinity, 4], [4, 1.5]]) {
    assert.equal(moveSpreadsheetFocus(from, "Enter", rows, columns), from);
  }
});

const pasteColumns = [
  { name: "id", pk: 1, editable: true },
  { name: "title", pk: 0, editable: true },
  { name: "note", pk: 0, editable: true },
  { name: "locked", pk: 0, editable: false },
  { name: "derived", pk: 0, editable: true, generated: true },
];

test("MIG-0737 U01 paste plan: positional cells preserve whitespace and NULL, skip immutable columns and clip to visible bounds", () => {
  const grid = Object.freeze([Object.freeze(["a", "  Alpha  ", " null ", "ignored", "generated", "overflow"]),
    Object.freeze(["b", "", "x\ny", "ignored", "generated"]), Object.freeze(["c", "outside"])]);
  assert.deepEqual(planSpreadsheetGridPaste(grid, pasteColumns, { row: 1, col: 0 }, 3, true), [
    { rowIndex: 1, column: "title", value: "  Alpha  " }, { rowIndex: 1, column: "note", value: null },
    { rowIndex: 2, column: "title", value: null }, { rowIndex: 2, column: "note", value: "x\ny" },
  ]);
  assert.deepEqual(planSpreadsheetGridPaste([["one", "two", "three"]], pasteColumns, { row: -5, col: 2 }, 1, true),
    [{ rowIndex: 0, column: "note", value: "one" }]);
  assert.deepEqual(planSpreadsheetGridPaste([["x"]], pasteColumns, { row: 100, col: 100 }, 1, true), []);
});

test("MIG-0737 U01 paste plan: named headers match case/whitespace independent of focus; unknown and immutable destinations stay omitted", () => {
  const header = [" NOTE ", "Id", "unknown", "TITLE", "locked", "derived", "title"];
  const row = ["  note ", "id", "unknown", "first", "locked", "derived", "second", "extra"];
  assert.deepEqual(planSpreadsheetGridPaste([header, row, ["\t", "id", "unknown", "NULL"]], pasteColumns,
    { row: 1, col: 4 }, 3, true), [
    { rowIndex: 1, column: "note", value: "  note " }, { rowIndex: 1, column: "title", value: "first" },
    { rowIndex: 1, column: "title", value: "second" }, { rowIndex: 2, column: "note", value: null },
    { rowIndex: 2, column: "title", value: null },
  ]);
  // Even an immutable recognized header consumes the first row, not data.
  assert.deepEqual(planSpreadsheetGridPaste([["id", "not-a-column"], ["x", "y"]], pasteColumns,
    { row: 0, col: 1 }, 2, true), []);
  assert.deepEqual(planSpreadsheetGridPaste([["title"]], pasteColumns, { row: 0, col: 1 }, 2, true), []);
});

test("MIG-0737 U01 paste plan: empty/readonly/invalid coordinates produce no plan and never mutate inputs", () => {
  const columns = Object.freeze(pasteColumns.map(column => Object.freeze({ ...column })));
  const grid = Object.freeze([Object.freeze([" TITLE "]), Object.freeze(["  untouched  "])]);
  const focus = Object.freeze({ row: 0, col: 0 });
  const before = JSON.stringify([columns, grid, focus]);
  for (const rowCount of [0, -1, NaN, Infinity, 1.5]) {
    assert.deepEqual(planSpreadsheetGridPaste(grid, columns, focus, rowCount, true), []);
  }
  for (const pos of [{ row: NaN, col: 0 }, { row: 0, col: Infinity }, { row: 1.5, col: 0 }]) {
    assert.deepEqual(planSpreadsheetGridPaste(grid, columns, pos, 2, true), []);
  }
  assert.deepEqual(planSpreadsheetGridPaste(grid, columns, focus, 2, false), []);
  assert.deepEqual(planSpreadsheetGridPaste([], columns, focus, 2, true), []);
  assert.deepEqual(planSpreadsheetGridPaste(grid, [], focus, 2, true), []);
  assert.deepEqual(planSpreadsheetGridPaste(grid, columns, focus, 2, true),
    [{ rowIndex: 0, column: "title", value: "  untouched  " }]);
  assert.equal(JSON.stringify([columns, grid, focus]), before);
});

test("MIG-0737 U01 clipboard ingress: scalar preserves literal text rather than treating one parsed cell as a header", () => {
  const focus = { row: 1, col: 1 };
  for (const [plain, parsed, expected] of [
    ["  title  ", [["  title  "]], "title"],
    ['"a,b"', [["a,b"]], '"a,b"'],
    ["  NuLl  ", [["  NuLl  "]], null],
    ["  日本語 🚀  ", [["  日本語 🚀  "]], "日本語 🚀"],
    ["0", [["0"]], "0"],
    [" a\n", [[" a"]], "a"],
  ]) {
    assert.deepEqual(planSpreadsheetClipboardPaste(plain, parsed, pasteColumns, focus, 3, true),
      { kind: "scalar", cells: [{ rowIndex: 1, column: "title", value: expected }], hasDuplicateTargets: false });
  }
  for (const [plain, parsed] of [["", []], ["  ", []], ["", [["HTML-only scalar"]]], ["\r\n", []]]) {
    assert.deepEqual(planSpreadsheetClipboardPaste(plain, parsed, pasteColumns, focus, 3, true),
      { kind: "empty", cells: [], hasDuplicateTargets: false });
  }
});

test("MIG-0737 U01 clipboard ingress: parsed HTML/CSV/TSV and line separators use the existing tabular planner", () => {
  const focus = { row: 1, col: 1 };
  for (const [plain, parsed] of [
    ["a,b", [["a", "b"]]],
    ["a\tb", [["a", "b"]]],
    ["a\rb", [["a"], ["b"]]],
    ["a\nb", [["a"], ["b"]]],
    ["a\r\nb", [["a"], ["b"]]],
    ["", [["title", "note"], ["  a  ", "NULL"]]],
    ["plain fallback", [["title", "note"], ["  a  ", "NULL"]]],
    ['"a\tb"', [["a\tb"]]],
    ['"a\nb"', [["a\nb"]]],
    ["note,title\n\nx,y", [["note", "title"], ["x", "y"]]],
  ]) {
    assert.deepEqual(planSpreadsheetClipboardPaste(plain, parsed, pasteColumns, focus, 3, true),
      { kind: "tabular", cells: planSpreadsheetGridPaste(parsed, pasteColumns, focus, 3, true), hasDuplicateTargets: false });
  }
  assert.deepEqual(planSpreadsheetClipboardPaste("", [["title", "note"], ["  a  ", "NULL"]], pasteColumns, focus, 3, true),
    { kind: "tabular", cells: [
      { rowIndex: 1, column: "title", value: "  a  " }, { rowIndex: 1, column: "note", value: null },
    ], hasDuplicateTargets: false });
});

test("MIG-0737 U01 clipboard ingress: duplicate destinations are identified without silently deduplicating or changing order", () => {
  const parsed = Object.freeze([Object.freeze(["TITLE", "note", " title "]),
    Object.freeze(["first", "middle", "second"]), Object.freeze(["third", "other", "fourth"])]);
  const columns = Object.freeze(pasteColumns.map(column => Object.freeze({ ...column })));
  const focus = Object.freeze({ row: 0, col: 4 });
  const before = JSON.stringify([parsed, columns, focus]);
  const plan = planSpreadsheetClipboardPaste("", parsed, columns, focus, 2, true);
  assert.deepEqual(plan, { kind: "tabular", cells: [
    { rowIndex: 0, column: "title", value: "first" }, { rowIndex: 0, column: "note", value: "middle" },
    { rowIndex: 0, column: "title", value: "second" }, { rowIndex: 1, column: "title", value: "third" },
    { rowIndex: 1, column: "note", value: "other" }, { rowIndex: 1, column: "title", value: "fourth" },
  ], hasDuplicateTargets: true });
  assert.equal(planSpreadsheetClipboardPaste("", [["title"], ["same"], ["same"]], columns, focus, 2, true).hasDuplicateTargets, false);
  assert.equal(planSpreadsheetClipboardPaste("", [["id", "id", "title"], ["1", "2", "x"]], columns, focus, 2, true).hasDuplicateTargets, false);
  assert.equal(JSON.stringify([parsed, columns, focus]), before);
});

test("MIG-0737 U01 clipboard ingress: no writes are planned for invalid, immutable, or unavailable destinations", () => {
  const empty = kind => ({ kind, cells: [], hasDuplicateTargets: false });
  for (const col of [0, 3, 4]) {
    assert.deepEqual(planSpreadsheetClipboardPaste("x", [["x"]], pasteColumns, { row: 0, col }, 2, true), empty("readonly"));
  }
  for (const count of [0, -1, 1.5, NaN, Infinity]) {
    assert.deepEqual(planSpreadsheetClipboardPaste("x", [["x"]], pasteColumns, { row: 0, col: 1 }, count, true), empty("invalid"));
  }
  for (const focus of [{ row: NaN, col: 1 }, { row: 0, col: Infinity }, { row: 1.5, col: 0 }]) {
    assert.deepEqual(planSpreadsheetClipboardPaste("x", [["x"]], pasteColumns, focus, 2, true), empty("invalid"));
  }
  assert.deepEqual(planSpreadsheetClipboardPaste("x", [["x"]], [], { row: 0, col: 0 }, 2, true), empty("invalid"));
  assert.deepEqual(planSpreadsheetClipboardPaste("x", [["x"]], pasteColumns, { row: 0, col: 1 }, 2, false), empty("invalid"));
  assert.deepEqual(planSpreadsheetClipboardPaste("\t", [], pasteColumns, { row: 0, col: 1 }, 2, true), empty("no-target"));
  assert.deepEqual(planSpreadsheetClipboardPaste("id,derived\nx,y", [["id", "derived"], ["x", "y"]], pasteColumns, { row: 0, col: 1 }, 2, true), empty("no-target"));
  assert.deepEqual(planSpreadsheetClipboardPaste("x", [["x"]], pasteColumns, { row: -8, col: 2 }, 2, true),
    { kind: "scalar", cells: [{ rowIndex: 0, column: "note", value: "x" }], hasDuplicateTargets: false });
});

const identityColumns = Object.freeze([
  Object.freeze({ name: "team", pk: 1, editable: false }),
  Object.freeze({ name: "id", pk: 2, editable: false }),
  Object.freeze({ name: "title", pk: 0, editable: true }),
  Object.freeze({ name: "note", pk: 0, editable: true }),
  Object.freeze({ name: "locked", pk: 0, editable: false }),
  Object.freeze({ name: "generated", pk: 0, editable: true, generated: true }),
]);
const identityKeys = Object.freeze(["team", "id"]);
const identityRows = Object.freeze([
  Object.freeze({ team: "a,1", id: "2", title: "one", note: null, locked: "x", generated: "y" }),
  Object.freeze({ team: "a", id: "1,2", title: "two", note: "n", locked: "x", generated: "y" }),
]);
const identityCell = Object.freeze({ rowIndex: 0, column: "title", value: "new" });
const identityStop = kind => ({ kind, matchedCells: 0 });

test("MIG-0737 U01 paste destination diagnostic: needs explicit unmasked metadata; never dispatch authorization", () => {
  const args = [identityRows, identityColumns, identityKeys, [identityCell], true];
  assert.deepEqual(inspectSpreadsheetPasteDestinations(...args), identityStop("unproved-key-visibility"));
  for (const unmasked of [null, [], ["team"], ["team", "team"], ["team", "unknown"]]) {
    assert.deepEqual(inspectSpreadsheetPasteDestinations(...args, unmasked), identityStop("unproved-key-visibility"));
  }
  assert.deepEqual(inspectSpreadsheetPasteDestinations(...args, ["id", "team"]),
    { kind: "visible-wire-unique-only", matchedCells: 1 });
  assert.deepEqual(inspectSpreadsheetPasteDestinations(identityRows, identityColumns, identityKeys, [], true),
    identityStop("no-target"));
  assert.deepEqual(inspectSpreadsheetPasteDestinations(identityRows, identityColumns, identityKeys, [identityCell], false, identityKeys),
    identityStop("unproved-destination"));
  for (const [keys, columns] of [
    [[], identityColumns],
    [["id", "team"], identityColumns],
    [["team", "team"], identityColumns],
    [["team"], identityColumns],
    [identityKeys, identityColumns.map(c => c.name === "id" ? { ...c, pk: 3 } : c)],
    [identityKeys, identityColumns.map(c => c.name === "id" ? { ...c, pk: 1 } : c)],
    [identityKeys, identityColumns.map(c => c.name === "id" ? { ...c, generated: true } : c)],
    [identityKeys, [...identityColumns, { name: "TITLE", pk: 0, editable: true }]],
    [identityKeys, [...identityColumns, { name: "", pk: 0, editable: true }]],
    [identityKeys, [...identityColumns, { name: "bad\0name", pk: 0, editable: true }]],
    [identityKeys, [...identityColumns, { name: "bad", pk: NaN, editable: true }]],
  ]) {
    assert.deepEqual(inspectSpreadsheetPasteDestinations(identityRows, columns, keys, [identityCell], true, keys),
      identityStop("unproved-key-metadata"));
  }
});

test("MIG-0737 U01 paste destination diagnostic: complete own finite key values and unique visible wire tuples", () => {
  for (const value of [undefined, null, "", "  ", "a\0b", true, false, {}, [], 1.5,
    NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const rows = [identityRows[0], { ...identityRows[1], id: value }];
    assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
      identityStop("unproved-row-identity"));
  }
  const inherited = Object.assign(Object.create({ id: "2" }), { team: "b", title: "x" });
  for (const row of [inherited, { team: "b", title: "x" }, null, []]) {
    assert.deepEqual(inspectSpreadsheetPasteDestinations([identityRows[0], row], identityColumns, identityKeys, [identityCell], true, identityKeys),
      identityStop("unproved-row-identity"));
  }
  for (const id of ["2", 2]) {
    const rows = [identityRows[0], { ...identityRows[1], team: "a,1", id }];
    assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
      identityStop("duplicate-visible-key"));
  }
  const ownProto = Object.fromEntries([["__proto__", "key"], ["title", "x"]]);
  assert.deepEqual(inspectSpreadsheetPasteDestinations([ownProto],
    [{ name: "__proto__", pk: 1, editable: false }, { name: "title", pk: 0, editable: true }],
    ["__proto__"], [identityCell], true, ["__proto__"]), { kind: "visible-wire-unique-only", matchedCells: 1 });
  for (const value of [0, -1, Number.MAX_SAFE_INTEGER, "001", "日本語", " a "]) {
    const rows = [identityRows[0], { ...identityRows[1], id: value }];
    assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
      { kind: "visible-wire-unique-only", matchedCells: 1 });
  }
});

test("MIG-0737 U01 paste destination diagnostic: retains plan order, refuses duplicate or unavailable cells", () => {
  const duplicatePlan = planSpreadsheetClipboardPaste("", [["title", "TITLE"], ["one", "two"]],
    identityColumns, { row: 0, col: 2 }, identityRows.length, true);
  assert.equal(duplicatePlan.hasDuplicateTargets, true);
  const planBefore = JSON.stringify(duplicatePlan);
  assert.deepEqual(inspectSpreadsheetPasteDestinations(identityRows, identityColumns, identityKeys, duplicatePlan.cells, true, identityKeys),
    identityStop("duplicate-destination"));
  assert.equal(JSON.stringify(duplicatePlan), planBefore);
  const cells = Object.freeze([identityCell, Object.freeze({ rowIndex: 0, column: "note", value: null }),
    Object.freeze({ rowIndex: 1, column: "title", value: "other" })]);
  const before = JSON.stringify([identityRows, identityColumns, cells]);
  const diagnostic = inspectSpreadsheetPasteDestinations(identityRows, identityColumns, identityKeys, cells, true, identityKeys);
  assert.deepEqual(diagnostic, { kind: "visible-wire-unique-only", matchedCells: 3 });
  assert.equal(JSON.stringify([identityRows, identityColumns, cells]), before);
  for (const cell of [
    { ...identityCell, rowIndex: -1 }, { ...identityCell, rowIndex: 2 },
    { ...identityCell, rowIndex: 0.5 }, { ...identityCell, rowIndex: NaN },
    { ...identityCell, column: "team" }, { ...identityCell, column: "id" },
    { ...identityCell, column: "locked" }, { ...identityCell, column: "generated" },
    { ...identityCell, column: "unknown" }, { ...identityCell, value: 1 },
  ]) {
    assert.deepEqual(inspectSpreadsheetPasteDestinations(identityRows, identityColumns, identityKeys, [identityCell, cell], true, identityKeys),
      identityStop("unproved-destination"));
  }
  const rows = [{ team: "a", id: 1 }, identityRows[1]];
  assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
    identityStop("unproved-destination"));
  // Distinct strings can still be aliases under DB affinity/collation. This is
  // explicitly only a visible-wire diagnostic, never an authoritative row key.
  assert.deepEqual(inspectSpreadsheetPasteDestinations(
    [{ team: "a", id: "1", title: "x" }, { team: "a", id: "01", title: "y" }],
    identityColumns, identityKeys, [{ ...identityCell }, { ...identityCell, rowIndex: 1 }], true, identityKeys),
    { kind: "visible-wire-unique-only", matchedCells: 2 });
});

test("MIG-0737 U01 paste destination diagnostic: refuses non-scalar Unicode keys without normalizing valid spelling", () => {
  const malformed = ["\ud800", "\udfff", "\ud800a", "a\udc00", "\ud800\ud800",
    "\udc00\ud800", "\ud83d\ude00\ud800", "\udc00\ud83d\ude00"];
  for (const value of malformed) {
    for (const key of identityKeys) {
      for (const index of [0, 1]) {
        const rows = identityRows.map((row, i) => i === index ? { ...row, [key]: value } : row);
        assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
          identityStop("unproved-row-identity"));
      }
      const rows = [
        { ...identityRows[0], team: "same", id: "same", [key]: value },
        { ...identityRows[1], team: "same", id: "same", [key]: value.replace(/[\uD800-\uDFFF]/gu, "\ufffd") },
      ];
      assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
        identityStop("unproved-row-identity"));
    }
    for (const key of identityKeys) {
      const columns = identityColumns.map(column => column.name === key ? { ...column, name: value } : column);
      const keys = identityKeys.map(name => name === key ? value : name);
      const rows = identityRows.map(row => ({ ...row, [value]: row[key] }));
      assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, columns, keys, [identityCell], true, keys),
        identityStop("unproved-key-metadata"));
    }
  }
  for (const value of ["\ufffd", "\ud83d\ude00", "\ud800\udc00", "x\ud83d\ude00y", "e\u0301", "\u00e9", "日本語"]) {
    for (const key of identityKeys) {
      const rows = [{ ...identityRows[0], [key]: value }, identityRows[1]];
      assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys, [identityCell], true, identityKeys),
        { kind: "visible-wire-unique-only", matchedCells: 1 });
    }
    const columns = identityColumns.map(column => column.name === "team" ? { ...column, name: value } : column);
    const keys = [value, "id"];
    const rows = identityRows.map(row => ({ ...row, [value]: row.team }));
    assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, columns, keys, [identityCell], true, keys),
      { kind: "visible-wire-unique-only", matchedCells: 1 });
  }
  const rows = [{ ...identityRows[0], team: "e\u0301", id: "same" },
    { ...identityRows[1], team: "\u00e9", id: "same" }];
  assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, identityColumns, identityKeys,
    [identityCell, { ...identityCell, rowIndex: 1 }], true, identityKeys),
    { kind: "visible-wire-unique-only", matchedCells: 2 });
});

test("MIG-0737 U01 range plan: CURRENT clear row-major, fill column-major, reverse bounds and exact source values", () => {
  const cols = [
    { name: "id", pk: 1, editable: false },
    { name: "title", pk: 0, editable: true },
    { name: "secret", pk: 0, editable: false },
    { name: "note", pk: 0, editable: true },
    { name: "derived", pk: 0, editable: true, generated: true },
  ];
  const rows = [
    { id: "1", title: " NULL ", secret: "masked", note: "", derived: "g" },
    { id: "2", title: "two", secret: "masked", note: "two", derived: "g" },
    { id: "3", title: "three", secret: "masked", note: "three", derived: "g" },
  ];
  const before = JSON.stringify([rows, cols]);
  const anchor = { row: 2, col: 4 }, focus = { row: 0, col: 0 };
  const clear = planSpreadsheetRangeMutation("clear", rows, cols, anchor, focus, true);
  assert.deepEqual(clear, { kind: "planned", cells: [0, 1, 2].flatMap(rowIndex =>
    ["title", "note"].map(column => ({ rowIndex, column, value: null }))) });
  const fill = planSpreadsheetRangeMutation("fillDown", rows, cols, anchor, focus, true);
  assert.deepEqual(fill, { kind: "planned", cells: [
    { rowIndex: 1, column: "title", value: " NULL " }, { rowIndex: 2, column: "title", value: " NULL " },
    { rowIndex: 1, column: "note", value: null }, { rowIndex: 2, column: "note", value: null },
  ] });
  assert.deepEqual(planSpreadsheetRangeMutation("fillDown", rows, cols, focus, anchor, true), fill);
  assert.equal(JSON.stringify([rows, cols]), before);
  assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, cols, ["id"], fill.cells, true),
    { kind: "unproved-key-visibility", matchedCells: 0 });
  assert.deepEqual(inspectSpreadsheetPasteDestinations(rows, cols, ["id"], fill.cells, true, ["id"]),
    { kind: "visible-wire-unique-only", matchedCells: 4 });
  for (const value of [0, false, "NULL", " ", "  日本語😀  ", null, ""]) {
    const r = [{ id: "1", title: value }, { id: "2", title: "old" }];
    assert.deepEqual(planSpreadsheetRangeMutation("fillDown", r, cols.slice(0, 2), { row: 0, col: 1 }, { row: 1, col: 1 }, true),
      { kind: "planned", cells: [{ rowIndex: 1, column: "title", value: value === null || value === "" ? null : String(value) }] });
  }
});

test("MIG-0737 U01 range plan: invalid coordinates/metadata/rows deny the complete plan without partial cells", () => {
  const cols = [{ name: "id", pk: 1, editable: false }, { name: "title", pk: 0, editable: true }, { name: "note", pk: 0, editable: true }];
  const rows = [{ id: "1", title: "source", note: "source note" }, { id: "2", title: "dest", note: "dest note" }];
  const start = { row: 0, col: 0 }, end = { row: 1, col: 2 };
  const invalid = { kind: "invalid", cells: [] }, none = { kind: "no-target", cells: [] };
  for (const action of ["clear", "fillDown"]) {
    assert.deepEqual(planSpreadsheetRangeMutation(action, rows, cols, start, end, false), none);
    assert.deepEqual(planSpreadsheetRangeMutation(action, rows, cols, start, { row: 1, col: 0 }, true), none);
    for (const focus of [{ row: -1, col: 1 }, { row: 0, col: 3 }, { row: 2, col: 1 }, { row: 0.5, col: 1 }, { row: 1, col: NaN }]) {
      assert.deepEqual(planSpreadsheetRangeMutation(action, rows, cols, start, focus, true), invalid);
    }
    for (const metadata of [[...cols, { name: "TITLE", pk: 0, editable: true }],
      [...cols, { name: "bad\0name", pk: 0, editable: true }], [...cols, { name: "bad", pk: -1, editable: true }]]) {
      assert.deepEqual(planSpreadsheetRangeMutation(action, rows, metadata, start, end, true), invalid);
    }
    for (const row of [{ id: "2", title: "dest" }, Object.assign(Object.create({ note: "inherited" }), { id: "2", title: "dest" })]) {
      assert.deepEqual(planSpreadsheetRangeMutation(action, [rows[0], row], cols, start, end, true), invalid);
    }
  }
  assert.deepEqual(planSpreadsheetRangeMutation("fillDown", rows, cols, start, { row: 0, col: 2 }, true), none);
  for (const value of [undefined, NaN, Infinity, {}, [], true]) {
    const data = [{ ...rows[0], note: value }, rows[1]];
    const result = planSpreadsheetRangeMutation("fillDown", data, cols, start, end, true);
    if (value === true) assert.equal(result.cells.at(-1).value, "true");
    else assert.deepEqual(result, invalid);
  }
  const special = Object.fromEntries([["id", "1"], ["__proto__", "literal"], ["constructor", "other"]]);
  const target = Object.fromEntries([["id", "2"], ["__proto__", "dest"], ["constructor", "dest"]]);
  const specialCols = [{ name: "id", pk: 1, editable: false },
    { name: "__proto__", pk: 0, editable: true }, { name: "constructor", pk: 0, editable: true }];
  assert.deepEqual(planSpreadsheetRangeMutation("fillDown", [special, target], specialCols, start, end, true),
    { kind: "planned", cells: [{ rowIndex: 1, column: "__proto__", value: "literal" },
      { rowIndex: 1, column: "constructor", value: "other" }] });
});

const captureLimits = { maxItems: 8, maxBytes: 64 * 1024 };

test("MIG-0737 U01 clipboard capture: rich MIME order, lossless text, fallback and empty result", async () => {
  const calls = [];
  const item = (values) => ({ types: Object.keys(values), async getType(type) {
    calls.push("get:" + type);
    return { size: Buffer.byteLength(values[type]), async text() { calls.push("text:" + type); return values[type]; } };
  } });
  const reader = { async read() { calls.push("read"); return [
    item({ "text/html": "<table>first</table>", "text/plain": "old", "image/png": "ignored" }),
    item({ "text/plain": "\uFEFF  日本語😀\tNULL\r\n" }),
  ]; }, async readText() { calls.push("fallback"); return "unused"; } };
  assert.deepEqual(await captureSpreadsheetClipboard(reader, () => true, captureLimits),
    { kind: "captured", plain: "\uFEFF  日本語😀\tNULL\r\n", html: "<table>first</table>" });
  assert.deepEqual(calls, ["read", "get:text/plain", "text:text/plain", "get:text/html", "text:text/html",
    "get:text/plain", "text:text/plain"]);
  calls.length = 0;
  assert.deepEqual(await captureSpreadsheetClipboard({
    async read() { return [item({ "text/html": "<table><tr><td>A</td></tr></table>" })]; },
    async readText() { assert.fail("HTML-only content should not fall back"); },
  }, () => true, captureLimits), { kind: "captured", plain: "", html: "<table><tr><td>A</td></tr></table>" });
  for (const read of [
    async () => [],
    async () => [item({ "text/plain": "  ", "text/html": "\n" })],
    async () => { throw Error("permission"); },
    async () => [item({ "text/plain": "partial" }), { types: ["text/html"], async getType() { throw Error("blob"); } }],
    async () => [{ types: ["text/plain"], async getType() { return { size: 1, async text() { throw Error("text"); } }; } }],
  ]) {
    let fallback = 0;
    assert.deepEqual(await captureSpreadsheetClipboard({ read, async readText() { fallback++; return " \tnew\r\n"; } }, () => true, captureLimits),
      { kind: "captured", plain: " \tnew\r\n", html: "" });
    assert.equal(fallback, 1);
  }
  assert.deepEqual(await captureSpreadsheetClipboard({ async readText() { return "  "; } }, () => true, captureLimits), { kind: "empty" });
  assert.deepEqual(await captureSpreadsheetClipboard({ async readText() { throw Error("denied"); } }, () => true, captureLimits), { kind: "unavailable" });
  assert.deepEqual(await captureSpreadsheetClipboard(null, () => true, captureLimits), { kind: "unavailable" });
  assert.deepEqual(await captureSpreadsheetClipboard({}, () => true, captureLimits), { kind: "unavailable" });
});

test("MIG-0737 U01 clipboard capture: receipt retirement at every async boundary suppresses fallback and raw result", async () => {
  for (const stage of ["read", "plain:get", "plain:text", "html:get", "html:text", "fallback"]) {
    for (const reject of [false, true]) {
      const calls = [];
      let active = true, release, fail;
      let entered;
      const reached = new Promise(resolve => { entered = resolve; });
      const hold = (label, value) => {
        calls.push(label);
        if (label !== stage) return Promise.resolve(value);
        entered();
        return new Promise((resolve, reject) => { release = () => resolve(value); fail = () => reject(Error("retired read")); });
      };
      const reader = { read: () => hold("read", stage === "fallback" ? [] : [{
        types: ["text/plain", "text/html"],
        getType(type) {
          const name = type === "text/plain" ? "plain" : "html";
          return hold(name + ":get", { size: Buffer.byteLength(name + " data"), text: () => hold(name + ":text", name + " data") });
        },
      }]), readText: () => hold("fallback", "fallback data") };
      const pending = captureSpreadsheetClipboard(reader, () => active, captureLimits);
      await reached;
      active = false;
      if (reject) fail(); else release();
      assert.deepEqual(await pending, { kind: "retired" });
      assert.equal(calls.at(-1), stage, "no later MIME or fallback call");
    }
  }
  assert.deepEqual(await captureSpreadsheetClipboard({
    async read() { assert.fail("retired receipt must not read"); },
    async readText() { assert.fail("retired receipt must not fall back"); },
  }, () => false, captureLimits), { kind: "retired" });
});

test("MIG-0737 U01 native clipboard capture: both raw formats, no read after retirement", () => {
  const calls = [];
  let live = true;
  const raw = { "text/plain": "\uFEFF  日本語😀\tNULL\r\n", "text/html": "<table><tr><td>A</td></tr></table>" };
  const reader = { getData(type) { calls.push(type); return raw[type]; } };
  assert.deepEqual(captureSpreadsheetDataTransfer(reader, () => live, captureLimits.maxBytes),
    { kind: "captured", plain: raw["text/plain"], html: raw["text/html"] });
  assert.deepEqual(calls, ["text/plain", "text/html"]);
  calls.length = 0;
  live = false;
  assert.deepEqual(captureSpreadsheetDataTransfer(reader, () => live, captureLimits.maxBytes), { kind: "retired" });
  assert.deepEqual(calls, []);
  live = true;
  const retire = { getData(type) { calls.push(type); live = false; return "retired"; } };
  assert.deepEqual(captureSpreadsheetDataTransfer(retire, () => live, captureLimits.maxBytes), { kind: "retired" });
  assert.deepEqual(calls, ["text/plain"]);
  for (const retireOnError of [false, true]) {
    live = true;
    const broken = { getData(type) {
      if (type === "text/plain") return "partial";
      if (retireOnError) live = false;
      throw Error("unavailable");
    } };
    assert.deepEqual(captureSpreadsheetDataTransfer(broken, () => live, captureLimits.maxBytes),
      { kind: retireOnError ? "retired" : "unavailable" });
  }
  assert.deepEqual(captureSpreadsheetDataTransfer(null, () => true, captureLimits.maxBytes), { kind: "unavailable" });
  assert.deepEqual(captureSpreadsheetDataTransfer({ getData: () => "" }, () => true, captureLimits.maxBytes), { kind: "empty" });
  assert.deepEqual(captureSpreadsheetDataTransfer({ getData: type => type === "text/plain" ? " " : "" }, () => true, captureLimits.maxBytes),
    { kind: "captured", plain: " ", html: "" });
});

test("MIG-0737 U01 clipboard acquisition limits bound rich decode and aggregate native/fallback bytes", async () => {
  const calls = [];
  const item = (values) => ({ types: Object.keys(values), async getType(type) {
    calls.push("get:" + type);
    const { size, text } = values[type];
    return { size, async text() { calls.push("text:" + type); return text; } };
  } });
  const rich = [item({ "text/plain": { size: 3, text: "old" } }),
    item({ "text/plain": { size: 4, text: "😀" }, "text/html": { size: 1, text: "h" } })];
  const reader = { async read() { calls.push("read"); return rich; },
    async readText() { calls.push("fallback"); return "fallback"; } };
  for (const delta of [-1, 0, 1]) {
    calls.length = 0;
    const result = await captureSpreadsheetClipboard(reader, () => true, { maxItems: 2, maxBytes: 8 + delta });
    assert.deepEqual(result, delta < 0 ? { kind: "budget-exceeded" } : { kind: "captured", plain: "😀", html: "h" });
    assert.equal(calls.includes("fallback"), false);
    assert.equal(calls.includes("text:text/html"), delta >= 0);
  }
  calls.length = 0;
  assert.deepEqual(await captureSpreadsheetClipboard(reader, () => true, { maxItems: 1, maxBytes: 8 }), { kind: "budget-exceeded" });
  assert.deepEqual(calls, ["read"]);
  const growing = [{ types: ["text/plain"], async getType() {
    growing.push({ types: ["text/plain"], async getType() { assert.fail("later appended item must not be read"); } });
    return { size: 1, async text() { return "x"; } };
  } }];
  assert.deepEqual(await captureSpreadsheetClipboard({ async read() { return growing; } }, () => true,
    { maxItems: 1, maxBytes: 1 }), { kind: "captured", plain: "x", html: "" });
  for (const key of ["maxItems", "maxBytes"]) {
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, undefined, "8"]) {
      calls.length = 0;
      assert.deepEqual(await captureSpreadsheetClipboard(reader, () => true, { ...captureLimits, [key]: value }), { kind: "unavailable" });
      assert.deepEqual(calls, []);
    }
  }
  calls.length = 0;
  const invalidUtf8 = { async read() { return [item({ "text/plain": { size: 1, text: "\ufffd" } })]; },
    async readText() { assert.fail("oversize rich result must not fall back"); } };
  assert.deepEqual(await captureSpreadsheetClipboard(invalidUtf8, () => true, { maxItems: 1, maxBytes: 2 }), { kind: "budget-exceeded" });
  assert.deepEqual(await captureSpreadsheetClipboard(invalidUtf8, () => true, { maxItems: 1, maxBytes: 3 }), { kind: "captured", plain: "\ufffd", html: "" });
  const partial = { async read() { return [item({ "text/plain": { size: 3, text: "old" } }),
    { types: ["text/html"], async getType() { throw Error("denied"); } }]; },
    async readText() { calls.push("fallback"); return "😀"; } };
  for (const bytes of [3, 6, 7]) {
    calls.length = 0;
    assert.deepEqual(await captureSpreadsheetClipboard(partial, () => true, { maxItems: 2, maxBytes: bytes }),
      bytes === 7 ? { kind: "captured", plain: "😀", html: "" } : { kind: "budget-exceeded" });
    assert.equal(calls.includes("fallback"), bytes > 3);
  }
  calls.length = 0;
  const dt = { getData(type) { calls.push(type); return type === "text/plain" ? "日本" : "😀"; } };
  for (const bytes of [5, 6, 9, 10, 11]) {
    calls.length = 0;
    assert.deepEqual(captureSpreadsheetDataTransfer(dt, () => true, bytes),
      bytes >= 10 ? { kind: "captured", plain: "日本", html: "😀" } : { kind: "budget-exceeded" });
    assert.equal(calls.includes("text/html"), bytes >= 6);
  }
  assert.deepEqual(await captureSpreadsheetClipboard({ async readText() { return "\ud800"; } }, () => true, { maxItems: 1, maxBytes: 2 }), { kind: "budget-exceeded" });
  assert.deepEqual(await captureSpreadsheetClipboard({ async readText() { return "\ud800"; } }, () => true, { maxItems: 1, maxBytes: 3 }), { kind: "captured", plain: "\ud800", html: "" });
  let live = true;
  assert.deepEqual(await captureSpreadsheetClipboard({ async read() { live = false; return rich; } }, () => live, { maxItems: 1, maxBytes: 1 }), { kind: "retired" });
  live = true;
  assert.deepEqual(captureSpreadsheetDataTransfer({ getData() { live = false; return "oversize"; } }, () => live, 1), { kind: "retired" });
  const forbidden = () => assert.fail("budget-exceeded receipt cannot invoke parser");
  const rejected = { kind: "budget-exceeded" };
  const cols = [{ name: "title", pk: 0, editable: true }], focus = { row: 0, col: 0 };
  assert.deepEqual(planCapturedSpreadsheetPaste(rejected, forbidden, cols, focus, 1, true, () => true),
    { kind: "not-captured", capture: "budget-exceeded" });
  assert.deepEqual(diagnoseCapturedSpreadsheetPaste(rejected, forbidden, cols, focus, 1, true, () => true, formatEvidenceBudget),
    { kind: "not-captured", capture: "budget-exceeded" });
});

test("MIG-0737 U01 captured paste bridge: shared parser called once, exact projection, no authority or duplicate concealment", () => {
  const cols = [{ name: "id", pk: 1, editable: false }, { name: "title", pk: 0, editable: true },
    { name: "note", pk: 0, editable: true }, { name: "secret", pk: 0, editable: false },
    { name: "derived", pk: 0, editable: true, generated: true }];
  const cases = [
    { plain: " NULL ", html: "", grid: [[" NULL "]] },
    { plain: "  raw  ", html: "", grid: [["  raw  "]] },
    { plain: "", html: "<table>mock</table>", grid: [["title", "note"], ["日本語😀", " NULL "]] },
    { plain: "TITLE\ttitle\tsecret\tderived\nA\tB\tC\tD", html: "", grid: [["TITLE", "title", "secret", "derived"], ["A", "B", "C", "D"]] },
    { plain: " \t ", html: "", grid: [[" ", " "]] },
    { plain: " ", html: "", grid: [] },
  ];
  for (const { plain, html, grid } of cases) {
    const capture = Object.freeze({ kind: "captured", plain, html });
    const before = JSON.stringify([capture, cols, grid]);
    for (const row of [0, 1]) for (const col of [0, 1, 2, 3, 4]) {
      const focus = { row, col };
      let calls = 0;
      const result = planCapturedSpreadsheetPaste(capture, (p, h) => {
        calls++;
        assert.deepEqual([p, h], [plain, html]);
        return grid;
      }, cols, focus, 2, true, () => true);
      assert.deepEqual(result, { kind: "planned", plan: planSpreadsheetClipboardPaste(plain, grid, cols, focus, 2, true) });
      assert.equal(calls, 1);
      assert.equal(JSON.stringify([capture, cols, grid]), before);
    }
  }
  const duplicate = planCapturedSpreadsheetPaste({ kind: "captured", plain: "title\tTITLE\nA\tB", html: "" },
    () => [["title", "TITLE"], ["A", "B"]], cols, { row: 0, col: 1 }, 2, true, () => true);
  assert.equal(duplicate.kind, "planned");
  assert.equal(duplicate.plan.hasDuplicateTargets, true);
  assert.deepEqual(inspectSpreadsheetPasteDestinations([{ id: "1", title: "old" }], cols, ["id"], duplicate.plan.cells, true, ["id"]),
    { kind: "duplicate-destination", matchedCells: 0 });
});

test("MIG-0737 U01 captured paste bridge: retired, invalid and malformed inputs never produce a plan", () => {
  const cols = [{ name: "id", pk: 1, editable: false }, { name: "title", pk: 0, editable: true }];
  const raw = { kind: "captured", plain: "A", html: "" }, focus = { row: 0, col: 1 };
  const forbidden = () => assert.fail("parser should not be called");
  for (const kind of ["empty", "unavailable", "retired"]) {
    assert.deepEqual(planCapturedSpreadsheetPaste({ kind }, forbidden, cols, focus, 1, true, () => true), { kind: "not-captured", capture: kind });
  }
  assert.deepEqual(planCapturedSpreadsheetPaste(raw, forbidden, cols, focus, 1, true, () => false), { kind: "retired" });
  assert.deepEqual(planCapturedSpreadsheetPaste(raw, forbidden, cols, focus, 1, false, () => true), { kind: "invalid" });
  for (const f of [{ row: -1, col: 1 }, { row: 1, col: 1 }, { row: 0, col: 2 }, { row: 0, col: -1 },
    { row: 0.5, col: 1 }, { row: 0, col: NaN }]) {
    assert.deepEqual(planCapturedSpreadsheetPaste(raw, forbidden, cols, f, 1, true, () => true), { kind: "invalid" });
  }
  for (const grid of [null, {}, ["A"], [[null]], [[1]], [[{}]], [Array(1)]]) {
    assert.deepEqual(planCapturedSpreadsheetPaste(raw, () => grid, cols, focus, 1, true, () => true), { kind: "parse-failed" });
  }
  assert.deepEqual(planCapturedSpreadsheetPaste(raw, () => { throw Error("parser"); }, cols, focus, 1, true, () => true),
    { kind: "parse-failed" });
  for (const reject of [false, true]) {
    let live = true;
    assert.deepEqual(planCapturedSpreadsheetPaste(raw, () => {
      live = false;
      if (reject) throw Error("retired");
      return [["A"]];
    }, cols, focus, 1, true, () => live), { kind: "retired" });
  }
});

const formatEvidenceBudget = { maxBytes: 64 * 1024, maxRows: 128, maxCells: 1024, maxColumns: 128, maxHeaderComparisons: 4096 };

test("MIG-0737 U01 clipboard format evidence: exact grids, raw inputs and CURRENT preview remain distinct", () => {
  const columns = [{ name: "id", pk: 1, editable: false }, { name: "title", pk: 0, editable: true },
    { name: "note", pk: 0, editable: true }, { name: "extra", pk: 0, editable: true }];
  const cases = [
    { plain: "a,b\tc", html: "", current: [["a", "b\tc"]],
      alternatives: [{ format: "plain-tsv", grid: [["a,b", "c"]] }, { format: "plain-csv", grid: [["a", "b\tc"]] }] },
    { plain: "a,b,c\td", html: "", current: [["a", "b", "c\td"]],
      alternatives: [{ format: "plain-tsv", grid: [["a,b,c", "d"]] }, { format: "plain-csv", grid: [["a", "b", "c\td"]] }] },
    { plain: "A\tB", html: "<table>different</table>", current: [["A", "B"]],
      alternatives: [{ format: "plain-tsv", grid: [["A", "B"]] }, { format: "html", grid: [["B", "A"]] }] },
    { plain: "\uFEFFA\r\n\r\nB\r\n", html: "", current: [["A"], ["B"]],
      alternatives: [{ format: "plain-tsv", grid: [["\uFEFFA"], [""], ["B"], [""]] }] },
    { plain: "\"A\r\nB\"\tC", html: "", current: [["A\nB", "C"]],
      alternatives: [{ format: "plain-tsv", grid: [["A\r\nB", "C"]] }] },
    { plain: "title\tTITLE\nA\tB", html: "<table>dup</table>", current: [["title", "TITLE"], ["A", "B"]],
      alternatives: [{ format: "plain-tsv", grid: [["title", "TITLE"], ["A", "B"]] }, { format: "html", grid: [["A", "B"]] }] },
    { plain: "x", html: "", current: [["x"]], alternatives: [] },
    { plain: "x", html: "<table>x</table>", current: [["x"]],
      alternatives: [{ format: "plain-tsv", grid: [["x"]] }, { format: "plain-csv", grid: [["x"]] }, { format: "html", grid: [["x"]] }] },
    { plain: "\n", html: "", current: [], alternatives: [{ format: "plain-tsv", grid: [[]] }] },
    { plain: "A\tB", html: "", current: [["A", "B"]], alternatives: [{ format: "plain-tsv", grid: [["A"], ["B"]] }] },
  ];
  for (const fixture of cases) {
    for (const row of [0, 1]) for (const col of [0, 1, 2, 3]) {
      const capture = Object.freeze({ kind: "captured", plain: fixture.plain, html: fixture.html });
      const focus = { row, col };
      const before = JSON.stringify(fixture);
      let calls = 0;
      const actual = diagnoseCapturedSpreadsheetPaste(capture, (plain, html) => {
        calls++;
        assert.deepEqual([plain, html], [fixture.plain, fixture.html]);
        return fixture;
      }, columns, focus, 2, true, () => true, formatEvidenceBudget);
      assert.equal(actual.kind, "diagnosed");
      assert.equal(calls, 1);
      assert.deepEqual(actual.raw, { plain: fixture.plain, html: fixture.html });
      assert.deepEqual(actual.preview, planSpreadsheetClipboardPaste(fixture.plain, fixture.current, columns, focus, 2, true));
      const expected = new Map();
      for (const item of [{ format: "current", grid: fixture.current }, ...fixture.alternatives]) {
        const key = JSON.stringify(item.grid);
        if (!expected.has(key)) expected.set(key, { formats: [], grid: item.grid });
        expected.get(key).formats.push(item.format);
      }
      assert.deepEqual(actual.interpretations, [...expected.values()]);
      assert.equal(actual.comparison, !fixture.alternatives.length ? "uncompared" : expected.size === 1 ? "agree" : "ambiguous");
      assert.equal(JSON.stringify(fixture), before);
    }
  }
  const duplicate = cases[5];
  const result = diagnoseCapturedSpreadsheetPaste({ kind: "captured", plain: duplicate.plain, html: duplicate.html },
    () => duplicate, columns, { row: 0, col: 1 }, 2, true, () => true, formatEvidenceBudget);
  assert.equal(result.preview.hasDuplicateTargets, true);
  assert.equal(result.comparison, "ambiguous");
});

test("MIG-0737 U01 clipboard format evidence: malformed grids and stale receipts cannot produce diagnostics", () => {
  const columns = [{ name: "title", pk: 0, editable: true }];
  const capture = { kind: "captured", plain: "x", html: "<table>x</table>" };
  const focus = { row: 0, col: 0 };
  const run = (parse, live = () => true, raw = capture, at = focus, editable = true) =>
    diagnoseCapturedSpreadsheetPaste(raw, parse, columns, at, 1, editable, live, formatEvidenceBudget);
  let unexpectedCalls = 0;
  const forbidden = () => { unexpectedCalls++; throw Error("unexpected parser call"); };
  assert.deepEqual(run(forbidden, () => false), { kind: "retired" });
  assert.deepEqual(run(forbidden, () => true, { kind: "empty" }), { kind: "not-captured", capture: "empty" });
  assert.deepEqual(run(forbidden, () => true, capture, { row: 1, col: 0 }), { kind: "invalid" });
  assert.deepEqual(run(forbidden, () => true, capture, focus, false), { kind: "invalid" });
  assert.equal(unexpectedCalls, 0);
  const current = [["x"]];
  const alternative = { format: "plain-tsv", grid: [["x"]] };
  const inherited = Array(1);
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: ["x"] }));
  for (const result of [null, {}, { current }, { current: null, alternatives: [] },
    { current: Array(1), alternatives: [] }, { current: inherited, alternatives: [] },
    { current: [Array(1)], alternatives: [] }, { current: [[1]], alternatives: [] },
    { current, alternatives: null }, { current, alternatives: Array(1) },
    { current, alternatives: [null] }, { current, alternatives: [{ format: "guess", grid: current }] },
    { current, alternatives: [alternative, alternative] },
    { current, alternatives: Array(4).fill(alternative) },
    { current, alternatives: [{ format: "html", grid: [Array(1)] }] },
    { current, alternatives: [{ format: "html", grid: [["x", null]] }] },
    { current, alternatives: [{ format: "html" }] },
    { current, alternatives: [Object.create(alternative)] }]) {
    assert.deepEqual(run(() => result), { kind: "parse-failed" });
  }
  assert.deepEqual(run(() => ({ current, alternatives: [{ format: "html", grid: current }] }),
    () => true, { kind: "captured", plain: "x", html: "" }), { kind: "parse-failed" });
  assert.deepEqual(run(() => ({ current, alternatives: [alternative] }),
    () => true, { kind: "captured", plain: "", html: "<table>x</table>" }), { kind: "parse-failed" });
  assert.deepEqual(run(() => { throw Error("bad parser"); }), { kind: "parse-failed" });
  let live = true;
  assert.deepEqual(run(() => { live = false; return { current, alternatives: [alternative] }; }, () => live), { kind: "retired" });
  live = true;
  const late = { format: "plain-tsv", get grid() { live = false; return [["x"]]; } };
  assert.deepEqual(run(() => ({ current, alternatives: [late] }), () => live), { kind: "retired" });

  const first = ["x"];
  Object.defineProperty(first, Symbol.iterator, { value: function* () { yield "invented"; } });
  const grid = [first];
  Object.defineProperty(grid, Symbol.iterator, { value: function* () { yield ["invented"]; } });
  const altGrid = [["y"]];
  const raw = { ...capture };
  const result = run(() => ({ current: grid, alternatives: [{ format: "html", grid: altGrid }] }), () => true, raw);
  first[0] = "changed";
  altGrid[0][0] = "changed";
  raw.plain = "changed";
  assert.equal(result.kind, "diagnosed");
  assert.deepEqual(result.interpretations, [
    { formats: ["current"], grid: [["x"]] }, { formats: ["html"], grid: [["y"]] },
  ]);
  assert.deepEqual(result.raw, { plain: "x", html: "<table>x</table>" });
});

test("MIG-0737 U01 clipboard evidence budgets bound raw UTF-8 and all grid copies without changing CURRENT preview", () => {
  const columns = [{ name: "title", pk: 0, editable: true }];
  const focus = { row: 0, col: 0 };
  const capture = { kind: "captured", plain: "日本語", html: "<b>😀</b>" };
  const grid = [["\ud800", ""], [], ["😀", "\u07ff", "\u0800"]];
  const fixture = { current: grid, alternatives: [
    { format: "plain-tsv", grid }, { format: "plain-csv", grid }, { format: "html", grid },
  ] };
  let calls = 0;
  const parse = () => { calls++; return fixture; };
  const run = (limits, parser = parse, raw = capture, live = () => true) =>
    diagnoseCapturedSpreadsheetPaste(raw, parser, columns, focus, 4, true, live, limits);
  const bytes = Buffer.byteLength(capture.plain) + Buffer.byteLength(capture.html) +
    columns.reduce((n, column) => n + Buffer.byteLength(column.name), 0) +
    4 * grid.flat().reduce((n, cell) => n + Buffer.byteLength(cell), 0);
  const exact = { maxBytes: bytes, maxRows: 12, maxCells: 20, maxColumns: 1, maxHeaderComparisons: 2 };
  const rawBytes = Buffer.byteLength(capture.plain) + Buffer.byteLength(capture.html);
  const before = planCapturedSpreadsheetPaste(capture, () => grid, columns, focus, 4, true, () => true);
  for (const key of ["maxBytes", "maxRows", "maxCells"]) {
    for (const delta of [-1, 0, 1]) {
      const actual = run({ ...exact, [key]: exact[key] + delta });
      if (delta < 0) assert.deepEqual(actual, { kind: "budget-exceeded" }, key);
      else {
        assert.equal(actual.kind, "diagnosed", key);
        assert.equal(actual.comparison, "agree");
        assert.deepEqual(actual.preview, before.plan);
        assert.deepEqual(actual.interpretations, [{ formats: ["current", "plain-tsv", "plain-csv", "html"], grid }]);
      }
    }
  }
  assert.equal(calls, 9);
  assert.deepEqual(run({ ...exact, maxBytes: rawBytes - 1 }), { kind: "budget-exceeded" });
  assert.equal(calls, 9, "raw over-budget must not invoke parser");
  for (const key of ["maxBytes", "maxRows", "maxCells"]) {
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, undefined, "10"]) {
      assert.deepEqual(run({ ...exact, [key]: value }), { kind: "parse-failed" });
    }
  }
  assert.equal(calls, 9, "invalid budget must not invoke parser");
  let touched = 0;
  const huge = Array(1000000);
  Object.defineProperty(huge, 0, { get() { touched++; throw Error("must not read"); } });
  assert.deepEqual(run(exact, () => ({ current: huge, alternatives: [] })), { kind: "budget-exceeded" });
  assert.deepEqual(run(exact, () => ({ current: [huge], alternatives: [] })), { kind: "budget-exceeded" });
  assert.equal(touched, 0, "reject row and cell counts before iterating");
  let current = true;
  const staleLine = [""];
  Object.defineProperty(staleLine, 0, { get() { current = false; return "x".repeat(bytes + 1); } });
  assert.deepEqual(run(exact, () => ({ current: [staleLine], alternatives: [] }), capture, () => current), { kind: "retired" });
  assert.deepEqual(planCapturedSpreadsheetPaste(capture, () => grid, columns, focus, 4, true, () => true), before);
});

test("MIG-0737 U01 clipboard evidence bounds column metadata and header comparisons before projection", () => {
  const capture = { kind: "captured", plain: "TITLE\ttitle\nA\tB", html: "" };
  const columns = [{ name: "Title", pk: 0, editable: true }, { name: "title", pk: 0, editable: false },
    { name: "日本😀", pk: 0, editable: true }];
  const focus = { row: 0, col: 0 };
  const grid = [["TITLE", "title"], ["A", "B"]];
  const fixture = { current: grid, alternatives: [] };
  const bytes = Buffer.byteLength(capture.plain) + columns.reduce((n, c) => n + Buffer.byteLength(c.name), 0) +
    grid.flat().reduce((n, cell) => n + Buffer.byteLength(cell), 0);
  const exact = { maxBytes: bytes, maxRows: 2, maxCells: 4, maxColumns: 3, maxHeaderComparisons: 6 };
  const expected = planSpreadsheetClipboardPaste(capture.plain, grid, columns, focus, 2, true);
  let calls = 0;
  const parse = () => { calls++; return fixture; };
  const run = (limits, cols = columns, parser = parse, live = () => true, at = focus) =>
    diagnoseCapturedSpreadsheetPaste(capture, parser, cols, at, 2, true, live, limits);
  for (const key of ["maxColumns", "maxHeaderComparisons", "maxBytes"]) {
    for (const delta of [-1, 0, 1]) {
      const actual = run({ ...exact, [key]: exact[key] + delta });
      if (delta < 0) assert.deepEqual(actual, { kind: "budget-exceeded" }, key);
      else {
        assert.equal(actual.kind, "diagnosed", key);
        assert.deepEqual(actual.preview, expected);
        assert.equal(actual.preview.hasDuplicateTargets, true);
      }
    }
  }
  assert.equal(calls, 8, "column count over-budget rejects before parsing");
  for (const key of ["maxColumns", "maxHeaderComparisons"]) {
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, undefined, "10"]) {
      assert.deepEqual(run({ ...exact, [key]: value }), { kind: "parse-failed" });
    }
  }
  const huge = Array(1000000);
  let reads = 0;
  Object.defineProperty(huge, 0, { get() { reads++; throw Error("must not read"); } });
  assert.deepEqual(run(exact, huge), { kind: "budget-exceeded" });
  assert.equal(reads, 0);
  assert.deepEqual(run({ ...exact, maxBytes: Buffer.byteLength(capture.plain) }, columns), { kind: "budget-exceeded" });
  for (const malformed of [Array(1), [null], [{ name: 1, pk: 0, editable: true }],
    [{ name: "title", pk: -1, editable: true }], [{ name: "title", pk: 0, editable: 1 }],
    [{ name: "title", pk: 0, editable: true, generated: "yes" }]]) {
    assert.deepEqual(run(exact, malformed), { kind: "parse-failed" });
  }
  assert.equal(calls, 8, "malformed/oversized metadata and invalid limits reject before parsing");
  const mutable = columns.map(column => ({ ...column }));
  const mutableFocus = { ...focus };
  const stable = run(exact, mutable, () => {
    mutable[0].name = "changed";
    mutable.length = 1;
    mutableFocus.col = 2;
    return fixture;
  }, () => true, mutableFocus);
  assert.equal(stable.kind, "diagnosed");
  assert.deepEqual(stable.preview, expected);
  let live = true;
  const retiring = [{ ...columns[0], get name() { live = false; return "Title"; } }];
  assert.deepEqual(run(exact, retiring, parse, () => live), { kind: "retired" });
  assert.equal(calls, 8, "retired column receipt does not invoke parser");
  assert.deepEqual(planSpreadsheetClipboardPaste(capture.plain, grid, columns, focus, 2, true), expected);
});
