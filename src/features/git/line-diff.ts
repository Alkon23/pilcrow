import { diffLines } from "diff";

// Half-open, zero-based ranges. A deletion occupies a gap between lines.
type Edit = { start: number; end: number; from: number; to: number; before: string; after: string };
export type LineChange = Pick<Edit, "from" | "to" | "before" | "after"> & {
  indexLine: number;
  staged: boolean;
  kind: "added" | "modified" | "deleted";
};

function edits(oldText: string, newText: string): Edit[] | undefined {
  if (oldText === newText) return [];
  const parts = diffLines(oldText, newText, { timeout: 250 });
  if (!parts) return;
  const result: Edit[] = [];
  let old = 0, current = 0, edit: Edit | undefined;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      edit = undefined;
      old += part.count;
      current += part.count;
      continue;
    }
    if (!edit) {
      edit = { start: old, end: old, from: current, to: current, before: "", after: "" };
      result.push(edit);
    }
    if (part.removed) {
      edit.before += part.value;
      edit.end = old += part.count;
    } else {
      edit.after += part.value;
      edit.to = current += part.count;
    }
  }
  return result;
}

export function lineChanges(head: string, index: string, text: string): LineChange[] {
  const staged = edits(head, index), unstaged = edits(index, text);
  if (!staged || !unstaged) return [];
  const live = unstaged;
  // Project index coordinates into the buffer. Insertions at the edges of
  // a staged range belong only to the unstaged change.
  let cursor = 0;
  function project(line: number, end: boolean) {
    while (cursor < live.length) {
      const e = live[cursor];
      if (line < e.start || (line === e.start && end)) break;
      if (line < e.end) return end ? e.to : e.from;
      cursor++;
    }
    const previous = live![cursor - 1];
    return line + (previous ? previous.to - previous.end : 0);
  }
  const changes: LineChange[] = [];
  function add(edit: Edit, isStaged: boolean) {
    const { before, after } = edit;
    const from = isStaged ? project(edit.from, false) : edit.from;
    const to = isStaged ? Math.max(from, project(edit.to, true)) : edit.to;
    changes.push({ staged: isStaged, indexLine: isStaged ? edit.from : edit.start, from, to, before, after,
      kind: !before ? "added" : !after ? "deleted" : "modified" });
  }
  for (const edit of staged) add(edit, true);
  for (const edit of live) add(edit, false);
  return changes.sort((a, b) => a.from - b.from || Number(a.staged) - Number(b.staged));
}
