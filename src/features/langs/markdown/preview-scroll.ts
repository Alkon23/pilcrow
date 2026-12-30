import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

type Pane = "source" | "preview";

export function attachPreviewScroll(view: EditorView, preview: HTMLElement, body: HTMLElement, editorPane: HTMLElement) {
  const editor = view.scrollDOM;
  const panes = { source: editor, preview };
  const lastTop = { source: editor.scrollTop, preview: preview.scrollTop };
  let renderedDoc: Text | undefined;
  let anchors: { line: number; element: HTMLElement }[] = [];
  let frame: number | undefined;
  let scrollFrom: Pane = "source";
  let previewDrivenSourceHeight: number | undefined;

  function mappedTop(doc: Text, from: Pane, to: Pane) {
    const top = panes[from].scrollTop;
    const end = {
      source: editor.scrollHeight - editor.clientHeight,
      preview: preview.scrollHeight - preview.clientHeight,
    };
    if (top <= 0 || end[to] <= 0) return 0;
    if (end[from] - top <= 1) return end[to];

    const sourceOrigin = editor.getBoundingClientRect().top + editor.clientTop - editor.scrollTop;
    const previewOrigin = preview.getBoundingClientRect().top + preview.clientTop - preview.scrollTop;
    let before = { source: 0, preview: 0 };
    let after = end;

    // Both directions use the same pairs. Once either pane runs out of room
    // for a block at its top edge, interpolate to the bottom of both panes.
    let low = 0;
    let high = anchors.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const { line, element } = anchors[middle];
      const point = {
        source: view.documentTop + view.lineBlockAt(doc.line(line).from).top - sourceOrigin,
        preview: element.getBoundingClientRect().top - previewOrigin,
      };
      if (point.source >= end.source || point.preview >= end.preview) {
        high = middle;
      } else if (point[from] <= top) {
        before = point;
        low = middle + 1;
      } else {
        after = point;
        high = middle;
      }
    }

    const fraction = (top - before[from]) / (after[from] - before[from]);
    return before[to] + fraction * (after[to] - before[to]);
  }

  function sync() {
    frame = undefined;
    const from = scrollFrom;
    scrollFrom = "source";
    if (editorPane.hidden || preview.hidden || !renderedDoc || renderedDoc !== view.state.doc) return;
    const to = from === "source" ? "preview" : "source";
    const target = panes[to];
    const previousTop = target.scrollTop;
    target.scrollTop = mappedTop(renderedDoc, from, to);
    // Record the browser's rounded/clamped position to ignore our own scroll event.
    lastTop[to] = target.scrollTop;
    previewDrivenSourceHeight = to === "source" && lastTop.source !== previousTop ? editor.scrollHeight : undefined;
  }

  function refresh() {
    if (!editorPane.hidden && !preview.hidden && renderedDoc && frame === undefined) frame = requestAnimationFrame(sync);
  }

  function watchScroll(pane: Pane) {
    const element = panes[pane];
    element.addEventListener("scroll", () => {
      const top = element.scrollTop;
      if (top === lastTop[pane]) return;
      lastTop[pane] = top;
      if (editorPane.hidden || preview.hidden || !renderedDoc || renderedDoc !== view.state.doc) return;
      scrollFrom = pane;
      // Wrapped lines can be remeasured after a jump. Keep the preview in
      // place while the editor corrects its scroll position for that layout.
      if (pane === "source" && previewDrivenSourceHeight !== undefined
        && editor.scrollHeight !== previewDrivenSourceHeight) scrollFrom = "preview";
      refresh();
    }, { passive: true });
  }

  watchScroll("source");
  watchScroll("preview");

  const resize = new ResizeObserver(refresh);
  resize.observe(preview);
  resize.observe(body);

  return {
    refresh,
    hasDocument(doc: Text) {
      return renderedDoc === doc;
    },
    setDocument(doc: Text | undefined) {
      renderedDoc = doc;
      scrollFrom = "source";
      previewDrivenSourceHeight = undefined;
      lastTop.source = editor.scrollTop;
      lastTop.preview = preview.scrollTop;
      anchors = [];
      if (!doc) return;
      for (const element of body.querySelectorAll<HTMLElement>("[data-source-line]")) {
        const line = Number(element.dataset.sourceLine) + 1;
        if (line <= (anchors.at(-1)?.line ?? 1)) continue;
        // Fenced code exposes its attributes on the inner code element.
        anchors.push({ line, element: element.closest("pre") ?? element });
      }
      refresh();
    },
  };
}
