import { invoke } from "@tauri-apps/api/core";

type Snapshot = { root: string; folder: boolean; status: string; operation: string | null; ignored?: string[] };
export type Change = { path: string; code: string; staged: boolean };
export type ChangeGroup = "staged" | "unstaged" | "ignored";
export type Repository = ReturnType<typeof repository>;

export function repository(snapshot: Snapshot) {
  const [header, ...records] = snapshot.status.split("\0");
  const branch = header.slice(3).split("...")[0].replace(/^No commits yet on /, "");
  const changes: Change[] = [];
  const conflicts: string[] = [];
  for (const record of records) {
    if (!record) continue;
    const xy = record.slice(0, 2);
    const path = record.slice(3);
    if (xy.includes("U") || xy === "AA" || xy === "DD") conflicts.push(path);
    else {
      if (xy[0] !== " " && xy !== "??") changes.push({ path, code: xy[0], staged: true });
      if (xy[1] !== " ") changes.push({ path, code: xy[1], staged: false });
    }
  }
  return {
    ...snapshot, branch, changes, conflicts, ignored: new Set(snapshot.ignored), name: snapshot.root.split(/[\\/]/).pop()!,
    ahead: Number(header.match(/ahead (\d+)/)?.[1] ?? 0),
    behind: Number(header.match(/behind (\d+)/)?.[1] ?? 0),
  };
}

export async function scan(folders: readonly string[], files: string[]) {
  return (await invoke<Snapshot[]>("git_scan", { folders, files })).map(repository);
}

export function git(root: string, kind: string, args: object = {}) {
  return invoke<string>("git_action", { root, action: { ...args, kind } });
}

export function openRepositoryInBrowser(root: string) {
  return invoke<void>("git_open_in_browser", { root });
}

export type Conflict = {
  start: number;
  end: number;
  before: string[];
  after: string[];
  local: string;
  incoming: string;
  result: string;
  resolved: boolean;
};

export type ReviewFile = { path: string; original: string; conflicts: Conflict[]; error?: string };

// Keep offsets into the original worktree text, including its line endings.
// With diff3/zdiff3, the optional ancestor is context, never part of either edit.
export function parseConflicts(original: string, rebase: boolean): Conflict[] {
  const lines = original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const conflicts: Conflict[] = [];
  const text = (start: number, end: number) => lines.slice(start, end).join("").replace(/\r?\n$/, "").replaceAll("\r\n", "\n");
  const context = (start: number, end: number) => lines.slice(start, end).map(line => line.replace(/\r?\n$/, ""));
  for (let start = 0; start < lines.length; start++) {
    const marker = /^(<{3,})(?:\s|$)/.exec(lines[start]);
    if (!marker) continue;
    const limit = marker[1].length;
    const matches = (i: number, char: string) => lines[i].startsWith(char.repeat(limit)) && /\s/.test(lines[i][limit] ?? " ");
    let base = -1, middle = -1, end = start + 1;
    for (; end < lines.length; end++) {
      if (matches(end, "<")) throw new Error("Nested conflict markers");
      if (matches(end, "|")) base = end;
      if (matches(end, "=")) middle = end;
      if (matches(end, ">")) break;
    }
    if (end === lines.length || middle < 0 || base > middle) throw new Error("Incomplete conflict markers");
    const ours = text(start + 1, base < 0 ? middle : base);
    const theirs = text(middle + 1, end);
    // During rebase HEAD is the upstream side; the replayed commit is local.
    const [local, incoming] = rebase ? [theirs, ours] : [ours, theirs];
    const previous = conflicts.at(-1);
    if (previous) previous.after = context(previous.end + 1, Math.min(start, previous.end + 4));
    conflicts.push({
      start, end, local, incoming, result: local, resolved: false,
      before: context(Math.max(0, start - 3, (previous?.end ?? -1) + 1), start),
      after: context(end + 1, end + 4),
    });
    start = end;
  }
  return conflicts;
}

export function resolvedText(file: ReviewFile) {
  const lines = file.original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (const h of [...file.conflicts].reverse()) {
    const eol = lines[h.start].endsWith("\r\n") ? "\r\n" : "\n";
    const suffix = lines[h.end].endsWith("\n") ? eol : "";
    lines.splice(h.start, h.end - h.start + 1, h.result ? h.result.replaceAll("\n", eol) + suffix : "");
  }
  return lines.join("");
}
