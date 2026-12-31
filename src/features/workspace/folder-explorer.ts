import { invoke } from "@tauri-apps/api/core";
import { attachContextMenu } from "../../shared/context-menu";
import { explorerIcon, fileIcon } from "../../shared/file-icon";
import { displayPath, pathKey } from "./workspace";

type FolderEntry = { name: string; path: string; folder: boolean };
type FolderListing = { path: string; entries: FolderEntry[] };
type Directory = {
  path: string;
  key?: string;
  read(): Promise<void>;
  readForReveal(): Promise<void>;
  reload(): void;
};
type Actions = {
  openFile(path: string): void;
  keepFile(path: string): void;
  openInFolder(path: string): void;
  removeFolder(path: string): void;
  createItem(root: string, parent: string, folder: boolean): void;
  renameItem(root: string, entry: FolderEntry): void;
  showInExplorer(path: string): void;
  openInTerminal(path: string): void;
  deleteItem(root: string, entry: FolderEntry): void;
};

function entryLabel(entry: FolderEntry) {
  const name = document.createElement("bdi");
  name.className = "folder-entry-name";
  name.textContent = entry.name;
  return [entry.folder ? explorerIcon("folder") : fileIcon(entry.name), name];
}

export function attachSidebar(pane: HTMLElement, divider: HTMLElement, panelBar: HTMLElement) {
  const workspace = pane.parentElement!;
  let preferredWidth = 252;
  let drag: { pointerId: number; offset: number } | undefined;

  function resize(value = preferredWidth, remember = false) {
    const minimum = 156;
    const maximum = Math.min(420, Math.max(minimum, workspace.clientWidth - panelBar.offsetWidth - 340));
    const width = Math.max(minimum, Math.min(maximum, value));
    if (remember) preferredWidth = width;
    pane.style.setProperty("--folders-width", `${width}px`);
    divider.setAttribute("aria-valuemax", String(maximum));
    divider.setAttribute("aria-valuenow", String(Math.round(width)));
  }

  new ResizeObserver(() => resize()).observe(workspace);
  divider.onpointerdown = (event) => {
    if (event.button !== 0 || drag) return;
    drag = { pointerId: event.pointerId, offset: event.clientX - pane.getBoundingClientRect().right };
    divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    resize(event.clientX - pane.getBoundingClientRect().left - drag.offset, true);
  };
  divider.onlostpointercapture = (event) => {
    if (drag?.pointerId === event.pointerId) drag = undefined;
  };
  divider.onkeydown = (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    resize(pane.clientWidth + (event.key === "ArrowLeft" ? -12 : 12), true);
  };

  return (visible: boolean) => {
    pane.hidden = divider.hidden = !visible;
    if (visible) resize();
  };
}

export function attachFolderExplorer(
  pane: HTMLElement,
  divider: HTMLElement,
  panelBar: HTMLElement,
  toggle: HTMLButtonElement,
  tree: HTMLElement,
  actions: Actions,
) {
  const roots = new Map<string, { group: HTMLElement; details: HTMLDetailsElement; load(): void }>();
  const menu = attachContextMenu(pane.querySelector<HTMLElement>("#folder-menu")!);
  const directories = new WeakMap<HTMLDetailsElement, Directory>();
  let folders: readonly string[] | undefined;
  let activeFile: string | null = null;
  const show = attachSidebar(pane, divider, panelBar);
  function setVisible(visible: boolean) {
    if (!visible) menu.close(false);
    show(visible);
    toggle.setAttribute("aria-expanded", String(visible));
    toggle.title = visible ? "Collapse folder sidebar" : "Expand folder sidebar";
    toggle.setAttribute("aria-label", toggle.title);
    if (visible) {
      pane.dispatchEvent(new Event("sidebar-open"));
      for (const root of roots.values()) root.load();
    }
  }
  toggle.onclick = () => setVisible(pane.hidden);
  pane.addEventListener("contextmenu", (event) => event.preventDefault());
  tree.addEventListener("scroll", () => menu.close(true));

  function reloadProject(path: string) {
    const root = roots.get(path);
    if (!root) {
      return;
    }

    for (const details of root.group.querySelectorAll("details")) {
      directories.get(details)?.reload();
    }
  }

  function bindMenu(row: HTMLElement, entry: FolderEntry, root: string) {
    row.setAttribute("aria-haspopup", "menu");
    menu.bind(row, () => {
      const items: [string, () => void][] = [];
      if (entry.folder) {
        items.push(
          ["New File…", () => actions.createItem(root, entry.path, false)],
          ["New Folder…", () => actions.createItem(root, entry.path, true)],
        );
      } else {
        items.push(["Open in Folder", () => actions.openInFolder(entry.path)]);
      }
      items.push([entry.folder ? "Open in File Explorer" : "Show in File Explorer", () => actions.showInExplorer(entry.path)]);
      if (entry.folder) items.push(["Open in Terminal", () => actions.openInTerminal(entry.path)]);
      if (entry.path === root) {
        items.push(["Reload from disk", () => reloadProject(root)]);
      }
      items.push(["Rename…", () => actions.renameItem(root, entry)]);
      if (entry.path === root) items.push(["Close Folder", () => actions.removeFolder(root)]);
      items.push(["Delete…", () => actions.deleteItem(root, entry)]);
      return items;
    });
  }

  function fileButton(entry: FolderEntry, root: string) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "folder-file";
    button.title = displayPath(entry.path);
    button.dataset.pathKey = pathKey(entry.path);
    if (button.dataset.pathKey === activeFile) button.setAttribute("aria-current", "true");
    button.append(...entryLabel(entry));
    button.onclick = (event) => {
      if (event.detail === 2) {
        actions.keepFile(entry.path);
      } else {
        actions.openFile(entry.path);
      }
    };
    button.ondblclick = () => actions.keepFile(entry.path);
    bindMenu(button, entry, root);
    return button;
  }

  function branch(entry: FolderEntry, root: string, ancestors: readonly string[] = []) {
    const details = document.createElement("details");
    const label = document.createElement("summary");
    label.title = displayPath(entry.path);
    label.append(...entryLabel(entry));
    bindMenu(label, entry, root);
    const contents = document.createElement("div");
    contents.className = "folder-contents";
    details.append(label, contents);
    let requested = false;
    let generation = 0;
    let rows = new Map<string, HTMLElement>();
    let pending: Promise<void> | undefined;
    const directory: Directory = {
      path: entry.path,
      read,
      readForReveal: () => pending ?? read(),
      reload() {
        requested = false;
        load();
      },
    };
    directories.set(details, directory);

    function read() {
      const request = readListing().finally(() => {
        if (pending === request) pending = undefined;
      });
      pending = request;
      return request;
    }

    async function readListing() {
      requested = true;
      const request = ++generation;
      const progress = document.createElement("div");
      progress.className = "folder-message";
      progress.setAttribute("role", "status");
      progress.textContent = "Loading…";
      if (!rows.size) contents.replaceChildren(progress);
      try {
        const listing = await invoke<FolderListing>("list_folder", { path: entry.path });
        if (request !== generation) return;
        const key = pathKey(listing.path);
        if (ancestors.includes(key)) throw new Error("This folder links back to a parent.");
        directory.key = key;
        const nextAncestors = [...ancestors, key];
        const children = new Map<string, HTMLElement>();
        listing.entries.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
        for (const child of listing.entries) {
          const key = `${child.folder}:${child.path}`;
          children.set(key, rows.get(key) ?? (child.folder ? branch(child, root, nextAncestors).details : fileButton(child, root)));
        }
        const focused = document.activeElement;
        rows = children;
        if (rows.size) {
          const fragment = document.createDocumentFragment();
          for (const child of rows.values()) fragment.append(child);
          contents.replaceChildren(fragment);
        } else {
          progress.textContent = "Empty folder";
          contents.replaceChildren(progress);
        }
        if (focused instanceof HTMLElement && contents.contains(focused)) focused.focus({ preventScroll: true });
      } catch (error) {
        if (request !== generation) return;
        rows.clear();
        progress.textContent = "Folder unavailable";
        progress.title = String(error);
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.setAttribute("aria-label", `Retry ${entry.name}`);
        retry.onclick = () => {
          label.focus();
          void read();
        };
        contents.replaceChildren(progress, retry);
      }
    }

    function load() {
      if (details.open && !pane.hidden && !requested) void read();
    }

    details.ontoggle = load;
    return { details, load };
  }

  function addRoot(path: string) {
    const group = document.createElement("section");
    group.className = "folder-root";
    const name = displayPath(path).split(/[\\/]/).filter(Boolean).at(-1) ?? displayPath(path);
    const root = branch({ path, name, folder: true }, path);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "folder-remove";
    remove.textContent = "×";
    remove.title = "Close Folder";
    remove.setAttribute("aria-label", `Close folder ${displayPath(path)}`);
    remove.onclick = () => actions.removeFolder(path);
    group.append(root.details, remove);
    tree.append(group);
    roots.set(path, { group, ...root });
  }

  function reveal(path: string) {
    const root = roots.get(path);
    if (!root) return;
    setVisible(true);
    root.group.scrollIntoView({ block: "nearest" });
    return root;
  }

  return {
    setVisible,
    async refresh(path: string, expandPath?: string) {
      const key = pathKey(path);
      const expandKey = expandPath === undefined ? undefined : pathKey(expandPath);
      await Promise.all([...tree.querySelectorAll("details")].map(async (details) => {
        const directory = directories.get(details);
        if (!directory) return;
        const logicalKey = pathKey(directory.path);
        if (logicalKey === expandKey) details.open = true;
        else if (logicalKey !== key && directory.key !== key) return;
        await directory.read();
      }));
    },
    render(paths: readonly string[], activePath?: string) {
      const key = activePath ? pathKey(activePath) : null;
      if (key !== activeFile) {
        activeFile = key;
        for (const file of tree.querySelectorAll<HTMLButtonElement>(".folder-file")) {
          if (file.dataset.pathKey === key) file.setAttribute("aria-current", "true");
          else file.removeAttribute("aria-current");
        }
      }
      if (paths === folders) return;
      const firstFolders = !folders?.length && paths.length > 0;
      folders = paths;
      for (const [path, { group }] of roots) {
        if (paths.includes(path)) continue;
        if (group.contains(document.activeElement)) toggle.focus();
        group.remove();
        roots.delete(path);
      }
      for (const path of paths) {
        if (!roots.has(path)) addRoot(path);
      }
      tree.classList.toggle("is-empty", paths.length === 0);
      if (firstFolders) setVisible(true);
    },
    reveal,
    async revealFile(rootPath: string, path: string): Promise<boolean> {
      const fileKey = pathKey(path);
      const separator = fileKey.startsWith("/") ? "/" : "\\";
      let details = reveal(rootPath)?.details;
      while (details) {
        details.open = true;
        await directories.get(details)!.readForReveal();
        const files = details.querySelectorAll<HTMLButtonElement>(":scope > .folder-contents > .folder-file");
        const file = [...files].find((row) => row.dataset.pathKey === fileKey);
        if (file) {
          file.scrollIntoView({ block: "nearest" });
          file.focus({ preventScroll: true });
          return true;
        }
        details = [...details.querySelectorAll<HTMLDetailsElement>(":scope > .folder-contents > details")]
          .find((child) => fileKey.startsWith(pathKey(directories.get(child)!.path) + separator));
      }
      return false;
    },
  };
}
