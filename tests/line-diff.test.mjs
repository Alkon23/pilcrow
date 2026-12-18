// node --experimental-strip-types --test tests/line-diff.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { lineChanges } from "../src/features/git/line-diff.ts";

test("unstaged insertions shift staged lines without absorbing adjacent additions", () => {
  const changes = lineChanges("a\nb\nc\n", "a\nB\nc\n", "first\na\nB\nextra\nc\n");
  assert.deepEqual(changes.map(c => c.indexLine), [0, 1, 2]);
  assert.deepEqual(changes.map(c => [c.from, c.to, c.kind, c.staged]), [
    [0, 1, "added", false], [2, 3, "modified", true], [3, 4, "added", false],
  ]);
});

test("staged and live edits remain independently reviewable even when they cancel", () => {
  const changes = lineChanges("old\n", "new\n", "old\n");
  assert.deepEqual(changes.map(c => [c.staged, c.before, c.after]), [
    [false, "new\n", "old\n"], [true, "old\n", "new\n"],
  ]);
  assert.deepEqual(lineChanges("new\n", "new\n", "new\n"), []);
});

test("a removed last line is anchored after the last remaining line", () => {
  const [change] = lineChanges("a\nb", "a\n", "a\n");
  assert.deepEqual(change, { indexLine: 1, from: 1, to: 1, kind: "deleted", staged: true, before: "b", after: "" });
});

test("a staged addition moves to a gap when deleted from the editor", () => {
  const changes = lineChanges("", "new\n", "");
  assert.deepEqual(changes.map(c => [c.from, c.to, c.kind]), [[0, 0, "deleted"], [0, 0, "added"]]);
});
