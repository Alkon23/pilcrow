import { getSearchQuery, searchPanelOpen, type SearchQuery } from "@codemirror/search";
import { EditorView, type ViewUpdate } from "@codemirror/view";

type Match = { from: number; to: number };

export function attachSearchMarkers(view: EditorView) {
  const rail = document.createElement("div");
  rail.className = "search-markers";
  rail.hidden = true;
  const active = document.createElement("div");
  active.className = "active-match";
  view.dom.append(rail);

  let query: SearchQuery | undefined;
  let documentText = view.state.doc;
  let rows = new Map<number, Match>();
  let height = 0;
  let frame = 0;
  let scanFrame = 0;

  function rowAt(position: number) {
    const line = documentText.lineAt(position).number;
    return Math.round((line - 1) * (height - 4) / Math.max(1, documentText.lines - 1));
  }

  function highlight() {
    const { from, to } = view.state.selection.main;
    const row = rowAt(from);
    const match = rows.get(row);
    active.hidden = true;
    if (!match || !query) return;
    // Many matches can share one pixel, including several on a single line.
    if (match.from !== from || match.to !== to) {
      if (from === to) return;
      const selected = query.getCursor(view.state, from, to).next();
      if (selected.done || selected.value.from !== from || selected.value.to !== to) return;
    }
    active.hidden = false;
    active.style.top = `${row}px`;
  }

  function draw() {
    const markers = document.createDocumentFragment();
    for (const [row, match] of rows) {
      const tick = document.createElement("div");
      tick.style.top = `${row}px`;
      tick.onmousedown = (event) => {
        if (event.button !== 0 || documentText !== view.state.doc) return;
        event.preventDefault();
        view.dispatch({
          selection: { anchor: match.from, head: match.to },
          effects: EditorView.scrollIntoView(match.from, { y: "center" }),
          userEvent: "select.search",
        });
      };
      markers.append(tick);
    }
    rail.replaceChildren(markers, active);
    rail.hidden = !rows.size;
    highlight();
  }

  function scan(search: SearchQuery) {
    const cursor = search.getCursor(view.state);
    const matches = new Map<number, Match>();
    function nextBatch() {
      if (documentText !== view.state.doc) return;
      const start = performance.now();
      while (true) {
        const result = cursor.next();
        if (result.done) break;
        const row = rowAt(result.value.from);
        if (!matches.has(row)) matches.set(row, result.value);
        if (performance.now() - start > 6) {
          scanFrame = requestAnimationFrame(nextBatch);
          return;
        }
      }
      rows = matches;
      draw();
    }
    nextBatch();
  }

  function refresh() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const { state, scrollDOM } = view;
      const search = searchPanelOpen(state) ? getSearchQuery(state) : undefined;
      if (!search?.valid) {
        cancelAnimationFrame(scanFrame);
        rail.hidden = true;
        rail.replaceChildren();
        rows.clear();
        query = undefined;
        documentText = state.doc;
        return;
      }
      const size = scrollDOM.clientHeight;
      rail.style.top = `${scrollDOM.offsetTop}px`;
      rail.style.left = `${scrollDOM.offsetLeft + scrollDOM.clientWidth - 10}px`;
      rail.style.height = `${size}px`;
      if (query?.eq(search) && documentText === state.doc && height === size) {
        highlight();
        return;
      }
      cancelAnimationFrame(scanFrame);
      rail.hidden = true;
      rows.clear();
      query = search;
      documentText = state.doc;
      height = size;
      if (size >= 4) scan(search);
    });
  }

  function update(update: ViewUpdate) {
    if (!query && !searchPanelOpen(update.state)) return;
    if (update.transactions.length || update.geometryChanged) refresh();
  }

  return { refresh, update };
}
