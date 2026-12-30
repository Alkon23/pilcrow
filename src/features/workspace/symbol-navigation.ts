import { forceParsing, syntaxTreeAvailable } from "@codemirror/language";
import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import type { JumpDialog, JumpItem } from "./jump-dialog";
import { buildSymbolIndex, resolveSymbol, wordAt, type SymbolIndex } from "./symbol-index";
import { languageOf, type Tab, type Workspace } from "./workspace";

const setLink = StateEffect.define<DecorationSet>();
const linkField = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    if (transaction.docChanged) return Decoration.none;
    for (const effect of transaction.effects) {
      if (effect.is(setLink)) return effect.value;
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

type CachedIndex = { doc: Text; language: string; index: SymbolIndex };

function symbolRows(doc: Text, positions: number[], filter: string, jump: (from: number) => void) {
  const results: JumpItem[] = [];
  const query = filter.toLowerCase();
  for (const from of positions) {
    const line = doc.lineAt(from);
    const text = doc.sliceString(Math.max(line.from, from - 80), Math.min(line.to, from + 120)).trim();
    if (!text.toLowerCase().includes(query)) continue;
    results.push({
      id: String(from),
      choose: () => jump(from),
      render(row) {
        const number = document.createElement("span");
        number.className = "detail";
        number.textContent = `${line.number}:${from - line.from + 1}`;
        const code = document.createElement("span");
        code.textContent = text;
        row.append(number, code);
      },
    });
    if (results.length === 100) break;
  }
  return results;
}

export function attachSymbolNavigation(
  view: EditorView, workspace: Workspace, dialog: JumpDialog, notify: (message: string) => void,
) {
  const cache = new Map<Tab, CachedIndex>();
  let generation = 0;
  let hovered: number | undefined;
  let pointer: { x: number; y: number } | undefined;

  function invalidate() {
    for (const [tab, saved] of cache) {
      if (!workspace.tabs.includes(tab) || tab.state?.doc !== saved.doc || languageOf(tab) !== saved.language) {
        cache.delete(tab);
      }
    }
  }

  function clearLink() {
    if (hovered === undefined) return;
    hovered = undefined;
    view.dispatch({ effects: setLink.of(Decoration.none) });
  }

  function hover() {
    if (!pointer) return;
    const position = view.posAtCoords(pointer);
    const word = position === null ? undefined : wordAt(view.state, position);
    if (!word) return clearLink();
    if (hovered === word.from) return;
    hovered = word.from;
    const mark = Decoration.mark({ class: "symbol-link" }).range(word.from, word.to);
    view.dispatch({ effects: setLink.of(Decoration.set([mark])) });
  }

  async function navigate(position: number, usages = false) {
    const tab = workspace.active;
    const { doc } = view.state;
    const word = wordAt(view.state, position);
    if (!tab || !word || tab.state?.doc !== doc) return;
    const { name, from: origin } = word;
    const request = ++generation;
    const language = languageOf(tab);
    const cancelled = () => request !== generation || workspace.active !== tab || view.state.doc !== doc ||
      languageOf(tab) !== language || Boolean(document.querySelector("dialog[open]"));
    try {
      clearLink();
      if (language !== "text" && !syntaxTreeAvailable(view.state)) forceParsing(view, doc.length, 8);
      let saved = cache.get(tab);
      cache.delete(tab);
      if (!saved || saved.doc !== doc || saved.language !== language) {
        const index = await buildSymbolIndex(doc, cancelled);
        if (!index || cancelled()) return;
        saved = { doc, language, index };
      }
      cache.set(tab, saved);
      if (cache.size > 5) cache.delete(cache.keys().next().value!);
      const offsets = saved.index.get(name) ?? [];
      const { positions, label, ambiguous } = resolveSymbol(view.state, offsets, origin, usages);
      if (!positions.length) {
        notify(`No other ${label.toLowerCase()} of “${name}” in this file.`);
        return;
      }
      function jump(from: number) {
        if (view.state.doc !== doc || workspace.active !== tab) return;
        view.dispatch({
          selection: { anchor: from, head: from + name.length },
          effects: EditorView.scrollIntoView(from, { y: "center" }),
          userEvent: "select.navigation",
        });
        view.focus();
      }
      if (positions.length === 1 && !ambiguous && positions[0] !== origin) return jump(positions[0]);
      const anchor = view.coordsAtPos(position) ?? view.dom.getBoundingClientRect();
      dialog.open(`${label} of ${name} (${positions.length})`, (filter) => {
        const results = symbolRows(doc, positions, filter, jump);
        const hint = results.length === 100 ? "Showing the first 100 matches. Type to filter." : "";
        dialog.show(results, results.length ? hint : "No matching lines.");
      }, anchor);
    } catch (error) {
      notify(String(error));
    }
  }

  view.contentDOM.addEventListener("mousemove", (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    if (event.ctrlKey && !event.buttons) hover();
    else clearLink();
  });
  view.contentDOM.addEventListener("mouseleave", () => {
    pointer = undefined;
    clearLink();
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Control" && !event.repeat && !document.querySelector("dialog[open]")) hover();
  });
  window.addEventListener("keyup", (event) => {
    if (!event.ctrlKey) clearLink();
  });
  window.addEventListener("blur", clearLink);
  view.contentDOM.addEventListener("mousedown", (event) => {
    if (!event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return;
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (position === null || !wordAt(view.state, position)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void navigate(position);
  }, true);

  return {
    extension: linkField,
    invalidate,
    clearLink,
    navigate: (usages: boolean) => navigate(view.state.selection.main.head, usages),
    reset() {
      generation++;
      hovered = undefined;
      invalidate();
    },
  };
}
