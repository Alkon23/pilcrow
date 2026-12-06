type Cell = { from: number; to: number; contentFrom: number; text: string };
type Row = { indent: string; cells: Cell[] };
type Alignment = "plain" | "left" | "center" | "right";

function parseRow(line: string): Row | null {
  const indent = /^ */.exec(line)![0];
  const trimmed = line.trim();
  if (indent.length > 3 || /^\s*\t/.test(line) || !trimmed.includes("|")) return null;

  const leadingPipe = trimmed.startsWith("|");
  const trailingPipe = trimmed.endsWith("|") && !escapedPipe(trimmed, trimmed.length - 1);
  const offset = indent.length + Number(leadingPipe);
  const body = trimmed.slice(Number(leadingPipe), trailingPipe ? -1 : undefined);
  const cells: Cell[] = [];
  let start = 0;
  function addCell(end: number) {
    const raw = body.slice(start, end);
    cells.push({
      from: offset + start,
      to: offset + end,
      contentFrom: offset + start + raw.length - raw.trimStart().length,
      text: raw.trim(),
    });
    start = end + 1;
  }

  for (let index = 0; index < body.length; index++) {
    if (body[index] === "`") {
      let end = index + 1;
      while (body[end] === "`") end++;
      const closing = body.indexOf("`".repeat(end - index), end);
      if (closing !== -1) {
        index = closing + end - index - 1;
        continue;
      }
    }
    if (body[index] === "|" && !escapedPipe(body, index)) addCell(index);
  }
  addCell(body.length);
  return { indent, cells };
}

function escapedPipe(text: string, index: number): boolean {
  let previous = index - 1;
  while (text[previous] === "\\") previous--;
  return (index - previous) % 2 === 0;
}

function alignment({ text }: Cell): Alignment | null {
  if (!/^:?-+:?$/.test(text)) return null;
  if (text.startsWith(":")) return text.endsWith(":") ? "center" : "left";
  return text.endsWith(":") ? "right" : "plain";
}

function formatRow(row: Row, widths: number[], alignments: Alignment[], separator: boolean) {
  let text = `${row.indent}|`;
  const positions = row.cells.map((cell, index) => {
    const align = alignments[index];
    const width = widths[index];
    const leftMarker = align === "left" || align === "center" ? ":" : "";
    const rightMarker = align === "right" || align === "center" ? ":" : "";
    const content = separator
      ? leftMarker + "-".repeat(width - leftMarker.length - rightMarker.length) + rightMarker
      : cell.text;
    const extra = width - content.length;
    const left = align === "right" ? extra : align === "center" ? Math.floor(extra / 2) : 0;
    const from = text.length;
    const contentFrom = from + 1 + left;
    text += ` ${" ".repeat(left)}${content}${" ".repeat(extra - left)} |`;
    return { cell, from, to: text.length - 1, contentFrom, contentTo: contentFrom + content.length };
  });

  return {
    text,
    mapColumn(column: number) {
      if (column <= row.indent.length) return column;
      for (const { cell, from, to, contentFrom, contentTo } of positions) {
        if (column < cell.from) return from;
        if (column > cell.to) continue;
        if (column === cell.to) return to;
        if (column < cell.contentFrom) return Math.max(from, contentFrom + column - cell.contentFrom);
        const contentEnd = cell.contentFrom + cell.text.length;
        if (column <= contentEnd) return Math.min(contentTo, contentFrom + column - cell.contentFrom);
        return Math.min(to, contentTo + column - contentEnd);
      }
      return text.length;
    },
  };
}

// Adapted from the dev-tools Markdown editor's source table formatter.
export function alignMarkdownTables(source: string) {
  const lines = source.split("\n");
  const frontmatter = /^(?:\uFEFF)?---[ \t]*\n[\s\S]*?^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(source);
  const firstBodyLine = frontmatter?.index === 0 ? frontmatter[0].split("\n").length - 1 : 0;
  const edits: { line: number; text: string; mapColumn(column: number): number }[] = [];
  let fence: string | undefined;

  for (let index = firstBodyLine; index + 1 < lines.length; index++) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[index]);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }

    const header = parseRow(lines[index]);
    const divider = parseRow(lines[index + 1]);
    if (!header || !divider || header.cells.length < 2 || header.cells.length !== divider.cells.length) continue;
    const alignments = divider.cells.map(alignment);
    if (alignments.some((value) => value === null)) continue;

    const rows = [header, divider];
    const widths = header.cells.map((cell, column) => Math.max(cell.text.length, alignments[column] === "center" ? 5 : alignments[column] === "plain" ? 3 : 4));
    while (index + rows.length < lines.length) {
      const line = lines[index + rows.length];
      if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) break;
      const row = parseRow(line);
      if (!row || row.cells.length !== widths.length) break;
      row.cells.forEach((cell, column) => { widths[column] = Math.max(widths[column], cell.text.length); });
      rows.push(row);
    }

    rows.forEach((row, offset) => {
      const formatted = formatRow(row, widths, alignments as Alignment[], offset === 1);
      if (formatted.text !== lines[index + offset]) edits.push({ line: index + offset + 1, ...formatted });
    });
    index += rows.length - 1;
  }
  return edits;
}
