import type { Extension } from "@codemirror/state";

type Language = { name: string; extensions: readonly string[]; load: () => Extension | Promise<Extension> };

export const languages = {
  text: { name: "Plain text", extensions: ["txt"], load: () => [] },
  markdown: { name: "Markdown", extensions: ["md", "markdown", "mdown"], load: async () => (await import("@codemirror/lang-markdown")).markdown() },
  json: { name: "JSON", extensions: ["json"], load: async () => (await import("@codemirror/lang-json")).json() },
  jsonc: { name: "JSON with Comments", extensions: ["jsonc"], load: async () => (await import("./jsonc")).jsonc },
  yaml: { name: "YAML", extensions: ["yaml", "yml"], load: async () => (await import("@codemirror/lang-yaml")).yaml() },
  javascript: {
    name: "JavaScript",
    extensions: ["js", "mjs", "cjs", "jsx"],
    load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }),
  },
  typescript: {
    name: "TypeScript",
    extensions: ["ts", "mts", "cts"],
    load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true }),
  },
  tsx: {
    name: "TypeScript JSX",
    extensions: ["tsx"],
    load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }),
  },
  java: { name: "Java", extensions: ["java"], load: async () => (await import("@codemirror/lang-java")).java() },
} satisfies Record<string, Language>;

export type LanguageId = keyof typeof languages;

export function isLanguage(id: unknown): id is LanguageId {
  return typeof id === "string" && Object.hasOwn(languages, id);
}

export function detectLanguage(path: string | undefined): LanguageId {
  const name = path?.split(/[\\/]/).at(-1)?.toLowerCase();
  if (!name) return "text";
  if (name === "tsconfig.json" || name === "jsconfig.json") return "jsonc";
  const extension = name.split(".").at(-1) ?? "";
  const match = Object.entries(languages).find(([, language]) => (language.extensions as readonly string[]).includes(extension));
  return (match?.[0] as LanguageId | undefined) ?? "text";
}
