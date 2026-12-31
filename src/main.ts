import { Compartment, countColumn, EditorSelection, EditorState, findColumn, type Extension } from "@codemirror/state";
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, runScopeHandlers, type Command, type MouseSelectionStyle } from "@codemirror/view";
import { history, indentMore, isolateHistory, redo, redoDepth, selectAll, undo, undoDepth } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { autocompletion, closeCompletion, completeAnyWord, type CompletionContext } from "@codemirror/autocomplete";
import { bracketMatching, foldGutter, forceParsing, HighlightStyle, indentRange, indentUnit, language, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { detectLanguage, getLanguage, isLanguage, languageChoices, type LanguageId } from "./features/langs/languages";
import { alignMarkdownTables } from "./features/langs/markdown/align-tables";
import { attachCsvTable } from "./features/langs/csv/csv-table";
import { attachThemeEditor } from "./features/customization/theme";
import { createShortcuts, listenForDoubleShift } from "./features/customization/shortcuts";
import { attachTerminal } from "./features/terminal";
import { attachContextMenu } from "./shared/context-menu";
import { fileIcon } from "./shared/file-icon";
import { attachMinimap } from "./features/minimap";
import { attachSearchMarkers } from "./features/search-markers";
import { wrapSelection, wrapTypedDelimiters, type MarkdownMarker } from "./features/selection-wrapping";
import { createNavigation } from "./features/workspace/navigation";
import type { SplitDirection } from "./features/workspace/workspace";
import type { Group, Layout } from "./features/workspace/editor-layout";
import { attachTabDrag, buildLayout } from "./features/workspace/editor-groups";
import { createJumpDialog } from "./features/workspace/jump-dialog";
import { createFileSearch } from "./features/workspace/file-search";
import { attachSymbolNavigation } from "./features/workspace/symbol-navigation";
import { attachDocumentPreview } from "./features/workspace/document-preview";
import { attachFolderExplorer } from "./features/workspace/folder-explorer";
import { attachGit } from "./features/git/git";
import { attachLineMarkers } from "./features/git/line-markers";
import { Workspace, displayPath, pathKey, editorFontSizeLimits, hasChanges, isIndentation, languageOf, type Choice, type LaunchPath, type SettingsChange, type Tab } from "./features/workspace/workspace";
import "@fontsource/manrope/latin-400.css";
import "@fontsource/manrope/latin-600.css";
import "@fontsource/dm-mono/latin-400.css";
import "./style.css";

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const editorHost = byId("editor");
const editorMenu = attachContextMenu(byId("editor-menu"));
const tabs = byId("tabs");
const tabMenu = attachContextMenu(byId("tab-menu"));
tabs.addEventListener("scroll", () => tabMenu.close(true));
const tabsBar = tabs.closest<HTMLElement>(".tabs-bar")!;
document.addEventListener("mousedown", event => {
  if (event.button === 1 && event.target instanceof Element && event.target.closest(".tab-item")) {
    event.preventDefault();
  }
});
document.addEventListener("auxclick", event => {
  if (event.button !== 1 || !(event.target instanceof Element)) return;
  const tab = event.target.closest(".tab-item");
  if (!tab) return;
  event.preventDefault();
  tab.querySelector<HTMLButtonElement>(".tab-close")?.click();
});
const placeholder = byId("placeholder");
const statusMessage = byId("status-message");
const position = byId("position");
const editorFontSizeStatus = byId("editor-font-size-status");
const languageButton = byId<HTMLButtonElement>("language");
const languageDialog = byId<HTMLDialogElement>("language-dialog");
const languageForm = byId<HTMLFormElement>("language-form");
const languageSearch = byId<HTMLInputElement>("language-search");
const languageResults = byId<HTMLSelectElement>("language-results");
const indentationSelect = byId<HTMLSelectElement>("indentation");
const documentPanes = byId("document-panes");
const saveButton = byId<HTMLButtonElement>("save");
const saveAsButton = byId<HTMLButtonElement>("save-as");
const findButton = byId<HTMLButtonElement>("find");
const retryButton = byId<HTMLButtonElement>("retry");
const draftFolderInput = byId<HTMLInputElement>("draft-folder");
const editorFontFamilySelect = byId<HTMLSelectElement>("editor-font-family");
const editorFontCustomInput = byId<HTMLInputElement>("editor-font-custom");
const editorFontSizeInput = byId<HTMLInputElement>("editor-font-size");
const question = byId<HTMLDialogElement>("question-dialog");
const appWindow = getCurrentWindow();
const themeEditor = attachThemeEditor();

const languageMode = new Compartment();
const indentationMode = new Compartment();
const shortcutMode = new Compartment();
const wrappingMode = new Compartment();
const completionMode = new Compartment();
const completionExtensions = [
  autocompletion({ defaultKeymap: false }),
  EditorState.languageData.of(() => [{
    // Keep language suggestions available without scanning large documents for words.
    autocomplete: (context: CompletionContext) =>
      context.state.doc.length <= 1_000_000 ? completeAnyWord(context) : null,
  }]),
  EditorView.updateListener.of(({ view, state, transactions }) => {
    if (!transactions.some((transaction) => transaction.docChanged && transaction.isUserEvent("delete"))) return;
    const cursor = state.selection.main.head;
    const word = state.wordAt(cursor);
    if (word && word.from < cursor) return;

    // CodeMirror can keep results for an empty prefix. Close after the current view update.
    queueMicrotask(() => {
      if (view.state === state) closeCompletion(view);
    });
  }),
];
const noCompletion: Extension = [];
const highlight = HighlightStyle.define([
  { tag: tags.operator, color: "var(--operator)" },
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "var(--keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--number)" },
  { tag: tags.variableName, color: "var(--variable)" },
  { tag: tags.standard(tags.variableName), color: "var(--builtin)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--property)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--function)" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.labelName], color: "var(--type)" },
  { tag: [tags.comment, tags.meta], color: "var(--comment)" },
  { tag: tags.heading, color: "var(--keyword)", fontWeight: "bold" },
  { tag: tags.link, color: "var(--accent-text)", textDecoration: "underline" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
]);

let renderedTab: Tab | null = null;
let busy = false;
let checkingUpdates = false;
let autoUpdateTimer: number | undefined;
let statusTimer: number | undefined;
let statusMessageId = 0;
const loadedLanguages = new Map<LanguageId, Promise<Extension>>();
const scrollPositions = new WeakMap<Tab, { top: number; left: number }>();
const tabElements = new Map<Tab, { item: HTMLElement; name: HTMLButtonElement; title: Text; close: HTMLButtonElement }>();

function command(run: () => void): Command {
  return () => { run(); return true; };
}

function toggleMarkdownSelection(marker: MarkdownMarker): Command {
  return (editor) => {
    if (!renderedTab || languageOf(renderedTab) !== "markdown") {
      return false;
    }
    return wrapSelection(editor, { marker });
  };
}

const shortcuts = createShortcuts({
  splitRight: command(() => splitEditor("right")),
  splitDown: command(() => splitEditor("down")),
  focusOtherEditor: command(focusOtherEditor),
  closeSplit: command(closeSplit),
  goToFile: command(() => fileSearch.open()),
  navigateSymbol: command(() => void symbols.navigate(false)),
  findUsages: command(() => void symbols.navigate(true)),
  goBack: command(() => void navigation.go("back")),
  goForward: command(() => void navigation.go("forward")),
  newFile: command(() => byId("new").click()),
  openFile: command(() => byId("open").click()),
  saveFile: command(() => saveActive()),
  saveAs: command(() => saveActive(true)),
  closeTab: command(closeActive),
  nextTab: command(() => cycleTabs(1)),
  previousTab: command(() => cycleTabs(-1)),
  tabRight: command(() => cycleTabs(1, true)),
  tabLeft: command(() => cycleTabs(-1, true)),
  insertIndentation,
  reindentDocument,
  markdownBold: toggleMarkdownSelection("**"),
  markdownItalic: toggleMarkdownSelection("*"),
  markdownStrikethrough: toggleMarkdownSelection("~~"),
  findInCsv: command(() => csvTable.focusSearch()),
  pasteInTerminal: command(() => void terminalPanel.paste()),
}, refreshShortcuts, notify);
let editorBindings = keymap.of(shortcuts.keymap());
const markerMode = new Compartment();
const workspace = new Workspace({
  makeState, changed: render, notify, ask,
  savedAs: (path) => fileSearch.invalidatePath(path),
});
const jumpDialog = createJumpDialog();
const fileSearch = createFileSearch(workspace, jumpDialog, openSearchResult);
const minimapElement = byId("minimap");
minimapElement.remove();
minimapElement.removeAttribute("id");
const editors = [createEditorPane()];
let mountedLayout: Layout | undefined;
let activeEditor = editors[0];
const bindTabDrag = attachTabDrag(workspace, (element) => {
  if (tabs.contains(element)) {
    return workspace.focusedGroup;
  }
  return editors.find((pane) => pane.slot.contains(element))?.group;
});
let view = activeEditor.view;
let symbols = activeEditor.symbols;
const navigation = createNavigation(() => view, workspace);
let indexedFolders = workspace.folders;

function createEditorPane() {
  const slot = document.createElement("section");
  slot.className = "editor-slot";
  const mapElement = minimapElement.cloneNode(true) as HTMLElement;
  const heading = document.createElement("div");
  heading.className = "editor-heading";
  heading.hidden = true;
  const strip = document.createElement("div");
  strip.className = "group-tabs";
  strip.setAttribute("role", "tablist");
  strip.addEventListener("scroll", () => tabMenu.close(true));
  const add = document.createElement("button");
  add.className = "icon-button";
  add.textContent = "+";
  add.title = "New tab in group";
  add.setAttribute("aria-label", add.title);
  const close = document.createElement("button");
  close.className = "icon-button close-group";
  close.textContent = "×";
  close.title = "Close editor group and all its tabs";
  close.setAttribute("aria-label", "Close editor group");
  heading.append(strip, add, close);
  const body = document.createElement("div");
  body.className = "editor-body";
  const source = document.createElement("div");
  source.className = "editor-source";
  body.append(source);
  slot.append(heading, body);
  const editor = new EditorView({ parent: source, extensions: [shortcutMode.of(editorBindings)] });
  mapElement.classList.add("editor-minimap");
  source.append(mapElement);
  const minimap = attachMinimap(editor, mapElement, highlight);
  const lineMarkers = attachLineMarkers(editor, highlight, minimap.refresh, async (change) => {
    await gitPanel.toggleLineStage(change);
  });
  const pane = {
    slot, heading, strip, source, view: editor, minimap, lineMarkers,
    group: undefined as Group | undefined,
    tab: null as Tab | null,
    language: undefined as LanguageId | undefined,
    symbols: attachSymbolNavigation(editor, workspace, jumpDialog, notify),
    searchMarkers: attachSearchMarkers(editor),
    preview: attachDocumentPreview(body, source, editor, {
      changed: render,
      notify,
      retry: (tab) => void workspace.run(() => workspace.reloadImage(tab, true)),
    }),
  };
  function activate() {
    if (pane !== activeEditor && pane.group) {
      workspace.focusGroup(pane.group);
    }
  }
  body.addEventListener("pointerdown", activate, true);
  body.addEventListener("focusin", activate);
  add.onclick = () => {
    activate();
    void workspace.run(() => workspace.newDraft());
  };
  close.onclick = () => {
    closeSplit(pane.group);
  };
  strip.onkeydown = (event) => {
    if (runScopeHandlers(editor, event, "tabs")) {
      event.preventDefault();
    }
  };
  editorMenu.bind(editor.contentDOM, editorMenuItems);
  editor.scrollDOM.addEventListener("scroll", () => editorMenu.close(true));
  editor.scrollDOM.addEventListener("wheel", zoomEditor, { passive: false });
  return pane;
}

type EditorPane = ReturnType<typeof createEditorPane>;
const csvTable = attachCsvTable({
  changed: render,
  edit(doc, change, rowAction) {
    if (view.state.doc !== doc || view.state.readOnly || doc.sliceString(change.from, change.to) === change.insert) return;
    view.dispatch({ changes: change, annotations: rowAction ? isolateHistory.of("full") : undefined });
  },
});
const terminal = byId("terminal");
const terminalPanel = attachTerminal(terminal, byId<HTMLButtonElement>("terminal-toggle"), () => {
  const backing = workspace.active?.entry.backing;
  return { file: backing?.kind === "file" ? backing.path : null, folder: workspace.folders[0] ?? null };
}, notify);
function editorMenuItems(): [string, () => void, boolean?][] {
  const tab = renderedTab;
  const backing = tab?.entry.backing;
  if (!tab || backing?.kind !== "file") return [];
  const { state } = view;
  const hasSelection = state.selection.ranges.some((range) => !range.empty);
  return [
    ["Undo", () => undo(view), state.readOnly || undoDepth(state) === 0],
    ["Redo", () => redo(view), state.readOnly || redoDepth(state) === 0],
    ["Cut", () => document.execCommand("cut"), state.readOnly || !hasSelection],
    ["Copy", () => document.execCommand("copy"), !hasSelection],
    ["Paste", () => void pasteIntoEditor(tab), state.readOnly],
    ["Select All", () => selectAll(view), state.doc.length === 0],
    ["Open in Folder", () => openInFolder(backing.path)],
    ["Open in Terminal", () => terminalPanel.openAt({ file: backing.path })],
    ["Show in File Explorer", () => showInExplorer(backing.path)],
  ];
}

async function pasteIntoEditor(tab: Tab) {
  const state = view.state;
  try {
    const text = await readText();
    if (!text || renderedTab !== tab || view.state.doc !== state.doc ||
        !view.state.selection.eq(state.selection) || view.state.readOnly) return;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    view.contentDOM.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  } catch (error) {
    notify(`Could not paste: ${String(error)}`, true);
  }
}

const folderExplorer = attachFolderExplorer(
  byId("folders"), byId("folders-divider"), byId("panel-bar"), byId<HTMLButtonElement>("folders-toggle"), byId("folder-tree"),
  {
    openFile: (path) => void workspace.run(() => workspace.openFiles([path])),
    keepFile: (path) => void workspace.run(async () => workspace.keepFile(path)),
    openInFolder,
    removeFolder: (path) => void workspace.run(() => workspace.removeFolder(path)),
    createItem: (root, parent, folder) => void workspace.run(async () => {
      const name = await chooseFolderItemName(folder);
      if (name === null) return;
      const created = await invoke<{ path: string; parent: string }>("create_folder_item", { root, parent, name, folder });
      fileSearch.invalidate(root);
      await folderExplorer.refresh(created.parent, parent);
      if (!folder) await workspace.openFiles([created.path]);
    }),
    renameItem: (root, entry) => void workspace.run(async () => {
      const name = await chooseFolderItemName(entry.folder, entry.name);
      if (name === null || name === entry.name) return;
      setBusy(true);
      try {
        const parent = await workspace.renameFolderItem(root, entry.path, entry.folder, name);
        fileSearch.invalidate(root);
        await folderExplorer.refresh(parent);
      } finally {
        if (entry.folder) scheduleFileRefresh(null);
        setBusy(false);
      }
    }),
    showInExplorer,
    openInTerminal: (path) => terminalPanel.openAt({ folder: path }),
    deleteItem: (root, entry) => void workspace.run(async () => {
      const choice = await ask(`Delete ${entry.name}?`,
        `${displayPath(entry.path)} will be moved to the Recycle Bin${entry.folder ? " along with its contents" : ""}.`,
        [{ label: "Cancel", value: "cancel" }, { label: "Delete", value: "delete" }]);
      if (choice !== "delete") return;
      setBusy(true);
      try {
        const parent = await workspace.trashFolderItem(root, entry.path, entry.folder);
        fileSearch.invalidate(root);
        await folderExplorer.refresh(parent);
      } finally {
        setBusy(false);
      }
    }),
  },
);

async function refreshLineMarkers() {
  await Promise.all(editors.map((pane) => pane.lineMarkers.refresh()));
}

const gitPanel = attachGit(workspace, () => folderExplorer.setVisible(false), notify, showStatus, refreshLineMarkers);

function openSearchResult(path: string, line?: number) {
  if (gitPanel.visible) gitPanel.close();
  void workspace.run(async () => {
    const previous = workspace.active;
    await workspace.openFiles([path]);
    const tab = workspace.active;
    if (!tab?.state || tab.entry.backing.kind !== "file" || pathKey(tab.entry.backing.path) !== pathKey(path)) return;
    if (line !== undefined) {
      if (csvTable.isOpen(tab)) byId("csv-toggle").click();
      if (activeEditor.source.hidden) {
        tab.documentView = "text";
        render();
      }
      const { doc } = view.state;
      const anchor = doc.line(Math.max(1, Math.min(line, doc.lines))).from;
      view.dispatch({
        selection: { anchor },
        effects: EditorView.scrollIntoView(anchor, { y: "center" }),
        userEvent: previous === tab ? "select.navigation" : undefined,
      });
    }
    if (!editorHost.hidden && !activeEditor.source.hidden) {
      view.focus();
    }
  });
}

function openInFolder(path: string) {
  void workspace.run(async () => {
    const target = await workspace.openContainingFolder(path);
    if (!(await folderExplorer.revealFile(target.folder, target.path))) {
      notify(`Could not locate ${displayPath(path)} in the folder panel.`, true);
    }
  });
}

function showInExplorer(path: string) {
  void workspace.run(() => invoke("show_in_file_explorer", { path }));
}

let watchingFiles = false;
let watchedFiles = "";
let refreshTimer: number | undefined;
let recheckAllFiles = false;
const pendingDiskPaths = new Set<string>();

function insertIndentation(editor: EditorView): boolean {
  const { state } = editor;
  if (state.selection.ranges.some((range) => !range.empty)) return indentMore(editor);
  editor.dispatch(state.replaceSelection(state.facet(indentUnit)), {
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function reindentDocument(editor: EditorView): boolean {
  if (!renderedTab || editor.state.readOnly) return false;
  const id = languageOf(renderedTab);
  const { state } = editor;
  const annotations = isolateHistory.of("full");
  if (id === "markdown") {
    const edits = alignMarkdownTables(state.doc.toString());
    if (!edits.length) return true;
    const byLine = new Map(edits.map((edit) => [edit.line, edit]));
    const changes = state.changes(edits.map((edit) => {
      const line = state.doc.line(edit.line);
      return { from: line.from, to: line.to, insert: edit.text };
    }));
    const mapPosition = (position: number) => {
      const line = state.doc.lineAt(position);
      const edit = byLine.get(line.number);
      return edit
        ? changes.mapPos(line.from, -1) + edit.mapColumn(position - line.from)
        : changes.mapPos(position);
    };
    const { ranges, mainIndex } = state.selection;
    const selection = EditorSelection.create(ranges.map((range) =>
      EditorSelection.range(mapPosition(range.anchor), mapPosition(range.head))), mainIndex);
    editor.dispatch({ changes, selection, annotations });
  } else if (id !== "text") {
    if (!state.facet(language) || !forceParsing(editor, state.doc.length, 250)) {
      notify("Syntax is still loading. Try reindenting again.", true);
      return true;
    }
    const changes = indentRange(editor.state, 0, state.doc.length);
    if (!changes.empty) {
      const { ranges, mainIndex } = editor.state.selection;
      const selection = EditorSelection.create(ranges.map((range) => EditorSelection.range(
        changes.mapPos(range.anchor, 1), changes.mapPos(range.head, 1),
      )), mainIndex);
      editor.dispatch({ changes, selection, annotations });
    }
  }
  return true;
}

function middleDragSelection(editor: EditorView, start: MouseEvent): MouseSelectionStyle | null {
  if (start.button !== 1) return null;

  let anchor = editor.posAtCoords({ x: start.clientX, y: start.clientY }, false);
  let previous = editor.state.selection;
  const startLine = editor.state.doc.lineAt(anchor);
  const startScrollLeft = editor.scrollDOM.scrollLeft;
  const characterWidth = editor.defaultCharacterWidth;
  const startEdge = anchor === startLine.to ? editor.coordsAtPos(anchor, -1) : null;
  const beyondLine = startEdge ? Math.max(0, Math.round((start.clientX - startEdge.right) / characterWidth)) : 0;
  const anchorColumn = countColumn(startLine.text, editor.state.tabSize, anchor - startLine.from) + beyondLine;
  let dragged = false;

  return {
    update(update) {
      if (!update.docChanged) return;
      anchor = update.changes.mapPos(anchor);
      previous = previous.map(update.changes);
      return true;
    },
    get(event) {
      const dx = event.clientX - start.clientX;
      if (!dragged && Math.hypot(dx, event.clientY - start.clientY) < 3) return previous;
      dragged = true;

      const { doc, tabSize } = editor.state;
      const anchorLine = doc.lineAt(anchor).number;
      const headLine = doc.lineAt(editor.posAtCoords({ x: event.clientX, y: event.clientY }, false)).number;
      // Use horizontal movement, not the hit-tested column: wrapped rows and
      // short lines may have a different logical column at the same screen x.
      const horizontal = dx + editor.scrollDOM.scrollLeft - startScrollLeft;
      const headColumn = Math.max(0, anchorColumn + Math.round(horizontal / characterWidth));
      const firstLine = Math.min(anchorLine, headLine);
      const lastLine = Math.max(anchorLine, headLine);
      const ranges = [];
      for (let number = firstLine; number <= lastLine; number++) {
        const line = doc.line(number);
        ranges.push(EditorSelection.range(
          line.from + findColumn(line.text, anchorColumn, tabSize),
          line.from + findColumn(line.text, headColumn, tabSize),
        ));
      }
      return EditorSelection.create(ranges, headLine - firstLine);
    },
  };
}

const blockFolding = foldGutter({
  markerDOM(open) {
    const marker = document.createElement("span");
    marker.className = open ? "fold-open" : "fold-closed";
    marker.title = open ? "Collapse block" : "Expand block";
    return marker;
  },
});

// Line numbers and fold markers live in separate columns. Hit-test the same
// row in the fold gutter so wrapped lines and sparse markers stay aligned.
editorHost.addEventListener("mouseover", (event) => {
  const number = event.target;
  if (!(number instanceof Element) || !number.matches(".cm-lineNumbers .cm-gutterElement")) return;
  const gutter = number.closest(".cm-editor")?.querySelector(".cm-foldGutter")?.getBoundingClientRect();
  if (!gutter) return;
  const target = document.elementFromPoint(gutter.left + gutter.width / 2, event.clientY);
  const row = target?.closest(".cm-foldGutter .cm-gutterElement");
  if (!row) return;
  row.classList.add("fold-hover");
  number.addEventListener("mouseleave", () => row.classList.remove("fold-hover"), { once: true });
});

function makeState(text: string): EditorState {
  return EditorState.create({
    doc: text,
    extensions: [
      lineNumbers(), blockFolding, markerMode.of([]), highlightActiveLineGutter(), highlightActiveLine(), bracketMatching(), drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      EditorView.mouseSelectionStyle.of(middleDragSelection),
      EditorView.editorAttributes.compute(["selection"], (state) => ({
        class: state.selection.ranges.some((range) => !range.empty) ? "has-selection" : "",
      })),
      history(), symbols.extension,
      shortcutMode.of(editorBindings),
      wrapTypedDelimiters,
      wrappingMode.of(workspace.config.lineWrapping ? EditorView.lineWrapping : []),
      completionMode.of(workspace.config.autocomplete ? completionExtensions : noCompletion),
      syntaxHighlighting(highlight),
      indentationMode.of(indentUnit.of("  ")),
      languageMode.of([]),
      EditorView.contentAttributes.of({
        "aria-label": "Document text",
        "aria-description": "Press Escape then Tab to move focus out of the editor.",
        spellcheck: "false",
      }),
      EditorView.updateListener.of((update) => {
        const pane = editors.find((candidate) => candidate.view === update.view);
        const tab = pane?.tab;
        if (!pane || !tab || tab.state !== update.startState) {
          return;
        }
        navigation.update(tab, update);
        pane.searchMarkers.update(update);
        tab.state = update.state;
        if (update.docChanged || update.geometryChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
          pane.minimap.refresh();
        }
        if (update.geometryChanged) {
          pane.preview.refresh();
        }
        if (update.docChanged) {
          pane.symbols.reset();
          workspace.edit(tab);
          updateTab(tab);
          pane.preview.queue();
          if (pane === activeEditor) {
            csvTable.sync(update.state.doc);
          }
        }
        if (pane === activeEditor && (update.docChanged || update.selectionSet)) {
          updatePosition();
        }
      }),
    ],
  });
}

function notify(text: string, error = false) {
  statusTimer = window.setTimeout(showStatus(text, error), error ? 8000 : 4000);
}

function showStatus(text: string, error = false) {
  window.clearTimeout(statusTimer);
  statusTimer = undefined;
  const id = ++statusMessageId;
  statusMessage.textContent = text;
  statusMessage.title = text;
  statusMessage.classList.toggle("is-error", error);
  return () => {
    if (id !== statusMessageId) return;
    statusMessageId++;
    statusMessage.textContent = "";
    statusMessage.title = "";
    statusMessage.classList.remove("is-error");
    statusTimer = undefined;
  };
}

function ask(title: string, detail: string, choices: Choice[]): Promise<string> {
  byId("question-title").textContent = title;
  byId("question-text").textContent = detail;
  question.returnValue = "cancel";
  byId("question-buttons").replaceChildren(...choices.map((choice, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = choice.label;
    button.className = choice.primary ? "primary" : "";
    button.autofocus = index === 0;
    button.onclick = () => question.close(choice.value);
    return button;
  }));
  question.showModal();
  return new Promise((resolve) => {
    question.addEventListener("close", () => resolve(question.returnValue), { once: true });
  });
}

function chooseFolderItemName(folder: boolean, existingName?: string): Promise<string | null> {
  const dialog = byId<HTMLDialogElement>("folder-name-dialog");
  const field = byId<HTMLInputElement>("folder-item-name");
  const action = existingName === undefined ? "New" : "Rename";
  byId("folder-name-title").textContent = `${action} ${folder ? "Folder" : "File"}`;
  byId("folder-name-submit").textContent = existingName === undefined ? "Create" : "Rename";
  field.value = existingName ?? "";
  dialog.returnValue = "cancel";
  dialog.showModal();
  if (existingName !== undefined) {
    const extension = folder ? -1 : existingName.lastIndexOf(".");
    field.setSelectionRange(0, extension > 0 ? extension : existingName.length);
  }
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "create" ? field.value : null), { once: true });
  });
}

function updateTab(tab: Tab) {
  const element = tabElements.get(tab);
  if (!element) return;
  const { entry } = tab;
  const active = tabs.hidden ? workspace.groupFor(tab)?.selected === tab.entry.id : workspace.active === tab;
  const changed = hasChanges(tab);
  element.item.classList.toggle("is-active", active);
  element.item.classList.toggle("is-dirty", changed);
  element.item.classList.toggle("is-temporary", tab.temporary);
  if (element.title.data !== entry.label) {
    element.title.data = entry.label;
    element.name.replaceChildren(fileIcon(entry.label), element.title);
  }
  const path = entry.backing.kind === "file" ? entry.backing.path : entry.label;
  element.name.setAttribute("aria-haspopup", "menu");
  const diskStatus = tab.diskError ? "file unavailable on disk" : tab.conflict ? "changed on disk" : "";
  element.name.title = tab.diskError ? `${path}\n${tab.diskError}` : diskStatus ? `${path}\n${diskStatus}` : path;
  if (tab.temporary) element.name.title += "\nTemporary tab · Double-click to keep";
  element.name.setAttribute("aria-label", `${entry.label}${tab.temporary ? ", temporary" : ""}${changed ? ", unsaved" : ""}${diskStatus ? `, ${diskStatus}` : ""}`);
  element.name.setAttribute("aria-selected", String(active));
  element.name.tabIndex = active ? 0 : -1;
  element.close.setAttribute("aria-label", `Close ${entry.label}`);
}

function renderTabs(grouped: boolean) {
  tabs.hidden = grouped;
  tabsBar.classList.toggle("grouped", grouped);
  for (const [tab, element] of tabElements) {
    if (workspace.tabs.includes(tab)) continue;
    tabMenu.close(false);
    element.item.remove();
    tabElements.delete(tab);
  }
  for (const tab of workspace.tabs) {
    if (!tabElements.has(tab)) {
      const item = document.createElement("div");
      item.className = "tab-item";
      item.setAttribute("role", "presentation");
      const name = document.createElement("button");
      name.type = "button";
      name.className = "tab-name";
      name.id = `tab-${tab.entry.id}`;
      name.setAttribute("role", "tab");
      name.setAttribute("aria-controls", "document-panes");
      bindTabDrag(name, tab);
      function keepOpen() {
        if (tab.temporary) {
          workspace.keepTab(tab);
          updateTab(tab);
        }
      }
      name.onclick = (event) => {
        if (event.detail === 2) {
          keepOpen();
          return;
        }
        void workspace.run(() => workspace.select(tab));
      };
      name.ondblclick = keepOpen;
      tabMenu.bind(item, () => {
        const backing = tab.entry.backing;
        const actions: [string, () => void, boolean?][] = [];
        if (!tab.entry.raster) {
          actions.push(
            ["Split Right", () => splitEditor("right", tab)],
            ["Split Down", () => splitEditor("down", tab)],
          );
        }
        if (backing.kind !== "file") {
          return actions;
        }
        return [
          ...actions,
          ["Open in Folder", () => openInFolder(backing.path)],
          ["Open in Terminal", () => terminalPanel.openAt({ file: backing.path })],
          ["Show in File Explorer", () => showInExplorer(backing.path)],
        ];
      }, name);
      const title = document.createTextNode("");
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-close";
      close.title = "Close File";
      close.onclick = () => void workspace.run(() => workspace.closeTab(tab));
      item.append(name, close);
      tabElements.set(tab, { item, name, title, close });
    }
    updateTab(tab);
  }
  const tabsById = new Map(workspace.tabs.map((tab) => [tab.entry.id, tab]));
  const strips = grouped
    ? editors.filter((pane) => pane.group).map((pane) => ({ strip: pane.strip, ids: pane.group!.ids }))
    : [{ strip: tabs, ids: [...tabsById.keys()] }];
  for (const { strip, ids } of strips) {
    for (const [index, id] of ids.entries()) {
      const tab = tabsById.get(id);
      const item = tab && tabElements.get(tab)?.item;
      const before = strip.children.item(index);
      if (item && before !== item) {
        strip.insertBefore(item, before);
      }
    }
  }
  if (workspace.active) {
    documentPanes.setAttribute("aria-labelledby", `tab-${workspace.active.entry.id}`);
    tabElements.get(workspace.active)?.item.scrollIntoView({ block: "nearest", inline: "nearest" });
  } else {
    documentPanes.removeAttribute("aria-labelledby");
  }
}

function updatePosition() {
  if (!renderedTab || activeEditor.source.hidden || csvTable.isOpen(renderedTab)) {
    position.textContent = "";
    return;
  }
  const cursor = view.state.selection.main.head;
  const line = view.state.doc.lineAt(cursor);
  position.textContent = `Ln ${line.number}, Col ${cursor - line.from + 1}`;
}

function updateEditorFont() {
  const { editorFontFamily } = workspace.config;
  const family = editorFontFamily ? `"${CSS.escape(editorFontFamily)}", var(--code-font)` : "var(--code-font)";
  const size = `${workspace.editorFontSize}px`;
  editorFontSizeStatus.textContent = `${workspace.editorFontSize} px`;
  if (editorHost.style.getPropertyValue("--editor-font-size") === size
    && editorHost.style.getPropertyValue("--editor-font-family") === family) return;
  editorHost.style.setProperty("--editor-font-size", size);
  editorHost.style.setProperty("--editor-font-family", family);
  for (const pane of editors) {
    pane.view.requestMeasure();
  }
}

function zoomEditor(event: WheelEvent) {
  if (!event.ctrlKey || event.altKey || event.metaKey || !event.deltaY || !renderedTab) return;
  event.preventDefault();
  workspace.zoomEditor(event.deltaY < 0 ? 1 : -1);
  updateEditorFont();
}

function updateLanguage(pane: EditorPane, tab: Tab) {
  const id = languageOf(tab);
  const { name, load } = getLanguage(id);
  if (pane === activeEditor) {
    languageButton.textContent = tab.entry.language ? name : `Auto (${name})`;
    languageButton.setAttribute("aria-label", `Document language: ${languageButton.textContent}`);
  }
  if (pane.language === id) {
    return;
  }
  pane.language = id;
  pane.view.dispatch({ effects: languageMode.reconfigure([]) });
  if (id === "text") return;
  let extension = loadedLanguages.get(id);
  if (!extension) {
    extension = Promise.resolve(load());
    loadedLanguages.set(id, extension);
  }
  void extension.then((mode) => {
    if (pane.language === id && pane.tab === tab) {
      pane.view.dispatch({ effects: languageMode.reconfigure(mode) });
    }
  }).catch((error: unknown) => {
    loadedLanguages.delete(id);
    if (pane.language === id && pane.tab === tab) {
      notify(String(error), true);
    }
  });
}

function configureEditor(pane: EditorPane, tab: Tab) {
  const { view } = pane;
  updateLanguage(pane, tab);
  const indentation = workspace.indentationFor(languageOf(tab));
  if (pane === activeEditor) {
    indentationSelect.value = indentation;
  }
  const unit = indentation === "tab" ? "\t" : " ".repeat(Number(indentation));
  if (view.state.facet(indentUnit) !== unit) {
    view.dispatch({ effects: indentationMode.reconfigure(indentUnit.of(unit)) });
  }
  if (shortcutMode.get(view.state) !== editorBindings) {
    view.dispatch({ effects: shortcutMode.reconfigure(editorBindings) });
  }
  if (view.lineWrapping !== workspace.config.lineWrapping) {
    view.dispatch({ effects: wrappingMode.reconfigure(workspace.config.lineWrapping ? EditorView.lineWrapping : []) });
  }
  const completion = workspace.config.autocomplete ? completionExtensions : noCompletion;
  if (completionMode.get(view.state) !== completion) {
    view.dispatch({ effects: completionMode.reconfigure(completion) });
  }
}

function releaseEditor(pane: EditorPane) {
  const { tab, view } = pane;
  if (!tab) {
    return;
  }
  if (!pane.source.hidden) {
    scrollPositions.set(tab, { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft });
  }
  if (tab.state === view.state) {
    pane.symbols.clearLink();
    closeCompletion(view);
  }
  pane.symbols.reset();
  pane.lineMarkers.open(undefined, true);
  pane.tab = null;
  pane.language = undefined;
}

function displayEditor(pane: EditorPane, tab: Tab | null, visible: boolean) {
  const { view, slot, heading } = pane;
  slot.hidden = !pane.group;
  slot.classList.toggle("is-active", pane === activeEditor);
  heading.hidden = workspace.groups.length === 1;
  const wasHidden = pane.source.hidden;
  if (tab?.state && pane.tab === tab && !wasHidden && tab.documentView === "preview") {
    scrollPositions.set(tab, { top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft });
  }
  pane.preview.render(tab);
  pane.minimap.setVisible(!pane.source.hidden && visible && workspace.config.showMinimap);
  if (tab) {
    slot.setAttribute("aria-labelledby", `tab-${tab.entry.id}`);
  }
  if (!tab?.state) {
    if (markerMode.get(view.state)) {
      view.setState(EditorState.create({ extensions: shortcutMode.of(editorBindings) }));
    }
    return;
  }
  const backing = tab.entry.backing;
  const reset = pane.tab !== tab;
  if (reset) {
    pane.tab = tab;
    // A tab can move between views. Git callbacks belong to the destination view.
    tab.state = tab.state.update({ effects: markerMode.reconfigure(pane.lineMarkers.extension) }).state;
    view.setState(tab.state);
  }
  if (!pane.source.hidden && (reset || wasHidden)) {
    const scroll = scrollPositions.get(tab);
    view.scrollDOM.scrollTo(scroll?.left ?? 0, scroll?.top ?? 0);
    pane.searchMarkers.refresh();
    view.requestMeasure();
  }
  pane.lineMarkers.open(backing.kind === "file" ? backing.path : undefined, reset);
  configureEditor(pane, tab);
}

function renderEditors(visible: boolean) {
  const groups = workspace.groups;
  const focused = workspace.focusedGroup;
  if (mountedLayout !== workspace.layout) {
    // Reuse views after a group closes; each view owns document-level listeners.
    const unused = editors.filter((pane) => !pane.group || !groups.includes(pane.group));
    for (const pane of unused) {
      pane.group = undefined;
    }
    for (const group of groups) {
      if (!editors.some((pane) => pane.group === group)) {
        let pane = unused.pop();
        if (!pane) {
          pane = createEditorPane();
          editors.push(pane);
        }
        pane.group = group;
      }
    }
    const tree = buildLayout(workspace.layout, (group) => {
      return editors.find((pane) => pane.group === group)!.slot;
    }, () => workspace.saveLayout());
    editorHost.replaceChildren(tree);
    mountedLayout = workspace.layout;
  }
  activeEditor = editors.find((pane) => pane.group === focused)!;
  view = activeEditor.view;
  symbols = activeEditor.symbols;
  const assignments = editors.map((pane) => {
    const selected = pane.group ? workspace.selectedTab(pane.group) : null;
    return { pane, target: selected };
  });
  // Detach old assignments before moving any state to a different view.
  for (const { pane, target } of assignments) {
    if (pane.tab !== target || target?.state !== pane.view.state) {
      releaseEditor(pane);
    }
  }
  for (const { pane, target } of assignments) {
    displayEditor(pane, target, visible);
  }
  renderTabs(groups.length > 1 && visible);
}

function render() {
  navigation.switchTab();
  for (const pane of editors) {
    pane.symbols.invalidate();
  }
  if (indexedFolders !== workspace.folders) {
    indexedFolders = workspace.folders;
    fileSearch.invalidate();
  }
  gitPanel.changed();
  updateEditorFont();
  const active = workspace.active;
  const backing = active?.entry.backing;
  folderExplorer.render(workspace.folders, backing?.kind === "file" ? backing.path : undefined);
  const next = active?.state ? active : null;
  const switched = renderedTab !== next || activeEditor.group !== workspace.focusedGroup;
  const showTable = csvTable.isOpen(next);
  if (switched) {
    editorMenu.close(false);
    if (renderedTab?.state === view.state) {
      closeCompletion(view);
    }
    renderedTab = next;
  }
  editorHost.hidden = showTable;
  renderEditors(!showTable);
  const showSource = !activeEditor.source.hidden;
  const focusingPreviewControls = activeEditor.slot.querySelector(".document-views:focus-within");
  if (switched && !showTable && !focusingPreviewControls && !document.querySelector("dialog[open]")) {
    activeEditor.preview.focusContent();
  }
  placeholder.hidden = Boolean(next || active?.image);
  byId("placeholder-message").textContent = active?.error ?? (active ? "Opening document…" : "No open documents. Use File → New to start.");
  retryButton.hidden = !active?.error;
  saveButton.disabled = saveAsButton.disabled = languageButton.disabled = !next;
  findButton.disabled = !next || !showSource;
  if (!next) {
    languageButton.textContent = "Language";
    languageButton.removeAttribute("aria-label");
  }
  indentationSelect.disabled = !next || !showSource || showTable;
  csvTable.render(active, next?.state?.doc);
  updatePosition();
  if (watchingFiles && watchedFiles !== JSON.stringify(workspace.filePaths())) scheduleFileRefresh(null);
}

function scheduleFileRefresh(paths: string[] | null) {
  gitPanel.schedule();
  if (paths) {
    for (const path of workspace.filePaths(paths)) pendingDiskPaths.add(path);
    if (!pendingDiskPaths.size) return;
  } else {
    recheckAllFiles = true;
  }
  if (refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(() => {
    void workspace.run(async () => {
      refreshTimer = undefined;
      const refreshAll = recheckAllFiles;
      const changed = refreshAll ? null : new Set(pendingDiskPaths);
      recheckAllFiles = false;
      pendingDiskPaths.clear();
      if (refreshAll) {
        const files = workspace.filePaths();
        watchedFiles = JSON.stringify(files);
        try {
          await invoke("watch_files", { paths: files });
        } catch (error) {
          notify(`Could not watch open files: ${String(error)}`, true);
        }
      }
      await workspace.refreshFiles(changed);
    });
  }, 150);
}

let languageTarget: Tab | null = null;
function filterLanguages() {
  const query = languageSearch.value.trim().toLowerCase().replace(/^\./, "");
  const tab = languageTarget;
  const automatic = detectLanguage(tab?.entry.backing.kind === "file" ? tab.entry.backing.path : undefined);
  const options = [];
  if ("auto".includes(query)) options.push(new Option(`Auto (${getLanguage(automatic).name})`, ""));
  const exact: HTMLOptionElement[] = [];
  const matches: HTMLOptionElement[] = [];
  for (const [id, { name, aliases, extensions }] of languageChoices) {
    const terms = [name, ...(aliases ?? []), ...extensions].map((term) => term.toLowerCase());
    if (terms.some((term) => term === query)) exact.push(new Option(name, id));
    else if (!query || terms.some((term) => term.includes(query))) matches.push(new Option(name, id));
  }
  languageResults.replaceChildren(...options, ...exact, ...matches);
  const hasResults = languageResults.length > 0;
  languageResults.hidden = !hasResults;
  byId("language-empty").hidden = hasResults;
  byId<HTMLButtonElement>("apply-language").disabled = !hasResults;
  if (hasResults) languageResults.selectedIndex = 0;
  if (!query) languageResults.value = tab?.entry.language ?? "";
}

languageButton.onclick = () => {
  if (!renderedTab) return;
  languageTarget = renderedTab;
  languageSearch.value = "";
  filterLanguages();
  languageDialog.showModal();
  languageSearch.focus();
};
languageSearch.oninput = filterLanguages;
languageSearch.onkeydown = (event) => {
  if (event.key === "ArrowDown" && languageResults.length > 0) {
    event.preventDefault();
    languageResults.focus();
  }
};
languageResults.onkeydown = (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    languageForm.requestSubmit();
  }
};
languageResults.ondblclick = () => languageForm.requestSubmit();
byId("cancel-language").onclick = () => languageDialog.close();
languageDialog.onclose = () => { languageTarget = null; };
languageForm.onsubmit = (event) => {
  event.preventDefault();
  const tab = languageTarget;
  if (!tab || languageResults.selectedIndex < 0) return;
  const value = languageResults.value;
  const selected = isLanguage(value) ? value : undefined;
  languageDialog.close();
  if (selected !== tab.entry.language) {
    void workspace.run(async () => {
      if (workspace.tabs.includes(tab)) await workspace.setLanguage(tab, selected);
    });
  }
};
indentationSelect.onchange = () => {
  if (!renderedTab || !isIndentation(indentationSelect.value)) return;
  const language = languageOf(renderedTab);
  const value = indentationSelect.value;
  void workspace.run(async () => {
    try {
      await workspace.setIndentation(language, value);
    } finally {
      render();
    }
  });
};

function splitEditor(direction: SplitDirection, target = workspace.active) {
  gitPanel.document();
  void workspace.run(() => workspace.splitEditor(direction, target));
}

function focusOtherEditor() {
  if (workspace.groups.length > 1) {
    gitPanel.document();
    workspace.focusOtherEditor();
  }
}

function closeSplit(group = workspace.focusedGroup) {
  void workspace.run(async () => {
    if (busy || workspace.groups.length < 2) {
      return;
    }
    setBusy(true);
    try {
      await workspace.closeSplit(group);
    } finally {
      setBusy(false);
      if (!editorHost.hidden) {
        activeEditor.preview.focusContent();
      }
    }
  });
}

function saveActive(saveAs = false) {
  if (gitPanel.visible) return;
  const tab = workspace.active;
  if (tab) void workspace.run(() => workspace.saveTab(tab, saveAs));
}

function closeActive() {
  if (gitPanel.visible) return gitPanel.close();
  const tab = workspace.active;
  if (tab) void workspace.run(() => workspace.closeTab(tab));
}

function cycleTabs(direction: number, focusTab = false) {
  if (gitPanel.cycle(direction)) return;
  if (!workspace.active || workspace.tabs.length < 2) return;
  const index = workspace.tabs.indexOf(workspace.active);
  const target = workspace.tabs[(index + direction + workspace.tabs.length) % workspace.tabs.length];
  void workspace.run(async () => {
    await workspace.select(target);
    if (focusTab) tabElements.get(target)?.name.focus();
  });
}

function refreshShortcuts() {
  editorBindings = keymap.of(shortcuts.keymap());
  for (const [id, action, label] of [
    ["new", "newFile", "New"], ["new-tab", "newFile", "New tab"], ["open", "openFile", "Open"],
    ["save", "saveFile", "Save"], ["save-as", "saveAs", "Save as"], ["find", "openSearchPanel", "Find"],
  ]) {
    const keys = shortcuts.label(action);
    const button = byId(id);
    button.title = keys ? `${label} (${keys})` : label;
    const hint = button.querySelector("kbd");
    if (hint) {
      hint.textContent = keys;
      hint.hidden = !keys;
    }
  }
  render();
}

let dismissToolbarDropdown: (() => void) | undefined;

function bindToolbarDropdown(id: string, beforeOpen?: () => void) {
  const actions = byId(`${id}-actions`);
  const panel = byId(`${id}-menu`);
  const toggle = byId<HTMLButtonElement>(`${id}-toggle`);

  function close(restoreFocus = false) {
    if (panel.hidden) return;
    panel.hidden = true;
    dismissToolbarDropdown = undefined;
    toggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) toggle.focus();
  }

  function open() {
    if (!panel.hidden) return;
    dismissToolbarDropdown?.();
    beforeOpen?.();
    panel.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    dismissToolbarDropdown = () => close(panel.contains(document.activeElement));
  }

  actions.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "mouse") open();
  });
  actions.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse" && !panel.contains(document.activeElement)) close();
  });
  toggle.onclick = (event) => {
    if (event.detail !== 0) return;
    open();
    panel.querySelector<HTMLElement>("button, a[href]")?.focus();
  };
  actions.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || panel.hidden) return;
    event.preventDefault();
    close(true);
  });
  actions.addEventListener("focusout", (event) => {
    if (!(event.relatedTarget instanceof Node) || !actions.contains(event.relatedTarget)) close();
  });
  document.addEventListener("pointerdown", (event) => {
    if (event.target instanceof Node && !actions.contains(event.target)) close();
  });
  panel.addEventListener("click", (event) => {
    if (event.target instanceof Element && event.target.closest("button:not([aria-pressed]), a[href]")) {
      close(panel.contains(document.activeElement));
    }
  }, { capture: true });

}

const recentDocuments = byId("recent-documents");
const recentItems = byId("recent-items");

bindToolbarDropdown("file", () => {
  recentDocuments.hidden = workspace.recentDocuments.length === 0;
  recentItems.replaceChildren(...workspace.recentDocuments.map((path) => {
    const button = document.createElement("button");
    button.type = "button";
    button.title = path;
    const label = document.createElement("bdi");
    label.dir = "ltr";
    label.textContent = path;
    button.append(label);
    button.onclick = () => void workspace.run(() => workspace.openFiles([path]));
    return button;
  }));
});
bindToolbarDropdown("about");

const settingButtons = {
  autoSave: byId("auto-save"),
  autoFetch: byId("auto-fetch"),
  lineWrapping: byId("line-wrapping"),
  showMinimap: byId("show-minimap"),
  autocomplete: byId("autocomplete"),
  autoUpdate: byId("auto-update"),
};
function syncSettingButtons() {
  for (const [key, button] of Object.entries(settingButtons)) {
    button.setAttribute("aria-pressed", String(workspace.config[key]));
  }
}
bindToolbarDropdown("tools", syncSettingButtons);
bindToolbarDropdown("settings", syncSettingButtons);
for (const [key, button] of Object.entries(settingButtons)) {
  // Keep mouse users' focus in the editor so leaving the menu dismisses it.
  button.onmousedown = (event) => event.preventDefault();
  button.onclick = () => {
    void workspace.run(async () => {
      await workspace.saveConfig({ [key]: !workspace.config[key] });
      syncSettingButtons();
      if (key === "autoUpdate") scheduleUpdateCheck();
      else render();
    });
  };
}

for (const [id, label] of [["github-link", "GitHub"], ["dev-tools-link", "Dev Tools"]]) {
  const link = byId<HTMLAnchorElement>(id);
  link.onclick = (event) => {
    event.preventDefault();
    void import("@tauri-apps/plugin-opener")
      .then(({ openUrl }) => openUrl(link.href))
      .catch((error: unknown) => notify(`Could not open ${label}: ${String(error)}`, true));
  };
}
byId("check-updates").onclick = () => void checkUpdates(true);
void getVersion().then((version) => {
  const label = byId("app-version");
  label.textContent = `Version ${version}`;
  label.hidden = false;
}).catch(console.error);

byId("new").onclick = byId("new-tab").onclick = () => void workspace.run(() => workspace.newDraft());
byId("open").onclick = () => void workspace.run(() => workspace.pickFiles());
byId("open-folder").onclick = byId("add-folder").onclick = () => void workspace.run(async () => {
  const folder = await workspace.pickFolder();
  if (folder) folderExplorer.reveal(folder);
});
saveButton.onclick = () => saveActive();
saveAsButton.onclick = () => saveActive(true);
findButton.onclick = () => {
  gitPanel.document();
  if (csvTable.isOpen(renderedTab)) csvTable.focusSearch();
  else if (renderedTab) openSearchPanel(view);
};
retryButton.onclick = () => {
  if (workspace.active) void workspace.run(() => workspace.active ? workspace.loadTab(workspace.active) : Promise.resolve());
};
tabs.addEventListener("keydown", (event) => {
  if (runScopeHandlers(view, event, "tabs")) event.preventDefault();
});
let leftAltDown = false;
let rightAltDown = false;
listenForDoubleShift(() => {
  if (busy || document.querySelector("dialog[open]") || terminal.contains(document.activeElement)) return;
  if (shortcuts.doubleShiftEnabled()) fileSearch.open();
});
function handleSideButton(event: MouseEvent) {
  const run = shortcuts.mouseCommand(event.button);
  if (!run || busy || document.querySelector("dialog[open]")) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.type === "mouseup" && !gitPanel.visible) run(view);
}
window.addEventListener("mousedown", handleSideButton, true);
window.addEventListener("mouseup", handleSideButton, true);
window.addEventListener("auxclick", handleSideButton, true);
window.addEventListener("keyup", (event) => {
  if (event.code === "AltLeft") leftAltDown = false;
  if (event.code === "AltRight") rightAltDown = false;
}, { capture: true });
window.addEventListener("blur", () => { leftAltDown = rightAltDown = false; });
window.addEventListener("keydown", (event) => {
  if (!event.altKey) leftAltDown = rightAltDown = false;
  if (event.code === "AltLeft") leftAltDown = true;
  if (event.code === "AltRight") rightAltDown = true;
  // Windows layouts can translate Ctrl+Alt into a character even with left Alt.
  if (!busy && !event.isComposing && !document.querySelector("dialog[open]") &&
      leftAltDown && !rightAltDown && event.target instanceof Node && view.contentDOM.contains(event.target) &&
      shortcuts.runPhysicalEditorShortcut(event, view)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (busy || event.isComposing || event.getModifierState("AltGraph") || document.querySelector("dialog[open]")) return;
  if (event.target instanceof Element && terminal.contains(event.target)) {
    if (event.target.closest(".terminal-screen") && runScopeHandlers(view, event, "terminal")) {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }
  const field = event.target instanceof HTMLInputElement && event.target.closest(".cm-search") ? event.target.name : "";
  const scope = field === "search" ? "find-input" : field === "replace" ? "replace-input" : null;
  if (runScopeHandlers(view, event, "application")) {
    dismissToolbarDropdown?.();
  } else {
    if (gitPanel.visible) return;
    const tableScope = csvTable.shortcutScope(event.target);
    if (tableScope) {
      if (runScopeHandlers(view, event, tableScope)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!scope) return;
    if (!runScopeHandlers(view, event, scope)) {
      if (event.key !== "Enter") return;
      // The built-in panel handles Enter directly; route it through configured bindings instead.
      runScopeHandlers(view, event, "search-panel");
    }
  }
  event.preventDefault();
  event.stopPropagation();
}, { capture: true });

editorFontSizeInput.min = String(editorFontSizeLimits.min);
editorFontSizeInput.max = String(editorFontSizeLimits.max);

function setEditorFontOptions(families: string[], selected: string) {
  const options = [new Option("DM Mono (default)", "")];
  if (selected && !families.includes(selected)) options.push(new Option(selected));
  options.push(...families.map((family) => new Option(family)));
  editorFontFamilySelect.replaceChildren(...options);
  editorFontFamilySelect.value = selected;
}

async function loadEditorFontFamilies() {
  try {
    const families = await invoke<string[]>("list_system_fonts");
    const sorted = families.filter((family) => family.toLowerCase() !== "dm mono");
    sorted.sort((a, b) => a.localeCompare(b));
    setEditorFontOptions(sorted, editorFontFamilySelect.value);
  } catch {
    editorFontCustomInput.value = editorFontFamilySelect.value;
    editorFontFamilySelect.hidden = true;
    editorFontCustomInput.hidden = false;
    byId("editor-font-hint").hidden = false;
  }
}

function bindSettingsDialog(id: string, prepare: () => void, changes: () => SettingsChange) {
  const dialog = byId<HTMLDialogElement>(`${id}-dialog`);
  const form = byId<HTMLFormElement>(`${id}-form`);
  const message = byId(`${id}-error`);
  byId(`edit-${id}`).onclick = () => {
    message.textContent = "";
    prepare();
    dialog.showModal();
  };
  dialog.addEventListener("cancel", (event) => { if (form.inert) event.preventDefault(); });
  byId(`cancel-${id}`).onclick = () => { if (!form.inert) dialog.close(); };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (form.inert) return;
    const change = changes();
    form.inert = true;
    message.textContent = "";
    void workspace.run(async () => {
      try {
        await workspace.saveConfig(change);
        render();
        dialog.close();
      } catch (error) {
        message.textContent = String(error);
      } finally {
        form.inert = false;
      }
    });
  };
}

bindSettingsDialog("font", () => {
  setEditorFontOptions([], workspace.config.editorFontFamily);
  editorFontFamilySelect.hidden = false;
  editorFontCustomInput.hidden = true;
  byId("editor-font-hint").hidden = true;
  editorFontSizeInput.value = String(workspace.editorFontSize);
  void loadEditorFontFamilies();
}, () => ({
  editorFontFamily: editorFontFamilySelect.hidden ? editorFontCustomInput.value.trim() : editorFontFamilySelect.value,
  editorFontSize: editorFontSizeInput.valueAsNumber,
}));
bindSettingsDialog("draft", () => {
  draftFolderInput.value = workspace.config.draftFolder;
}, () => ({ draftFolder: draftFolderInput.value.trim() }));
byId("edit-theme").onclick = () => themeEditor.open();
byId("edit-shortcuts").onclick = () => shortcuts.open();

function setBusy(value: boolean) {
  busy = value;
  for (const element of document.querySelectorAll<HTMLElement>("body > header, body > main, body > footer")) {
    element.inert = value;
  }
}

async function checkUpdates(manual: boolean) {
  if (checkingUpdates || busy) return;
  checkingUpdates = true;
  let dismissCheck: (() => void) | undefined;
  try {
    if (!(await invoke<boolean>("updates_configured"))) {
      if (manual) notify("This build has no GitHub release feed configured.");
      return;
    }
    if (manual) dismissCheck = showStatus("Checking for updates…");
    const { check } = await import("@tauri-apps/plugin-updater");
    const update = await check({ timeout: 15_000 });
    if (!update) {
      if (manual) notify("pilcrow is up to date.");
      return;
    }
    dismissCheck?.();
    try {
      await workspace.run(async () => {
        if (busy || (!manual && !workspace.config.autoUpdate)) return;
        const choice = await ask(
          `pilcrow ${update.version} is available`,
          "Install the signed update and restart? All open tabs and unsaved edits will be restored.",
          [{ label: "Later", value: "cancel" }, { label: "Install and restart", value: "install", primary: true }],
        );
        if (choice !== "install") return;
        setBusy(true);
        let dismissProgress = showStatus("Downloading update…");
        try {
          await update.download();
          await workspace.flush();
          await invoke("save_window_geometry");
          dismissProgress = showStatus("Installing update…");
          await update.install();
        } finally {
          dismissProgress();
          setBusy(false);
        }
      });
    } finally {
      await update.close();
    }
  } catch (error) {
    if (manual) notify(String(error), true);
  } finally {
    dismissCheck?.();
    checkingUpdates = false;
  }
}

function scheduleUpdateCheck() {
  window.clearTimeout(autoUpdateTimer);
  if (workspace.config.autoUpdate) autoUpdateTimer = window.setTimeout(() => void checkUpdates(false), 3500);
}

async function openLaunchPaths() {
  const folder = await workspace.openLaunchPaths(await invoke<LaunchPath[]>("take_launch_paths"));
  if (folder) folderExplorer.reveal(folder);
}

async function start() {
  try {
    await workspace.initialize(themeEditor.load, (data) => {
      shortcuts.load(data);
      editorBindings = keymap.of(shortcuts.keymap());
    }, invoke<LaunchPath[]>("take_launch_paths"));
    refreshShortcuts();
    await appWindow.onCloseRequested((event) => {
      event.preventDefault();
      if (busy || document.querySelector("dialog[open]")) return;
      setBusy(true);
      void workspace.run(async () => {
        try {
          await workspace.flush();
          await invoke("save_window_geometry");
          await appWindow.destroy();
        } finally {
          setBusy(false);
        }
      });
    });
    await appWindow.show();
    if (renderedTab && !editorHost.hidden) {
      activeEditor.preview.focusContent();
    }
    await Promise.all([
      listen("launch-paths", () => void workspace.run(openLaunchPaths)),
      listen<string[] | null>("disk-files-changed", ({ payload }) => scheduleFileRefresh(payload)),
      appWindow.onDragDropEvent(({ payload }) => {
        if (payload.type === "drop" && !busy) void workspace.run(() => workspace.openFiles(payload.paths));
      }),
    ]);
    watchingFiles = true;
    window.addEventListener("focus", () => {
      scheduleFileRefresh(null);
      void refreshLineMarkers();
    });
    scheduleFileRefresh(null);
    void workspace.run(openLaunchPaths);
    scheduleUpdateCheck();
  } catch (error) {
    notify(String(error), true);
    byId("placeholder-message").textContent = String(error);
    await appWindow.show();
  }
}

void start();
