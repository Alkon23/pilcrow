export type Commit = {
  hash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
  refs: string[];
  head: boolean;
};

export function parseLog(data: string): Commit[] {
  if (!data) return [];
  return data.trimEnd().split("\n").map(line => {
    const [hash, parents, author, date, subject, decorations] = line.split("\0");
    const labels = decorations.split(", ");
    const head = labels.some(label => label === "HEAD" || label.startsWith("HEAD -> "));
    const refs = labels.map(label => label.replace(/^HEAD -> /, "").replace(/^tag: /, ""))
      .filter(ref => ref.startsWith("refs/") && !/^refs\/remotes\/.+\/HEAD$/.test(ref));
    return { hash, parents: parents ? parents.split(" ") : [], author, date, subject, refs, head };
  });
}

const colors = ["--string", "--keyword", "--property", "--number", "--accent-text", "--type"];
const rowHeight = 26;
const x = (lane: number) => 12 + lane * 16;
const y = (row: number) => row * rowHeight + rowHeight / 2;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

type Lane = { hash: string; from: number; row: number; dashed: boolean };

// Each lane waits for a parent, not a branch name: merged branches often
// have no ref left. Multiple lanes can converge on the same ancestor.
export function drawGraph(commits: Commit[]) {
  const lanes: (Lane | undefined)[] = [];
  const graph = svg("svg", { class: "git-graph", "aria-hidden": "true", height: commits.length * rowHeight });
  const dots = svg("g", {});
  const freeLane = () => {
    const free = lanes.indexOf(undefined);
    return free < 0 ? lanes.length : free;
  };
  const color = (lane: number) => `var(${colors[lane % colors.length]})`;
  function connect(edge: Lane, lane: number, to: number, row: number) {
    const start = y(edge.row), end = y(row);
    const turn = Math.min(rowHeight, (end - start) / 2);
    const path = svg("path", {
      d: `M${x(edge.from)} ${start} L${x(lane)} ${start + turn} V${end - turn} L${x(to)} ${end}`,
      fill: "none", stroke: color(lane), "stroke-width": 1.75, "stroke-linejoin": "round",
    });
    if (edge.dashed) path.setAttribute("stroke-dasharray", "4 3");
    graph.append(path);
  }
  commits.forEach((commit, row) => {
    const incoming = lanes.flatMap((lane, i) => lane?.hash === commit.hash ? [i] : []);
    const lane = incoming.find(i => !lanes[i]!.dashed) ?? incoming[0] ?? freeLane();
    const dashed = !commit.head && !!lanes[lane]?.dashed;
    if (lane === lanes.length) lanes.push(undefined);
    for (const i of incoming) {
      connect(lanes[i]!, i, lane, row);
      lanes[i] = undefined;
    }
    const cx = x(lane), cy = y(row), merge = commit.parents.length > 1;
    dots.append(svg("circle", { class: "git-dot-selection", cx, cy, r: commit.head ? 10 : 7, fill: "none", stroke: "var(--text)", "stroke-width": 1.5 }));
    if (commit.head) dots.append(svg("circle", { cx, cy, r: 7, fill: "var(--surface)", stroke: "var(--accent-fill)", "stroke-width": 2 }));
    dots.append(svg("circle", {
      cx, cy, r: merge ? 4 : 3.25, stroke: color(lane), "stroke-width": merge ? 2 : 1,
      fill: merge ? "var(--surface)" : color(lane),
    }));
    commit.parents.forEach((hash, i) => {
      lanes[i === 0 ? lane : freeLane()] = { hash, from: lane, row, dashed: dashed || i > 0 };
    });
  });
  // Continue truncated ancestry down to the edge of the loaded page.
  lanes.forEach((edge, lane) => {
    if (edge) connect(edge, lane, lane, commits.length);
  });
  graph.append(dots);
  graph.setAttribute("width", String(x(Math.max(1, lanes.length)) - 4));
  return graph;
}
