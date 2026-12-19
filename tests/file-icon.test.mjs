import assert from "node:assert/strict";
import test from "node:test";
import { fileIconName } from "../src/shared/file-icon.ts";

test("project filenames take precedence over their extensions", () => {
  for (const [name, icon] of Object.entries({
    ".editorconfig": "editorconfig", ".gitignore": "git", ".npmrc": "npm",
    ".postcssrc.json": "postcss", "angular.json": "angular", "opencode.json": "opencode",
    "package.json": "nodejs", "pnpm-lock.yaml": "pnpm", "pnpm-workspace.yaml": "pnpm",
    "README.md": "readme", "tsconfig.json": "tsconfig", "tsconfig.app.json": "tsconfig",
    "tsconfig.spec.json": "tsconfig", "types.d.ts": "typescript-def", "vite.config.ts": "vite",
  })) assert.equal(fileIconName(name), icon, name);
});

test("extensions ignore case and unknown names use the generic icon", () => {
  assert.equal(fileIconName("app.spec.TS"), "typescript");
  assert.equal(fileIconName("data.json"), "json");
  assert.equal(fileIconName("notes.md"), "markdown");
  for (const name of ["Untitled", ".hidden", "constructor", "file.unknown", "ts"]) {
    assert.equal(fileIconName(name), undefined, name);
  }
});
