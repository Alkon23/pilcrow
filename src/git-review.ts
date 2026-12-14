import { git, parseConflicts, resolvedText, type Conflict, type Repository, type ReviewFile } from "./git-data";
import { button, confirmAction, heading, node, row, splitPath } from "./git-ui";

export async function readReview(repo: Repository, previous: ReviewFile[] = []) {
  const files: ReviewFile[] = [];
  for (const path of repo.conflicts) {
    try {
      const original = await git(repo.root, "conflict", { path });
      const saved = previous.find(f => f.path === path && f.original === original);
      if (saved) files.push(saved);
      else {
        const conflicts = parseConflicts(original, repo.operation === "rebase");
        if (!conflicts.length) throw new Error("No conflict markers found.");
        files.push({ path, original, conflicts });
      }
    } catch (error) {
      files.push({ path, original: "", conflicts: [], error: String(error) });
    }
  }
  return files;
}

export async function finishReview(repo: Repository, files: ReviewFile[], abort: boolean) {
  if (!abort) {
    for (const file of files) {
      if (file.error || file.conflicts.some(h => !h.resolved)) throw new Error("Resolve all conflicts first.");
      await git(repo.root, "resolve", { path: file.path, original: file.original, result: resolvedText(file) });
    }
  }
  if (repo.operation) await git(repo.root, "finish", { operation: repo.operation, abort });
}

export function reviewView(
  repo: Repository, files: ReviewFile[], index: number, select: (next: number) => void,
  finish: (abort: boolean) => void, stage: (path: string) => void, updateCounts: () => void,
) {
  const operation = repo.operation ?? "resolution";
  const blocks = files.flatMap<{ file: ReviewFile; h?: Conflict }>(file =>
    file.conflicts.length ? file.conflicts.map(h => ({ file, h })) : [{ file }]);
  const { file, h } = blocks[index] ?? {};
  const root = node("div", "git-review");
  const move = (offset: number) => select((index + offset + blocks.length) % blocks.length);
  const prev = button("←", () => move(-1));
  prev.setAttribute("aria-label", "Previous conflict");
  const next = button("Next conflict →", () => move(1));
  prev.disabled = next.disabled = blocks.length < 2;
  root.append(heading(file?.path ?? repo.name, `${repo.name} · ${repo.operation ? `${operation} paused` : "Resolve conflicts"}`, prev, next));
  const body = node("div", "git-scroll");
  const progress = node("strong");
  const steps = node("div", "git-steps");
  const done = button(repo.operation ? `Continue ${operation}` : "Save and stage", () => finish(false), "primary");
  const footer = row(row(progress, steps));
  footer.classList.add("git-bottom");
  if (repo.operation) footer.append(button(`Abort ${operation}…`, () =>
    confirmAction(`Abort ${operation}`, `Discard these resolutions and abort the operation in ${repo.name}?`, () => finish(true))));
  footer.append(done);
  root.append(body, footer);
  const mark = button("", () => {
    if (!h) return;
    h.resolved = !h.resolved;
    update();
    if (!h.resolved) return;
    if (!done.disabled) done.focus();
    else {
      for (let offset = 1; offset <= blocks.length; offset++) {
        if (!blocks[(index + offset) % blocks.length].h?.resolved) return move(offset);
      }
    }
  });
  const badge = node("small");
  function update() {
    const count = blocks.filter(b => b.h?.resolved).length;
    done.disabled = count !== blocks.length;
    progress.textContent = blocks.length ? `${count} of ${blocks.length} resolved` : "Ready to continue";
    steps.replaceChildren(...blocks.map((b, i) => node("i", b.h?.resolved ? "complete" : i === index ? "current" : "")));
    badge.textContent = h?.resolved ? "✓ Resolved" : `Conflict ${index + 1} of ${blocks.length}`;
    mark.textContent = h?.resolved ? "Reopen" : "Mark resolved";
    updateCounts();
  }
  update();
  if (!file) {
    body.append(node("p", "", "All files are staged. Review the staged changes before continuing."));
    return root;
  }
  if (!h) {
    body.append(node("p", "", `${file.error} Resolve this file on disk, then stage the result.`),
      button("Stage resolved file…", () => confirmAction("Stage resolved file", file.path, () => stage(file.path))));
    return root;
  }
  const line = h.start + 1;
  const title = row(node("strong", "", `${splitPath(file.path).name} · Line ${line}`), badge);
  const legend = row(node("span", "git-local", repo.operation === "rebase" ? "L · Replayed local commit" : "L · Local branch"),
    node("span", "git-added", "R · Incoming changes"));
  legend.classList.add("git-legend");
  const context = (lines: string[], first: number) => {
    const box = node("div", "git-context");
    lines.forEach((value, i) => box.append(row(node("span", "", String(first + i)), node("pre", "", value))));
    return box;
  };
  const field = node("textarea");
  field.value = h.result;
  field.id = "git-result";
  field.spellcheck = false;
  field.rows = Math.max(2, Math.min(12, h.result.split("\n").length));
  const { local: localText, incoming: incomingText } = h;
  const local = button("Use local", () => use(localText));
  const incoming = button("Use incoming", () => use(incomingText));
  const combined = [h.local, h.incoming].filter(Boolean).join("\n");
  const both = button("Use both", () => use(combined));
  const hint = node("small");
  function highlight() {
    local.setAttribute("aria-pressed", String(field.value === localText));
    incoming.setAttribute("aria-pressed", String(field.value === incomingText));
    both.setAttribute("aria-pressed", String(field.value === combined));
    hint.textContent = !field.value ? "Empty result removes these lines." : "Review the result before continuing.";
  }
  function use(text: string) {
    field.value = text;
    field.rows = Math.max(2, Math.min(12, text.split("\n").length));
    edit();
  }
  const edit = () => {
    h.result = field.value;
    highlight();
    if (h.resolved) {
      h.resolved = false;
      update();
    }
  };
  field.oninput = edit;
  highlight();
  const source = (short: string, value: string, accept: HTMLButtonElement, color: string) => {
    const sourceRow = row(node("span", "", short), node("pre", "", value || "(removed)"), accept);
    sourceRow.classList.add("git-source", color);
    return sourceRow;
  };
  const output = node("div", "git-output");
  const label = node("label", "", "Result · Editable");
  label.htmlFor = field.id;
  output.append(row(label, both, button("Reset", () => use(h.local))), field);
  body.append(legend, title, context(h.before, line - h.before.length),
    source("L", h.local, local, "git-local"), source("R", h.incoming, incoming, "git-added"),
    output, context(h.after, h.end + 2), row(hint, mark));
  return root;
}
