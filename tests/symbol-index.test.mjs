// node --experimental-strip-types --test tests/symbol-index.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { languages } from "@codemirror/language-data";
import { buildSymbolIndex, resolveSymbol, wordAt } from "../src/features/workspace/symbol-index.ts";

async function fixture(language, text) {
  const support = languages.find((entry) => entry.name === language);
  const state = EditorState.create({ doc: text, extensions: support ? [await support.load()] : [] });
  const index = await buildSymbolIndex(state.doc, () => false);
  return (position, usages = false) => {
    const word = wordAt(state, position);
    if (!word) return;
    return resolveSymbol(state, index.get(word.name), word.from, usages);
  };
}

test("Java: distinguish a field, a shadowing parameter and a sibling method's parameter", async () => {
  const text = "class A { int x; void f(int x) { this.x = x; } void g(int x) {} }";
  const jump = await fixture("Java", text);
  const field = text.indexOf("x;");
  const parameter = text.indexOf("x)");
  const write = text.indexOf("x =");
  const read = text.lastIndexOf("x;");
  assert.deepEqual(jump(write).positions, [field]);
  assert.deepEqual(jump(read).positions, [parameter]);
  assert.deepEqual(jump(field).positions, [write]);
  assert.deepEqual(jump(parameter).positions, [read]);
});

test("Java: ambiguous overloads offer candidates", async () => {
  const text = "class A { void run() {} void run(int x) {} void test() { run(); } }";
  const jump = await fixture("Java", text);
  const result = jump(text.lastIndexOf("run"));
  assert.equal(result.ambiguous, true);
  assert.deepEqual(result.positions, [text.indexOf("run"), text.indexOf("run(int")]);
});

test("TypeScript: exclude inner bindings, comments and string literals", async () => {
  const text = "const value = 1;\nfunction f(value: number) { return value; }\nlog(value, 'value'); // value";
  const jump = await fixture("TypeScript", text);
  assert.deepEqual(jump(text.indexOf("value")).positions, [text.indexOf("value,")]);
  assert.deepEqual(jump(text.indexOf("value;")).positions, [text.indexOf("value:")]);
  assert.equal(jump(text.lastIndexOf("value")), undefined);
});

test("Python and Rust: support local function navigation", async () => {
  for (const [language, text] of [
    ["Python", "def example():\n  pass\nexample()"],
    ["Rust", "fn example() {} fn main() { example(); }"],
  ]) {
    const jump = await fixture(language, text);
    const use = text.lastIndexOf("example");
    assert.deepEqual(jump(use).positions, [text.indexOf("example")]);
    assert.equal(jump(use).ambiguous, false);
  }
});

test("No grammar: label exact Unicode identifier occurrences without claiming a definition", async () => {
  const text = "café caféine café";
  const jump = await fixture(null, text);
  assert.deepEqual(jump(0), { positions: [text.lastIndexOf("café")], label: "Occurrences", ambiguous: true });
});
