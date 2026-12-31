import { isolateHistory } from "@codemirror/commands";
import { EditorSelection, type SelectionRange, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

const closingDelimiters = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
  ["<", ">"],
  ["'", "'"],
  ['"', '"'],
  ["`", "`"],
]);

export type MarkdownMarker = "*" | "**" | "~~";

function matchesMarker(left: string, right: string, marker: MarkdownMarker): boolean {
  // Two stars are bold alone. One or three stars include italic.
  if (marker === "*") {
    const opening = left.match(/\*+$/)?.[0].length ?? 0;
    const closing = right.match(/^\*+/)?.[0].length ?? 0;
    return opening % 2 === 1 && closing % 2 === 1;
  }
  return left.endsWith(marker) && right.startsWith(marker);
}

function removeMarkdownMarker(doc: Text, range: SelectionRange, marker: MarkdownMarker) {
  const width = marker.length;
  const before = doc.sliceString(Math.max(0, range.from - 3), range.from);
  const after = doc.sliceString(range.to, Math.min(doc.length, range.to + 3));
  let from = range.from - width;
  let to = range.to + width;
  if (!matchesMarker(before, after, marker)) {
    // The user may have reselected the formatted text including its markers.
    from = range.from;
    to = range.to;
    if (to - from <= width * 2) {
      return;
    }
    const start = doc.sliceString(from, from + 3);
    const end = doc.sliceString(to - 3, to);
    if (!matchesMarker(end, start, marker)) {
      return;
    }
  }

  const end = to - 2 * width;
  const reversed = range.anchor > range.head;
  return {
    changes: [
      { from, to: from + width },
      { from: to - width, to },
    ],
    range: reversed ? EditorSelection.range(end, from) : EditorSelection.range(from, end),
  };
}

type Wrapper = { marker: MarkdownMarker } | { opening: string; closing: string };

export function wrapSelection(view: EditorView, wrapper: Wrapper): boolean {
  const { state } = view;
  if (state.readOnly || !state.facet(EditorView.editable) || state.selection.ranges.every((range) => range.empty)) {
    return false;
  }

  const opening = "marker" in wrapper ? wrapper.marker : wrapper.opening;
  const closing = "marker" in wrapper ? wrapper.marker : wrapper.closing;
  const changes = state.changeByRange((range) => {
    if (range.empty) {
      return { range };
    }

    if ("marker" in wrapper) {
      const removal = removeMarkdownMarker(state.doc, range, wrapper.marker);
      if (removal) {
        return removal;
      }
    }

    return {
      changes: [
        { from: range.from, insert: opening },
        { from: range.to, insert: closing },
      ],
      range: EditorSelection.range(range.anchor + opening.length, range.head + opening.length),
    };
  });

  view.dispatch({
    ...changes,
    annotations: isolateHistory.of("full"),
    userEvent: "input.wrap",
    scrollIntoView: true,
  });
  return true;
}

export const wrapTypedDelimiters = EditorView.domEventHandlers({
  keydown(event, view) {
    if (event.isComposing || view.composing || event.metaKey) {
      return false;
    }
    if ((event.ctrlKey || event.altKey) && !event.getModifierState("AltGraph")) {
      return false;
    }

    const closing = closingDelimiters.get(event.key);
    return closing !== undefined && wrapSelection(view, { opening: event.key, closing });
  },
});
