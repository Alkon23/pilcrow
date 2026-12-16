export type CsvOptions = { separator: string; firstRowHeader: boolean; firstColumnHeader: boolean };
type CsvCell = { from: number; to: number; value: string };
type CsvRow = { from: number; to: number; cells: CsvCell[] };
type CsvData = { rows: CsvRow[]; width: number };
export type CsvChange = { from: number; to: number; insert: string };
export type CsvRowAction = "add" | "delete" | "up" | "down";

export function parseCsv(source: string, separator: string): CsvData {
  const rows: CsvRow[] = [];
  let width = 1;
  let offset = 0;

  function fail(reason: string): never {
    let line = 1;
    for (let index = source.indexOf("\n"); index !== -1 && index < offset; index = source.indexOf("\n", index + 1)) line++;
    throw new Error(`Line ${line}: ${reason}`);
  }

  while (offset < source.length) {
    const rowStart = offset;
    const cells: CsvCell[] = [];
    for (;;) {
      const from = offset;
      let value: string;
      if (source[offset] === '"') {
        offset++;
        const parts: string[] = [];
        for (;;) {
          const end = source.indexOf('"', offset);
          if (end === -1) {
            offset = from;
            fail("Unclosed quoted field.");
          }
          parts.push(source.slice(offset, end));
          offset = end + 1;
          if (source[offset] !== '"') break;
          parts.push('"');
          offset++;
        }
        value = parts.join("");
        if (offset < source.length && source[offset] !== "\n" && !source.startsWith(separator, offset)) {
          fail("Expected a separator or end of record after a closing quote.");
        }
      } else {
        while (offset < source.length && source[offset] !== "\n" && !source.startsWith(separator, offset)) {
          if (source[offset] === '"') fail("Unexpected quote in an unquoted field.");
          offset++;
        }
        value = source.slice(from, offset);
      }
      cells.push({ from, to: offset, value });
      if (!source.startsWith(separator, offset)) break;
      offset += separator.length;
    }
    rows.push({ from: rowStart, to: offset, cells });
    width = Math.max(width, cells.length);
    offset++; // Skip the record separator, if there is one.
  }

  return { rows, width };
}

export function editCsvCell(data: CsvData, rowIndex: number, column: number, value: string, separator: string): CsvChange | undefined {
  const row = data.rows[rowIndex];
  const cell = row.cells[column];
  if ((cell?.value ?? "") === value) return;
  const quote = value.includes(separator) || /["\r\n]/.test(value) || (value === "" && row.cells.length === 1);
  const field = quote ? `"${value.replaceAll('"', '""')}"` : value;
  if (cell) return { from: cell.from, to: cell.to, insert: field };
  return { from: row.to, to: row.to, insert: separator.repeat(column - row.cells.length + 1) + field };
}

export function editCsvRows(
  source: string, data: CsvData, options: CsvOptions, action: CsvRowAction, selected: number | null,
): { change: CsvChange; selected: number | null } | undefined {
  const { rows, width } = data;
  const first = Number(options.firstRowHeader);
  const last = rows.length - 1;
  const trailing = source.endsWith("\n");

  if (action === "add") {
    const after = selected ?? last;
    const record = width === 1 ? '""' : options.separator.repeat(width - 1);
    if (after < 0) {
      return {
        change: { from: 0, to: 0, insert: options.firstRowHeader ? `${record}\n${record}` : record },
        selected: first,
      };
    }
    const next = rows[after + 1];
    if (next || trailing) {
      const at = next?.from ?? source.length;
      return { change: { from: at, to: at, insert: `${record}\n` }, selected: after + 1 };
    }
    const at = rows[after].to;
    return { change: { from: at, to: at, insert: `\n${record}` }, selected: after + 1 };
  }

  if (selected === null || selected < first || selected > last) return;
  const row = rows[selected];
  if (action === "delete") {
    let from = row.from;
    const previous = rows[selected - 1];
    if (selected === last && !trailing && previous && previous.from !== previous.to) from = previous.to;
    return {
      change: { from, to: rows[selected + 1]?.from ?? source.length, insert: "" },
      selected: last === first ? null : Math.min(selected, last - 1),
    };
  }

  const target = selected + (action === "up" ? -1 : 1);
  if (target < first || target > last) return;
  const top = rows[Math.min(selected, target)];
  const bottom = rows[Math.max(selected, target)];
  const movedDown = source.slice(top.from, top.to);
  // An empty final record needs explicit quoting when there is no final newline.
  const finalRecord = movedDown || (Math.max(selected, target) === last && !trailing ? '""' : "");
  return {
    change: { from: top.from, to: bottom.to, insert: `${source.slice(bottom.from, bottom.to)}\n${finalRecord}` },
    selected: target,
  };
}
