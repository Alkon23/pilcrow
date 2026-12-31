import { EditorSelection, Transaction } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import type { Tab, Workspace } from "./workspace";

type Location = {
  id: string;
  temporaryPath?: string;
  selection?: EditorSelection;
  scroll?: ReturnType<EditorView["scrollSnapshot"]>;
};

export function createNavigation(currentView: () => EditorView, workspace: Workspace) {
  const back: Location[] = [];
  const forward: Location[] = [];
  let active: Tab | null = null;
  let restoring = false;
  let submittingLine = false;

  // Go to Line dispatches an unannotated selection after the form submits.
  document.addEventListener("submit", (event) => {
    if (!(event.target instanceof Element) || !event.target.closest(".cm-goto-line")) return;
    submittingLine = true;
    window.setTimeout(() => { submittingLine = false; }, 0);
  }, true);

  function capture(tab: Tab, selection = tab.state?.selection): Location {
    const { id, backing } = tab.entry;
    return {
      id,
      temporaryPath: tab.temporary && backing.kind === "file" ? backing.path : undefined,
      selection,
      scroll: selection ? currentView().scrollSnapshot() : undefined,
    };
  }

  function record(location: Location) {
    back.push(location);
    if (back.length > 200) back.shift();
    forward.length = 0;
  }

  function switchTab() {
    const previous = active;
    active = workspace.active;
    if (!active) {
      back.length = 0;
      forward.length = 0;
      return;
    }
    if (previous === active) return;
    submittingLine = false;
    if (restoring || !previous) return;
    // Opening another file replaces the temporary tab in place.
    if (workspace.tabs.includes(previous) || (previous.temporary && active.temporary)) {
      record(capture(previous));
    }
  }

  function update(tab: Tab, update: ViewUpdate) {
    if (update.docChanged) {
      for (const location of [...back, ...forward]) {
        if (location.id !== tab.entry.id || !location.selection) continue;
        if (location.selection.ranges.some(({ to }) => to > update.startState.doc.length)) {
          location.selection = undefined;
          location.scroll = undefined;
          continue;
        }
        location.selection = location.selection.map(update.changes);
        location.scroll = location.scroll?.map(update.changes);
      }
      return;
    }
    if (!update.selectionSet || update.startState.selection.eq(update.state.selection)) return;
    const jumped = update.transactions.some((tr) => {
      const event = tr.annotation(Transaction.userEvent);
      return event === "select.search" || event === "select.navigation";
    });
    if (jumped || submittingLine) record(capture(tab, update.startState.selection));
  }

  async function restore(location: Location) {
    let tab = workspace.tabs.find(({ entry }) => entry.id === location.id);
    if (!tab && location.temporaryPath) {
      await workspace.openFiles([location.temporaryPath]);
      const current = workspace.active;
      if (current?.entry.backing.kind !== "file" || current.entry.backing.path !== location.temporaryPath) return false;
      tab = current;
      for (const saved of [...back, ...forward]) {
        if (saved.id === location.id) saved.id = tab.entry.id;
      }
    }
    if (!tab) return false;
    if (tab !== workspace.active) await workspace.select(tab);
    if (!tab.state || !location.selection) return true;

    const { selection } = location;
    const view = currentView();
    const length = view.state.doc.length;
    const valid = selection.ranges.every(({ to }) => to <= length);
    view.dispatch({
      selection: valid ? selection : EditorSelection.single(Math.min(selection.main.head, length)),
      effects: valid ? location.scroll : undefined,
      scrollIntoView: !valid,
      annotations: Transaction.addToHistory.of(false),
    });
    return true;
  }

  function go(direction: "back" | "forward") {
    const source = direction === "back" ? back : forward;
    const destination = direction === "back" ? forward : back;
    return workspace.run(async () => {
      if (!active) return;
      const current = capture(active);
      restoring = true;
      try {
        while (source.length) {
          const target = source.pop()!;
          if (target.id === current.id && current.selection && target.selection?.eq(current.selection)) continue;
          if (await restore(target)) {
            destination.push(current);
            break;
          }
        }
      } finally {
        restoring = false;
      }
    });
  }

  return { switchTab, update, go };
}
