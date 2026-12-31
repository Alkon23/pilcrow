import type { EditorView } from "@codemirror/view";
import { attachPreviewScroll } from "../langs/markdown/preview-scroll";
import { attachImagePreview } from "./image-preview";
import { languageOf, type Tab } from "./workspace";

const previewPositions = new WeakMap<Tab, number>();
let panelNumber = 0;

type Actions = {
  changed(): void;
  retry(tab: Tab): void;
  notify(message: string, error?: boolean): void;
};

function bindDivider(panel: HTMLElement, divider: HTMLElement, preview: HTMLElement) {
  let share = 48;
  let drag: { pointerId: number; startX: number; width: number } | undefined;

  function resize(value: number) {
    share = Math.max(32, Math.min(68, value));
    panel.style.setProperty("--preview-width", `${share}%`);
    divider.setAttribute("aria-valuenow", String(Math.round(share)));
  }

  divider.onpointerdown = (event) => {
    if (event.button !== 0 || drag) {
      return;
    }
    event.preventDefault();
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, startX: event.clientX, width: preview.getBoundingClientRect().width };
  };
  divider.onpointermove = (event) => {
    if (drag?.pointerId === event.pointerId && panel.clientWidth) {
      resize((drag.width + drag.startX - event.clientX) * 100 / panel.clientWidth);
    }
  };
  divider.onlostpointercapture = () => {
    drag = undefined;
  };
  divider.onkeydown = (event) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      resize(share + (event.key === "ArrowLeft" ? 2 : -2));
    }
  };
}

export function attachDocumentPreview(panel: HTMLElement, source: HTMLElement, view: EditorView, actions: Actions) {
  const template = document.querySelector<HTMLTemplateElement>("#preview-template")!;
  const toolbar = document.querySelector<HTMLTemplateElement>("#document-views-template")!;
  panel.append(template.content.cloneNode(true), toolbar.content.cloneNode(true));
  const controls = panel.querySelector<HTMLElement>(".document-views")!;
  const buttons = controls.querySelectorAll<HTMLButtonElement>("[data-view]");
  const divider = panel.querySelector<HTMLElement>(".preview-divider")!;
  const preview = panel.querySelector<HTMLElement>(".preview")!;
  const body = preview.querySelector<HTMLElement>(".preview-body")!;
  const image = preview.querySelector<HTMLElement>(".image-preview")!;
  const scroll = attachPreviewScroll(view, preview, body, source);
  let current: Tab | null = null;
  let generation = 0;
  let timer: number | undefined;
  const images = attachImagePreview(image, () => {
    if (current?.entry.raster) {
      actions.retry(current);
    }
  });

  panel.id = `document-panel-${++panelNumber}`;
  preview.id = `${panel.id}-preview`;
  divider.setAttribute("aria-controls", preview.id);
  bindDivider(panel, divider, preview);
  for (const button of buttons) {
    button.setAttribute("aria-controls", panel.id);
    button.onmousedown = (event) => event.preventDefault();
    button.onclick = (event) => {
      const mode = button.dataset.view;
      if (current && (mode === "text" || mode === "split" || mode === "preview")) {
        current.documentView = mode;
        actions.changed();
        if (event.detail > 0) {
          focusContent();
        }
      }
    };
  }

  function previewLink(event: Event) {
    const url = event.target instanceof Element ? event.target.closest("a")?.getAttribute("data-url") : null;
    if (url) {
      actions.notify(`Link: ${url}`);
    }
  }
  body.addEventListener("click", previewLink);
  body.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      previewLink(event);
    }
  });

  function queue() {
    window.clearTimeout(timer);
    const request = ++generation;
    const tab = current;
    const doc = tab?.state?.doc;
    if (!tab || !doc || preview.hidden) {
      return;
    }
    if (!image.hidden) {
      images.showSvg(doc, tab.entry.label);
      return;
    }
    if (scroll.hasDocument(doc)) {
      return;
    }
    timer = window.setTimeout(async () => {
      try {
        const { renderMarkdown } = await import("../langs/markdown/markdown");
        if (request !== generation || view.state.doc !== doc) {
          return;
        }
        const metadataOpen = body.querySelector<HTMLDetailsElement>(".frontmatter")?.open;
        const restorePosition = source.hidden && !body.hasChildNodes();
        body.innerHTML = renderMarkdown(doc.toString());
        const metadata = body.querySelector<HTMLDetailsElement>(".frontmatter");
        if (metadataOpen && metadata) {
          metadata.open = true;
        }
        if (restorePosition) {
          preview.scrollTop = previewPositions.get(tab) ?? 0;
        }
        scroll.setDocument(doc);
      } catch (error) {
        actions.notify(String(error), true);
      }
    }, 110);
  }

  function render(tab: Tab | null) {
    if (current !== tab) {
      if (current && !preview.hidden && !body.hidden && body.hasChildNodes()) {
        previewPositions.set(current, preview.scrollTop);
      }
      current = tab;
      body.replaceChildren();
      scroll.setDocument(undefined);
    }
    const backing = tab?.entry.backing;
    const svg = backing?.kind === "file" && /\.svg$/i.test(backing.path);
    const eligible = tab?.state && (svg || languageOf(tab) === "markdown");
    const mode = eligible ? tab.documentView : "text";
    const raster = tab?.image;
    const wasHidden = preview.hidden || source.hidden;
    controls.hidden = !eligible;
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(button.dataset.view === mode));
    }
    source.hidden = !tab?.state || mode === "preview";
    divider.hidden = mode !== "split";
    preview.hidden = !raster && mode === "text";
    const label = svg ? "SVG preview" : "Markdown preview";
    preview.setAttribute("aria-label", raster ? "Image preview" : label);
    divider.setAttribute("aria-label", `Resize ${label}`);
    image.hidden = preview.hidden || (!raster && !svg);
    body.hidden = !image.hidden;
    images.select(image.hidden ? null : tab);
    if (raster) {
      images.showRaster(raster, tab.entry.label);
    }
    queue();
    if (mode === "split" && wasHidden) {
      scroll.refresh();
    }
  }
  function focusContent() {
    if (!source.hidden) {
      view.focus();
    } else if (!preview.hidden) {
      preview.focus({ preventScroll: true });
    }
  }

  return { render, queue, refresh: scroll.refresh, focusContent };
}
