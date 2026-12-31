import type { Text } from "@codemirror/state";
import type { RasterImage } from "./raster-image";
import type { Tab } from "./workspace";

const zoomStep = 1.25;

export function attachImagePreview(root: HTMLElement, retryImage: () => void) {
  const stage = root.querySelector<HTMLElement>(".image-stage")!;
  const tools = root.querySelector<HTMLElement>(".image-tools")!;
  const dimensions = root.querySelector<HTMLElement>(".image-dimensions")!;
  const zoomLevel = root.querySelector<HTMLOutputElement>(".image-zoom-level")!;
  const zoomOut = root.querySelector<HTMLButtonElement>(".image-zoom-out")!;
  const zoomIn = root.querySelector<HTMLButtonElement>(".image-zoom-in")!;
  const fit = root.querySelector<HTMLButtonElement>(".image-fit")!;
  const actual = root.querySelector<HTMLButtonElement>(".image-actual")!;
  const error = root.querySelector<HTMLElement>(".image-error")!;
  const errorMessage = root.querySelector<HTMLElement>(".image-error-message")!;
  const retry = root.querySelector<HTMLButtonElement>(".image-retry")!;
  let content: RasterImage | Text | undefined;
  let url: string | undefined;
  let timer: number | undefined;
  let tab: Tab | null = null;
  let displayed: HTMLImageElement | undefined;
  const zoomByTab = new WeakMap<Tab, number>();

  function fitScale(image: HTMLImageElement) {
    const style = getComputedStyle(stage);
    const width = Math.max(1, stage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    const height = Math.max(1, stage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom));
    const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
    return tab?.entry.raster ? Math.min(scale, 1) : scale;
  }

  function zoomBounds(fitted: number) {
    return { min: Math.min(0.01, fitted / 4), max: Math.max(8, fitted * 4) };
  }

  function updateZoom() {
    if (!tab || !displayed || stage.clientWidth === 0 || stage.clientHeight === 0) return;
    const manual = zoomByTab.get(tab);
    const fitted = fitScale(displayed);
    const scale = manual ?? fitted;
    const { min, max } = zoomBounds(fitted);
    displayed.style.width = `${displayed.naturalWidth * scale}px`;
    displayed.style.height = `${displayed.naturalHeight * scale}px`;
    zoomLevel.value = scale < 0.01 ? "<1%" : `${Math.round(scale * 100)}%`;
    zoomOut.disabled = scale <= min;
    zoomIn.disabled = scale >= max;
    fit.setAttribute("aria-pressed", String(manual === undefined));
    actual.setAttribute("aria-pressed", String(manual === 1));
  }

  function setZoom(scale?: number) {
    if (!tab) return;
    if (scale === undefined) zoomByTab.delete(tab);
    else zoomByTab.set(tab, scale);
    updateZoom();
  }

  function stepZoom(direction: number, anchor?: { x: number; y: number }) {
    if (!tab || !displayed) return;
    const fitted = fitScale(displayed);
    const current = zoomByTab.get(tab) ?? fitted;
    const { min, max } = zoomBounds(fitted);
    const scale = direction > 0 ? Math.min(max, current * zoomStep) : Math.max(min, current / zoomStep);
    if (direction > 0 ? scale <= current : scale >= current) return;

    const stageRect = stage.getBoundingClientRect();
    const { x, y } = anchor ?? { x: stageRect.left + stage.clientWidth / 2, y: stageRect.top + stage.clientHeight / 2 };
    const before = displayed.getBoundingClientRect();
    const imageX = (x - before.left) / before.width;
    const imageY = (y - before.top) / before.height;
    setZoom(scale);
    const after = displayed.getBoundingClientRect();
    stage.scrollBy(after.left + imageX * after.width - x, after.top + imageY * after.height - y);
  }

  fit.onclick = () => {
    setZoom();
    stage.scrollTo(0, 0);
  };
  actual.onclick = () => {
    setZoom(1);
    stage.scrollTo(0, 0);
  };
  zoomOut.onclick = () => stepZoom(-1);
  zoomIn.onclick = () => stepZoom(1);
  retry.onclick = retryImage;
  stage.addEventListener("wheel", (event) => {
    if (!event.ctrlKey || event.altKey || event.metaKey || !event.deltaY || !displayed) return;
    event.preventDefault();
    stepZoom(-Math.sign(event.deltaY), { x: event.clientX, y: event.clientY });
  }, { passive: false });
  const resize = new ResizeObserver(updateZoom);
  resize.observe(stage);

  function removeImage() {
    displayed = undefined;
    stage.replaceChildren();
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    tools.hidden = true;
    error.hidden = true;
    stage.hidden = false;
  }

  function showError(message: string, raster: boolean) {
    removeImage();
    stage.hidden = true;
    errorMessage.textContent = message;
    retry.hidden = !raster;
    error.hidden = false;
  }

  function showImage(blob: Blob, label: string, raster: boolean) {
    const { scrollLeft, scrollTop } = stage;
    removeImage();
    const image = new Image();
    url = URL.createObjectURL(blob);
    image.alt = label;
    image.onload = () => {
      if (image.parentElement !== stage) return;
      displayed = image;
      dimensions.hidden = !raster;
      if (raster) dimensions.textContent = `${image.naturalWidth} × ${image.naturalHeight} px`;
      tools.hidden = false;
      image.hidden = false;
      updateZoom();
      stage.scrollTo(scrollLeft, scrollTop);
    };
    image.onerror = () => {
      if (image.parentElement !== stage) return;
      showError(raster ? "This image could not be decoded." : "This SVG could not be rendered.", raster);
    };
    image.hidden = true;
    stage.append(image);
    image.src = url;
  }

  return {
    select(next: Tab | null) {
      if (tab === next) return;
      tab = next;
      window.clearTimeout(timer);
      content = undefined;
      removeImage();
    },
    showRaster(image: RasterImage, label: string) {
      if (content === image) return;
      window.clearTimeout(timer);
      content = image;
      showImage(new Blob([image]), label, true);
    },
    showSvg(doc: Text, label: string) {
      if (content === doc) return;
      window.clearTimeout(timer);
      content = doc;
      timer = window.setTimeout(() => {
        const svg = new DOMParser().parseFromString(doc.toString(), "image/svg+xml").documentElement;
        if (svg.localName !== "svg" || svg.namespaceURI !== "http://www.w3.org/2000/svg"
          || svg.getElementsByTagNameNS("http://www.mozilla.org/newlayout/xml/parsererror.xml", "parsererror").length) {
          showError("The source is not a valid SVG document.", false);
          return;
        }
        // Load it as an image so SVG markup never becomes part of the app DOM.
        const markup = new XMLSerializer().serializeToString(svg);
        showImage(new Blob([markup], { type: "image/svg+xml" }), label, false);
      }, 110);
    },
  };
}
