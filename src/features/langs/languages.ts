import { LanguageDescription } from "@codemirror/language";
import { languages as catalog } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";

type Language = { name: string; extensions: readonly string[]; aliases?: readonly string[]; load: () => Extension | Promise<Extension> };

function catalogLoader(name: string): Language["load"] {
  return async () => {
    const description = catalog.find((language) => language.name === name);
    if (!description) throw new Error(`The CodeMirror catalog does not include ${name}.`);
    return description.load();
  };
}

const builtIn = {
  text: { name: "Plain text", extensions: ["txt"], load: () => [] },
  markdown: { name: "Markdown", extensions: ["md", "markdown", "mdown"], load: catalogLoader("Markdown") },
  json: { name: "JSON", extensions: ["json"], load: catalogLoader("JSON") },
  jsonc: { name: "JSON with Comments", extensions: ["jsonc"], load: async () => (await import("./jsonc")).jsonc },
  yaml: { name: "YAML", extensions: ["yaml", "yml"], load: catalogLoader("YAML") },
  javascript: {
    name: "JavaScript",
    extensions: ["js", "mjs", "cjs", "jsx"],
    // The existing JavaScript mode accepts JSX in both .js and .jsx files.
    load: catalogLoader("JSX"),
  },
  typescript: {
    name: "TypeScript",
    extensions: ["ts", "mts", "cts"],
    load: catalogLoader("TypeScript"),
  },
  tsx: {
    name: "TypeScript JSX",
    extensions: ["tsx"],
    load: catalogLoader("TSX"),
  },
  java: { name: "Java", extensions: ["java"], load: catalogLoader("Java") },
} satisfies Record<string, Language>;

export type LanguageId = keyof typeof builtIn | `catalog:${string}`;

// Keep the IDs already stored in sessions and indentation settings.
const aliasesToBuiltIn = new Map<string, keyof typeof builtIn>([
  ["markdown", "markdown"], ["json", "json"], ["yaml", "yaml"], ["java", "java"],
  ["javascript", "javascript"], ["jsx", "javascript"], ["typescript", "typescript"], ["tsx", "tsx"],
]);
const languages = new Map<string, Language>(Object.entries(builtIn));

function catalogId(description: LanguageDescription): LanguageId {
  const name = description.name.toLowerCase();
  return aliasesToBuiltIn.get(name) ?? `catalog:${name}`;
}

for (const description of catalog) {
  const id = catalogId(description);
  const existing = languages.get(id);
  const load = id === "catalog:powershell"
    ? async () => (await import("./powershell")).powershell
    : () => description.load();
  languages.set(id, {
    name: existing?.name ?? description.name,
    extensions: [...new Set([...(existing?.extensions ?? []), ...description.extensions])],
    aliases: [...new Set([...(existing?.aliases ?? []), description.name, ...description.alias])],
    load: existing?.load ?? load,
  });
}

export const languageChoices = [...languages].sort(([, first], [, second]) => first.name.localeCompare(second.name));

export function getLanguage(id: LanguageId): Language {
  return languages.get(id) ?? builtIn.text;
}

export function isLanguage(id: unknown): id is LanguageId {
  return typeof id === "string" && languages.has(id);
}

export function detectLanguage(path: string | undefined): LanguageId {
  const name = path?.split(/[\\/]/).at(-1);
  if (!name) return "text";
  const lower = name.toLowerCase();
  if (lower === "tsconfig.json" || lower === "jsconfig.json") return "jsonc";
  const named = catalog.find(({ filename }) => filename?.test(name));
  if (named) return catalogId(named);
  const extension = lower.split(".").at(-1) ?? "";
  const preferred = Object.entries(builtIn).find(([, language]) => (language.extensions as readonly string[]).includes(extension));
  if (preferred && isLanguage(preferred[0])) return preferred[0];
  const match = LanguageDescription.matchFilename(catalog, lower);
  return match ? catalogId(match) : "text";
}
