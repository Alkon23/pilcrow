import { invoke } from "@tauri-apps/api/core";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

type StartLocation = { file: string | null; folder: string | null };
type Update = { id: string; data: number[]; exit: string | null };
type Session = {
  id: string;
  item: HTMLElement;
  tab: HTMLButtonElement;
  panel: HTMLElement;
  screen: HTMLElement;
  status: HTMLElement;
  terminal: Terminal;
  fit: FitAddon;
  state: "starting" | "running" | "ended";
};

const encoder = new TextEncoder();
const inputChunkSize = 8192;

function colors() {
  const styles = getComputedStyle(document.documentElement);
  const color = (name: string) => styles.getPropertyValue(`--${name}`).trim();
  return {
    background: color("canvas"),
    foreground: color("text"),
    cursor: color("accent-text"),
    cursorAccent: color("canvas"),
    selectionBackground: color("selection"),
  };
}

function attachResize(dock: HTMLElement) {
  const area = dock.parentElement!;
  const divider = dock.querySelector<HTMLElement>("#terminal-divider")!;
  const minimum = 104;
  let preferredHeight = 240;
  let drag: { pointerId: number; y: number; height: number } | undefined;

  function resize(height = preferredHeight, remember = false) {
    const maximum = Math.max(0, area.clientHeight - 80);
    const min = Math.min(minimum, maximum);
    const size = Math.round(Math.max(min, Math.min(maximum, height)));
    if (remember) preferredHeight = size;
    dock.style.setProperty("--terminal-height", `${size}px`);
    divider.setAttribute("aria-valuemin", String(min));
    divider.setAttribute("aria-valuemax", String(maximum));
    divider.setAttribute("aria-valuenow", String(size));
  }

  new ResizeObserver(() => resize()).observe(area);
  divider.onpointerdown = (event) => {
    if (event.button !== 0 || drag) return;
    drag = { pointerId: event.pointerId, y: event.clientY, height: dock.offsetHeight };
    divider.focus({ preventScroll: true });
    divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = (event) => {
    if (drag?.pointerId === event.pointerId) resize(drag.height + drag.y - event.clientY, true);
  };
  divider.onlostpointercapture = (event) => {
    if (drag?.pointerId === event.pointerId) drag = undefined;
  };
  divider.onkeydown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const height = dock.offsetHeight;
    switch (event.key) {
      case "ArrowUp": resize(height + 16, true); break;
      case "ArrowDown": resize(height - 16, true); break;
      case "Home": resize(minimum, true); break;
      case "End": resize(area.clientHeight, true); break;
      default: return;
    }
    event.preventDefault();
  };
}

export function attachTerminal(
  dock: HTMLElement,
  toggle: HTMLButtonElement,
  location: () => StartLocation,
  notify: (message: string, error: boolean) => void,
) {
  const tabs = dock.querySelector<HTMLElement>("#terminal-tabs")!;
  const panels = dock.querySelector<HTMLElement>("#terminal-sessions")!;
  const template = dock.querySelector<HTMLTemplateElement>("#terminal-session-template")!;
  const add = dock.querySelector<HTMLButtonElement>("#terminal-new")!;
  const sessions = new Map<string, Session>();
  const fitActive = () => { if (!dock.hidden) active?.fit.fit(); };
  const screenResize = new ResizeObserver(fitActive);
  let active: Session | undefined;
  let nextNumber = 1;
  let timer: number | undefined;
  let reading = false;
  let readFailed = false;

  attachResize(dock);
  new MutationObserver(() => {
    const theme = colors();
    for (const { terminal } of sessions.values()) terminal.options.theme = theme;
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

  function show(visible: boolean) {
    dock.hidden = !visible;
    toggle.setAttribute("aria-expanded", String(visible));
    if (!visible) toggle.focus();
  }

  function select(session: Session, focusTab: boolean) {
    active = session;
    for (const candidate of sessions.values()) {
      const selected = candidate === session;
      candidate.item.classList.toggle("is-active", selected);
      candidate.tab.setAttribute("aria-selected", String(selected));
      candidate.tab.tabIndex = selected ? 0 : -1;
      candidate.panel.hidden = !selected;
    }
    screenResize.disconnect();
    screenResize.observe(session.screen);
    fitActive();
    session.item.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focusTab) session.tab.focus({ preventScroll: true });
    else session.terminal.focus();
  }

  function scheduleRead() {
    if (reading || timer !== undefined || ![...sessions.values()].some((session) => session.state === "running")) return;
    timer = window.setTimeout(read, readFailed ? 500 : 32);
  }

  async function read() {
    timer = undefined;
    reading = true;
    try {
      for (const update of await invoke<Update[]>("read_terminals")) {
        const session = sessions.get(update.id);
        if (!session) continue;
        if (update.data.length) session.terminal.write(Uint8Array.from(update.data));
        if (update.exit !== null) {
          session.state = "ended";
          session.terminal.options.disableStdin = true;
          session.status.textContent = update.exit;
          session.status.hidden = false;
        }
      }
      readFailed = false;
    } catch (error) {
      if (!readFailed) notify(`Could not read terminal output: ${String(error)}`, true);
      readFailed = true;
    } finally {
      reading = false;
      scheduleRead();
    }
  }

  function closeSession(session: Session) {
    const all = [...sessions.values()];
    const index = all.indexOf(session);
    const next = all[index + 1] ?? all[index - 1];
    const restoreFocus = session.item.contains(document.activeElement);
    sessions.delete(session.id);
    session.terminal.dispose();
    session.item.remove();
    session.panel.remove();
    if (active === session) {
      if (next) select(next, true);
      else {
        active = undefined;
        screenResize.disconnect();
        show(false);
      }
    } else if (restoreFocus) {
      active?.tab.focus();
    }
    if (session.state !== "ended") {
      void invoke("close_terminal", { id: session.id })
        .catch((error) => notify(`Could not close terminal: ${String(error)}`, true));
    }
  }

  async function paste() {
    const session = active;
    if (!session || session.state !== "running" || dock.hidden) return;
    try {
      const text = await readText();
      if (!text || active !== session || session.state !== "running" || dock.hidden ||
          !session.screen.contains(document.activeElement)) return;
      session.terminal.paste(text);
    } catch (error) {
      notify(`Could not paste into terminal: ${String(error)}`, true);
    }
  }

  async function newSession(start = location(), exact = false) {
    const id = crypto.randomUUID();
    const name = `CMD ${nextNumber++}`;
    const item = document.createElement("div");
    const tab = document.createElement("button");
    const close = document.createElement("button");
    const panel = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    const screen = panel.querySelector<HTMLElement>(".terminal-screen")!;
    const status = panel.querySelector<HTMLElement>(".terminal-status")!;
    const terminal = new Terminal({
      fontFamily: getComputedStyle(dock).getPropertyValue("--code-font").trim(),
      fontSize: 13,
      cursorBlink: true,
      disableStdin: true,
      screenReaderMode: true,
      scrollback: 5000,
      theme: colors(),
      windowsPty: { backend: "conpty" },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    const session: Session = { id, item, tab, panel, screen, status, terminal, fit, state: "starting" };

    item.className = "tab-item";
    item.setAttribute("role", "presentation");
    tab.type = close.type = "button";
    tab.className = "tab-name";
    tab.id = `terminal-tab-${id}`;
    tab.textContent = name;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", `terminal-session-${id}`);
    tab.onclick = () => select(session, true);
    close.className = "tab-close";
    close.title = `Close ${name}`;
    close.setAttribute("aria-label", close.title);
    close.onclick = () => closeSession(session);
    item.onmousedown = (event) => { if (event.button === 1) event.preventDefault(); };
    item.onauxclick = (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      closeSession(session);
    };
    item.append(tab, close);
    panel.id = `terminal-session-${id}`;
    panel.setAttribute("aria-labelledby", tab.id);
    sessions.set(id, session);
    tabs.append(item);
    panels.append(panel);
    terminal.open(screen);
    screen.addEventListener("contextmenu", (event) => {
      if (event.button !== 2 || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      terminal.focus();
      void paste();
    }, true);
    terminal.textarea?.setAttribute("aria-label", `${name} terminal input`);
    select(session, false);
    add.scrollIntoView({ block: "nearest", inline: "nearest" });

    let input = Promise.resolve();
    function send(bytes: Uint8Array) {
      if (session.state !== "running" || !bytes.length) return;
      input = input.then(async () => {
        for (let offset = 0; offset < bytes.length && sessions.has(id) && session.state === "running"; offset += inputChunkSize) {
          await invoke("write_terminal", { id, data: Array.from(bytes.subarray(offset, offset + inputChunkSize)) });
        }
      }).catch((error) => {
        if (sessions.has(id) && session.state === "running") notify(`Could not send terminal input: ${String(error)}`, true);
      });
    }
    terminal.onData((data) => send(encoder.encode(data)));
    terminal.onBinary((data) => send(Uint8Array.from(data, (byte) => byte.charCodeAt(0))));
    let pendingSize: { cols: number; rows: number } | undefined;
    let resizing = false;
    terminal.onResize(({ cols, rows }) => resizeTerminal(cols, rows));
    function resizeTerminal(cols: number, rows: number) {
      if (session.state !== "running") return;
      pendingSize = { cols, rows };
      if (!resizing) void sendSize();
    }
    async function sendSize() {
      resizing = true;
      try {
        while (pendingSize && sessions.has(id) && session.state === "running") {
          const size = pendingSize;
          pendingSize = undefined;
          await invoke("resize_terminal", { id, ...size });
        }
      } catch (error) {
        if (sessions.has(id) && session.state === "running") notify(`Could not resize terminal: ${String(error)}`, true);
      } finally {
        resizing = false;
      }
    }
    const { cols, rows } = terminal;
    try {
      await invoke("start_terminal", { id, ...start, exact, cols, rows });
      if (!sessions.has(id)) {
        await invoke("close_terminal", { id });
        return;
      }
      if (session.state !== "starting") return;
      session.state = "running";
      terminal.options.disableStdin = false;
      if (cols !== terminal.cols || rows !== terminal.rows) resizeTerminal(terminal.cols, terminal.rows);
      scheduleRead();
    } catch (error) {
      session.state = "ended";
      status.textContent = String(error);
      status.hidden = false;
    }
  }

  toggle.onclick = () => {
    show(dock.hidden);
    if (dock.hidden) return;
    if (active) select(active, false);
    else void newSession();
  };
  add.onclick = () => void newSession();
  tabs.onkeydown = (event) => {
    if (!active || event.target !== active.tab || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const all = [...sessions.values()];
    const index = all.indexOf(active);
    let next: Session;
    switch (event.key) {
      case "ArrowLeft": next = all[(index + all.length - 1) % all.length]; break;
      case "ArrowRight": next = all[(index + 1) % all.length]; break;
      case "Home": next = all[0]; break;
      case "End": next = all[all.length - 1]; break;
      default: return;
    }
    event.preventDefault();
    select(next, true);
  };

  return {
    paste,
    openAt(target: { folder: string } | { file: string }) {
      show(true);
      void newSession({ file: null, folder: null, ...target }, true);
    },
  };
}
