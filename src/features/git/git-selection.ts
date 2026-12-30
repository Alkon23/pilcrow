import { node } from "./git-ui";
import type { Change, ChangeGroup, Repository } from "./git-data";

type Group = { repo: Repository; kind: ChangeGroup; changes: Change[] };
type Drag = { id: number; x: number; y: number; group: Group; path?: string; files?: string[]; badge?: HTMLElement; target?: HTMLElement };

// Pointer capture keeps internal file moves independent of native file drops
// handled by the Tauri window.
export function attachChangeSelection(tree: HTMLElement, move: (repo: Repository, paths: string[], from: ChangeGroup, to: ChangeGroup) => void) {
  const groups = new WeakMap<HTMLElement, Group>();
  const paths = new Set<string>();
  let root = "", kind: ChangeGroup = "unstaged", anchor = "";
  let drag: Drag | undefined;
  let dragged = false;

  function same(group: Group) {
    return root === group.repo.root && kind === group.kind;
  }

  function paint() {
    for (const list of tree.querySelectorAll<HTMLElement>(".git-changes")) {
      const active = same(groups.get(list)!);
      for (const row of list.querySelectorAll<HTMLButtonElement>(".git-file")) {
        row.setAttribute("aria-pressed", String(active && paths.has(row.title)));
      }
    }
  }

  function select(group: Group, path: string, ctrl = false, shift = false) {
    if (!same(group)) {
      root = group.repo.root;
      kind = group.kind;
      paths.clear();
      anchor = "";
    }
    const first = shift ? group.changes.findIndex(c => c.path === anchor) : -1;
    if (!ctrl) paths.clear();
    if (first >= 0) {
      const last = group.changes.findIndex(c => c.path === path);
      for (const change of group.changes.slice(Math.min(first, last), Math.max(first, last) + 1)) paths.add(change.path);
    } else {
      if (ctrl && paths.has(path)) paths.delete(path);
      else paths.add(path);
      anchor = path;
    }
    paint();
  }

  function bindDrag(handle: HTMLElement, group: Group, path?: string) {
    handle.onpointerdown = event => {
      if (event.button !== 0 || !event.isPrimary) return;
      dragged = false;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, group, path };
      handle.setPointerCapture(event.pointerId);
    };
  }

  function cancel() {
    drag?.badge?.remove();
    drag?.target?.classList.remove("git-drop");
    drag = undefined;
  }

  tree.addEventListener("pointermove", event => {
    if (!drag || drag.id !== event.pointerId) return;
    const { clientX: x, clientY: y } = event;
    if (!drag.badge) {
      if (Math.hypot(x - drag.x, y - drag.y) < 5) return;
      dragged = true;
      if (drag.path === undefined) {
        drag.files = drag.group.changes.map(change => change.path);
      } else {
        if (!same(drag.group) || !paths.has(drag.path)) select(drag.group, drag.path);
        drag.files = [...paths];
      }
      const count = drag.files.length;
      drag.badge = node("div", "git-drag", `${count} file${count === 1 ? "" : "s"}`);
      document.body.append(drag.badge);
    }
    drag.badge.style.left = `${x + 12}px`;
    drag.badge.style.top = `${y + 12}px`;
    const rect = tree.getBoundingClientRect();
    if (y < rect.top + 16) tree.scrollTop -= 12;
    if (y > rect.bottom - 16) tree.scrollTop += 12;
    const list = document.elementFromPoint(x, y)?.closest<HTMLElement>(".git-changes");
    const group = list && groups.get(list);
    drag.target?.classList.remove("git-drop");
    const source = drag.group;
    const allowed = group && group.repo.root === source.repo.root && group.kind !== source.kind &&
      !(source.kind === "ignored" && group.kind === "staged") && !(group.kind === "ignored" && group.repo.operation);
    drag.target = allowed ? list : undefined;
    drag.target?.classList.add("git-drop");
  });
  tree.addEventListener("pointerup", event => {
    if (!drag || event.pointerId !== drag.id) return;
    const { target, group, files } = drag;
    cancel();
    if (files && target?.contains(document.elementFromPoint(event.clientX, event.clientY))) {
      move(group.repo, files, group.kind, groups.get(target)!.kind);
    }
  });
  tree.addEventListener("lostpointercapture", cancel);
  window.addEventListener("blur", cancel);
  tree.addEventListener("keydown", event => { if (event.key === "Escape") cancel(); });

  return {
    group(list: HTMLElement, group: Group) {
      groups.set(list, group);
      list.classList.add("git-changes");
      if (group.changes.length) {
        const summary = list.querySelector("summary")!;
        summary.classList.add("git-drag-handle");
        bindDrag(summary, group);
        summary.addEventListener("click", event => {
          if (dragged && event.detail) event.preventDefault();
        });
      }
      if (same(group)) {
        const available = new Set(group.changes.map(c => c.path));
        for (const path of paths) if (!available.has(path)) paths.delete(path);
      }
    },
    bind(row: HTMLButtonElement, list: HTMLElement, diff: () => void, direct: boolean, openFile: () => void) {
      const group = groups.get(list)!;
      const path = row.title;
      row.setAttribute("aria-pressed", String(same(group) && paths.has(path)));
      row.onclick = event => {
        if (dragged && event.detail) return;
        select(group, path, event.ctrlKey, event.shiftKey);
        if (!event.ctrlKey && !event.shiftKey && direct && event.detail < 2) diff();
      };
      row.onkeydown = event => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        select(group, path);
        diff();
      };
      row.ondblclick = event => {
        if (!dragged && !event.ctrlKey && !event.shiftKey) openFile();
      };
      bindDrag(row, group, path);
      return () => {
        if (!same(group) || !paths.has(path)) select(group, path);
        return group.changes.filter(c => paths.has(c.path));
      };
    },
    cancel,
  };
}
