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
  if (kind === "moveFiles" || kind === "hunk") {
    const stage = "staged" in args && (kind === "hunk" ? !args.staged : args.staged);
    const target = kind === "hunk" ? "hunk" : files;
    return [`${stage ? "Staging" : "Unstaging"} ${target}`, `${target} ${stage ? "staged" : "unstaged"}`];
  }
  if (kind === "finish" && "abort" in args && args.abort) return ["Aborting operation", "Operation aborted"];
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

export function branchName(repo: Repository, run: Run, from: string, rename = false) {
  const input = node("input");
  input.value = rename ? from : "";
  input.required = true;
  input.placeholder = "Branch name";
  input.setAttribute("aria-label", "Branch name");
  const field = node("label", "field", "Branch name");
  field.append(input);
  dialog(rename ? "Rename branch" : "New branch", `${repo.name} · ${from}`, rename ? "Rename" : "Create and check out", [field], () => {
    if (rename) run(repo, "rename", { name: from, new: input.value.trim() });
    else run(repo, "create", { name: input.value.trim(), from });
  });
  input.select();
}

function pull(repo: Repository, run: Run) {
  const choices = ["Merge", "Rebase"].map((method, i) => {
    const option = node("label", "git-option");
    const radio = node("input");
    radio.type = "radio";
    radio.name = "method";
    radio.checked = !i;
    radio.onchange = () => { submit.textContent = `Pull with ${method.toLowerCase()}`; };
    const label = node("span", "", method);
    label.append(node("small", "", i ? "Replay local commits on top of incoming changes. Their IDs will change." :
      "Keep both histories and create a merge commit if the branches diverged."));
    option.append(radio, label);
    return option;
  });
  const submit = dialog(`Pull into ${repo.branch}`, `${repo.name} · ↑${repo.ahead} ↓${repo.behind} since last fetch`,
    "Pull with merge", choices, () => run(repo, "pull", { rebase: choices[1].querySelector("input")!.checked }));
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
  return [
    ["Open in browser", openInBrowser], 
    ["Show log", log], 
    ["New branch…", () => branchName(repo, run, "HEAD"), blocked],
    ["Fetch", () => run(repo, "fetch")], ["Pull…", () => pull(repo, run), blocked],
    ["Push", () => run(repo, "push"), blocked],
    ["Commit…", () => commit(repo, false, run), blocked || empty],
    ["Commit & Push…", () => commit(repo, true, run), blocked || empty],
  ];
}

export async function branches(repo: Repository, bind: BindMenu, run: Run, jump: (ref: string) => boolean) {
  const tree = node("div", "git-branches");
  const local = group("Local"), remote = group("Remote");
  tree.append(button("New branch…", () => branchName(repo, run, "HEAD")), local, remote);
  const data = await git(repo.root, "branches");
  for (const line of data.trimEnd().split("\n")) {
    const [ref, symbolic, upstream] = line.split("\t");
    if (!ref || symbolic) continue;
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
    if (!isRemote) items.push(["Rename…", () => branchName(repo, run, name, true)]);
    items.push(
      [isRemote ? "Delete remote…" : "Delete…", () => confirmAction("Delete branch", name,
        () => run(repo, "delete", { name, remote: isRemote })), current],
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
