import type { Text } from "@codemirror/state";
import { editCsvCell, editCsvRows, parseCsv, type CsvChange, type CsvOptions, type CsvRowAction } from "./csv";
import type { Tab } from "../../workspace/workspace";

type TableState = {
  options: CsvOptions;
  open: boolean;
  selected: number | null;
  query: string;
  page: number;
};

function isCsv(tab: Tab | null): tab is Tab {
  return tab?.entry.backing.kind === "file" && /\.csv$/i.test(tab.entry.backing.path);
}

export function attachCsvTable(hooks: {
  changed(): void;
  edit(doc: Text, change: CsvChange, rowAction: boolean): void;
}) {
  const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const toggle = byId<HTMLButtonElement>("csv-toggle");
  const pane = byId("csv-pane");
  const table = byId<HTMLTableElement>("csv-table");
  const grid = byId("csv-grid");
  const search = byId<HTMLInputElement>("csv-search");
  const configure = byId<HTMLButtonElement>("csv-configure");
  const message = byId("csv-message");
  const pages = byId("csv-pages");
  const previous = byId<HTMLButtonElement>("csv-previous");
  const next = byId<HTMLButtonElement>("csv-next");
  const pageStatus = byId("csv-page-status");
  const buttons = {
    add: byId<HTMLButtonElement>("csv-add"),
    delete: byId<HTMLButtonElement>("csv-delete"),
    up: byId<HTMLButtonElement>("csv-up"),
    down: byId<HTMLButtonElement>("csv-down"),
  };
  const dialog = byId<HTMLDialogElement>("csv-dialog");
  const separator = byId<HTMLSelectElement>("csv-separator");
  const customField = byId("csv-custom-field");
  const custom = byId<HTMLInputElement>("csv-custom");
  const firstRow = byId<HTMLInputElement>("csv-first-row");
  const firstColumn = byId<HTMLInputElement>("csv-first-column");
  const configError = byId("csv-config-error");
  const states = new WeakMap<Tab, TableState>();

  let active: Tab | null = null;
  let state: TableState | undefined;
  let configuring: Tab | null = null;
  let doc: Text | undefined;
  let source = "";
  let data: ReturnType<typeof parseCsv> | undefined;
  let editingCell = false;
  let composing: HTMLTextAreaElement | null = null;

  function isOpen(tab: Tab | null) {
    return isCsv(tab) && Boolean(states.get(tab)?.open);
  }

  function openSettings(tab: Tab) {
    const options = states.get(tab)?.options;
    const value = options?.separator ?? ",";
    separator.value = value === "\t" ? "tab" : value === "," || value === ";" ? value : "custom";
    customField.hidden = separator.value !== "custom";
    custom.value = customField.hidden ? "" : value;
    firstRow.checked = options?.firstRowHeader ?? false;
    firstColumn.checked = options?.firstColumnHeader ?? false;
    configError.textContent = "";
    configuring = tab;
    dialog.showModal();
  }

  separator.onchange = () => {
    customField.hidden = separator.value !== "custom";
    configError.textContent = "";
    if (!customField.hidden) custom.focus();
  };
  byId("csv-cancel").onclick = () => dialog.close();
  dialog.onclose = () => { if (!dialog.open) configuring = null; };
  byId<HTMLFormElement>("csv-form").onsubmit = (event) => {
    event.preventDefault();
    if (!configuring) return;
    const value = separator.value === "tab" ? "\t" : separator.value === "custom" ? custom.value : separator.value;
    if ([...value].length !== 1 || /["\r\n\0]/.test(value)) {
      configError.textContent = "Enter one separator character other than a quote or line break.";
      custom.focus();
      return;
    }
    states.set(configuring, {
      options: { separator: value, firstRowHeader: firstRow.checked, firstColumnHeader: firstColumn.checked },
      open: true, selected: null, query: states.get(configuring)?.query ?? "", page: 0,
    });
    dialog.close();
    hooks.changed();
  };

  toggle.onclick = () => {
    if (!active?.state) return;
    const current = states.get(active);
    if (!current) {
      openSettings(active);
      return;
    }
    current.open = !current.open;
    hooks.changed();
  };
  configure.onclick = () => { if (active) openSettings(active); };

  function pageSize() {
    return Math.max(1, Math.min(100, Math.floor(3000 / (data?.width ?? 1))));
  }

  function updateSelection() {
    const selected = state?.selected ?? null;
    const first = Number(state?.options.firstRowHeader);
    buttons.add.disabled = !data;
    buttons.delete.disabled = !data || selected === null;
    buttons.up.disabled = buttons.delete.disabled || selected === first;
    buttons.down.disabled = buttons.delete.disabled || selected === (data?.rows.length ?? 0) - 1;
    for (const row of table.tBodies[0]?.rows ?? []) {
      const current = Number(row.dataset.row) === selected;
      row.classList.toggle("csv-selected", current);
      row.querySelector("button")?.setAttribute("aria-pressed", String(current));
    }
  }

  function highlightCells() {
    const query = state?.query.toLowerCase();
    for (const field of table.querySelectorAll("textarea")) {
      field.closest("td, th")?.classList.toggle("csv-match", Boolean(query && field.value.toLowerCase().includes(query)));
    }
  }

  function draw() {
    const focused = document.activeElement;
    const cell = focused instanceof HTMLTextAreaElement && table.contains(focused) ? focused.dataset.cell : undefined;
    composing = null;
    table.replaceChildren();
    grid.hidden = !data?.rows.length;
    pages.hidden = true;
    search.disabled = !data;
    if (!state || !data?.rows.length) {
      updateSelection();
      return;
    }

    const { rows, width } = data;
    const { firstRowHeader, firstColumnHeader } = state.options;
    const first = Number(firstRowHeader);
    const size = pageSize();
    const pageCount = Math.max(1, Math.ceil((rows.length - first) / size));
    state.page = Math.min(state.page, pageCount - 1);
    const start = first + state.page * size;
    const end = Math.min(start + size, rows.length);
    pages.hidden = pageCount === 1;
    previous.disabled = state.page === 0;
    next.disabled = state.page === pageCount - 1;
    pageStatus.textContent = `Rows ${start - first + 1}–${end - first} of ${rows.length - first}`;

    function addRow(section: HTMLTableSectionElement, rowIndex: number | null) {
      const tr = section.insertRow();
      const isHeading = section.tagName === "THEAD";
      const index = document.createElement("th");
      index.className = "csv-row-number";
      tr.append(index);
      if (rowIndex !== null && !isHeading) {
        tr.dataset.row = String(rowIndex);
        const select = document.createElement("button");
        select.type = "button";
        select.textContent = String(rowIndex - first + 1);
        select.setAttribute("aria-label", `Select row ${select.textContent}`);
        select.onclick = () => {
          if (!state) return;
          state.selected = rowIndex;
          updateSelection();
        };
        index.append(select);
      }

      for (let column = 0; column < width; column++) {
        const columnLabel = `Column ${column + 1}`;
        const heading = isHeading || (firstColumnHeader && column === 0);
        const el = document.createElement(heading ? "th" : "td");
        if (heading) el.scope = isHeading ? "col" : "row";
        tr.append(el);
        if (rowIndex === null) {
          el.textContent = columnLabel;
          continue;
        }
        const field = document.createElement("textarea");
        field.rows = 1;
        field.wrap = "off";
        field.spellcheck = false;
        field.value = rows[rowIndex].cells[column]?.value ?? "";
        field.dataset.cell = `${rowIndex}:${column}`;
        const rowLabel = isHeading ? "Header row" : `Row ${rowIndex - first + 1}`;
        field.setAttribute("aria-label", `${rowLabel}, ${columnLabel}`);
        field.onfocus = () => {
          if (!state) return;
          state.selected = isHeading ? null : rowIndex;
          updateSelection();
        };
        field.oninput = () => {
          if (!doc || !data || !state) return;
          // Avoid processing the interim text produced by an input method.
          if (composing === field) return;
          const change = editCsvCell(data, rowIndex, column, field.value, state.options.separator);
          if (!change) return;
          editingCell = true;
          try {
            hooks.edit(doc, change, false);
          } finally {
            editingCell = false;
          }
        };
        el.append(field);
      }
    }

    addRow(table.createTHead(), firstRowHeader ? 0 : null);
    const body = table.createTBody();
    for (let row = start; row < end; row++) addRow(body, row);
    if (cell) {
      const selected = state.selected;
      table.querySelector<HTMLTextAreaElement>(`textarea[data-cell="${cell}"]`)?.focus({ preventScroll: true });
      state.selected = selected;
    }
    highlightCells();
    updateSelection();
  }

  table.addEventListener("compositionstart", (event) => {
    if (event.target instanceof HTMLTextAreaElement) composing = event.target;
  });
  table.addEventListener("compositionend", (event) => {
    if (event.target !== composing || !composing) return;
    const field = composing;
    composing = null;
    field.oninput?.(event);
  });

  function sync(nextDoc: Text) {
    if (pane.hidden || !state || doc === nextDoc) return;
    doc = nextDoc;
    source = nextDoc.toString();
    message.classList.remove("form-error");
    try {
      data = parseCsv(source, state.options.separator);
      message.textContent = data.rows.length ? "" : "This CSV is empty. Add a row to get started.";
    } catch (error) {
      data = undefined;
      message.classList.add("form-error");
      message.textContent = `Malformed CSV. ${error instanceof Error ? error.message : String(error)}`;
    }
    message.hidden = !message.textContent;
    if (!data || (state.selected !== null && state.selected >= data.rows.length)) state.selected = null;
    if (editingCell && data) highlightCells();
    else draw();
  }

  function rowAction(action: CsvRowAction) {
    if (!doc || !data || !state) return;
    const edit = editCsvRows(source, data, state.options, action, state.selected);
    if (!edit) return;
    const previousPage = state.page;
    const previousDoc = doc;
    state.selected = edit.selected;
    if (edit.selected !== null) state.page = Math.floor((edit.selected - Number(state.options.firstRowHeader)) / pageSize());
    hooks.edit(doc, edit.change, true);
    // Swapping identical records can leave the document unchanged.
    if (doc === previousDoc && state.page !== previousPage) draw();
    else updateSelection();
    table.querySelector(`tr[data-row="${edit.selected}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  for (const action of ["add", "delete", "up", "down"] as const) {
    buttons[action].onclick = () => rowAction(action);
  }
  function goToPage(page: number) {
    if (!state) return;
    state.page = page;
    state.selected = null;
    draw();
    grid.scrollTo(0, 0);
  }
  previous.onclick = () => { if (state) goToPage(state.page - 1); };
  next.onclick = () => { if (state) goToPage(state.page + 1); };
  search.oninput = () => {
    if (!state || !data) return;
    state.query = search.value;
    const query = state.query.toLowerCase();
    const row = query ? data.rows.findIndex(({ cells }) => cells.some(({ value }) => value.toLowerCase().includes(query))) : -1;
    const page = Math.floor((row - Number(state.options.firstRowHeader)) / pageSize());
    if (page >= 0 && page !== state.page) goToPage(page);
    else highlightCells();
    if (query) table.querySelector(".csv-match")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  return {
    isOpen,
    sync,
    focusSearch() { if (search.disabled) configure.focus(); else search.focus(); },
    shortcutScope(target: EventTarget | null) {
      if (pane.hidden || !(target instanceof Node) || !pane.contains(target)) return null;
      return target === search ? "csv-search" : "csv";
    },
    render(tab: Tab | null, nextDoc: Text | undefined) {
      const available = isCsv(tab);
      active = available ? tab : null;
      const current = active ? states.get(active) : undefined;
      const open = Boolean(nextDoc && current?.open);
      toggle.hidden = !available;
      toggle.disabled = !nextDoc;
      toggle.textContent = open ? "Text" : "Table";
      toggle.setAttribute("aria-pressed", String(open));
      pane.hidden = !open;
      if (state !== current || !open) {
        state = current;
        doc = undefined;
        source = "";
        data = undefined;
        composing = null;
        table.replaceChildren();
        search.value = current?.query ?? "";
        grid.scrollTo(0, 0);
      }
      if (open && nextDoc) sync(nextDoc);
    },
  };
}
