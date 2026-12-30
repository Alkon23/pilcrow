export type JumpItem = {
  id: string;
  render(row: HTMLElement): void;
  choose(): void;
};

export function createJumpDialog() {
  const dialog = document.querySelector<HTMLDialogElement>("#jump-dialog")!;
  const input = document.querySelector<HTMLInputElement>("#jump-input")!;
  const list = document.querySelector<HTMLElement>("#jump-results")!;
  const status = document.querySelector<HTMLElement>("#jump-status")!;
  let items: JumpItem[] = [];
  let selected = 0;
  let moved = false;

  function select(index: number) {
    list.children[selected]?.setAttribute("aria-selected", "false");
    selected = index;
    const row = list.children[selected];
    if (!row) {
      input.removeAttribute("aria-activedescendant");
      return;
    }
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }

  function choose(item: JumpItem) {
    dialog.close();
    item.choose();
  }

  function show(results: JumpItem[], message = "") {
    const previous = moved ? items[selected]?.id : undefined;
    items = results;
    list.replaceChildren(...results.map((item, index) => {
      const row = document.createElement("div");
      row.id = `jump-${index}`;
      row.role = "option";
      row.onclick = () => choose(item);
      item.render(row);
      return row;
    }));
    status.textContent = message;
    select(Math.max(0, results.findIndex((item) => item.id === previous)));
  }

  input.onkeydown = (event) => {
    if (!items.length || event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      choose(items[selected]);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      moved = true;
      const delta = event.key === "ArrowUp" ? -1 : 1;
      select((selected + delta + items.length) % items.length);
    }
  };
  dialog.onclick = (event) => {
    if (event.target === dialog) dialog.close();
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    input.oninput = null;
    show([]);
  };

  function open(
    label: string,
    search: (value: string) => void,
    anchor?: { left: number; bottom: number },
    close?: () => void,
  ) {
    if (dialog.open) return;
    dialog.classList.toggle("symbols", Boolean(anchor));
    dialog.style.left = anchor ? `${Math.max(0, Math.min(anchor.left, innerWidth - 490))}px` : "";
    dialog.style.top = anchor ? `${anchor.bottom + 5}px` : "";
    dialog.setAttribute("aria-label", label);
    input.setAttribute("aria-label", label);
    input.placeholder = label;
    input.value = "";
    input.oninput = () => {
      moved = false;
      search(input.value.trim());
    };
    moved = false;
    if (close) dialog.addEventListener("close", close, { once: true });
    dialog.showModal();
    input.focus();
    search("");
    if (anchor && dialog.getBoundingClientRect().bottom > innerHeight) {
      dialog.style.top = `${Math.max(4, anchor.bottom - dialog.offsetHeight - 24)}px`;
    }
  }

  return { open, show, get searchingFiles() { return dialog.open && !dialog.classList.contains("symbols"); } };
}

export type JumpDialog = ReturnType<typeof createJumpDialog>;
