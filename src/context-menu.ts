type MenuItem = [label: string, run: () => void, disabled?: boolean];

export function attachContextMenu(menu: HTMLElement) {
  let anchor: HTMLElement | undefined;
  menu.tabIndex = -1;

  function close(restoreFocus: boolean) {
    if (menu.hidden) return;
    menu.hidden = true;
    if (restoreFocus) anchor?.focus();
    anchor = undefined;
  }

  document.addEventListener("pointerdown", (event) => {
    if (event.target instanceof Node && !menu.contains(event.target)) close(false);
  });
  window.addEventListener("resize", () => close(true));
  menu.onkeydown = (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      close(true);
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const index = buttons.findIndex((button) => button === document.activeElement);
    const forward = event.key === "ArrowDown";
    const next = event.key === "Home" || (index === -1 && forward) ? 0
      : event.key === "End" || index === -1 ? buttons.length - 1
      : (index + (forward ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  function bind(row: HTMLElement, itemsFor: () => MenuItem[], focusTarget = row) {
    function open(event: MouseEvent | KeyboardEvent, x: number, y: number) {
      const items = itemsFor();
      if (!items.length) return;
      event.preventDefault();
      anchor = focusTarget;
      menu.replaceChildren(...items.map(([label, run, disabled = false]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "menuitem");
        button.tabIndex = -1;
        button.disabled = disabled;
        button.textContent = label;
        button.onclick = () => { close(true); run(); };
        return button;
      }));
      menu.hidden = false;
      menu.style.left = `${Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4))}px`;
      menu.style.top = `${Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4))}px`;
      const first = event instanceof KeyboardEvent ? menu.querySelector<HTMLButtonElement>("button:not(:disabled)") : null;
      (first ?? menu).focus({ preventScroll: true });
    }

    row.oncontextmenu = (event) => open(event, event.clientX, event.clientY);
    row.addEventListener("keydown", (event) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      const { left, bottom } = row.getBoundingClientRect();
      open(event, left, bottom);
    });
    return (event: MouseEvent) => {
      const { left, bottom } = row.getBoundingClientRect();
      open(event, left, bottom);
    };
  }

  return { bind, close };
}
