import { language } from "@codemirror/language";
import { StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, EditorView, gutter, GutterMarker, showTooltip, type Tooltip } from "@codemirror/view";
import { highlightCode, type Highlighter } from "@lezer/highlight";
import { invoke } from "@tauri-apps/api/core";
import { diffWordsWithSpace } from "diff";
import type { LineChange } from "./line-diff";
import "./line-markers.css";

const replace = StateEffect.define<LineChange[]>();
type Selection = { change: LineChange; line: number };
const select = StateEffect.define<Selection | null>();
const empty: LineChange[] = [];
export const gitChanges = StateField.define<LineChange[]>({
  create: () => empty,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(replace)) return effect.value;
    // Keep markers visible during the debounce, unless line positions shifted.
    return tr.newDoc.lines !== tr.startState.doc.lines ? empty : value;
  },
});

function row(doc: Text, change: LineChange) {
  return Math.min(change.from + 1, doc.lines);
}

function codeBlock(view: EditorView, highlight: Highlighter, change: LineChange, old: boolean) {
  const pre = document.createElement("pre");
  pre.className = old ? "removed" : "inserted";
  const text = old ? change.before : change.after;
  const parser = view.state.facet(language)?.parser;
  if (text.length > 30000) {
    pre.textContent = text.slice(0, 30000) + "\n…";
    return pre;
  }
  const parts = change.before.length + change.after.length > 60000 ? undefined :
    diffWordsWithSpace(change.before, change.after, { timeout: 15 })
    ?.filter(p => old ? !p.added : !p.removed);
  let part = 0, offset = 0;
  function append(value: string, classes: string) {
    while (value) {
      const current = parts?.[part];
      const size = current ? current.value.length - offset : value.length;
      const span = document.createElement("span");
      span.className = classes;
      span.textContent = value.slice(0, size);
      if (current?.added || current?.removed) span.classList.add("changed-word");
      pre.append(span);
      offset += span.textContent.length;
      if (offset === current?.value.length) { part++; offset = 0; }
      value = value.slice(size);
    }
  }
  if (parser) highlightCode(text, parser.parse(text), highlight, append, () => append("\n", ""));
  else append(text, "");
  if (!text.endsWith("\n")) pre.append("\n\\ No newline at end of file");
  return pre;
}

type ToggleStage = (change: LineChange) => Promise<void>;

function popup(view: EditorView, highlight: Highlighter, change: LineChange, toggleStage: ToggleStage) {
  const changes = view.state.field(gitChanges);
  const index = changes.indexOf(change);
  const dom = document.createElement("div");
  dom.className = "line-diff";
  const header = document.createElement("div");
  header.textContent = `${change.staged ? "Staged" : "Unstaged"} · ${change.kind} · ${index + 1}/${changes.length}`;
  const stage = document.createElement("button");
  stage.textContent = change.staged ? "Unstage" : "Stage";
  stage.title = `${stage.textContent} this change`;
  stage.onclick = async () => {
    stage.disabled = true;
    try { await toggleStage(change); }
    finally { stage.disabled = false; }
  };
  header.append(stage);
  const button = (icon: string, label: string, target: LineChange | null) => {
    const b = document.createElement("button");
    b.title = label;
    b.setAttribute("aria-label", label);
    b.textContent = icon;
    b.onclick = () => {
      if (target) {
        const line = row(view.state.doc, target);
        view.dispatch({ effects: [select.of({ change: target, line }),
          EditorView.scrollIntoView(view.state.doc.line(line).from, { y: "center" })] });
      } else view.dispatch({ effects: select.of(null) });
      view.focus();
    };
    header.append(b);
  };
  if (changes.length > 1) {
    button("↑", "Previous change", changes[(index + changes.length - 1) % changes.length]);
    button("↓", "Next change", changes[(index + 1) % changes.length]);
  }
  button("×", "Close", null);
  const body = document.createElement("div");
  if (change.before) body.append(codeBlock(view, highlight, change, true));
  if (change.after) body.append(codeBlock(view, highlight, change, false));
  dom.append(header, body);
  return { dom };
}

class Marker extends GutterMarker {
  constructor(readonly items: LineChange[], readonly line: number) { super(); }
  eq(other: Marker) {
    return this.line === other.line && this.items.length === other.items.length &&
      this.items.every((item, i) => item === other.items[i]);
  }
  toDOM(view: EditorView) {
    const group = document.createElement("div");
    group.className = "git-stripes";
    for (const change of this.items) {
      const stripe = document.createElement("span");
      stripe.className = `git-stripe ${change.kind}${change.staged ? " staged" : ""}`;
      if (this.line > change.from + 1) stripe.classList.add("joins-above");
      if (this.line < change.to) stripe.classList.add("joins-below");
      if (change.from >= view.state.doc.lines) stripe.classList.add("at-end");
      stripe.title = `${change.staged ? "Staged" : "Unstaged"} · ${change.kind}`;
      stripe.onmousedown = e => { e.preventDefault(); e.stopPropagation(); };
      stripe.onclick = () => view.dispatch({ effects: select.of({ change, line: this.line }) });
      group.append(stripe);
    }
    return group;
  }
}

export function attachLineMarkers(view: EditorView, highlight: Highlighter, redraw: () => void, toggleStage: ToggleStage) {
  const active = StateField.define<Selection | null>({
    create: () => null,
    update(value, tr) {
      if (tr.docChanged) return null;
      for (const effect of tr.effects) {
        if (effect.is(replace)) return null;
        if (effect.is(select)) return value?.change === effect.value?.change ? null : effect.value;
      }
      return value;
    },
    provide: field => [
      showTooltip.compute([field], state => {
        const selected = state.field(field);
        if (!selected) return null;
        const { change, line } = selected;
        const pos = state.doc.line(change.to > line && change.to - line <= 6 ? change.to : line).from;
        return { pos, create: view => popup(view, highlight, change, toggleStage) } satisfies Tooltip;
      }),
      EditorView.decorations.of(({ state, viewport }) => {
        const change = state.field(field)?.change;
        if (!change) return Decoration.none;
        const line = Decoration.line({ class: `git-selected ${change.kind}` });
        const ranges = [];
        const start = Math.max(row(state.doc, change), state.doc.lineAt(viewport.from).number);
        const end = Math.min(change.to, state.doc.lineAt(viewport.to).number);
        for (let n = start; n <= end; n++) ranges.push(line.range(state.doc.line(n).from));
        return Decoration.set(ranges);
      }),
    ],
  });
  function close() {
    if (view.state.field(active, false)) view.dispatch({ effects: select.of(null) });
  }
  document.addEventListener("pointerdown", e => {
    if (!(e.target as Element).closest(".line-diff, .git-stripes")) close();
  }, true);
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && view.state.field(active, false)) {
      e.preventDefault();
      e.stopPropagation();
      close();
      view.focus();
    }
  }, true);

  let path: string | undefined, request = 0, version = 0, timer = 0;
  let bases: [string, string] | null = null;
  let worker: Worker | undefined;
  function publish(changes: LineChange[]) {
    view.dispatch({ effects: replace.of(changes) });
    redraw();
  }
  function compute() {
    if (view.state.doc.length > 2_000_000) {
      if (view.state.field(gitChanges).length) publish(empty);
      return;
    }
    if (!bases) return;
    if (!worker) {
      worker = new Worker(new URL("./line-diff.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }) => {
        if (data.version === version) publish(data.changes);
      };
    }
    worker.postMessage({ version, bases, text: view.state.doc.toString() });
  }
  async function refresh() {
    if (!path) return;
    const id = ++request;
    const result = await invoke<[string, string] | null>("git_line_bases", { path }).catch(() => null);
    if (id !== request || (result?.[0] === bases?.[0] && result?.[1] === bases?.[1])) return;
    bases = result;
    version++;
    if (bases) compute();
    else publish(empty);
  }
  return {
    refresh,
    open(next: string | undefined, reset: boolean) {
      if (next === path && !reset) return;
      path = next;
      request++;
      version++;
      window.clearTimeout(timer);
      bases = null;
      if (view.state.field(gitChanges, false)?.length) publish(empty);
      if (path && view.state.doc.length <= 2_000_000) void refresh();
    },
    extension: [
      gitChanges, active,
      EditorView.updateListener.of(update => {
        if (!update.docChanged || !path) return;
        version++;
        window.clearTimeout(timer);
        timer = window.setTimeout(compute, 150);
      }),
      gutter({
        class: "git-gutter",
        lineMarkerChange: u => u.startState.field(gitChanges) !== u.state.field(gitChanges),
        lineMarker(view, line) {
          const { doc } = view.state;
          const n = doc.lineAt(line.from).number;
          const items = view.state.field(gitChanges).filter(c => row(doc, c) === n || (c.from < n && n <= c.to));
          return items.length ? new Marker(items, n) : null;
        },
      }),
    ],
  };
}
