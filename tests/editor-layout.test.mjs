import assert from "node:assert/strict";
import test from "node:test";
import { groups, moveTab, removeGroup, removeTab, restoreLayout } from "../src/features/workspace/editor-layout.ts";

test("reordering adjusts the insertion point after removing the dragged tab", () => {
  const root = restoreLayout(null, ["one", "two", "three"], "one");
  moveTab(root, "one", root, 3);
  assert.deepEqual(root.ids, ["two", "three", "one"]);
  moveTab(root, "one", root, 0);
  assert.deepEqual(root.ids, ["one", "two", "three"]);
  assert.equal(root.selected, "one");
});

test("nested drops preserve orientation, tab order and independent divider sizes", () => {
  let root = restoreLayout(null, ["one", "two", "three"], "one");
  root = moveTab(root, "two", root, 0, "left");
  root.share = 36;
  root = moveTab(root, "three", root.second, 0, "up");
  root.second.share = 62;
  assert.equal(root.direction, "right");
  assert.equal(root.second.direction, "down");
  assert.deepEqual(groups(root).map((group) => group.selected), ["two", "three", "one"]);
  const restored = restoreLayout(JSON.parse(JSON.stringify(root)), ["one", "two", "three"], "three");
  assert.deepEqual(restored, root);
});

test("moving or closing the last tab collapses only the empty branch", () => {
  let root = restoreLayout(null, ["one", "two", "three"], "one");
  root = moveTab(root, "two", root, 0, "right");
  root = moveTab(root, "three", root.second, 0, "down");
  root = moveTab(root, "two", root.first, 1);
  assert.deepEqual(root.first.ids, ["one", "two"]);
  assert.equal(root.second.selected, "three");
  root = removeTab(root, "three");
  assert.deepEqual(root, { ids: ["one", "two"], selected: "two" });
  root = removeTab(root, "one");
  assert.equal(moveTab(root, "two", root, 0, "right"), root);
});

test("closing a nested group removes all its tabs and leaves sibling tabs unchanged", () => {
  let root = restoreLayout(null, ["one", "two", "three", "four"], "one");
  root = moveTab(root, "two", root, 0, "right");
  root = moveTab(root, "three", root.second, 0, "down");
  root = moveTab(root, "four", root.second.second, 1);
  root = removeGroup(root, root.second.second);
  assert.deepEqual(root.first.ids, ["one"]);
  assert.deepEqual(root.second.ids, ["two"]);
  assert.equal(root.second.selected, "two");
});

test("saving drops temporary tabs in every group without mutating live state", () => {
  let root = restoreLayout(null, ["one", "preview1", "two", "preview2"], "preview1");
  root = moveTab(root, "two", root, 0, "right");
  root = moveTab(root, "preview2", root.second, 1);
  const saved = restoreLayout(root, ["one", "two"], "two");
  assert.deepEqual(groups(saved).map((group) => group.selected), ["one", "two"]);
  assert.equal(root.first.selected, "preview1");
  assert.equal(root.second.selected, "preview2");
});

test("invalid saved references cannot duplicate or lose tabs", () => {
  const saved = {
    direction: "right", share: -10,
    first: { ids: ["missing", "one", "one"] },
    second: { ids: ["one", "two"], selected: "missing" },
  };
  const layout = restoreLayout(saved, ["one", "two", "three"], "two");
  assert.equal(layout.share, 50);
  assert.deepEqual(layout.first.ids, ["one"]);
  assert.deepEqual(layout.second.ids, ["two", "three"]);
  assert.equal(layout.second.selected, "two");
});
