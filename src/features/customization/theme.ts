import { invoke } from "@tauri-apps/api/core";
import { record } from "../workspace/workspace";

type Mode = "light" | "dark";
const colors = {
  canvas: ["Window", "#f7f6f2", "#191b17"],
  surface: ["Editor", "#ffffff", "#262721"],
  text: ["Text", "#211f1a", "#f0ede6"],
  muted: ["Muted text", "#6f6b61", "#adadaa"],
  divider: ["Divider", "#e2dfd6", "#35372e"],
  control: ["Control", "#faf9f5", "#2e2f27"],
  "control-hover": ["Control hover", "#f1f0ea", "#35372e"],
  "control-border": ["Control border", "#dedbcf", "#454638"],
  "strong-edge": ["Strong border", "#746e5f", "#828473"],
  label: ["Label", "#484438", "#cbccc1"],
  inset: ["Code block", "#eeede6", "#35372e"],
  "accent-fill": ["Accent fill", "#d79f00", "#e7b83d"],
  "accent-hover": ["Accent hover", "#c59001", "#f0c857"],
  "accent-text": ["Accent text", "#8c6500", "#f0c857"],
  "on-accent": ["Text on accent", "#211e16", "#121714"],
  selection: ["Selection", "#fff2c2", "#514325"],
  error: ["Error", "#a53b32", "#ffaaa1"],
  keyword: ["Keyword", "#724494", "#dab8ff"],
  string: ["String", "#287044", "#aaddaa"],
  number: ["Number", "#a04425", "#f5b081"],
  variable: ["Variable", "#7e3861", "#f0ede6"],
  function: ["Function", "#27538a", "#a9c7ff"],
  builtin: ["Built-in", "#176454", "#7cddc4"],
  operator: ["Operator", "#63562d", "#d8c49d"],
  property: ["Property", "#215e82", "#9ed4ef"],
  type: ["Type", "#765314", "#f1cf82"],
  comment: ["Comment", "#6f6b61", "#adadaa"],
} as const;

type Color = keyof typeof colors;
type Palette = Partial<Record<Color, string>>;
type ThemeFile = Record<string, unknown> & Record<Mode, Palette> & { version: 1 };
const colorNames = Object.keys(colors) as Color[];
const scheme = matchMedia("(prefers-color-scheme: dark)");
const colorPattern = /^#[\da-f]{6}$/i;
const systemMode = (): Mode => scheme.matches ? "dark" : "light";

function readPalette(value: unknown): Palette {
  const data = record(value);
  const palette: Palette = {};
  for (const name of colorNames) {
    const color = data[name];
    if (typeof color === "string" && colorPattern.test(color)) palette[name] = color;
  }
  return palette;
}

function paletteColor(palette: Palette, name: Color, mode: Mode) {
  // Functions previously shared the Property color.
  const previousColor = name === "function" ? palette.property : undefined;
  return palette[name] ?? previousColor ?? colors[name][mode === "light" ? 1 : 2];
}

function apply(theme: ThemeFile, mode: Mode): void {
  const root = document.documentElement;
  root.dataset.theme = mode;
  for (const name of colorNames) root.style.setProperty(`--${name}`, paletteColor(theme[mode], name, mode));
}

export function attachThemeEditor() {
  const dialog = document.querySelector<HTMLDialogElement>("#theme-dialog")!;
  const modeSelect = document.querySelector<HTMLSelectElement>("#theme-mode")!;
  const colorList = document.querySelector<HTMLElement>("#theme-colors")!;
  const error = document.querySelector<HTMLElement>("#theme-error")!;
  const form = document.querySelector<HTMLFormElement>("#theme-form")!;
  const mode = (): Mode => modeSelect.value === "light" ? "light" : "dark";
  let theme: ThemeFile = { version: 1, light: {}, dark: {} };
  let working = theme;
  let saving = false;

  function renderColors() {
    const currentMode = mode();
    colorList.replaceChildren(...colorNames.map((name) => {
      const label = document.createElement("label");
      label.className = "theme-color";
      label.append(colors[name][0]);
      const input = document.createElement("input");
      input.type = "color";
      input.value = paletteColor(working[currentMode], name, currentMode);
      input.addEventListener("input", () => {
        working[currentMode][name] = input.value;
        apply(working, currentMode);
      });
      label.append(input);
      return label;
    }));
    apply(working, currentMode);
  }

  modeSelect.addEventListener("change", renderColors);
  document.querySelector("#theme-reset")!.addEventListener("click", () => {
    working[mode()] = {};
    renderColors();
  });
  document.querySelector("#theme-cancel")!.addEventListener("click", () => { if (!saving) dialog.close(); });
  dialog.addEventListener("cancel", (event) => { if (saving) event.preventDefault(); });
  dialog.addEventListener("close", () => apply(theme, systemMode()));
  scheme.addEventListener("change", () => { if (!dialog.open) apply(theme, systemMode()); });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (saving) return;
    saving = true;
    const data = structuredClone(working);
    error.textContent = "";
    form.inert = true;
    try {
      await invoke("save_workspace", { kind: "theme", data });
      theme = data;
      dialog.close();
    } catch (reason) {
      error.textContent = String(reason);
    } finally {
      form.inert = false;
      saving = false;
    }
  });
  apply(theme, systemMode());

  return {
    load(value: unknown) {
      const data = record(value);
      theme = { ...data, version: 1, light: readPalette(data.light), dark: readPalette(data.dark) };
      apply(theme, systemMode());
    },
    open() {
      working = structuredClone(theme);
      modeSelect.value = systemMode();
      error.textContent = "";
      renderColors();
      dialog.showModal();
    },
  };
}
