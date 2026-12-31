import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { EditorSelection, type EditorState } from "@codemirror/state";
import { detectLanguage, isLanguage, type LanguageId } from "../langs/languages";

import { isRasterPath, readRasterImage, type RasterImage } from "./raster-image";
import { groups, moveTab, removeGroup, removeTab, restoreLayout, type Edge, type Group, type Layout } from "./editor-layout";

type Draft = { kind: "draft"; folder: string };
type NamedFile = { kind: "file"; path: string };
type Backing = Draft | NamedFile;
type Entry = { id: string; label: string; language?: LanguageId; backing: Backing; raster?: true };
export type DocumentView = "text" | "split" | "preview";
type TextFormat = {
  encoding: "utf8" | "utf8Bom" | "utf16Le" | "utf16Be";
  lineEnding: "lf" | "crlf" | "cr";
};
type Recovery = { path: string; renamedPath?: string; text: string; format: TextFormat; fingerprint: string | null };
type OpenedText = Recovery & { fingerprint: string };
type WriteResult = { status: "saved"; fingerprint: string } | { status: "changed" };
export type LaunchPath = { kind: "file" | "folder"; path: string };
export type SplitDirection = "right" | "down";
type SplitLayout = { direction: SplitDirection; share: number; activeSecond: boolean };
type Session = {
  version: 1;
  tabs: Entry[];
  activeId: string | null;
  folders: readonly string[];
  split?: SplitLayout & { otherId: string };
  layout?: unknown;
};
export type Indentation = "tab" | "2" | "4";
export const editorFontSizeLimits = { min: 8, max: 48 };
export type Config = {
  version: 1;
  autoUpdate: boolean;
  autoSave: boolean;
  autoFetch: boolean;
  draftFolder: string;
  lineWrapping: boolean;
  showMinimap: boolean;
  autocomplete: boolean;
  editorFontFamily: string;
  editorFontSize: number;
  indentationByLanguage: Record<string, unknown>;
  [key: string]: unknown;
};
export type SettingsChange = Partial<Pick<Config,
  "autoUpdate" | "autoSave" | "autoFetch" | "lineWrapping" | "showMinimap" | "autocomplete" |
  "editorFontFamily" | "editorFontSize" | "draftFolder"
>>;
export type Tab = {
  entry: Entry;
  temporary: boolean;
  state: EditorState | null;
  error: string | null;
  documentView: DocumentView;
  image: RasterImage | null;
  revision: number;
  savedRevision: number;
  backupRevision: number;
  fingerprint: string | null;
  format: TextFormat;
  conflict: boolean;
  diskError?: string;
  backupTimer?: number;
  autoSaveTimer?: number;
};
export type Choice = { label: string; value: string; primary?: boolean };
type Hooks = {
  makeState(text: string): EditorState;
  savedAs(path: string): void;
  changed(): void;
  notify(message: string, error?: boolean): void;
  ask(title: string, detail: string, choices: Choice[]): Promise<string>;
};

const defaultFormat: TextFormat = { encoding: "utf8", lineEnding: "lf" };
const defaultConfig: Config = {
  version: 1, autoUpdate: true, autoSave: false, autoFetch: false, draftFolder: "drafts", indentationByLanguage: {}, lineWrapping: false,
  showMinimap: false, autocomplete: true, editorFontFamily: "", editorFontSize: 14,
};
const validId = /^[a-f\d-]{36}$/i;
const pathName = (path: string) => path.split(/[\\/]/).at(-1) || path;
export const displayPath = (path: string) => path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\([a-z]:\\)/i, "$1");
export function pathKey(path: string) {
  if (path.startsWith("/") && !path.startsWith("//")) return path;
  return displayPath(path).replace(/^\\\\\?\\/, "").replaceAll("/", "\\").toLowerCase();
}
const recentLimit = 10;

function readRecent(paths: unknown): string[] {
  const recent = new Map<string, string>();
  for (const path of Array.isArray(paths) ? paths : []) {
    if (typeof path !== "string" || !path.trim() || recent.has(pathKey(path))) continue;
    recent.set(pathKey(path), path);
    if (recent.size === recentLimit) break;
  }
  return [...recent.values()];
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readConfig(value: unknown): Config {
  const config = record(value);
  return {
    ...config,
    version: 1,
    autoSave: config.autoSave === true,
    autoFetch: config.autoFetch === true,
    autoUpdate: config.autoUpdate !== false,
    lineWrapping: config.lineWrapping === true,
    showMinimap: config.showMinimap === true,
    autocomplete: typeof config.autocomplete === "boolean" ? config.autocomplete : defaultConfig.autocomplete,
    editorFontFamily: typeof config.editorFontFamily === "string" ? config.editorFontFamily.trim() : "",
    editorFontSize: typeof config.editorFontSize === "number" && Number.isInteger(config.editorFontSize)
      && config.editorFontSize >= editorFontSizeLimits.min && config.editorFontSize <= editorFontSizeLimits.max
      ? config.editorFontSize : defaultConfig.editorFontSize,
    draftFolder: typeof config.draftFolder === "string" && config.draftFolder ? config.draftFolder : defaultConfig.draftFolder,
    indentationByLanguage: record(config.indentationByLanguage),
  };
}

function readSession(value: unknown): Session {
  const data = record(value);
  const ids = new Set<string>();
  const tabs: Entry[] = [];
  for (const raw of Array.isArray(data.tabs) ? data.tabs : []) {
    const { id, label, language, raster } = record(raw);
    const { kind, folder, path } = record(record(raw).backing);
    if (typeof id !== "string" || !validId.test(id) || ids.has(id) || typeof label !== "string") continue;
    let backing: Backing;
    if (kind === "draft" && typeof folder === "string") backing = { kind, folder };
    else if (kind === "file" && typeof path === "string") backing = { kind, path };
    else continue;
    ids.add(id);
    tabs.push({
      id, label, backing, language: isLanguage(language) ? language : undefined,
      raster: backing.kind === "file" && raster === true ? true : undefined,
    });
  }
  const folders = new Map<string, string>();
  for (const path of Array.isArray(data.folders) ? data.folders : []) {
    if (typeof path !== "string" || !path.trim() || folders.has(pathKey(path))) continue;
    folders.set(pathKey(path), path);
  }
  const session: Session = {
    layout: data.layout,
    version: 1, tabs, folders: [...folders.values()],
    activeId: typeof data.activeId === "string" ? data.activeId : null,
  };
  const { direction, share, activeSecond, otherId } = record(data.split);
  if ((direction === "right" || direction === "down") && typeof otherId === "string" && otherId !== session.activeId) {
    session.split = {
      direction, otherId, activeSecond: activeSecond === true,
      share: typeof share === "number" && share >= 20 && share <= 80 ? share : 50,
    };
  }
  return session;
}

function makeTab(entry: Entry): Tab {
  return {
    entry, temporary: false, state: null, error: null, documentView: "text", image: null,
    revision: 0, savedRevision: 0, backupRevision: 0,
    fingerprint: null, format: defaultFormat, conflict: false,
  };
}

function draft(tab: Tab, operation: "read" | "write" | "delete", text?: string) {
  const { id, backing } = tab.entry;
  if (backing.kind !== "draft") throw new Error("This document is no longer a draft.");
  return invoke<string | null>("draft", { id, folder: backing.folder, operation, text });
}

function recovery(id: string, operation: "read" | "write" | "delete", data?: Recovery) {
  return invoke<Recovery | null>("recovery", { id, operation, data });
}

export function hasChanges(tab: Tab): boolean {
  return tab.entry.backing.kind === "draft"
    ? Boolean(tab.state?.doc.length)
    : tab.revision !== tab.savedRevision;
}

export function languageOf(tab: Tab): LanguageId {
  return tab.entry.language ?? detectLanguage(tab.entry.backing.kind === "file" ? tab.entry.backing.path : undefined);
}

export function isIndentation(value: unknown): value is Indentation {
  return value === "tab" || value === "2" || value === "4";
}

export class Workspace {
  folders: readonly string[] = [];
  tabs: Tab[] = [];
  recentDocuments: readonly string[] = [];
  active: Tab | null = null;
  layout: Layout = { ids: [], selected: null };

  get groups() {
    return groups(this.layout);
  }

  get focusedGroup() {
    return this.groupFor(this.active) ?? this.groups[0];
  }

  groupFor(tab: Tab | null) {
    return this.groups.find((group) => tab && group.ids.includes(tab.entry.id));
  }

  selectedTab(group: Group) {
    return this.tabs.find((tab) => tab.entry.id === group.selected) ?? null;
  }

  private syncTabOrder() {
    const tabsById = new Map(this.tabs.map((tab) => [tab.entry.id, tab]));
    this.tabs = this.groups.flatMap((group) => group.ids.map((id) => tabsById.get(id)!));
  }
  config: Config = { ...defaultConfig };
  private queue = Promise.resolve();
  private pendingEditorFontSize: number | undefined;
  private editorFontSizeTimer: number | undefined;
  private canWriteSession = true;
  private canWriteRecent = true;

  constructor(private readonly hooks: Hooks) {}

  run(job: () => Promise<unknown>): Promise<void> {
    const next = this.queue.then(async () => { await job(); });
    this.queue = next.catch((error: unknown) => this.hooks.notify(String(error), true));
    return this.queue;
  }

  async initialize(applyTheme: (theme: unknown) => void, applyShortcuts: (shortcuts: unknown) => void, launchPaths: Promise<LaunchPath[]>): Promise<void> {
    const data = await invoke<{ config: unknown; session: unknown; theme: unknown; shortcuts: unknown; recent: unknown; notices: string[] }>("load_workspace");
    this.config = readConfig(data.config);
    const recent = record(data.recent);
    this.canWriteRecent = data.recent === undefined || recent.version === 1;
    this.recentDocuments = readRecent(recent.paths);
    applyTheme(data.theme);
    applyShortcuts(data.shortcuts);
    this.canWriteSession = data.session !== null && record(data.session).version === 1;
    const session = this.canWriteSession ? readSession(data.session) : readSession(null);
    this.tabs = session.tabs.map(makeTab);
    this.folders = session.folders;
    this.active = this.tabs.find((tab) => tab.entry.id === session.activeId) ?? this.tabs[0] ?? null;
    const ids = this.tabs.map((tab) => tab.entry.id);
    this.layout = restoreLayout(session.layout, ids, this.active?.entry.id ?? null);
    if (!session.layout && session.split && this.active && ids.includes(session.split.otherId)) {
      const { otherId, direction, share, activeSecond } = session.split;
      const before = direction === "right" ? "left" : "up";
      this.layout = moveTab(this.layout, otherId, this.focusedGroup, 0, activeSecond ? before : direction);
      if ("share" in this.layout) {
        this.layout.share = share;
      }
    }
    this.syncTabOrder();
    await this.loadVisibleTabs();
    this.hooks.changed();
    const paths = await launchPaths;
    if (paths.length && this.canWriteSession) await this.openLaunchPaths(paths);
    if (this.active) await this.loadTab(this.active);
    else if (this.canWriteSession) await this.newDraft();
    if (!this.canWriteSession) this.hooks.notify("The existing session could not be read. Its file has been left in place.", true);
    if (data.notices.length) this.hooks.notify(data.notices.join(" "), true);
    this.hooks.changed();
  }

  private persist(entries = this.tabs.map(({ entry }) => entry), active = this.active, folders = this.folders) {
    if (!this.canWriteSession) throw new Error("The existing session cannot be replaced. Check ~/.pilcrow/session.json.");
    const temporary = new Set(this.tabs.filter((tab) => tab.temporary).map((tab) => tab.entry.id));
    const tabs = entries.filter((entry) => !temporary.has(entry.id));
    const ids = tabs.map((entry) => entry.id);
    const fallback = this.focusedGroup.ids.find((id) => ids.includes(id)) ?? ids[0] ?? null;
    const activeId = active && !active.temporary ? active.entry.id : fallback;
    let source = this.layout;
    if (active && !this.tabs.includes(active)) {
      // Include a pending draft without exposing it to the UI before the write succeeds.
      const position = this.groups.indexOf(this.focusedGroup);
      source = structuredClone(this.layout);
      groups(source)[position].ids.push(active.entry.id);
    }
    const layout = restoreLayout(source, ids, activeId);
    const data: Session = { version: 1, tabs, activeId, folders, layout };
    return invoke("save_workspace", { kind: "session", data });
  }

  private openTab(tab: Tab): void {
    const group = this.focusedGroup;
    const index = this.tabs.findIndex((item) => item.temporary && group.ids.includes(item.entry.id));
    tab.temporary = true;
    if (index === -1) {
      this.tabs.push(tab);
      group.ids.push(tab.entry.id);
    } else {
      const previous = this.tabs[index];
      group.ids[group.ids.indexOf(previous.entry.id)] = tab.entry.id;
      this.tabs[index] = tab;
    }
    group.selected = tab.entry.id;
    this.active = tab;
    this.syncTabOrder();
    this.hooks.changed();
  }

  keepTab(tab: Tab): void {
    if (!tab.temporary || !this.tabs.includes(tab)) return;
    tab.temporary = false;
    void this.run(() => this.persist());
  }

  keepFile(path: string): void {
    const tab = this.findFile(path);
    if (tab?.temporary) {
      this.keepTab(tab);
      this.hooks.changed();
    }
  }

  async newDraft(): Promise<void> {
    const existing = new Set(this.tabs.map(({ entry }) => entry.label));
    let number = 1;
    while (existing.has(`Untitled ${number}`)) number++;
    const tab = makeTab({
      id: crypto.randomUUID(),
      label: `Untitled ${number}`,
      backing: { kind: "draft", folder: this.config.draftFolder },
    });
    tab.state = this.hooks.makeState("");
    await draft(tab, "write", "");
    const group = this.focusedGroup;
    await this.persist([...this.tabs.map(({ entry }) => entry), tab.entry], tab);
    group.ids.push(tab.entry.id);
    group.selected = tab.entry.id;
    this.tabs.push(tab);
    this.active = tab;
    this.syncTabOrder();
    this.hooks.changed();
  }

  async pickFiles(): Promise<void> {
    const paths = await open({ multiple: true });
    if (paths) await this.openFiles(paths);
  }

  async pickFolder(): Promise<string | undefined> {
    const path = await open({ directory: true, multiple: false });
    if (path) return this.openFolders([path]);
  }

  async openLaunchPaths(paths: LaunchPath[]): Promise<string | undefined> {
    await this.openFiles(paths.filter(({ kind }) => kind === "file").map(({ path }) => path));
    return this.openFolders(paths.filter(({ kind }) => kind === "folder").map(({ path }) => path));
  }

  async openContainingFolder(path: string): Promise<{ folder: string; path: string }> {
    const openFolder = this.findContainingFolder(path);
    if (openFolder !== undefined) return { folder: openFolder, path };

    const resolved = await invoke<{ folder: string; path: string }>("resolve_file_folder", { path });
    const canonicalMatch = this.findContainingFolder(resolved.path);
    if (canonicalMatch !== undefined) return { folder: canonicalMatch, path: resolved.path };

    await this.saveFolders([...this.folders, resolved.folder]);
    return resolved;
  }

  private findContainingFolder(path: string): string | undefined {
    const key = pathKey(path);
    const separator = key.startsWith("/") ? "/" : "\\";
    let closest: string | undefined;
    let closestLength = 0;
    for (const folder of this.folders) {
      const folderKey = pathKey(folder);
      const prefix = folderKey.endsWith(separator) ? folderKey : folderKey + separator;
      if (prefix.length > closestLength && key.startsWith(prefix)) {
        closest = folder;
        closestLength = prefix.length;
      }
    }
    return closest;
  }

  private async openFolders(paths: string[]): Promise<string | undefined> {
    const folders = new Map(this.folders.map((path) => [pathKey(path), path]));
    let opened: string | undefined;
    for (const path of paths) {
      try {
        const resolved = await invoke<string>("resolve_folder", { path });
        const key = pathKey(resolved);
        opened = folders.get(key) ?? resolved;
        folders.set(key, opened);
      } catch (error) {
        this.hooks.notify(String(error), true);
      }
    }
    if (folders.size !== this.folders.length) await this.saveFolders([...folders.values()]);
    return opened;
  }

  async removeFolder(path: string): Promise<void> {
    const folders = this.folders.filter((folder) => folder !== path);
    if (folders.length !== this.folders.length) await this.saveFolders(folders);
  }

  async renameFolderItem(root: string, path: string, folder: boolean, name: string): Promise<string> {
    if (!this.canWriteSession) throw new Error("The existing session could not be read. Resolve that before renaming items.");
    const from = pathKey(path);
    const separator = from.startsWith("/") ? "/" : "\\";
    const covers = (candidate: string) => {
      const key = pathKey(candidate);
      return key === from || (folder && key.startsWith(`${from}${separator}`));
    };
    const affected = this.tabs.filter((tab) => tab.entry.backing.kind === "file" && covers(tab.entry.backing.path));
    for (const tab of affected) await this.backup(tab);
    const renamed = await invoke<{ path: string; parent: string }>("rename_folder_item", {
      root, path, folder, name,
      recoveryTabs: affected.flatMap(({ entry }) => entry.backing.kind === "file"
        ? [{ id: entry.id, path: entry.backing.path }]
        : []),
    });
    const remap = (candidate: string) => covers(candidate)
      ? renamed.path + displayPath(candidate).slice(displayPath(path).length)
      : candidate;
    for (const tab of affected) {
      if (tab.entry.backing.kind !== "file") continue;
      const path = remap(tab.entry.backing.path);
      tab.entry = { ...tab.entry, label: pathName(path), backing: { kind: "file", path } };
    }
    if (folder && this.folders.some(covers)) this.folders = this.folders.map(remap);
    try {
      if (affected.length || folder) await this.persist();
    } catch (error) {
      this.hooks.notify(`Renamed on disk, but could not save the session: ${error}`, true);
    }
    if (this.recentDocuments.some(covers)) await this.saveRecent(readRecent(this.recentDocuments.map(remap)));
    this.hooks.changed();
    return renamed.parent;
  }

  async trashFolderItem(root: string, path: string, folder: boolean): Promise<string> {
    if (!this.canWriteSession) throw new Error("The existing session could not be read. Resolve that before deleting items.");
    const files = this.tabs.flatMap((tab) => tab.entry.backing.kind === "file"
      ? [{ id: tab.entry.id, path: tab.entry.backing.path, dirty: hasChanges(tab) }]
      : []);
    const result = await invoke<{ path: string; parent: string; affected: string[] }>(
      "trash_folder_item", { root, path, folder, files },
    );
    const affected = new Set(result.affected.map(pathKey));
    const removed = this.tabs.filter(({ entry: { backing } }) => backing.kind === "file" && affected.has(pathKey(backing.path)));
    const remaining = this.tabs.filter((tab) => !removed.includes(tab));
    const index = this.active ? this.tabs.indexOf(this.active) : -1;
    const next = this.active && removed.includes(this.active)
      ? remaining[Math.min(index, remaining.length - 1)] ?? null
      : this.active;
    const deleted = pathKey(result.path);
    const separator = deleted.startsWith("/") ? "/" : "\\";
    const folders = this.folders.filter((path) => {
      const key = pathKey(path);
      return !folder || (key !== deleted && !key.startsWith(`${deleted}${separator}`));
    });
    for (const tab of removed) {
      window.clearTimeout(tab.backupTimer);
      window.clearTimeout(tab.autoSaveTimer);
    }
    this.tabs = remaining;
    this.active = next;
    for (const tab of removed) {
      this.layout = removeTab(this.layout, tab.entry.id);
    }
    this.focusedGroup.selected = next?.entry.id ?? null;
    this.folders = folders;
    try {
      await this.persist();
      for (const tab of removed) {
        if (tab.state) await this.removeRecord(tab);
      }
    } catch (error) {
      this.hooks.notify(`Moved to the Recycle Bin, but could not save the session: ${error}`, true);
    }
    this.hooks.changed();
    await this.loadVisibleTabs();
    return result.parent;
  }

  private async saveFolders(folders: string[]): Promise<void> {
    await this.persist(undefined, undefined, folders);
    this.folders = folders;
    this.hooks.changed();
  }

  async openFiles(paths: string[]): Promise<void> {
    for (const path of paths) {
      try {
        const existing = this.findFile(path);
        if (existing) {
          const retry = Boolean(existing.error);
          await this.select(existing);
          if (retry) await this.loadTab(existing);
          if ((existing.state || existing.image) && existing.entry.backing.kind === "file") {
            await this.rememberDocument(existing.entry.backing.path);
          }
          continue;
        }
        if (isRasterPath(path)) {
          const tab = makeTab({
            id: crypto.randomUUID(), label: pathName(path), backing: { kind: "file", path }, raster: true,
          });
          this.openTab(tab);
          await this.loadTab(tab);
          if (tab.image) await this.rememberDocument(path);
          continue;
        }
        const file = await invoke<OpenedText>("open_text", { path });
        const tab = makeTab({
          id: crypto.randomUUID(), label: pathName(file.path), backing: { kind: "file", path: file.path },
        });
        this.setContents(tab, file);
        this.openTab(tab);
        await this.rememberDocument(file.path);
      } catch (error) {
        this.hooks.notify(String(error), true);
      }
    }
  }

  private async rememberDocument(path: string): Promise<void> {
    await this.saveRecent(readRecent([path, ...this.recentDocuments]));
  }

  private async saveRecent(paths: string[]): Promise<void> {
    this.recentDocuments = paths;
    if (!this.canWriteRecent) return;
    try {
      await invoke("save_workspace", { kind: "recent", data: { version: 1, paths } });
    } catch (error) {
      this.hooks.notify(`Could not save recent documents: ${error}`, true);
    }
  }

  findFile(path: string) {
    return this.tabs.find(({ entry: { backing } }) => backing.kind === "file" && pathKey(backing.path) === pathKey(path));
  }

  saveLayout(): void {
    void this.run(() => this.persist());
  }

  async splitEditor(direction: SplitDirection, target: Tab | null): Promise<void> {
    if (!target || target.entry.raster) {
      return;
    }
    const group = this.groupFor(target);
    if (!group) {
      return;
    }
    if (group.ids.length === 1) {
      this.focusGroup(group);
      await this.newDraft();
    }
    await this.placeTab(target, group, 0, direction);
  }

  async placeTab(tab: Tab, target: Group, index: number, edge?: Edge) {
    if (!this.tabs.includes(tab) || !this.groups.includes(target)) {
      return;
    }
    if (edge && (tab.entry.raster || (target.ids.length === 1 && this.groupFor(tab) === target))) {
      return;
    }
    this.keepTab(tab);
    this.layout = moveTab(this.layout, tab.entry.id, target, index, edge);
    this.active = tab;
    this.focusedGroup.selected = tab.entry.id;
    this.syncTabOrder();
    this.hooks.changed();
    await this.loadVisibleTabs();
    await this.persist();
  }

  private async loadVisibleTabs() {
    for (const group of this.groups) {
      const tab = this.selectedTab(group);
      if (tab && !tab.error && !tab.state && !tab.image) {
        await this.loadTab(tab);
      }
    }
  }

  async closeSplit(group: Group): Promise<void> {
    const leaves = this.groups;
    const index = leaves.indexOf(group);
    if (leaves.length < 2 || index < 0) {
      return;
    }
    const ids = new Set(group.ids);
    const closing = this.tabs.filter((tab) => ids.has(tab.entry.id));
    // Restored background tabs may have drafts or recovery copies that haven't been loaded yet.
    for (const tab of closing) {
      if (!tab.entry.raster && !tab.error) {
        await this.loadTab(tab);
      }
    }
    if (!(await this.confirmGroupClose(closing))) {
      return;
    }

    const remaining = this.tabs.filter((tab) => !ids.has(tab.entry.id));
    const neighbor = leaves[index + 1] ?? leaves[index - 1];
    const next = group === this.focusedGroup ? this.selectedTab(neighbor) : this.active;
    // Commit once, before deleting any recovery data or changing the visible layout.
    await this.persist(remaining.map((tab) => tab.entry), next);
    this.layout = removeGroup(this.layout, group);
    this.tabs = remaining;
    this.active = next;
    for (const tab of closing) {
      await this.cleanupClosedTab(tab);
    }
    this.hooks.changed();
  }

  private async confirmGroupClose(closing: Tab[]): Promise<boolean> {
    const changed = closing.filter(hasChanges);
    if (!changed.length) {
      return true;
    }
    for (const tab of changed) {
      await this.backup(tab);
    }
    const names = changed.map((tab) => tab.entry.label).join(", ");
    const choice = await this.hooks.ask(
      "Close editor group?",
      `Save changes to ${names} before closing all tabs in this group?`,
      [
        { label: "Cancel", value: "cancel" },
        { label: "Discard All", value: "discard" },
        { label: "Save All", value: "save", primary: true },
      ],
    );
    if (choice !== "save") {
      return choice === "discard";
    }
    for (const tab of changed) {
      if (!(await this.saveTab(tab))) {
        return false;
      }
    }
    return !closing.some(hasChanges);
  }

  focusOtherEditor(): void {
    const leaves = this.groups;
    const index = leaves.indexOf(this.focusedGroup);
    this.focusGroup(leaves[(index + 1) % leaves.length]);
  }

  focusGroup(group: Group): void {
    const tab = this.selectedTab(group);
    if (!tab || tab === this.active || !this.groups.includes(group)) {
      return;
    }
    this.active = tab;
    this.hooks.changed();
    this.saveLayout();
  }

  async select(tab: Tab): Promise<void> {
    if (!this.tabs.includes(tab)) return;
    this.active = tab;
    this.focusedGroup.selected = tab.entry.id;
    this.hooks.changed();
    if (!tab.error) await this.loadTab(tab);
    await this.persist();
  }

  async loadTab(tab: Tab): Promise<void> {
    if (tab.state || tab.image) return;
    if (tab.entry.raster) return this.reloadImage(tab);
    tab.error = null;
    this.hooks.changed();
    try {
      const { backing, id } = tab.entry;
      if (backing.kind === "draft") {
        tab.state = this.hooks.makeState((await draft(tab, "read")) ?? "");
        return;
      }
      const copy = await recovery(id, "read");
      if (copy && (copy.path === backing.path
        || (copy.renamedPath && pathKey(copy.renamedPath) === pathKey(backing.path)))) {
        let current: OpenedText | undefined;
        try {
          current = await invoke<OpenedText>("open_text", { path: backing.path });
        } catch {
          // A recovery copy remains usable if the original was removed or cannot be decoded.
        }
        if (current && current.text === copy.text) {
          this.setContents(tab, current);
          await this.removeRecord(tab);
        } else {
          this.setContents(tab, copy);
          tab.revision = tab.backupRevision = 1;
          tab.conflict = !current || current.fingerprint !== copy.fingerprint;
          this.hooks.notify(`Recovered unsaved changes to ${tab.entry.label}.`);
        }
      } else {
        this.setContents(tab, await invoke<OpenedText>("open_text", { path: backing.path }));
      }
      this.scheduleAutoSave(tab);
    } catch (error) {
      tab.error = String(error);
    } finally {
      this.hooks.changed();
    }
  }

  async reloadImage(tab: Tab, force = false): Promise<void> {
    const { backing, raster } = tab.entry;
    if (!raster || backing.kind !== "file" || !this.tabs.includes(tab)) return;
    const previous = tab.image;
    const previousError = tab.error;
    try {
      tab.image = await readRasterImage(backing.path, force ? null : previous);
      tab.error = null;
    } catch (error) {
      tab.image = null;
      tab.error = String(error);
    }
    if (tab.image !== previous || tab.error !== previousError) this.hooks.changed();
  }

  private setContents(tab: Tab, data: Recovery): void {
    tab.state = this.hooks.makeState(data.text);
    tab.fingerprint = data.fingerprint;
    tab.format = data.format;
  }

  filePaths(affectedPaths?: string[]): string[] {
    const files = this.tabs.flatMap(({ entry: { backing, raster }, state, image, error }) =>
      backing.kind === "file" && (state || image || (raster && error)) ? [backing.path] : [],
    );
    if (!affectedPaths) return files;
    const affected = affectedPaths.map(pathKey);
    return files.filter((file) => {
      const path = pathKey(file);
      return affected.some((changed) => changed === path || path.startsWith(`${changed}\\`));
    });
  }

  async refreshFiles(paths: Set<string> | null): Promise<void> {
    for (const tab of this.tabs) {
      const { backing } = tab.entry;
      if (backing.kind !== "file") continue;
      if (paths && !paths.has(backing.path)) continue;
      if (tab.entry.raster) {
        if (tab.image || tab.error) await this.reloadImage(tab);
        continue;
      }
      if (!tab.state) continue;

      let file: OpenedText | null;
      try {
        file = await invoke<OpenedText | null>("refresh_text", { path: backing.path, expected: tab.fingerprint });
      } catch (error) {
        const detail = String(error);
        if (tab.diskError !== detail) {
          tab.diskError = detail;
          this.scheduleAutoSave(tab);
          this.hooks.notify(`${tab.entry.label} could not be refreshed. The editor kept its contents.`, true);
          this.hooks.changed();
        }
        continue;
      }

      const hadDiskError = tab.diskError !== undefined;
      const wasBlocked = tab.conflict || hadDiskError;
      tab.diskError = undefined;
      // Typing can continue while the read is in flight, even though workspace jobs are queued.
      if (file && hasChanges(tab)) {
        if (!tab.conflict) {
          tab.conflict = true;
          this.scheduleAutoSave(tab);
          this.hooks.notify(`${tab.entry.label} changed on disk. Your unsaved edits were kept.`, true);
          this.hooks.changed();
        } else if (hadDiskError) {
          this.hooks.changed();
        }
        continue;
      }

      tab.conflict = false;
      if (file) {
        const previous = tab.state;
        if (previous.doc.toString() !== file.text) {
          const next = this.hooks.makeState(file.text);
          const position = (offset: number) => {
            const oldLine = previous.doc.lineAt(offset);
            const newLine = next.doc.line(Math.min(oldLine.number, next.doc.lines));
            return newLine.from + Math.min(offset - oldLine.from, newLine.length);
          };
          const ranges = previous.selection.ranges.map(({ anchor, head }) =>
            EditorSelection.range(position(anchor), position(head)),
          );
          tab.state = next.update({ selection: EditorSelection.create(ranges, previous.selection.mainIndex) }).state;
        }
        tab.fingerprint = file.fingerprint;
        tab.format = file.format;
      }
      if (wasBlocked) this.scheduleAutoSave(tab);
      if (file || wasBlocked) this.hooks.changed();
    }
  }

  edit(tab: Tab): void {
    this.keepTab(tab);
    tab.revision++;
    this.scheduleBackup(tab);
    this.scheduleAutoSave(tab);
  }

  private scheduleBackup(tab: Tab): void {
    if (tab.backupTimer !== undefined) return;
    tab.backupTimer = window.setTimeout(() => {
      tab.backupTimer = undefined;
      void this.run(async () => { if (this.tabs.includes(tab)) await this.backup(tab); });
    }, 250);
  }

  private scheduleAutoSave(tab: Tab): void {
    window.clearTimeout(tab.autoSaveTimer);
    if (!this.config.autoSave || tab.entry.backing.kind !== "file" || tab.conflict || tab.diskError || !hasChanges(tab)) return;
    tab.autoSaveTimer = window.setTimeout(() => {
      void this.run(async () => {
        if (this.config.autoSave && this.tabs.includes(tab) && tab.entry.backing.kind === "file" && !tab.conflict && !tab.diskError) {
          await this.saveTab(tab, false, false);
        }
      });
    }, 350);
  }

  private async backup(tab: Tab): Promise<void> {
    if (!tab.state || tab.backupRevision === tab.revision) return;
    const revision = tab.revision;
    const text = tab.state.doc.toString();
    const backing = tab.entry.backing;
    if (backing.kind === "draft") await draft(tab, "write", text);
    else if (hasChanges(tab)) {
      await recovery(tab.entry.id, "write", { path: backing.path, text, format: tab.format, fingerprint: tab.fingerprint });
    }
    tab.backupRevision = revision;
  }

  async flush(): Promise<void> {
    for (const tab of this.tabs) await this.backup(tab);
    if (this.canWriteSession) await this.persist();
    await this.persistEditorFontSize();
  }

  get editorFontSize(): number {
    return this.pendingEditorFontSize ?? this.config.editorFontSize;
  }

  zoomEditor(step: number): void {
    const size = Math.min(editorFontSizeLimits.max, Math.max(editorFontSizeLimits.min, this.editorFontSize + step));
    if (size === this.editorFontSize) return;
    this.pendingEditorFontSize = size;
    window.clearTimeout(this.editorFontSizeTimer);
    this.editorFontSizeTimer = window.setTimeout(() => {
      void this.run(() => this.persistEditorFontSize());
    }, 250);
  }

  private async persistEditorFontSize(): Promise<void> {
    window.clearTimeout(this.editorFontSizeTimer);
    const size = this.pendingEditorFontSize;
    if (size === undefined) return;
    if (size !== this.config.editorFontSize) {
      await this.writeConfig({ ...this.config, editorFontSize: size });
    }
    if (this.pendingEditorFontSize === size) this.pendingEditorFontSize = undefined;
  }

  async saveConfig(change: SettingsChange): Promise<void> {
    if (change.draftFolder !== undefined) {
      await invoke("validate_draft_folder", { folder: change.draftFolder });
    }
    await this.writeConfig({ ...this.config, ...change });
    if (change.editorFontSize !== undefined) {
      this.pendingEditorFontSize = undefined;
      window.clearTimeout(this.editorFontSizeTimer);
    }
    if (change.autoSave !== undefined) {
      for (const tab of this.tabs) this.scheduleAutoSave(tab);
    }
  }

  indentationFor(language: LanguageId): Indentation {
    const saved = this.config.indentationByLanguage[language];
    return isIndentation(saved) ? saved : "2";
  }

  async setIndentation(language: LanguageId, indentation: Indentation): Promise<void> {
    if (this.indentationFor(language) === indentation) return;
    await this.writeConfig({
      ...this.config,
      indentationByLanguage: { ...this.config.indentationByLanguage, [language]: indentation },
    });
  }

  private async writeConfig(config: Config): Promise<void> {
    await invoke("save_workspace", { kind: "config", data: config });
    this.config = config;
  }

  async setLanguage(tab: Tab, language?: LanguageId): Promise<void> {
    const entry = { ...tab.entry, language };
    await this.persist(this.tabs.map((item) => item === tab ? entry : item.entry));
    tab.entry = entry;
    this.hooks.changed();
  }

  async saveTab(tab: Tab, saveAs = false, interactive = true): Promise<boolean> {
    if (!tab.state || !this.tabs.includes(tab)) return false;
    const previous = tab.entry.backing;
    const choosePath = saveAs || previous.kind === "draft";
    if (!choosePath && !hasChanges(tab)) return true;
    await this.backup(tab);
    let path: string;
    let expected: string | null;
    if (choosePath) {
      const selected = await save({ defaultPath: previous.kind === "file" ? previous.path : tab.entry.label });
      if (!selected) return false;
      const existing = this.findFile(selected);
      if (existing && existing !== tab) throw new Error("That destination is already open in another tab.");
      path = selected;
      expected = existing === tab ? tab.fingerprint : await invoke<string | null>("inspect_text", { path });
    } else {
      path = previous.path;
      expected = tab.fingerprint;
    }
    await this.backup(tab);
    const revision = tab.revision;
    const text = tab.state.doc.toString();
    const write = (fingerprint: string | null) => invoke<WriteResult>("save_text", {
      path, text, format: tab.format, expected: fingerprint,
    });
    let result = await write(expected);
    if (result.status === "changed") {
      if (previous.kind === "file" && pathKey(previous.path) === pathKey(path)) tab.conflict = true;
      this.hooks.changed();
      if (!interactive) {
        this.hooks.notify(`${tab.entry.label} changed outside pilcrow. Your edits are in recovery; use File → Save to review.`, true);
        return false;
      }
      const current = await invoke<string | null>("inspect_text", { path });
      const choice = await this.hooks.ask(
        "File changed on disk",
        `${pathName(path)} was changed or removed outside pilcrow. Save a separate copy or confirm replacing the current file.`,
        [{ label: "Keep editing", value: "cancel" }, { label: "Overwrite", value: "overwrite" }, { label: "Save as…", value: "save-as", primary: true }],
      );
      if (choice === "save-as") return this.saveTab(tab, true);
      if (choice !== "overwrite") return false;
      result = await write(current);
      if (result.status === "changed") throw new Error("The destination changed again. Review it before retrying.");
    }
    if (choosePath) {
      this.hooks.savedAs(path);
      const oldTab = { ...tab };
      const entry: Entry = { ...tab.entry, label: pathName(path), backing: { kind: "file", path } };
      // Commit the new tab reference before deleting the original draft or recovery copy.
      try {
        await this.persist(this.tabs.map((item) => item === tab ? entry : item.entry));
      } catch (error) {
        throw new Error(`Saved ${path}, but could not update the session. The original tab was kept. ${error}`);
      }
      tab.entry = entry;
      if (previous.kind === "draft") await this.removeRecord(oldTab);
    }
    tab.fingerprint = result.fingerprint;
    tab.savedRevision = revision;
    tab.conflict = false;
    tab.diskError = undefined;
    if (tab.revision === revision) await this.removeRecord(tab);
    else {
      tab.backupRevision = revision;
      this.scheduleBackup(tab);
      this.scheduleAutoSave(tab);
    }
    this.hooks.notify(`Saved ${tab.entry.label}`);
    this.hooks.changed();
    if (choosePath) await this.rememberDocument(path);
    return true;
  }

  async closeTab(tab: Tab): Promise<void> {
    if (!this.tabs.includes(tab)) return;
    if (!tab.entry.raster && !tab.error) await this.loadTab(tab);
    if (hasChanges(tab)) {
      await this.backup(tab);
      const choice = await this.hooks.ask(
        `Close ${tab.entry.label}?`,
        "This tab has unsaved changes.",
        [{ label: "Cancel", value: "cancel" }, { label: "Discard", value: "discard" }, { label: "Save", value: "save", primary: true }],
      );
      if (choice === "cancel") return;
      if (choice === "save" && (!(await this.saveTab(tab)) || hasChanges(tab))) return;
    }
    const remaining = this.tabs.filter((item) => item !== tab);
    const group = this.focusedGroup;
    const index = group.ids.indexOf(tab.entry.id);
    const neighbor = group.ids[index + 1] ?? group.ids[index - 1];
    const other = this.groups.find((leaf) => leaf !== group);
    const adjacent = remaining.find((item) => item.entry.id === neighbor);
    const replacement = adjacent ?? (other ? this.selectedTab(other) : null);
    const next = this.active === tab ? replacement : this.active;
    await this.persist(remaining.map(({ entry }) => entry), next);
    this.tabs = remaining;
    this.active = next;
    this.layout = removeTab(this.layout, tab.entry.id);
    await this.cleanupClosedTab(tab);
    this.hooks.changed();
    await this.loadVisibleTabs();
  }

  private async cleanupClosedTab(tab: Tab): Promise<void> {
    window.clearTimeout(tab.backupTimer);
    window.clearTimeout(tab.autoSaveTimer);
    if (tab.state) {
      await this.removeRecord(tab);
    }
  }

  private async removeRecord(tab: Tab): Promise<void> {
    try {
      if (tab.entry.backing.kind === "draft") await draft(tab, "delete");
      else await recovery(tab.entry.id, "delete");
    } catch (error) {
      this.hooks.notify(String(error), true);
    }
  }
}
