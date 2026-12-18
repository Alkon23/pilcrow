import { syntaxTree } from "@codemirror/language";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { highlightTree, type Highlighter } from "@lezer/highlight";
import { gitChanges } from "./git/line-markers";
import type { LineChange } from "./git/line-diff";

const rowHeight = 3;
const characterWidth = 0.8;
const inset = 4;
const labelHeight = 12;

function sectionComments(doc: Text) {
  const comments = new Map<number, string>();
  let line = 0;
  for (const text of doc.iterLines()) {
    const label = /^\s*\/\/\s*MARK:(.*)$/.exec(text)?.[1].trim();
    if (label) comments.set(line, label);
    line++;
  }
  return comments;
}

function documentOutline(doc: Text, tree: ReturnType<typeof syntaxTree>, highlight: Highlighter, width: number, height: number) {
  const rows = Math.min(doc.lines, height);
  const columns = Math.max(0, Math.floor((width - inset * 2) / characterWidth));
  const marks = new Map<string, string[]>();

  // Sample at most one line per pixel and only highlight its drawable prefix.
  for (let row = 0; row < rows; row++) {
    const line = doc.line(1 + Math.floor((row + 0.5) * doc.lines / rows));
    const end = line.from + Math.min(line.length, columns);
    const source = doc.sliceString(line.from, end);
    const text = source.replaceAll("\t", "    ").slice(0, columns).trimEnd();
    const start = text.search(/\S/);
    if (start < 0) continue;
    const y = Math.floor((row + 0.5) * height / rows) + 0.5;
    let position = line.from;
    let column = 0;

    function addMark(to: number, classes: string) {
      const next = column + source.slice(position - line.from, to - line.from).replaceAll("\t", "    ").length;
      const left = Math.max(column, start);
      const right = Math.min(next, text.length);
      if (right > left) {
        const x = inset + Math.round(left * characterWidth);
        const length = Math.round(right * characterWidth) - Math.round(left * characterWidth);
        if (length > 0) {
          let segments = marks.get(classes);
          if (!segments) marks.set(classes, segments = []);
          segments.push(`M${x} ${y}h${length}`);
        }
      }
      position = to;
      column = next;
    }

    // When parsing hasn't reached this line, the rest uses the plain-text color.
    if (line.from < tree.length) {
      highlightTree(tree, highlight, (from, to, classes) => {
        addMark(from, "");
        addMark(to, classes);
      }, line.from, Math.min(end, tree.length));
    }
    addMark(end, "");
  }
  return marks;
}

export function attachMinimap(view: EditorView, panel: HTMLElement, highlight: Highlighter) {
  const outline = panel.querySelector(".minimap-text")!;
  const viewport = panel.querySelector(".minimap-viewport")!;
  const labels = panel.querySelector(".minimap-labels")!;
  const stripes = document.createElement("div");
  stripes.className = "minimap-git";
  panel.append(stripes);
  let drawnChanges: LineChange[] | undefined;
  const scroller = view.scrollDOM;
  let drawnDoc: Text | undefined;
  let drawnTree: ReturnType<typeof syntaxTree> | undefined;
  let drawnWidth = 0;
  let drawnHeight = 0;
  let drawnPanelHeight = 0;
  let comments = new Map<number, string>();
  let frame: number | undefined;
  let drag: { pointerId: number; doc: Text; grabOffset: number } | undefined;

  function mapY(screenY: number, height: number) {
    const { doc } = view.state;
    const offset = screenY - view.documentTop;
    const block = view.lineBlockAtHeight(offset);
    const line = doc.lineAt(block.from);
    // Interpolate within the logical line so wrapped lines still track scrolling.
    const fraction = Math.max(0, Math.min(1, (offset - block.top) / Math.max(1, block.height)));
    return (line.number - 1 + fraction) / doc.lines * height;
  }

  function draw() {
    frame = undefined;
    const { doc } = view.state;
    const tree = syntaxTree(view.state);
    const width = panel.clientWidth;
    const panelHeight = panel.clientHeight;
    const height = Math.min(panelHeight, doc.lines * rowHeight);
    if (!width || !height) return;

    const changes = view.state.field(gitChanges, false);
    if (changes !== drawnChanges || drawnHeight !== height || drawnDoc !== doc) {
      const fragment = document.createDocumentFragment();
      const scale = height / doc.lines;
      for (const change of changes ?? []) {
        const stripe = document.createElement("span");
        stripe.className = `git-stripe ${change.kind}${change.staged ? " staged" : ""}`;
        stripe.style.top = `${Math.min(height - 3, change.from * scale)}px`;
        stripe.style.height = `${Math.max(3, (change.to - change.from) * scale)}px`;
        fragment.append(stripe);
      }
      stripes.replaceChildren(fragment);
      drawnChanges = changes;
    }

    // The outline samples rows, so find section comments independently.
    if (drawnDoc !== doc) comments = sectionComments(doc);
    if (drawnDoc !== doc || drawnHeight !== height || drawnPanelHeight !== panelHeight) {
      const fragment = document.createDocumentFragment();
      let nextFreeTop = 0;
      for (const [line, text] of comments) {
        const center = (line + 0.5) / doc.lines * height;
        const top = Math.max(0, Math.min(center - labelHeight / 2, panelHeight - labelHeight));
        if (top < nextFreeTop) continue;
        const label = document.createElement("div");
        label.className = "minimap-label";
        label.style.top = `${top}px`;
        label.style.lineHeight = `${labelHeight}px`;
        label.textContent = text;
        fragment.append(label);
        nextFreeTop = top + labelHeight;
      }
      labels.replaceChildren(fragment);
      drawnPanelHeight = panelHeight;
    }

    if (drawnDoc !== doc || drawnTree !== tree || drawnWidth !== width || drawnHeight !== height) {
      const paths = [];
      for (const [classes, segments] of documentOutline(doc, tree, highlight, width, height)) {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("class", classes);
        path.setAttribute("d", segments.join(" "));
        paths.push(path);
      }
      outline.replaceChildren(...paths);
      drawnDoc = doc;
      drawnTree = tree;
      drawnWidth = width;
      drawnHeight = height;
    }

    const top = scroller.getBoundingClientRect().top;
    const start = mapY(top, height);
    const end = mapY(top + scroller.clientHeight, height);
    const size = Math.max(rowHeight, end - start);
    viewport.setAttribute("y", String(Math.min(start, Math.max(0, height - size))));
    viewport.setAttribute("height", String(Math.min(height, size)));
  }

  function refresh() {
    if (!panel.hidden && frame === undefined) frame = requestAnimationFrame(draw);
  }

  function scrollTo(y: number, height: number) {
    const { doc } = view.state;
    const index = Math.max(0, Math.min(1, y / height)) * doc.lines;
    const line = doc.line(Math.min(doc.lines, Math.floor(index) + 1));
    const block = view.lineBlockAt(line.from);
    const target = view.documentTop + block.top + (index - (line.number - 1)) * block.height;
    const center = scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
    scroller.scrollTop += target - center;
  }

  function endDrag() {
    if (!drag) return;
    if (panel.hasPointerCapture(drag.pointerId)) panel.releasePointerCapture(drag.pointerId);
    drag = undefined;
  }

  scroller.addEventListener("scroll", refresh, { passive: true });
  new ResizeObserver(refresh).observe(panel);
  panel.addEventListener("wheel", (event) => {
    const { deltaMode, deltaY } = event;
    if (event.ctrlKey || !deltaY) return;
    event.preventDefault();

    let pixels = deltaY;
    if (deltaMode === WheelEvent.DOM_DELTA_LINE) pixels *= view.defaultLineHeight;
    if (deltaMode === WheelEvent.DOM_DELTA_PAGE) pixels *= scroller.clientHeight;
    scroller.scrollTop += pixels;
  }, { passive: false });
  panel.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag) return;
    const { doc } = view.state;
    const height = Math.min(panel.clientHeight, doc.lines * rowHeight);
    const y = event.clientY - panel.getBoundingClientRect().top;
    if (y < 0 || y >= height) return;
    event.preventDefault();
    panel.setPointerCapture(event.pointerId);
    const thumb = viewport.getBoundingClientRect();
    const onThumb = event.clientY >= thumb.top && event.clientY < thumb.bottom;
    const center = scroller.getBoundingClientRect().top + scroller.clientHeight / 2;
    // Keep a grabbed thumb in place until the pointer moves. Track clicks jump immediately.
    drag = { pointerId: event.pointerId, doc, grabOffset: onThumb ? y - mapY(center, height) : 0 };
    if (!onThumb) scrollTo(y, height);
  });
  panel.addEventListener("pointermove", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    if (drag.doc !== view.state.doc) {
      endDrag();
      return;
    }
    const height = Math.min(panel.clientHeight, drag.doc.lines * rowHeight);
    const y = event.clientY - panel.getBoundingClientRect().top - drag.grabOffset;
    if (height) scrollTo(y, height);
  });
  panel.addEventListener("lostpointercapture", (event) => {
    if (drag?.pointerId === event.pointerId) drag = undefined;
  });

  return {
    refresh,
    setVisible(visible: boolean) {
      panel.hidden = !visible;
      if (visible) refresh();
      else {
        endDrag();
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = undefined;
        drawnDoc = undefined;
        drawnTree = undefined;
      }
    },
  };
}
