import { acceptCompletion, closeCompletion, moveCompletionSelection, startCompletion } from "@codemirror/autocomplete";
import * as commands from "@codemirror/commands";
import * as search from "@codemirror/search";
import type { Command, KeyBinding } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";

type Binding = { key: string; scope: string; run: Command; preventDefault?: boolean; stopPropagation?: boolean };
type Action = { id: string; label: string; bindings: Binding[] };
type Overrides = Record<string, string[]>;
type AppActions = Record<
  "splitRight" | "splitDown" | "focusOtherEditor" | "closeSplit" |
  "goBack" | "goForward" | "goToFile" | "navigateSymbol" | "findUsages" |
  "newFile" | "openFile" | "saveFile" | "saveAs" | "closeTab" | "nextTab" | "previousTab" | "tabRight" | "tabLeft" |
  "insertIndentation" | "reindentDocument" | "findInCsv" | "pasteInTerminal" |
  "markdownBold" | "markdownItalic" | "markdownStrikethrough",
  Command
>;

const standardKeys = [
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End",
  "Enter", "Delete", "Backspace", "Insert", "Space", "Tab", "Escape",
];
const modifiers = ["Ctrl", "Alt", "Shift", "Meta"];

export function listenForDoubleShift(open: () => void) {
  let pressed = -Infinity;
  let released = -Infinity;
  function reset() {
    pressed = -Infinity;
    released = -Infinity;
  }
  window.addEventListener("blur", reset);
  window.addEventListener("pointerdown", reset, true);
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Shift" || event.ctrlKey || event.altKey || event.metaKey ||
        event.repeat || event.isComposing || Number.isFinite(pressed)) {
      reset();
      return;
    }
    pressed = event.timeStamp;
  }, true);
  window.addEventListener("keyup", (event) => {
    if (event.key !== "Shift" || event.timeStamp - pressed > 300) {
      reset();
      return;
    }
    if (event.timeStamp - released <= 400) {
      reset();
      open();
      return;
    }
    pressed = -Infinity;
    released = event.timeStamp;
  }, true);
}

const navigationKeys = {
  goBack: ["Mouse4", "Alt+ArrowLeft"],
  goForward: ["Mouse5", "Alt+ArrowRight"],
};

function isMouseKey(key: string) {
  return key === "Mouse4" || key === "Mouse5";
}
const completionActions = [
  { id: "startCompletion", key: "Ctrl+Space", run: startCompletion },
  { id: "acceptCompletion", key: "Enter", run: acceptCompletion },
  { id: "closeCompletion", key: "Escape", run: closeCompletion },
  { id: "nextCompletion", key: "ArrowDown", run: moveCompletionSelection(true) },
  { id: "previousCompletion", key: "ArrowUp", run: moveCompletionSelection(false) },
  { id: "nextCompletionPage", key: "PageDown", run: moveCompletionSelection(true, "page") },
  { id: "previousCompletionPage", key: "PageUp", run: moveCompletionSelection(false, "page") },
] satisfies { id: string; key: string; run: Command }[];
const editorKeys: Partial<Record<string, string>> = {
  navigateSymbol: "F12",
  findUsages: "Shift+F12",
  markdownBold: "Ctrl+B",
  markdownItalic: "Ctrl+I",
  markdownStrikethrough: "Ctrl+T",
  copyLineDown: "Ctrl+D",
  copyLineUp: "Ctrl+Shift+D",
  deleteLine: "Ctrl+Shift+Delete",
  findNext: "F3",
  findPrevious: "Shift+F3",
  gotoLine: "Ctrl+G",
  moveLineDown: "Ctrl+Shift+ArrowDown",
  moveLineUp: "Ctrl+Shift+ArrowUp",
  toggleBlockComment: "Ctrl+Shift+/",
};
const actionLabels: Record<string, string> = {
  newFile: "New document", openFile: "Open files", saveFile: "Save", saveAs: "Save as",
  closeTab: "Close document tab", nextTab: "Next tab", previousTab: "Previous tab",
  tabRight: "Focus tab to the right", tabLeft: "Focus tab to the left",
  splitRight: "Split right", splitDown: "Split down",
  focusOtherEditor: "Focus other editor", closeSplit: "Close editor group and all its tabs",
  insertIndentation: "Insert indentation", openSearchPanel: "Find / Replace",
  selectNextOccurrence: "Select next occurrence", copyLineDown: "Duplicate lines below",
  findInputNext: "Find next from the Find field", findInputPrevious: "Find previous from the Find field",
  replaceInputNext: "Replace from the Replace field",
  startCompletion: "Show completions", closeCompletion: "Dismiss completions",
};

function normalize(key: string): string {
  if (key.toLowerCase() === "doubleshift") return "DoubleShift";
  if (/^mouse[45]$/i.test(key)) return `Mouse${key.at(-1)}`;
  const parts = key.split(/\+(?!$)/);
  const last = parts.pop() ?? "";
  const character = /^[a-z]$/i.test(last) ? last.toUpperCase() : last;
  const named = standardKeys.find((name) => name.toLowerCase() === last.toLowerCase());
  const functionKey = /^f(?:[1-9]|1\d|2[0-4])$/i.test(last);
  const value = named ?? (functionKey ? last.toUpperCase() : character);
  const mods = parts.map((part) => modifiers.find((name) => name.toLowerCase() === part.toLowerCase()));
  const singleCharacter = [...value].length === 1 && !/\s/.test(value);
  if ((!named && !functionKey && !singleCharacter) ||
      mods.some((mod) => !mod) || new Set(mods).size !== mods.length ||
      (singleCharacter && !mods.some((mod) => mod !== "Shift"))) {
    throw new Error(`Invalid shortcut “${key}”. Use a modifier with printable keys, for example Ctrl+K.`);
  }
  return [...modifiers.filter((mod) => mods.includes(mod)), value].join("+");
}

function fromCodeMirror(key: string): string {
  const parts = key.split(/-(?!$)/);
  const value = parts.pop()!;
  const mods = parts.map((part) => part === "Mod" ? "Ctrl" : part);
  if (/^[A-Z]$/.test(value) && !mods.includes("Shift")) mods.push("Shift");
  return normalize([...mods, value].join("+"));
}

function toCodeMirror(key: string): string {
  const parts = key.split(/\+(?!$)/);
  const value = parts.pop()!;
  return [...parts, /^[A-Z]$/.test(value) ? value.toLowerCase() : value].join("-");
}

function createActions(app: AppActions): Action[] {
  const actions = new Map<string, Action>();
  const names = new Map<Command, string>();
  for (const [name, value] of Object.entries({ ...commands, ...search })) {
    if (typeof value === "function") names.set(value as Command, name);
  }
  function add(id: string, binding: Binding) {
    let action = actions.get(id);
    if (!action) {
      const label = id.replace(/([a-z])([A-Z])/g, "$1 $2");
      action = { id, label: actionLabels[id] ?? label[0].toUpperCase() + label.slice(1), bindings: [] };
      actions.set(id, action);
    }
    action.bindings.push(binding);
  }

  const appKeys = {
    splitRight: "Ctrl+\\", splitDown: "Ctrl+Shift+\\", focusOtherEditor: "F6", closeSplit: "Shift+F6",
    newFile: "Ctrl+N", openFile: "Ctrl+O", saveFile: "Ctrl+S", saveAs: "Ctrl+Shift+S",
    closeTab: "Ctrl+W", nextTab: "Ctrl+Tab", previousTab: "Ctrl+Shift+Tab",
  } as const;
  for (const id of Object.keys(appKeys) as (keyof typeof appKeys)[]) {
    add(id, { key: appKeys[id], run: app[id], scope: "application" });
  }
  for (const id of ["goBack", "goForward"] as const) {
    for (const key of navigationKeys[id]) {
      add(id, { key, run: app[id], scope: "application" });
    }
  }
  add("goToFile", { key: "DoubleShift", run: app.goToFile, scope: "application" });
  const editorActions = [
    "navigateSymbol", "findUsages", "markdownBold", "markdownItalic", "markdownStrikethrough",
  ] as const;
  for (const id of editorActions) {
    add(id, { key: editorKeys[id]!, run: app[id], scope: "editor" });
  }
  add("tabLeft", { key: "ArrowLeft", run: app.tabLeft, scope: "tabs" });
  add("tabRight", { key: "ArrowRight", run: app.tabRight, scope: "tabs" });
  for (const key of ["Ctrl+V", "Ctrl+Shift+V", "Shift+Insert"]) {
    add("pasteInTerminal", { key, run: app.pasteInTerminal, scope: "terminal" });
  }
  // Give the completion commands first chance at shared keys while the popup is open.
  for (const { id, key, run } of completionActions) add(id, { key, run, scope: "editor" });
  add("insertIndentation", { key: "Tab", run: app.insertIndentation, scope: "editor", preventDefault: true });
  add("reindentDocument", { key: "Ctrl+Alt+L", run: app.reindentDocument, scope: "editor", preventDefault: true });
  add("indentLess", { key: "Shift+Tab", run: commands.indentLess, scope: "editor", preventDefault: true });
  add("findInputNext", { key: "Enter", run: search.findNext, scope: "find-input", preventDefault: true });
  add("findInputPrevious", { key: "Shift+Enter", run: search.findPrevious, scope: "find-input", preventDefault: true });
  add("replaceInputNext", { key: "Enter", run: search.replaceNext, scope: "replace-input", preventDefault: true });

  for (const entry of [...search.searchKeymap, ...commands.historyKeymap, ...commands.defaultKeymap]) {
    const key = entry.win ?? entry.key;
    if (!key) continue;
    const scope = entry.scope ?? "editor";
    for (const [run, original] of [[entry.run, key], [entry.shift, `Shift-${key}`]] as const) {
      if (!run || run === commands.selectParentSyntax) {
        continue;
      }
      const id = names.get(run);
      if (!id) throw new Error("An editor shortcut is missing a command name.");
      const preferredKey = editorKeys[id];
      if (preferredKey && actions.get(id)?.bindings.some((binding) => binding.scope === scope)) continue;
      const binding = {
        key: preferredKey ?? (id === "selectNextOccurrence" ? "Alt+J" : fromCodeMirror(original)),
        run, scope, preventDefault: id === "copyLineDown" || entry.preventDefault, stopPropagation: entry.stopPropagation,
      };
      add(id, binding);
      if (id === "undo" || id === "redo") add(id, { ...binding, scope: "csv", preventDefault: true });
      if (id === "openSearchPanel") add(id, { ...binding, scope: "csv csv-search", run: app.findInCsv });
    }
  }
  return [...actions.values()];
}

function bindingsFor(action: Action, overrides: Overrides): Binding[] {
  const replacement = overrides[action.id];
  // Alt+Left/Right now navigate history. Keep the syntax commands available for remapping.
  if (!replacement && (action.id === "cursorSyntaxLeft" || action.id === "cursorSyntaxRight")) return [];
  if (!replacement) return action.bindings;
  const byScope = new Map(action.bindings.map((binding) => [binding.scope, binding]));
  return [...byScope.values()].flatMap((base) => replacement.map((key) => ({ ...base, key })));
}

function scopesOverlap(first: string, second: string): boolean {
  if (first === "terminal" || second === "terminal") return first === second;
  const scopes = (value: string) => value.split(" ").flatMap((scope) =>
    scope === "search-panel" ? ["search-panel", "find-input", "replace-input"] : [scope],
  );
  return first === "application" || second === "application" || scopes(first).some((scope) => scopes(second).includes(scope));
}

function validate(actions: Action[], overrides: Overrides): void {
  const byKey = new Map<string, { action: Action; binding: Binding }[]>();
  for (const action of actions) {
    for (const binding of bindingsFor(action, overrides)) {
      if (binding.key === "DoubleShift" && action.id !== "goToFile") {
        throw new Error("DoubleShift is available for Go to file.");
      }
      if (isMouseKey(binding.key) && !(action.id in navigationKeys)) {
        throw new Error("Mouse4 and Mouse5 are available for Go back and Go forward.");
      }
      const prior = byKey.get(binding.key) ?? [];
      const conflict = prior.find((item) => item.action !== action && scopesOverlap(item.binding.scope, binding.scope) &&
        // Existing overlapping bindings intentionally fall through (e.g. Escape in Find).
        !(bindingsFor(item.action, {}).some((base) => base.key === binding.key && base.scope === item.binding.scope) &&
          bindingsFor(action, {}).some((base) => base.key === binding.key && base.scope === binding.scope)));
      if (conflict) throw new Error(`${binding.key} is shared by ${conflict.action.label} and ${action.label}.`);
      prior.push({ action, binding });
      byKey.set(binding.key, prior);
    }
  }
}

export function createShortcuts(app: AppActions, changed: () => void, notify: (message: string, error: boolean) => void) {
  const actions = createActions(app);
  const dialog = document.querySelector<HTMLDialogElement>("#shortcuts-dialog")!;
  const form = document.querySelector<HTMLFormElement>("#shortcuts-form")!;
  const rows = document.querySelector("#shortcut-rows")!;
  const error = document.querySelector("#shortcuts-error")!;
  const fields = new Map<Action, HTMLInputElement>();
  let overrides: Overrides = {};

  function keys(action: Action, bindings = overrides): string[] {
    return [...new Set(bindingsFor(action, bindings).map(({ key }) => key))];
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    if (form.inert) return;
    error.textContent = "";
    form.inert = true;
    try {
      const bindings = { ...overrides };
      for (const [action, field] of fields) {
        const values = [...new Set(field.value.trim().split(/\s+/).filter(Boolean).map(normalize))];
        const defaults = keys(action, {});
        if (values.join(" ") === defaults.join(" ")) delete bindings[action.id];
        else bindings[action.id] = values;
      }
      validate(actions, bindings);
      await invoke("save_workspace", { kind: "shortcuts", data: { version: 1, bindings } });
      overrides = bindings;
      changed();
      dialog.close();
    } catch (reason) {
      error.textContent = String(reason);
    } finally {
      form.inert = false;
    }
  };
  dialog.addEventListener("cancel", (event) => { if (form.inert) event.preventDefault(); });
  document.querySelector("#cancel-shortcuts")!.addEventListener("click", () => { if (!form.inert) dialog.close(); });
  document.querySelector("#reset-shortcuts")!.addEventListener("click", () => {
    for (const [action, field] of fields) field.value = keys(action, {}).join(" ");
    error.textContent = "";
  });

  return {
    load(data: unknown) {
      if (!data || typeof data !== "object" || !("version" in data) || data.version !== 1 ||
          !("bindings" in data) || !data.bindings || typeof data.bindings !== "object") return;
      try {
        const bindings: Overrides = Object.fromEntries(Object.entries(data.bindings).map(([id, value]) => {
          if (!Array.isArray(value) || !value.every((key): key is string => typeof key === "string")) {
            throw new Error(`Invalid bindings for ${id}.`);
          }
          return [id, [...new Set(value.map(normalize))]];
        }));
        const custom = actions.filter((action) => bindings[action.id])
          .flatMap((action) => bindingsFor(action, bindings));
        // A new default can overlap a shortcut the user could already save.
        // Keep their shortcut and leave the default unassigned until they reset or remap it.
        for (const action of actions) {
          if (action.id in navigationKeys && !bindings[action.id]) {
            const available = action.bindings
              .filter(({ key }) => !custom.some((entry) => entry.key === key && entry.scope !== "terminal"))
              .map(({ key }) => key);
            if (available.length !== action.bindings.length) bindings[action.id] = available;
          }
          if (bindings[action.id] || (!editorKeys[action.id] &&
              !completionActions.some(({ id }) => id === action.id))) continue;
          if (action.bindings.some((binding) => custom.some((entry) =>
            entry.key === binding.key && scopesOverlap(entry.scope, binding.scope),
          ))) bindings[action.id] = [];
        }
        validate(actions, bindings);
        overrides = bindings;
      } catch (reason) {
        notify(`Using default shortcuts: ${reason}`, true);
      }
    },
    keymap(): KeyBinding[] {
      const bindings = actions.flatMap((action) => bindingsFor(action, overrides))
        .filter(({ key }) => !isMouseKey(key) && key !== "DoubleShift")
        .map((binding) => ({ ...binding, key: toCodeMirror(binding.key) }));
      // Keep native text editing from silently restoring a removed editor binding.
      for (const action of actions) {
        if (!overrides[action.id]) continue;
        for (const binding of action.bindings) {
          const scope = binding.scope === "csv" ? "csv" : "editor";
          if (!binding.scope.split(" ").includes(scope)) continue;
          const key = toCodeMirror(binding.key);
          if (!bindings.some((entry) => entry.key === key && entry.scope.split(" ").includes(scope))) {
            bindings.push({ ...binding, key, scope, run: () => false, preventDefault: true });
          }
        }
      }
      return bindings;
    },
    doubleShiftEnabled() {
      return keys(actions.find(({ id }) => id === "goToFile")!).includes("DoubleShift");
    },
    mouseCommand(button: number): Command | undefined {
      const key = `Mouse${button + 1}`;
      if (!isMouseKey(key)) return;
      const action = actions.find((entry) => entry.id in navigationKeys && keys(entry).includes(key));
      return action?.bindings[0].run;
    },
    runPhysicalEditorShortcut(event: KeyboardEvent, view: Parameters<Command>[0]): boolean {
      if (!event.ctrlKey || !event.altKey || !/^Key[A-Z]$/.test(event.code) ||
          (/^[a-z]$/i.test(event.key) && !event.getModifierState("AltGraph"))) return false;
      const key = `Ctrl+Alt+${event.shiftKey ? "Shift+" : ""}${event.metaKey ? "Meta+" : ""}${event.code.slice(3)}`;
      const binding = actions.flatMap((action) => bindingsFor(action, overrides))
        .find((entry) => entry.key === key && entry.scope.split(" ").includes("editor"));
      return binding ? binding.run(view) || binding.preventDefault === true : false;
    },
    label(id: string): string {
      const action = actions.find((entry) => entry.id === id);
      return action ? keys(action).join(" / ") : "";
    },
    open() {
      error.textContent = "";
      fields.clear();
      rows.replaceChildren(...actions.map((action) => {
        const row = document.createElement("label");
        row.className = "shortcut-row";
        const input = document.createElement("input");
        input.value = keys(action).join(" ");
        input.spellcheck = false;
        input.autocomplete = "off";
        row.append(action.label, input);
        fields.set(action, input);
        return row;
      }));
      dialog.showModal();
    },
  };
}
