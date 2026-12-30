import { Channel, invoke } from "@tauri-apps/api/core";
import { fileIcon } from "../../shared/file-icon";
import type { JumpDialog, JumpItem } from "./jump-dialog";
import { displayPath, pathKey, type Workspace } from "./workspace";

type FileEntry = { path: string; name: string; folder: string };
type Index = { files: FileEntry[]; refreshed: number; limited: boolean };
type Hit = { file: FileEntry; score: number; positions: number[] };
const maxFiles = 100_000;
const maxResults = 80;

function entry(path: string, root: string): FileEntry {
  const relative = `${root.split(/[\\/]/).at(-1)}/${path.slice(root.length).replace(/^[\\/]/, "")}`;
  const slash = Math.max(relative.lastIndexOf("/"), relative.lastIndexOf("\\"));
  return { path, name: relative.slice(slash + 1), folder: relative.slice(0, slash).replaceAll("\\", "/") };
}

// Prefer contiguous matches and word starts, including camel-case initials.
function match(file: FileEntry, query: string): Hit | undefined {
  const text = query.includes("/") ? `${file.folder}/${file.name}` : file.name;
  const lower = text.toLowerCase();
  const positions: number[] = [];
  let score = -text.length;
  let start = 0;
  const exact = lower.indexOf(query);
  if (exact >= 0) {
    score += lower === query ? 10000 : 1000;
    start = exact;
  }
  for (const char of query) {
    const index = lower.indexOf(char, start);
    if (index < 0) return;
    if (index === start) score += 12;
    if (!index || /[._/ -]/.test(text[index - 1]) || text[index] !== lower[index]) score += 24;
    positions.push(index);
    start = index + char.length;
  }
  if (exact < 0) {
    const initials: number[] = [];
    for (let i = 0; i < text.length && initials.length < query.length; i++) {
      if (i > 0 && text[i] === lower[i] && !/[._/ -]/.test(text[i - 1])) continue;
      if (lower[i] !== query[initials.length]) break;
      initials.push(i);
    }
    if (initials.length === query.length) {
      positions.splice(0, positions.length, ...initials);
      score += 200;
    }
  }
  if (query.includes("/")) {
    for (let i = 0; i < positions.length; i++) positions[i] -= file.folder.length + 1;
  }
  return { file, score, positions };
}

function highlight(text: string, positions: number[], offset: number, className: string) {
  const span = document.createElement("span");
  span.className = className;
  let start = 0;
  for (const position of positions) {
    const index = position + offset;
    if (index < 0 || index >= text.length) continue;
    const mark = document.createElement("mark");
    mark.textContent = text[index];
    span.append(text.slice(start, index), mark);
    start = index + 1;
  }
  span.append(text.slice(start));
  return span;
}

export function createFileSearch(workspace: Workspace, dialog: JumpDialog, openFile: (path: string, line?: number) => void) {
  const indexes = new Map<string, Index>();
  let scanning = false;
  let generation = 0;
  let query = "";
  let line: number | undefined;
  let error = "";
  let frame = 0;
  let session = 0;

  function result({ file, positions }: Hit): JumpItem {
    return {
      id: file.path,
      choose: () => openFile(file.path, line),
      render(row) {
        row.title = displayPath(file.path);
        row.append(fileIcon(file.name), highlight(file.name, positions, 0, "filename"),
          highlight(file.folder, positions, file.folder.length + 1, "detail"));
      },
    };
  }

  function rank() {
    cancelAnimationFrame(frame);
    if (!query || !dialog.searchingFiles) return;
    const open = new Set(workspace.filePaths().map(pathKey));
    const recent = new Set(workspace.recentDocuments.map(pathKey));
    const seen = new Set<string>();
    const hits: Hit[] = [];
    const groups = [...indexes.values()].map(({ files }) => files);
    let group = 0;
    let index = 0;
    const request = session;
    function next() {
      if (request !== session || !dialog.searchingFiles) return;
      const start = performance.now();
      while (group < groups.length) {
        const files = groups[group];
        if (index === files.length) {
          group++;
          index = 0;
          continue;
        }
        const hit = match(files[index++], query);
        if (hit && !seen.has(hit.file.path)) {
          seen.add(hit.file.path);
          const key = pathKey(hit.file.path);
          if (open.has(key)) hit.score += 80;
          if (recent.has(key)) hit.score += 40;
          hits.push(hit);
        }
        if (index % 256 === 0 && performance.now() - start > 5) break;
      }
      hits.sort((a, b) => b.score - a.score || a.file.name.localeCompare(b.file.name));
      hits.splice(maxResults);
      if (group < groups.length) {
        frame = requestAnimationFrame(next);
        return;
      }
      const limited = [...indexes.values()].some((root) => root.limited);
      let message = error;
      if (!workspace.folders.length) message = "Open a folder to search its files.";
      else if (scanning) message = "Searching folders…";
      else if (limited) message = `Search limited to ${maxFiles.toLocaleString()} files per folder.`;
      else if (!message && !hits.length) message = "No matching files.";
      dialog.show(hits.map(result), message);
    }
    frame = requestAnimationFrame(next);
  }

  async function discover() {
    if (scanning) return;
    const stale = workspace.folders.filter((root) => Date.now() - (indexes.get(root)?.refreshed ?? 0) > 30_000);
    if (!stale.length) return;
    scanning = true;
    error = "";
    const request = ++generation;
    for (const root of stale) {
      const fresh: Index = { files: [], refreshed: 0, limited: false };
      const initial = !indexes.has(root);
      if (initial) indexes.set(root, fresh);
      const batch = new Channel<string[]>();
      let expected = 0;
      batch.onmessage = (paths) => {
        if (request !== generation) return;
        for (const path of paths) fresh.files.push(entry(path, root));
        // Large IPC messages may finish arriving after the command resolves.
        if ((initial && fresh.files.length <= 2048) || fresh.files.length === expected) rank();
      };
      try {
        const [count, limited] = await invoke<[number, boolean]>("scan_files", { root, batch, limit: maxFiles });
        if (request !== generation) return;
        expected = count;
        fresh.limited = limited;
        fresh.refreshed = Date.now();
        indexes.set(root, fresh);
      } catch (reason) {
        if (request !== generation) return;
        error = String(reason);
        if (initial) indexes.delete(root);
      }
    }
    scanning = false;
    rank();
  }

  function invalidate(root?: string) {
    if (root) invalidatePath(root);
    for (const path of indexes.keys()) {
      if (!workspace.folders.includes(path)) indexes.delete(path);
    }
    if (scanning) {
      generation++;
      scanning = false;
      void invoke("cancel_scan");
    }
  }

  function invalidatePath(path: string) {
    const key = pathKey(path);
    for (const root of indexes.keys()) {
      const base = pathKey(root).replace(/[\\/]$/, "");
      if (key === base || key.startsWith(base + "\\") || key.startsWith(base + "/")) indexes.delete(root);
    }
  }

  function cancel() {
    session++;
    cancelAnimationFrame(frame);
    if (!scanning) return;
    invalidate();
    for (const [root, index] of indexes) {
      if (!index.refreshed) indexes.delete(root);
    }
  }

  function open() {
    dialog.open("Go to file — name, path or file:line", (value) => {
      session++;
      const parts = /^(.*?):(\d+)$/.exec(value);
      query = (parts?.[1] ?? value).toLowerCase().replaceAll("\\", "/");
      line = parts ? Number(parts[2]) : undefined;
      dialog.show([]);
      if (!query) return cancel();
      void discover();
      rank();
    }, undefined, cancel);
  }

  return { open, invalidate, invalidatePath };
}
