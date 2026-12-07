import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export function attachPreviewScroll(view: EditorView, preview: HTMLElement, body: HTMLElement) {
  const editor = view.scrollDOM;
  let renderedDoc: Text | undefined;
  let anchors: { line: number; element: HTMLElement }[] = [];
  let frame: number | undefined;
  let lastScrollTop = editor.scrollTop;

  function sourceLine(height: number, doc: Text) {
    const block = view.lineBlockAtHeight(height);
    // Include the fraction of a logical line so wrapping still tracks scrolling.
    const fraction = Math.max(0, Math.min(1, (height - block.top) / Math.max(1, block.height)));
    return doc.lineAt(block.from).number - 1 + fraction;
  }

  function sync() {
    frame = undefined;
    if (preview.hidden || !renderedDoc || renderedDoc !== view.state.doc) return;
    const top = editor.scrollTop;
    const remaining = editor.scrollHeight - editor.clientHeight - top;
    const maximum = preview.scrollHeight - preview.clientHeight;
    if (top <= 0 || maximum <= 0) {
      preview.scrollTop = 0;
      return;
    }
    if (remaining <= 1) {
      preview.scrollTop = maximum;
      return;
    }

    const height = editor.getBoundingClientRect().top - view.documentTop;
    const line = sourceLine(height, renderedDoc);
    const lastLine = sourceLine(height + remaining, renderedDoc);

    let low = 0;
    let high = anchors.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (anchors[middle].line <= line) low = middle + 1;
      else high = middle;
    }
    const before = anchors[low - 1];
    const after = anchors[low];
    const origin = preview.getBoundingClientRect().top - preview.scrollTop;
    const startLine = before?.line ?? 0;
    const startTop = before ? before.element.getBoundingClientRect().top - origin : 0;
    // End the last segment at the bottom of both scroll ranges.
    const endAnchor = after && after.line < lastLine ? after : undefined;
    const endLine = endAnchor?.line ?? lastLine;
    const endTop = endAnchor ? endAnchor.element.getBoundingClientRect().top - origin : maximum;
    const fraction = endLine > startLine ? Math.max(0, Math.min(1, (line - startLine) / (endLine - startLine))) : 0;
    preview.scrollTop = startTop + fraction * (endTop - startTop);
  }

  function refresh() {
    if (!preview.hidden && renderedDoc && frame === undefined) frame = requestAnimationFrame(sync);
  }

  editor.addEventListener("scroll", () => {
    const top = editor.scrollTop;
    if (top === lastScrollTop) return;
    lastScrollTop = top;
    refresh();
  }, { passive: true });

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
      anchors = [];
      if (!doc) return;
      for (const element of body.querySelectorAll<HTMLElement>("[data-source-line]")) {
        const line = Number(element.dataset.sourceLine);
        if (line <= (anchors.at(-1)?.line ?? 0)) continue;
        // Fenced code exposes its attributes on the inner code element.
        anchors.push({ line, element: element.closest("pre") ?? element });
      }
      refresh();
    },
  };
}
