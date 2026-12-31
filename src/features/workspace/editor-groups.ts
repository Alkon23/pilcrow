import type { Branch, Edge, Group, Layout } from "./editor-layout";
import type { Tab, Workspace } from "./workspace";

function divider(branch: Branch, container: HTMLElement, save: () => void) {
  const handle = document.createElement("div");
  handle.className = "pane-divider editor-divider";
  handle.tabIndex = 0;
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-label", "Resize editors");
  const stacked = branch.direction === "down";
  handle.setAttribute("aria-orientation", stacked ? "horizontal" : "vertical");
  handle.setAttribute("aria-valuemin", "10");
  handle.setAttribute("aria-valuemax", "90");

  function resize(share: number) {
    branch.share = Math.min(90, Math.max(10, Math.round(share)));
    container.style.setProperty("--first-share", `${branch.share}%`);
    handle.setAttribute("aria-valuenow", String(branch.share));
  }
  resize(branch.share);
  handle.onpointerdown = (event) => {
    if (event.button === 0) {
      handle.setPointerCapture(event.pointerId);
    }
  };
  handle.onpointermove = (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) {
      return;
    }
    const bounds = container.getBoundingClientRect();
    const offset = stacked ? event.clientY - bounds.top : event.clientX - bounds.left;
    const size = stacked ? bounds.height : bounds.width;
    if (size > 0) {
      resize(offset * 100 / size);
    }
  };
  handle.onlostpointercapture = save;
  handle.onkeydown = (event) => {
    const keys = stacked ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
    if (keys.includes(event.key)) {
      event.preventDefault();
      resize(branch.share + (event.key === keys[0] ? -2 : 2));
      save();
    }
  };
  return handle;
}

export function buildLayout(layout: Layout, slot: (group: Group) => HTMLElement, save: () => void): HTMLElement {
  if ("ids" in layout) {
    return slot(layout);
  }
  const container = document.createElement("div");
  container.className = `editor-branch split-${layout.direction}`;
  container.append(
    buildLayout(layout.first, slot, save),
    divider(layout, container, save),
    buildLayout(layout.second, slot, save),
  );
  return container;
}

type Drop = { group: Group; index: number; edge?: Edge };
type Drag = { tab: Tab; button: HTMLElement; pointer: number; startX: number; startY: number; moving: boolean };

export function attachTabDrag(workspace: Workspace, groupAt: (element: Element) => Group | undefined) {
  const preview = document.createElement("div");
  preview.className = "tab-drop-preview";
  preview.hidden = true;
  document.body.append(preview);
  let drag: Drag | undefined;
  let suppressClick = false;

  function show(left: number, top: number, width: number, height: number) {
    Object.assign(preview.style, {
      left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`,
    });
    preview.hidden = false;
  }

  function destination(event: PointerEvent, tab: Tab): Drop | undefined {
    preview.hidden = true;
    const { clientX, clientY } = event;
    const element = document.elementFromPoint(clientX, clientY);
    const group = element && groupAt(element);
    if (!element || !group) {
      return;
    }
    const bar = element.closest<HTMLElement>(".group-tabs, #tabs, .editor-heading");
    if (bar) {
      const strip = bar.querySelector<HTMLElement>(".group-tabs") ?? bar;
      const bounds = strip.getBoundingClientRect();
      if (clientX < bounds.left + 18) {
        strip.scrollLeft -= 16;
      } else if (clientX > bounds.right - 18) {
        strip.scrollLeft += 16;
      }
      const items = [...strip.querySelectorAll(".tab-item")].map((item) => item.getBoundingClientRect());
      const before = items.findIndex((rect) => clientX < rect.left + rect.width / 2);
      const index = before < 0 ? items.length : before;
      const left = items[index]?.left ?? items.at(-1)?.right ?? bounds.left;
      show(Math.min(bounds.right - 2, Math.max(bounds.left, left)), bounds.top, 3, bounds.height);
      return { group, index };
    }
    const body = element.closest(".editor-body");
    if (!body) {
      return;
    }
    const { left, top, width, height } = body.getBoundingClientRect();
    const horizontal = (clientX - left) / width;
    const vertical = (clientY - top) / height;
    const distances: [Edge, number][] = [
      ["left", horizontal], ["right", 1 - horizontal], ["up", vertical], ["down", 1 - vertical],
    ];
    const [nearest, distance] = distances.sort((first, second) => first[1] - second[1])[0];
    const edge = distance < 0.26 ? nearest : undefined;
    if (workspace.groupFor(tab) === group && (!edge || group.ids.length === 1)) {
      return;
    }
    if (edge && tab.entry.raster) {
      return;
    }
    show(
      edge === "right" ? left + width / 2 : left,
      edge === "down" ? top + height / 2 : top,
      edge === "right" || edge === "left" ? width / 2 : width,
      edge === "up" || edge === "down" ? height / 2 : height,
    );
    return { group, index: group.ids.length, edge };
  }

  function cancel() {
    preview.hidden = true;
    document.body.classList.remove("dragging-tab");
    drag = undefined;
  }
  window.addEventListener("blur", cancel);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", (event) => {
    if (drag && event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    }
  }, true);
  window.addEventListener("click", (event) => {
    if (suppressClick && event.detail) {
      event.stopImmediatePropagation();
      event.preventDefault();
      suppressClick = false;
    }
  }, true);
  window.addEventListener("pointerdown", () => {
    suppressClick = false;
  }, true);
  window.addEventListener("pointermove", (event) => {
    if (!drag || drag.pointer !== event.pointerId) {
      return;
    }
    if (!drag.moving) {
      if (!(event.buttons & 1)) {
        cancel();
        return;
      }
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) {
        return;
      }
      // Keep ordinary clicks on the browser's native double-click path.
      drag.button.setPointerCapture(event.pointerId);
      drag.moving = true;
      suppressClick = true;
      document.body.classList.add("dragging-tab");
    }
    destination(event, drag.tab);
  });
  window.addEventListener("pointerup", (event) => {
    if (!drag || drag.pointer !== event.pointerId) {
      return;
    }
    const { tab, moving } = drag;
    const drop = moving && destination(event, tab);
    cancel();
    if (drop) {
      void workspace.run(() => workspace.placeTab(tab, drop.group, drop.index, drop.edge));
    }
  });
  return (button: HTMLElement, tab: Tab) => {
    button.ondragstart = (event) => event.preventDefault();
    button.onpointerdown = (event) => {
      if (event.button !== 0 || !event.isPrimary) {
        return;
      }
      drag = { tab, button, pointer: event.pointerId, startX: event.clientX, startY: event.clientY, moving: false };
    };
  };
}
