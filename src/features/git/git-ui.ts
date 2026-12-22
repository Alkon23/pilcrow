import { git, type Repository } from "./git-data";
import { fileIcon } from "../../shared/file-icon";

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

export function row(...children: (Node | string)[]) {
  const line = node("div", "git-row");
  line.append(...children);
  return line;
}

export function button(text: string, click: () => void, className = "") {
  const element = node("button", className, text);
  element.type = "button";
  element.onclick = click;
  return element;
}

export function splitPath(path: string) {
  const start = path.lastIndexOf("/") + 1;
  return { name: path.slice(start), directory: path.slice(0, start) };
}

export function fileButton(path: string, click: () => void, status = "") {
  const { name, directory } = splitPath(path);
  const file = button("", click, "git-file");
  file.title = path;
  const extension = name.match(/^.+(\.[a-z0-9]{1,6})$/i)?.[1] ?? "";
  const label = node("span", `git-name ${status}`);
  label.append(fileIcon(name), node("span", "", name.slice(0, name.length - extension.length)), extension);
  const dir = node("span", directory.length > 6 ? "git-directory long" : "git-directory");
  const pathText = node("bdi", "", directory);
  pathText.dir = "ltr";
  dir.append(pathText);
  file.append(label, dir);
  if (status) file.setAttribute("aria-label", `${path}, ${status}`);
  return file;
}

export function group(label: string, count?: number) {
  const details = node("details");
  details.open = true;
  const summary = node("summary", "", label);
  if (count !== undefined) summary.append(node("small", "", String(count)));
  details.append(summary);
  return details;
}

export function heading(title: string, detail: string, ...actions: HTMLElement[]) {
  const text = node("div", "git-title");
  text.append(node("small", "", detail), node("h2", "", title));
  const header = row(text, ...actions);
  header.classList.add("git-heading");
  return header;
}

export type MenuItems = [label: string, run: () => void, disabled?: boolean][];
export type BindMenu = (target: HTMLElement, items: MenuItems, click?: boolean) => (event: MouseEvent) => void;
export type Run = (repo: Repository, kind: string, args?: object) => void;

export function operationMessages(kind: string, args: object): [string, string] {
  const count = "paths" in args && Array.isArray(args.paths) ? args.paths.length
    : "changes" in args && Array.isArray(args.changes) ? args.changes.length : 1;
  const files = `${count} file${count === 1 ? "" : "s"}`;
  if (kind === "setIgnored") {
    const group = "ignored" in args && args.ignored ? "Ignored" : "Unstaged";
    return [`Moving ${files} to ${group}`, `${files} moved to ${group}`];
  }
  if (kind === "moveFiles" || kind === "hunk") {
    const stage = "staged" in args && (kind === "hunk" ? !args.staged : args.staged);
    const target = kind === "hunk" ? "hunk" : files;
    return [`${stage ? "Staging" : "Unstaging"} ${target}`, `${target} ${stage ? "staged" : "unstaged"}`];
  }
  if (kind === "finish" && "abort" in args && args.abort) return ["Aborting operation", "Operation aborted"];
  if (kind === "delete" && "force" in args && args.force) return ["Force deleting local branch", "Local branch deleted"];
  if (kind === "updateBranch" && "name" in args) return [`Updating ${args.name}`, `${args.name} is up to date`];
  if (kind === "commit" && "push" in args && args.push) return ["Committing and pushing changes", "Committed and pushed"];
  const messages: Record<string, [string, string]> = {
    fetch: ["Fetching updates", "Fetch complete"], pull: ["Pulling changes", "Pull complete"],
    push: ["Pushing changes", "Push complete"], commit: ["Committing changes", "Commit created"],
    create: ["Creating branch", "Branch created"], switch: ["Checking out branch", "Branch checked out"],
    rename: ["Renaming branch", "Branch renamed"], delete: ["Deleting branch", "Branch deleted"],
    merge: ["Merging changes", "Merge complete"], detach: ["Checking out commit", "Commit checked out"],
    cherryPick: ["Cherry-picking commit", "Cherry-pick complete"], revert: ["Reverting commit", "Commit reverted"],
    range: ["Reverting newer commits", "Newer changes reverted"], finish: ["Applying resolutions", "Resolution complete"],
    revertFiles: [`Reverting ${files}`, `${files} reverted`],
  };
  return messages[kind] ?? [`Running Git ${kind}`, `Git ${kind} complete`];
}

function dialog(title: string, detail: string, action: string, fields: HTMLElement[], submit: () => void) {
  const modal = document.querySelector<HTMLDialogElement>("#git-dialog")!;
  const form = node("form");
  const h = node("h1", "", title);
  h.id = "git-title";
  const buttons = node("div", "dialog-actions");
  const ok = node("button", "primary", action);
  buttons.append(button("Cancel", () => modal.close()), ok);
  form.append(h, node("p", "muted", detail), ...fields, buttons);
  form.onsubmit = event => {
    event.preventDefault();
    modal.close();
    submit();
  };
  modal.replaceChildren(form);
  modal.showModal();
  return ok;
}

export function confirmAction(title: string, detail: string, submit: () => void) {
  dialog(title, detail, title, [], submit);
}

async function branchRefs(repo: Repository) {
  const data = await git(repo.root, "branches");
  return data.trimEnd().split("\n").map(line => line.split("\t")).filter(([ref, symbolic]) => ref && !symbolic);
}

export function branchName(repo: Repository, run: Run, from: string, rename = false) {
  const input = node("input");
  input.value = rename ? from : "";
  input.required = true;
  input.placeholder = "Branch name";
  input.setAttribute("aria-label", "Branch name");
  const field = node("label", "field", "Branch name");
  field.append(input);
  if (rename) {
    dialog("Rename branch", `${repo.name} · ${from}`, "Rename", [field],
      () => run(repo, "rename", { name: from, new: input.value.trim() }));
  } else {
    const source = node("select");
    const namedHead = !repo.status.startsWith("## HEAD (") && !repo.status.startsWith("## No commits yet on ");
    const initialRef = from === "HEAD" && namedHead ? `refs/heads/${repo.branch}` : from;
    const initialLabel = from === "HEAD" ? (namedHead ? repo.branch : "HEAD") : `Selected commit (${from.slice(0, 8)})`;
    source.add(new Option(initialLabel, initialRef));
    source.disabled = true;
    const sourceField = node("label", "field", "Source ref");
    const status = node("small", "muted", "Loading branches…");
    status.setAttribute("role", "status");
    sourceField.append(source);
    const submit = dialog("New branch", repo.name, "Create and check out", [field, sourceField, status],
      () => run(repo, "create", { name: input.value.trim(), from: source.value }));
    submit.disabled = true;
    void branchRefs(repo).then(refs => {
      const local = node("optgroup");
      local.label = "Local branches";
      const remote = node("optgroup");
      remote.label = "Fetched remote branches";
      for (const [ref] of refs) {
        const group = ref.startsWith("refs/heads/") ? local : remote;
        group.append(new Option(ref.replace(/^refs\/(heads|remotes)\//, ""), ref));
      }
      if (refs.some(([ref]) => ref === initialRef)) source.replaceChildren();
      if (local.childElementCount) source.append(local);
      if (remote.childElementCount) source.append(remote);
      source.value = initialRef;
      status.hidden = true;
    }, error => {
      status.textContent = `Could not load branches: ${String(error)}`;
    }).finally(() => {
      source.disabled = false;
      submit.disabled = false;
    });
  }
  input.select();
}

function choosePullMethod(repo: Repository, run: Run) {
  const smart = repo.changes.length > 0;
  const methods = smart ? [
    { name: "Smart Merge", rebase: false, detail: "Stash local changes and untracked files, merge, then restore them." },
    { name: "Smart Rebase", rebase: true, detail: "Stash local changes and untracked files, rebase, then restore them." },
  ] : [
    { name: "Merge", rebase: false, detail: "Keep both histories and create a merge commit if the branches diverged." },
    { name: "Rebase", rebase: true, detail: "Replay local commits on top of incoming changes. Their IDs will change." },
  ];
  let selected = methods[0];
  const choices = methods.map((method, i) => {
    const option = node("label", "git-option");
    const radio = node("input");
    radio.type = "radio";
    radio.name = "method";
    radio.checked = !i;
    radio.onchange = () => {
      selected = method;
      submit.textContent = `Pull with ${method.name.toLowerCase()}`;
    };
    const label = node("span", "", method.name);
    label.append(node("small", "", method.detail));
    option.append(radio, label);
    return option;
  });
  const submit = dialog(`Pull into ${repo.branch}`, `${repo.name} · ↑${repo.ahead} ↓${repo.behind} since last fetch`,
    `Pull with ${selected.name.toLowerCase()}`, choices, () => run(repo, "pull", { rebase: selected.rebase, smart }));
}

function commit(repo: Repository, push: boolean, run: Run) {
  const title = push ? "Commit & Push" : "Commit";
  const files = node("ul", "git-staged");
  for (const change of repo.changes.filter(c => c.staged)) {
    const item = node("li", "", change.path);
    item.prepend(fileIcon(splitPath(change.path).name));
    files.append(item);
  }
  const message = node("textarea");
  message.placeholder = "Commit message";
  message.setAttribute("aria-label", message.placeholder);
  message.rows = 4;
  const submit = dialog(title, `${repo.name} · ${repo.branch} · ${files.childElementCount} staged`, title, [files, message],
    () => run(repo, "commit", { message: message.value.trim(), push }));
  submit.disabled = true;
  message.oninput = () => { submit.disabled = !message.value.trim(); };
  message.focus();
}

export function repositoryMenu(repo: Repository, run: Run, log: () => void, openInBrowser: () => void): MenuItems {
  const blocked = !!repo.operation || !!repo.conflicts.length;
  const empty = !repo.changes.some(c => c.staged);
  const directPull = repo.changes.length === 0 && repo.ahead === 0;
  return [
    ["Open in browser", openInBrowser], 
    ["Show log", log], 
    ["New branch…", () => branchName(repo, run, "HEAD"), blocked],
    ["Fetch", () => run(repo, "fetch")],
    directPull
      ? ["Pull", () => run(repo, "pull", { rebase: false, smart: false }), blocked]
      : ["Pull…", () => choosePullMethod(repo, run), blocked],
    ["Push", () => run(repo, "push"), blocked],
    ["Commit…", () => commit(repo, false, run), blocked || empty],
    ["Commit & Push…", () => commit(repo, true, run), blocked || empty],
  ];
}

export async function branches(repo: Repository, bind: BindMenu, run: Run, jump: (ref: string) => boolean) {
  const tree = node("div", "git-branches");
  const local = group("Local"), remote = group("Remote");
  tree.append(button("New branch…", () => branchName(repo, run, "HEAD")), local, remote);
  for (const [ref, , upstream, inUse] of await branchRefs(repo)) {
    const isRemote = ref.startsWith("refs/remotes/");
    const name = ref.replace(/^refs\/(heads|remotes)\//, "");
    const current = !isRemote && repo.branch === name;
    const item = button(name, () => {}, "git-branch");
    if (isRemote) {
      const start = name.indexOf("/") + 1;
      item.replaceChildren(node("span", "git-remote", name.slice(0, start)), name.slice(start));
    }
    item.title = upstream ? `${name} → ${upstream}` : name;
    item.setAttribute("aria-current", String(current));
    const merge = (squash: boolean) => confirmAction(squash ? "Squash and commit" : "Merge",
      `${name} → ${repo.branch}`, () => run(repo, "merge", { name: ref, squash }));
    const items: MenuItems = [["Check out", () => run(repo, "switch", { name, remote: isRemote }), current]];
    if (!isRemote && !current) {
      items.push(["Update from upstream…", () => confirmAction("Update from upstream",
        `${upstream} → ${name}\n\nFast-forward ${name} without switching branches. If the histories diverged, the branch will stay unchanged.`,
        () => run(repo, "updateBranch", { name, upstream })), !upstream || !!inUse]);
    }
    if (!isRemote) items.push(["Rename…", () => branchName(repo, run, name, true)]);
    items.push(
      [isRemote ? "Delete remote…" : "Delete…", () => confirmAction("Delete branch", name,
        () => run(repo, "delete", { name, remote: isRemote })), current || !!inUse],
      ["Merge into current branch…", () => merge(false), current],
      ["Squash and commit into current branch…", () => merge(true), current],
    );
    const showMenu = bind(item, items, false);
    item.onclick = event => {
      if (!jump(ref)) showMenu(event);
    };
    (isRemote ? remote : local).append(item);
  }
  return tree;
}
