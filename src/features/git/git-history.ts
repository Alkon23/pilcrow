import type { attachContextMenu } from "../../shared/context-menu";
import { git, type Repository } from "./git-data";
import { drawGraph, parseLog, type Commit } from "./git-graph";
import { branchName, button, confirmAction, heading, node, type MenuItems, type Run } from "./git-ui";

const pageSize = 300;

export function newHistory() {
  return { filter: "all", limit: pageSize, selected: new Set<string>(), scroll: 0, highlightTip: false };
}
type History = ReturnType<typeof newHistory>;

function labels(commit: Commit) {
  const refs = node("span", "git-refs");
  if (commit.head) refs.append(node("span", "git-head", "HEAD"));
  for (const ref of commit.refs) {
    const name = ref.replace(/^refs\/(heads|remotes|tags)\//, "");
    const label = node("span", "", name);
    if (ref.startsWith("refs/remotes/")) {
      const start = name.indexOf("/") + 1;
      label.replaceChildren(node("span", "git-remote", name.slice(0, start)), name.slice(start));
    }
    if (ref.startsWith("refs/tags/")) label.className = "git-tag";
    refs.append(label);
  }
  refs.title = [...refs.children].map(c => c.textContent).join(", ");
  return refs;
}

function filterSelect(data: string, value: string) {
  const select = node("select", "git-filter");
  select.setAttribute("aria-label", "Commit history branches");
  for (const [id, label] of [["all", "All branches"], ["local", "Local branches"], ["remote", "Remote branches"], ["current", "Current branch"]]) {
    select.add(new Option(label, id));
  }
  for (const line of data.split("\n")) {
    const [ref, symbolic] = line.split("\t");
    if (!ref || symbolic) continue;
    select.add(new Option(ref.replace(/^refs\/(heads|remotes)\//, ""), ref));
  }
  select.value = value;
  return select;
}

async function showDetails(repo: Repository, commit: Commit) {
  const modal = document.querySelector<HTMLDialogElement>("#git-dialog")!;
  const title = node("h1", "", commit.subject);
  title.id = "git-title";
  const body = node("pre", "git-details", "Loading commit…");
  const close = button("Close", () => modal.close());
  modal.replaceChildren(title, body, close);
  modal.showModal();
  try {
    body.textContent = await git(repo.root, "commitDetails", { hash: commit.hash });
  } catch (error) {
    body.textContent = String(error);
  }
}

export async function historyView(repo: Repository, menu: ReturnType<typeof attachContextMenu>, run: Run,
  state: History, reload: () => void) {
  const refs = await git(repo.root, "branches");
  const filter = filterSelect(refs, state.filter);
  if (!filter.value) {
    Object.assign(state, newHistory());
    filter.value = state.filter;
  }
  const data = await git(repo.root, "log", { filter: state.filter, limit: state.limit + 1 });
  const commits = parseLog(data);
  const more = commits.length > state.limit;
  if (more) commits.pop();
  const header = heading(repo.name, `${repo.branch} · Commit history`, filter);
  const list = node("div", "git-history");
  const rows = node("div", "git-log-rows");
  const graph = drawGraph(commits);
  const rings = graph.querySelectorAll(".git-dot-selection");
  rows.style.setProperty("--graph-width", `${graph.getAttribute("width")}px`);
  rows.append(graph);
  list.append(rows);
  if (!commits.length) list.append(node("p", "muted", "No commits in this view."));
  const entries: HTMLButtonElement[] = [];
  const selected = state.selected;
  if (state.highlightTip && commits.length) selected.add(commits[0].hash);
  state.highlightTip = false;
  const visible = new Set(commits.map(c => c.hash));
  for (const hash of selected) if (!visible.has(hash)) selected.delete(hash);
  let anchor = commits.findIndex(c => selected.has(c.hash));
  let firstParent = commits.find(c => c.head)?.hash;

  function choose(index: number, ctrl = false, shift = false) {
    const { hash } = commits[index];
    if (!ctrl) selected.clear();
    if (shift && anchor >= 0) {
      for (let i = Math.min(index, anchor); i <= Math.max(index, anchor); i++) selected.add(commits[i].hash);
    } else {
      if (ctrl && selected.has(hash)) selected.delete(hash);
      else selected.add(hash);
      anchor = index;
    }
    entries.forEach((entry, i) => paint(entry, i));
  }

  function paint(entry: HTMLButtonElement, index: number) {
    const active = selected.has(commits[index].hash);
    entry.setAttribute("aria-pressed", String(active));
    rings[index].setAttribute("visibility", active ? "visible" : "hidden");
  }

  function actions(index: number, canRange: boolean): MenuItems {
    const commit = commits[index];
    if (!selected.has(commit.hash)) choose(index);
    const targets = commits.filter(c => selected.has(c.hash));
    const multi = targets.length > 1;
    const apply = (pick: boolean) => {
      // Date order always places children before parents. Replay in reverse
      // order, but undo descendants before undoing their ancestors.
      const ordered = pick ? [...targets].reverse() : targets;
      const label = pick ? "Cherry-pick" : "Revert";
      const detail = ordered.map(c => `${c.hash.slice(0, 8)} · ${c.subject}`).join("\n");
      confirmAction(multi ? `${label} ${targets.length} commits` : label, `${repo.branch}\n\n${detail}`,
        () => run(repo, pick ? "cherryPick" : "revert", { hashes: ordered.map(c => c.hash) }));
    };
    const items: MenuItems = [
      [multi ? "Cherry-pick selected…" : "Cherry-pick…", () => apply(true), targets.some(c => c.head)],
      [multi ? "Revert selected…" : "Revert…", () => apply(false)],
    ];
    if (multi) return items;
    const { hash, subject } = commit;
    items.unshift(["Show details", () => void showDetails(repo, commit)]);
    items.push(
      ["Revert up to this point…", () => confirmAction("Revert newer changes",
        `Keep ${hash.slice(0, 8)} and reverse newer changes on ${repo.branch} in a new commit.`, () => run(repo, "range", { hash })), !canRange],
      ["Check out detached…", () => confirmAction("Check out detached", `${hash.slice(0, 8)} · ${subject}`, () => run(repo, "detach", { hash }))],
      ["New branch here…", () => branchName(repo, run, hash)],
    );
    return items;
  }

  commits.forEach((commit, i) => {
    const { hash, author, date, subject, parents } = commit;
    const onMainline = hash === firstParent;
    if (onMainline) firstParent = parents[0];
    const item = button("", () => {}, "git-entry");
    const refs = labels(commit);
    item.title = [subject, refs.title, `${author} · ${date}`, hash].filter(Boolean).join("\n");
    item.classList.toggle("git-merge", parents.length > 1);
    paint(item, i);
    item.setAttribute("aria-haspopup", "menu");
    item.append(node("span", "git-subject", subject), refs, node("span", "git-author", author),
      node("time", "", date), node("code", "", hash.slice(0, 8)));
    item.onclick = event => choose(i, event.ctrlKey, event.shiftKey);
    item.ondblclick = event => {
      if (!event.ctrlKey && !event.shiftKey) void showDetails(repo, commit);
    };
    item.onkeydown = event => {
      if (event.key === "Enter") {
        event.preventDefault();
        void showDetails(repo, commit);
      }
    };
    menu.bind(item, () => actions(i, onMainline && !commit.head));
    entries.push(item);
    rows.append(item);
  });
  if (more) list.append(button("Load older commits", () => { state.limit += pageSize; reload(); }));
  list.onscroll = () => {
    state.scroll = list.scrollTop;
    menu.close(false);
  };
  function changeFilter(value: string, highlightTip = false) {
    state.filter = value;
    state.limit = pageSize;
    state.scroll = 0;
    selected.clear();
    state.highlightTip = highlightTip;
    reload();
  }
  filter.onchange = () => changeFilter(filter.value);
  function jump(ref: string) {
    const index = commits.findIndex(c => c.refs.includes(ref));
    if (index < 0) {
      changeFilter(ref, true);
      return;
    }
    choose(index);
    entries[index].scrollIntoView({ block: "center", inline: "nearest" });
    entries[index].focus({ preventScroll: true });
  }
  return { header, list, jump };
}
