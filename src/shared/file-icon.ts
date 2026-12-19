// Material Icon Theme 5.41.0, bundled in public/file-icons.
const filenames = new Map(Object.entries({
  ".editorconfig": "editorconfig", ".gitignore": "git", ".gitattributes": "git", ".gitmodules": "git",
  ".npmrc": "npm", "package.json": "nodejs", "package-lock.json": "npm",
  "pnpm-lock.yaml": "pnpm", "pnpm-workspace.yaml": "pnpm", "yarn.lock": "yarn",
  "angular.json": "angular", ".postcssrc.json": "postcss", ".postcssrc": "postcss",
  "opencode.json": "opencode", "opencode.jsonc": "opencode", "tauri.conf.json": "tauri",
  "cargo.toml": "rust", "cargo.lock": "rust", "go.mod": "go", "go.sum": "go",
  "docker-compose.yml": "docker", "docker-compose.yaml": "docker", ".dockerignore": "docker",
  ".prettierrc": "prettier", ".eslintrc": "eslint", ".env": "settings",
}));

const extensions = new Map(Object.entries({
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "react_ts", jsx: "react",
  js: "javascript", mjs: "javascript", cjs: "javascript", vue: "vue",
  html: "html", htm: "html", css: "css", scss: "sass", sass: "sass",
  py: "python", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", go: "go",
  c: "c", h: "c", cpp: "cpp", hpp: "cpp", cc: "cpp", cs: "csharp",
  php: "php", rb: "ruby", swift: "swift", sql: "database", sqlite: "database",
  sh: "console", bash: "console", zsh: "console", cmd: "console", bat: "console", ps1: "powershell",
  json: "json", jsonc: "json", json5: "json", yaml: "yaml", yml: "yaml", xml: "xml",
  toml: "toml", ini: "settings", conf: "settings", lock: "lock",
  md: "markdown", mdx: "markdown", markdown: "markdown", txt: "document", pdf: "pdf",
  csv: "table", tsv: "table", svg: "svg", png: "image", jpg: "image", jpeg: "image",
  gif: "image", webp: "image", ico: "image", bmp: "image", avif: "image",
  mp3: "audio", wav: "audio", ogg: "audio", flac: "audio", m4a: "audio",
  mp4: "video", webm: "video", mov: "video", mkv: "video", avi: "video",
  zip: "zip", gz: "zip", tar: "zip", rar: "zip", "7z": "zip", bz2: "zip", xz: "zip",
  ttf: "font", otf: "font", woff: "font", woff2: "font",
}));

export function fileIconName(filename: string) {
  const name = filename.toLowerCase();
  const exact = filenames.get(name);
  if (exact) return exact;
  if (/^tsconfig(?:\..+)?\.json$/.test(name)) return "tsconfig";
  if (/\.d\.[cm]?ts$/.test(name)) return "typescript-def";
  if (name.startsWith(".env.")) return "settings";
  const config = /^(vite|eslint|prettier|postcss)\.config\./.exec(name);
  if (config) return config[1];
  const stem = name.split(".", 1)[0];
  if (stem === "readme" || stem === "license") return stem;
  if (stem === "dockerfile") return "docker";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? extensions.get(name.slice(dot + 1)) : undefined;
}

export function explorerIcon(name: "folder" | "file") {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("explorer-icon");
  const use = document.createElementNS(namespace, "use");
  use.setAttribute("href", `#explorer-icon-${name}`);
  svg.append(use);
  return svg;
}

export function fileIcon(filename: string) {
  const icon = fileIconName(filename);
  if (!icon) return explorerIcon("file");
  const image = document.createElement("img");
  image.className = "explorer-icon";
  image.alt = "";
  image.draggable = false;
  image.src = `/file-icons/${icon}.svg`;
  return image;
}
