import { attachContextMenu } from "../../shared/context-menu";
import { attachSidebar } from "../workspace/folder-explorer";
import { git, openRepositoryInBrowser, scan, type Change, type ChangeGroup, type Repository, type ReviewFile } from "./git-data";
import { finishReview, readReview, reviewView } from "./git-review";
import { branches, button, confirmAction, fileButton, group, heading, node, operationMessages, repositoryMenu, row, type BindMenu, type MenuItems, type Run } from "./git-ui";
import { historyView, newHistory } from "./git-history";
import { attachChangeSelection } from "./git-selection";
import { hasChanges, pathKey, type Workspace } from "../workspace/workspace";
import "./git.css";
import type { LineChange } from "./line-diff";

type Page = { root: string } & (
  | { kind: "diff"; change: Change }
  | { kind: "log"; history: ReturnType<typeof newHistory>; jump?: (ref: string) => void; pending?: string }
  | { kind: "review"; index: number }
);

export function attachGit(workspace: Workspace, hideFolders: () => void, notify: (message: string, error?: boolean) => void,
  showStatus: (message: string) => () => void, refreshMarkers: () => void) {
  const el = (id: string) => document.getElementById(id)!;
  const panel = el("git-panel"), toggle = el("git-toggle"), tree = el("git-repos");
  const view = el("git-view"), tab = el("git-tab"), tabName = tab.querySelector<HTMLButtonElement>(".tab-name")!;
  const sidebar = attachSidebar(panel, el("git-divider"), el("panel-bar"));
  const menu = attachContextMenu(el("git-menu"));
  const refreshButton = el("git-refresh") as HTMLButtonElement;
  let spinTimer = 0;
  const selection = attachChangeSelection(tree, moveChanges);
  const bind: BindMenu = (target, items, click = true) => {
    target.setAttribute("aria-haspopup", "menu");
    const open = menu.bind(target, () => items);
    if (click) target.onclick = open;
    return open;
  };
  let repos: Repository[] = [];
  let page: Page | undefined;
  let activeRoot = "";
  let generation = 0, pageVersion = 0;
  let busy = false, paths = "", timer = 0;
  let fetchedOnOpen = false;
  let fetchRequested = false;
  const fetching = new Map<string, Promise<string>>();
  const branchTrees = new Set<string>();
  const branchPanels = new Map<string, { repo: Repository; content?: HTMLElement }>();
  const expanded = new Map<string, boolean>();
  const reviews = new Map<string, ReviewFile[]>();
  const inputs = () => ({
    folders: workspace.folders,
    files: workspace.tabs.flatMap(({ entry: { backing } }) => backing.kind === "file" ? [backing.path] : []),
  });
  const report = (error: unknown) => notify(String(error), true);

  function display(visible: boolean) {
    const changed = view.hidden === visible;
    view.hidden = !visible;
    el("document-panes").hidden = visible;
    tab.hidden = !page;
    tab.classList.toggle("is-active", visible);
    tabName.setAttribute("aria-pressed", String(visible));
    document.body.classList.toggle("git-visible", visible);
    if (visible && !view.contains(document.activeElement)) view.focus({ preventScroll: true });
    if (changed) renderTree();
  }
  view.tabIndex = -1;
  function close() {
    page = undefined;
    pageVersion++;
    display(false);
    view.replaceChildren();
  }
  tabName.onclick = () => display(true);
  tab.querySelector<HTMLButtonElement>(".tab-close")!.onclick = close;
  el("tabs").addEventListener("click", event => {
    if ((event.target as Element).closest(".tab-name")) display(false);
  });
  function show(open: boolean) {
    if (open) hideFolders();
    sidebar(open);
    toggle.setAttribute("aria-expanded", String(open));
    menu.close(false);
    if (open) {
      if (!fetchedOnOpen && workspace.config.autoFetch) fetchRequested = true;
      void refresh(true);
    }
  }
  toggle.onclick = () => show(panel.hidden);
  el("folders").addEventListener("sidebar-open", () => show(false));
  refreshButton.onclick = async () => {
    if (busy) return;
    fetchRequested = workspace.config.autoFetch;
    refreshMarkers();
    window.clearTimeout(timer);
    window.clearTimeout(spinTimer);
    const started = performance.now();
    refreshButton.classList.add("spinning");
    refreshButton.disabled = true;
    refreshButton.setAttribute("aria-busy", "true");
    const clear = showStatus("Refreshing Git…");
    try {
      if (await refresh(true)) notify("Git refreshed successfully");
    } finally {
      clear();
      refreshButton.removeAttribute("aria-busy");
      refreshButton.disabled = busy;
      spinTimer = window.setTimeout(() => refreshButton.classList.remove("spinning"), Math.max(0, 550 - (performance.now() - started)));
    }
  };
  tree.onscroll = () => menu.close(false);

  function schedule() {
    if (busy || refreshButton.disabled || (panel.hidden && view.hidden)) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(false), 350);
  }

  function fetchRepository(root: string) {
    const key = pathKey(root);
    const pending = fetching.get(key);
    if (pending) return pending;
    const request = git(root, "fetch").finally(() => fetching.delete(key));
    fetching.set(key, request);
    return request;
  }

  async function fetchRepositories(targets: Repository[]) {
    const clear = showStatus("Fetching Git updates…");
    try {
      const results = await Promise.allSettled(targets.map(repo => fetchRepository(repo.root)));
      const failures = results.flatMap((result, i) => result.status === "rejected"
        ? [`${targets[i].name}: ${String(result.reason)}`] : []);
      // Re-scan local refs without requesting another fetch or blocking the workspace queue.
      const refreshed = await refresh(false);
      if (failures.length) {
        report(`Auto-fetch failed · ${failures.join(" · ")}`);
        return false;
      }
      return refreshed;
    } finally {
      clear();
    }
  }

  async function refresh(explicit: boolean, after?: { root: string; kind: string }): Promise<boolean | undefined> {
    if (busy && !after) return;
    const version = ++generation;
    const { folders, files } = inputs();
    paths = JSON.stringify({ folders, files });
    if (!repos.length) tree.replaceChildren(node("p", "muted", "Checking repositories…"));
    try {
      const next = await scan(folders, files);
      if (version !== generation) return;
      const previous = repos;
      repos = next;
      for (const repo of repos) {
        if (!expanded.has(repo.root)) {
          const hasLocalChanges = repo.changes.some(change => changeGroup(repo, change) !== "ignored");
          expanded.set(repo.root, hasLocalChanges || repo.conflicts.length > 0 || !!repo.operation);
        }
      }
      for (const root of branchPanels.keys()) {
        if (!repos.some(repo => repo.root === root)) {
          branchPanels.delete(root);
          branchTrees.delete(root);
        }
      }
      for (const root of reviews.keys()) {
        if (!repos.some(repo => repo.root === root && repo.conflicts.length)) reviews.delete(root);
      }
      const paused = repos.find(r => (after ? r.root === after.root : !page && explicit) && (r.conflicts.length || r.operation));
      if (paused) {
        if (after && paused.operation && paused.conflicts.length && ["merge", "pull", "cherryPick", "revert", "range"].includes(after.kind)) {
          notify(`${paused.name} · Resolve conflicts to continue.`);
        }
        branchTrees.delete(paused.root);
        expanded.set(paused.root, true);
        if (page?.kind !== "review" || page.root !== paused.root) page = { root: paused.root, kind: "review", index: 0 };
      }
      const current = repos.find(r => r.root === page?.root);
      if (page && !current) close();
      else if (current && page) {
        const old = previous.find(r => r.root === current.root);
        if (page.kind === "review" && !current.operation && !current.conflicts.length) close();
        else if (explicit || after || page.kind === "diff" || old?.status !== current.status || old?.operation !== current.operation) {
          await openPage(page, !!paused || !view.hidden);
        }
      }
      if (version === generation) {
        renderTree();
        if (fetchRequested && !busy) {
          fetchRequested = false;
          if (workspace.config.autoFetch && repos.length) {
            fetchedOnOpen = true;
            return fetchRepositories(repos);
          }
        }
        return true;
      }
    } catch (error) {
      if (version === generation) {
        tree.replaceChildren(node("p", "form-error", String(error)));
        report(error);
      }
    }
  }

  const run: Run = (repo, kind, args = {}) => {
    if (busy) return;
    busy = true;
    generation++;
    menu.close(false);
    tree.inert = view.inert = true;
    refreshButton.disabled = true;
    const [progress, complete] = operationMessages(kind, args);
    const clear = showStatus(`${repo.name} · ${progress}…`);
    void workspace.run(async () => {
      let unmergedBranch: string | undefined;
      try {
        const prefix = pathKey(`${repo.root}/`);
        const unstaging = kind === "moveFiles" && "staged" in args && !args.staged;
        if (!unstaging && !["branches", "fetch", "updateBranch", "push", "commit", "rename", "delete", "setIgnored"].includes(kind) &&
          workspace.tabs.some(t => t.entry.backing.kind === "file" && pathKey(t.entry.backing.path).startsWith(prefix) && hasChanges(t))) {
          throw new Error(`Save unsaved files in ${repo.name} before ${progress.toLowerCase()}.`);
        }
        if (kind === "finish") {
          await finishReview(repo, reviews.get(repo.root) ?? [], "abort" in args && !!args.abort);
          reviews.delete(repo.root);
        } else if (kind === "fetch") await fetchRepository(repo.root);
        else await git(repo.root, kind, args);
        notify(`${repo.name} · ${complete}`);
      } catch (error) {
        // Git emits this exact diagnostic in the C locale. Other failures
        // (e.g. a checked-out branch or a failed remote push) must not offer force.
        const [message] = String(error).split(/\r?\n/, 1);
        const rejectedBranch = /^error: the branch '(.+)' is not fully merged\.?$/i.exec(message)?.[1];
        if (kind === "delete" && "remote" in args && args.remote === false &&
          !("force" in args && args.force) && "name" in args && rejectedBranch && rejectedBranch === args.name) {
          unmergedBranch = rejectedBranch;
        } else report(error);
      } finally {
        clear();
        try {
          await refresh(false, { root: repo.root, kind });
          await workspace.refreshFiles(null);
          refreshMarkers();
        } finally {
          busy = false;
          refreshButton.disabled = false;
          tree.inert = view.inert = false;
          if (paths !== JSON.stringify(inputs())) schedule();
        }
      }
      if (unmergedBranch) {
        const name = unmergedBranch;
        confirmAction("Force delete local branch", `${repo.name} · ${name}\n\nGit could not verify that this branch was fully merged. Commits reachable only from this branch may be lost.`,
          () => run(repo, "delete", { name, remote: false, force: true }));
      }
    });
  };

  function section(key: string, title: string, count?: number, defaultOpen = true) {
    const details = group(title, count);
    details.open = expanded.get(key) ?? defaultOpen;
    details.ontoggle = () => {
      if (details.isConnected) expanded.set(key, details.open);
    };
    return details;
  }

  function moveFiles(repo: Repository, paths: string[], staged: boolean) {
    if (paths.length) run(repo, "moveFiles", { paths, staged });
  }

  function moveChanges(repo: Repository, paths: string[], from: ChangeGroup, to: ChangeGroup) {
    if (!paths.length) return;
    if (from === "ignored" || to === "ignored") run(repo, "setIgnored", { paths, ignored: to === "ignored" });
    else moveFiles(repo, paths, to === "staged");
  }

  function changeGroup(repo: Repository, change: Change): ChangeGroup {
    return change.staged ? "staged" : repo.ignored.has(change.path) ? "ignored" : "unstaged";
  }

  const changeTitles = { staged: "Staged", unstaged: "Unstaged", ignored: "Ignored" };

  function revertFile(repo: Repository, change: Change) {
    const { path, staged, code } = change;
    const detail = code === "?" ? "Move this untracked file to the Recycle Bin."
      : code === "A" && staged ? "Remove this addition from staging and move the file to the Recycle Bin."
      : staged ? "Discard the staged changes from this file. Separate unstaged edits will be kept."
      : "Discard the unstaged changes and restore the file from the index. Staged changes will be kept.";
    confirmAction("Revert file", `${repo.name} · ${path}\n\n${detail}`, () => run(repo, "revertFiles", { changes: [change] }));
  }

  function bulkMenu(repo: Repository, changes: Change[], kind: ChangeGroup, scope: "all" | "selected"): MenuItems {
    const paths = changes.map(c => c.path);
    const revert = () => {
      const count = `${changes.length} ${kind} file${changes.length === 1 ? "" : "s"}`;
      const added = changes.some(c => c.code === "?" || c.code === "A");
      const detail = `Discard changes in ${count} in ${repo.name}?` +
        (added ? " New files will be moved to the Recycle Bin." : "") + `\n\n${paths.join("\n")}`;
      confirmAction(`Revert ${scope}`, detail, () => run(repo, "revertFiles", { changes }));
    };
    const items: MenuItems = kind === "ignored"
      ? [[`Move ${scope} to Unstaged`, () => moveChanges(repo, paths, kind, "unstaged"), !paths.length]]
      : [
        [`${kind === "staged" ? "Unstage" : "Stage"} ${scope}`, () => moveFiles(repo, paths, kind !== "staged"), !paths.length],
        [`Ignore ${scope}`, () => moveChanges(repo, paths, kind, "ignored"), !paths.length || !!repo.operation],
      ];
    items.push([`Revert ${scope}…`, revert, !paths.length]);
    return items;
  }

  function changeRow(repo: Repository, change: Change, list: HTMLElement) {
    const { path, staged, code } = change;
    const kind = changeGroup(repo, change);
    const deleted = code === "D" || (staged && repo.changes.some(c => c.path === path && !c.staged && c.code === "D"));
    const openFile = () => {
      if (deleted) return;
      const fullPath = `${repo.root.replace(/\/$/, "")}/${path}`;
      void workspace.run(async () => {
        await workspace.openFiles([fullPath]);
        const tab = workspace.findFile(fullPath);
        if (tab && tab === workspace.active) {
          workspace.keepFile(fullPath);
          display(false);
        }
      });
    };
    const diff = () => {
      if (direct) {
        tree.querySelector(".git-changes [aria-current]")?.removeAttribute("aria-current");
        file.setAttribute("aria-current", "true");
        tree.querySelector(".git-repo > summary.current")?.classList.remove("current");
        file.closest(".git-repo")?.querySelector("summary")?.classList.add("current");
      }
      void openPage({ root: repo.root, kind: "diff", change });
    };
    const file = fileButton(path, diff, code === "D" ? "deleted" : ["A", "?"].includes(code) ? "added" : "modified");
    const direct = !view.hidden && page?.kind === "diff";
    if (direct && page?.kind === "diff" && page.root === repo.root && page.change.path === path && page.change.staged === staged) {
      file.setAttribute("aria-current", "true");
    }
    const selected = selection.bind(file, list, diff, direct, openFile);
    file.setAttribute("aria-haspopup", "menu");
    menu.bind(file, () => {
      const changes = selected();
      if (changes.length > 1) return bulkMenu(repo, changes, kind, "selected");
      const items: MenuItems = [
        ["Open file", openFile, deleted],
        ["Show diff", diff],
      ];
      if (kind === "ignored") items.push(["Move to Unstaged", () => moveChanges(repo, [path], kind, "unstaged")]);
      else items.push(
        [staged ? "Unstage file" : "Stage file", () => moveFiles(repo, [path], !staged)],
        ["Ignore file", () => moveChanges(repo, [path], kind, "ignored"), !!repo.operation],
      );
      items.push(["Revert file…", () => revertFile(repo, change)]);
      return items;
    });
    return file;
  }

  function branchPanel(repo: Repository) {
    const { root } = repo;
    const previous = branchPanels.get(root);
    // A scan gives us a new repository snapshot. Ordinary sidebar renders
    // reuse the existing list (or its pending request) without another Git call.
    if (previous?.repo === repo) return previous.content;
    const panel = { repo, content: previous?.content };
    branchPanels.set(root, panel);
    void branches(repo, bind, run, ref => {
      if (view.hidden || page?.kind !== "log") return false;
      if (page.root !== root) void openPage({ root, kind: "log", history: newHistory(), pending: ref });
      else if (page.jump) page.jump(ref);
      else page.pending = ref;
      return true;
    }).then(result => {
      if (branchPanels.get(root) !== panel) return;
      const groups = panel.content?.querySelectorAll("details");
      result.querySelectorAll("details").forEach((group, i) => {
        if (groups?.[i]) group.open = groups[i].open;
      });
      panel.content = result;
      if (branchTrees.has(root)) renderTree();
    }, error => {
      if (branchPanels.get(root) !== panel) return;
      branchPanels.delete(root);
      branchTrees.delete(root);
      report(error);
      renderTree();
    });
    return panel.content;
  }

  function renderTree() {
    selection.cancel();
    const scroll = tree.scrollTop;
    const fragment = document.createDocumentFragment();
    if (!repos.length) fragment.append(node("p", "muted", "Open a folder or file in a Git repository."));
    for (const repo of repos) {
      const { root, operation } = repo;
      const details = section(root, "");
      details.className = "git-repo";
      const summary = details.querySelector("summary")!;
      summary.title = root;
      const label = node("span", "git-repo-name");
      label.append(node("strong", "", repo.name), node("small", "", `${repo.branch} · From open ${repo.folder ? "folder" : "file"}`));
      const more = button("⋯", () => {}, "icon-button");
      more.setAttribute("aria-label", `${repo.name} actions`);
      const actions = repositoryMenu(repo, run,
        () => void openPage({ root, kind: "log", history: newHistory() }),
        () => void openRepositoryInBrowser(root).catch(report));
      bind(summary, actions, false);
      bind(more, actions);
      const counts = row(node("span", repo.ahead ? "pending" : "", `↑${repo.ahead}`), node("span", repo.behind ? "pending" : "", `↓${repo.behind}`));
      counts.title = `${repo.ahead} to push · ${repo.behind} to pull`;
      summary.append(label, counts, more);
      if (root === (activeRoot || repos[0].root)) summary.classList.add("current");
      const paused = operation || repo.conflicts.length;
      const showingBranches = !paused && branchTrees.has(root);
      const branchList = showingBranches ? branchPanel(repo) : undefined;
      if (paused) {
        const review = (index: number) => void openPage({ root, kind: "review", index });
        details.append(button(operation ? `${operation} paused` : "Resolve conflicts", () => review(0), "git-paused"));
        const files = reviews.get(root);
        const conflicts = section(`${root}:conflicts`, "Conflicts", repo.conflicts.length);
        let offset = 0;
        for (const path of repo.conflicts) {
          const file = files?.find(f => f.path === path);
          const start = offset;
          const first = file?.conflicts.findIndex(h => !h.resolved) ?? 0;
          const item = fileButton(path, () => review(start + Math.max(0, first)));
          offset += file?.conflicts.length || 1;
          if (page?.kind === "review" && page.root === root && page.index >= start && page.index < offset) item.setAttribute("aria-current", "true");
          const left = file?.conflicts.filter(h => !h.resolved).length;
          item.append(node("span", "pending", file?.error || !file ? "!" : String(left || "✓")));
          conflicts.append(item);
        }
        if (repo.conflicts.length) details.append(conflicts);
      } else {
        const modes = ["Changes", "Branches"].map((name, i) => {
          const mode = button(name, () => {
            activeRoot = root;
            if (i) branchTrees.add(root);
            else branchTrees.delete(root);
            renderTree();
          });
          mode.setAttribute("aria-pressed", String(branchTrees.has(root) === !!i));
          if (i && showingBranches && !branchList) mode.setAttribute("aria-busy", "true");
          return mode;
        });
        details.append(row(...modes));
      }
      if (branchList) {
        details.append(branchList);
      } else {
        for (const kind of ["staged", "unstaged", "ignored"] as const) {
          const changes = repo.changes.filter(change => changeGroup(repo, change) === kind);
          const list = section(`${root}:${kind}`, changeTitles[kind], changes.length, kind !== "ignored");
          selection.group(list, { repo, kind, changes });
          bind(list.querySelector("summary")!, bulkMenu(repo, changes, kind, "all"), false);
          if (!changes.length) list.append(node("small", "git-empty", "No files"));
          for (const change of changes) list.append(changeRow(repo, change, list));
          details.append(list);
        }
      }
      fragment.append(details);
    }
    tree.replaceChildren(fragment);
    tree.scrollTop = scroll;
  }

  async function openPage(target: Page, visible = true) {
    const repo = repos.find(r => r.root === target.root);
    if (!repo) return;
    const version = ++pageVersion;
    // Keep the clicked row mounted between clicks so the browser can deliver dblclick.
    const switchingDiff = !view.hidden && page?.kind === "diff" && target.kind === "diff";
    page = target;
    activeRoot = repo.root;
    el("git-status").textContent = `${repo.name} · ${repo.branch}`;
    tabName.textContent = target.kind === "review" ? "Resolve conflicts" : target.kind === "log" ? "Git log" : "Git diff";
    if (visible) display(true);
    if (!switchingDiff) renderTree();
    try {
      if (target.kind === "review") {
        const files = await readReview(repo, reviews.get(repo.root));
        if (version !== pageVersion) return;
        reviews.set(repo.root, files);
        const select = (index: number) => {
          target.index = index;
          view.replaceChildren(reviewView(repo, files, index, select, abort => run(repo, "finish", { abort }),
            path => moveFiles(repo, [path], true), renderTree));
        };
        select(Math.min(target.index, Math.max(0, files.reduce((n, file) => n + (file.conflicts.length || 1), 0) - 1)));
      } else if (target.kind === "log") {
        target.jump = undefined;
        const { header, list, jump } = await historyView(repo, menu, run, target.history, () => {
          if (page === target) void openPage(target);
        });
        if (version !== pageVersion) return;
        view.replaceChildren(header, list);
        list.scrollTop = target.history.scroll;
        target.jump = jump;
        if (target.pending) {
          const ref = target.pending;
          target.pending = undefined;
          jump(ref);
        }
      } else {
        const change = repo.changes.find(c => c.path === target.change.path && c.staged === target.change.staged)
          ?? repo.changes.find(c => c.path === target.change.path);
        if (!change) return close();
        target.change = change;
        const { path, staged } = change;
        const kind = changeGroup(repo, change);
        const options = { path, staged, untracked: change.code === "?" };
        const diff = await git(repo.root, "diff", options);
        if (version !== pageVersion) return;
        const action = staged ? "Unstage" : "Stage";
        const whole = kind === "ignored"
          ? button("Move to Unstaged", () => moveChanges(repo, [path], kind, "unstaged"))
          : button(`${action} file`, () => moveFiles(repo, [path], !staged));
        const content = node("div", "git-scroll");
        const [header, ...hunks] = diff.split("\n@@ ");
        if (!hunks.length) content.append(node("pre", "", header || "No text changes."));
        hunks.forEach((hunk, index) => {
          const [range, ...lines] = hunk.split("\n");
          const patch = node("section", "git-hunk");
          const header = row(node("code", "", `@@ ${range}`));
          if (kind !== "ignored") header.append(button(`${action} hunk`, () => run(repo, "hunk", { ...options, diff, index })));
          patch.append(header);
          const code = node("pre");
          for (const line of lines) {
            if (line) code.append(node("span", line.startsWith("+") ? "git-added" : line.startsWith("-") ? "git-deleted" : "", line));
          }
          patch.append(code);
          content.append(patch);
        });
        const revert = button("Revert file…", () => revertFile(repo, change));
        view.replaceChildren(heading(path, `${repo.name} · ${changeTitles[kind]}`, revert, whole), content);
        if (!switchingDiff) renderTree();
      }
    } catch (error) {
      if (version === pageVersion) view.replaceChildren(node("p", "form-error", String(error)));
    }
  }

  let active = workspace.active;
  return {
    async toggleLineStage(change: LineChange) {
      const tab = workspace.active;
      const backing = tab?.entry.backing;
      if (!tab || backing?.kind !== "file") return;
      if (busy) return notify("Wait for the current Git operation to finish.", true);
      const file = backing.path;
      const { staged, indexLine, before, after } = change;
      busy = true;
      generation++;
      try {
        await workspace.run(async () => {
          if (!staged && hasChanges(tab)) throw new Error("Save this file before staging the change.");
          const [repo] = await scan([], [file]);
          const entry = repo?.changes.find(c => c.staged === staged && pathKey(`${repo.root}/${c.path}`) === pathKey(file));
          if (!entry) throw new Error("Git changes have shifted. Reopen the change and try again.");
          await git(repo.root, "lineHunk", {
            path: entry.path, staged, untracked: entry.code === "?", start: indexLine, before, after,
          });
          notify(staged ? "Change unstaged" : "Change staged");
        });
      } finally {
        busy = false;
        refreshMarkers();
        schedule();
      }
    },
    get visible() { return !view.hidden; },
    close,
    document: () => display(false),
    cycle(direction: number) {
      if (!page) return false;
      const end = direction > 0 ? workspace.tabs.at(-1) : workspace.tabs[0];
      if (view.hidden) {
        if (workspace.active !== end) return false;
        display(true);
      } else {
        const next = direction > 0 ? workspace.tabs[0] : workspace.tabs.at(-1);
        if (next) {
          display(false);
          void workspace.run(() => workspace.select(next));
        }
      }
      return true;
    },
    changed() {
      if (active !== workspace.active) {
        active = workspace.active;
        display(false);
      }
      if ((!panel.hidden || !view.hidden) && paths !== JSON.stringify(inputs())) schedule();
    },
    schedule,
  };
}
