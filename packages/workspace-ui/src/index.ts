import { ICONS } from "./icons";
import { applyTheme, parseTheme, THEME_CHOICES, type ThemeChoice } from "./theme";

export { applyStoredTheme, defineEditorThemes, editorTheme, isDark, onThemeChange, type ThemeChoice } from "./theme";
export { languageFor, type Language } from "./languages";
export { registerDelimited } from "./delimited";
export { EditorGroups, type EditorGroupView } from "./editor-groups";
export { EditorLayoutModel, type EditorLayout, type EditorGroup, type EditorNode } from "./editor-layout";

export type LayoutStorage = Pick<Storage, "getItem" | "setItem">;

export interface WorkspaceShellOptions {
  title: string;
  preferencePrefix: "ajar" | "pad" | string;
  storage?: LayoutStorage | null;
  terminalActions?: boolean;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

const THEME: Record<ThemeChoice, { label: string; icon: string }> = {
  system: { label: "System", icon: `<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor"/>` },
  light: { label: "Light", icon: `<circle cx="8" cy="8" r="2.75" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>` },
  dark: { label: "Dark", icon: `<path d="M13 9.6A5.5 5.5 0 1 1 6.4 3a4.4 4.4 0 0 0 6.6 6.6Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>` },
};

/** Shared workspace structure and responsive layout. Product code owns data and embedded tools. */
export class WorkspaceShell {
  readonly shell: HTMLElement;
  private readonly events = new AbortController();
  private readonly observer: ResizeObserver;
  // Narrow, the files are a drawer: a phone upright, and since 18 October a
  // phone on its side too, whose width the editor and terminal need more.
  private readonly narrow = matchMedia("(max-width: 47.999rem), (max-height: 30rem) and (orientation: landscape) and (pointer: coarse)");
  private readonly storage: LayoutStorage | null;
  private readonly prefix: string;
  private hidden = false;
  private width = 15;
  private split = 0.6;
  private drawer = false;
  private frame = 0;
  private disposed = false;
  private drag: { el: HTMLElement; id: number; axis: "x" | "y" } | null = null;
  private theme: ThemeChoice = "system";
  private colours = true;
  onLayout = () => {};
  /** Syntax colours switched on or off. The product re-languages its editor models. */
  onHighlightChange = (_on: boolean) => {};

  constructor(app: HTMLElement, options: WorkspaceShellOptions) {
    const terminalActions = options.terminalActions === false ? "" : `<button class="new" id="new-terminal">New terminal</button><button class="split" id="split" aria-label="Split terminal" aria-pressed="false">Split</button>`;
    app.innerHTML = `
      <div class="shell">
        <div class="preview-bar" id="preview-bar" hidden></div>
        <header class="workspace-head">
          <button class="side-toggle" id="side-toggle" aria-controls="sidebar">Files</button>
          <h1 id="workspace" class="workspace-title"></h1>
          <div class="connection-status"><span class="dot" id="dot"></span><span class="status" id="status" role="status">connecting</span></div>
          <span class="badge" id="locked" hidden>locked</span>
          <span class="badge" id="readonly" hidden>read-only</span>
          <span class="people" id="people" role="group" aria-label="Participants"></span>
          <div class="workspace-actions" id="workspace-actions"></div>
          <button class="theme-toggle" id="theme-toggle"></button>
        </header>
        <div class="away" id="away" role="status" hidden></div>
        <div class="body">
          <div class="drawer-backdrop" id="drawer-backdrop" hidden></div>
          <aside id="sidebar" aria-label="Files">
            <div class="side-head"><strong>Files</strong><span id="filecount">Loading…</span><div class="sidebar-actions" id="sidebar-actions"></div><button id="drawer-close" aria-label="Close files" hidden>Close</button></div>
            <div id="tree"></div>
            <div class="sidebar-splitter" id="sidebar-splitter" role="separator" aria-orientation="vertical" aria-label="Resize file sidebar" tabindex="0"></div>
          </aside>
          <main class="main">
            <section class="viewer" id="viewer-pane" aria-label="Editor">
              <div class="viewer-head"><span class="region-label">Editor</span><span id="viewer-title">No file selected</span><div class="editor-actions" id="editor-actions"></div><button class="highlight-toggle" id="highlight-toggle"></button><button class="close-file" id="close-file" aria-label="Close file" hidden>Close</button></div>
              <div class="editor-content">
                <div class="editor-empty" id="editor-empty" tabindex="-1"><span class="empty-symbol" aria-hidden="true">{ }</span><strong>Select a file to start</strong><p>Open a file from Files to view or edit it.</p><button class="quiet-button" id="browse-files">Browse files</button></div>
                <div class="viewer-body" id="viewer" tabindex="-1" hidden></div>
              </div>
            </section>
            <div class="splitter" id="splitter" role="separator" aria-orientation="horizontal" aria-label="Resize editor and terminal" tabindex="0"></div>
            <section class="terminals" aria-label="Terminal">
              <div class="terminal-head"><span class="region-label">Terminal</span><div class="terminal-actions" id="terminal-actions">${terminalActions}</div></div>
              <nav class="tabs" id="tabs" aria-label="Terminal tabs"></nav>
              <div class="terms" id="terms"><div class="empty" id="empty"><strong>No terminals yet</strong><span>Choose New terminal to open a shell.</span></div></div>
            </section>
          </main>
        </div>
      </div>`;
    this.shell = app.querySelector<HTMLElement>(".shell")!;
    this.prefix = options.preferencePrefix;
    this.el("workspace").textContent = options.title;
    this.el("workspace").title = options.title;
    if (options.storage !== undefined) this.storage = options.storage;
    else { try { this.storage = window.localStorage; } catch { this.storage = null; } }
    this.hidden = this.read("sidebar") === "hidden";
    this.width = this.number("sidebarWidth", 15, 0, Infinity);
    this.split = this.number("split", 0.6, 0, 1);
    this.theme = parseTheme(this.read("theme"));
    applyTheme(this.theme);
    this.renderTheme();
    this.colours = this.read("highlight") !== "off";
    this.renderColours();
    const signal = this.events.signal;
    this.el("theme-toggle").addEventListener("click", () => {
      this.theme = THEME_CHOICES[(THEME_CHOICES.indexOf(this.theme) + 1) % THEME_CHOICES.length]!;
      this.write("theme", this.theme);
      applyTheme(this.theme);
      this.renderTheme();
    }, { signal });
    this.el("highlight-toggle").addEventListener("click", () => {
      this.colours = !this.colours;
      this.write("highlight", this.colours ? "on" : "off");
      this.renderColours();
      this.onHighlightChange(this.colours);
    }, { signal });
    this.el("side-toggle").addEventListener("click", () => {
      if (this.narrow.matches) this.setDrawer(!this.drawer);
      else { this.hidden = !this.hidden; this.write("sidebar", this.hidden ? "hidden" : "shown"); this.arrange(); }
    }, { signal });
    this.el("browse-files").addEventListener("click", () => this.showFiles(), { signal });
    this.el("drawer-close").addEventListener("click", () => this.setDrawer(false), { signal });
    this.el("drawer-backdrop").addEventListener("click", () => this.setDrawer(false), { signal });
    this.shell.addEventListener("keydown", (event) => this.drawerKeys(event), { signal });
    this.narrow.addEventListener("change", () => {
      const focusedInFiles = this.el("sidebar").contains(document.activeElement);
      this.setDrawer(false, false);
      this.arrange();
      if (focusedInFiles && (this.narrow.matches || this.hidden || document.activeElement === this.el("drawer-close"))) this.el("side-toggle").focus();
    }, { signal });
    window.addEventListener("resize", () => this.schedule(), { signal });
    this.bindSeparator("sidebar-splitter", "x");
    this.bindSeparator("splitter", "y");
    this.observer = new ResizeObserver(() => this.schedule());
    this.observer.observe(this.shell);
    this.observer.observe(this.shell.querySelector<HTMLElement>(".main")!);
    this.observer.observe(this.el("sidebar"));
    this.arrange();
  }

  el<T extends HTMLElement = HTMLElement>(id: string): T { return this.shell.querySelector<T>(`#${id}`)!; }
  /**
   * The way to the product's guide, which only the pages before this one
   * linked, and somebody sent a link here has seen none of those. In a tab of
   * its own, so what is going on here goes on. A phone's header has no room
   * for it: there it is at the end of Files, with `others`.
   */
  addHelp(what: string, ...others: HTMLElement[]): void {
    const help = (className: string) => {
      const a = document.createElement("a");
      a.className = className; a.href = "/help"; a.target = "_blank"; a.rel = "noopener"; a.title = `${what}, in a new tab`;
      a.innerHTML = `${ICONS.help}<span>Help</span>`;
      return a;
    };
    const links = document.createElement("nav");
    links.className = "side-links"; links.setAttribute("aria-label", "Elsewhere on this site");
    links.append(...others, help(""));
    this.el("workspace-actions").append(help("quiet-button help-link"));
    this.el("sidebar").append(links);
  }
  /** Whether files are coloured by their language, or all shown as plain text. */
  get highlight() { return this.colours; }
  private renderTheme() {
    const button = this.el("theme-toggle");
    const next = THEME_CHOICES[(THEME_CHOICES.indexOf(this.theme) + 1) % THEME_CHOICES.length]!;
    button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${THEME[this.theme].icon}</svg>`;
    button.setAttribute("aria-label", `Theme: ${THEME[this.theme].label}`);
    button.title = `Theme: ${THEME[this.theme].label} — switch to ${THEME[next].label}`;
    button.dataset.theme = this.theme;
  }
  private renderColours() {
    const button = this.el("highlight-toggle");
    button.textContent = "Colours";
    button.setAttribute("aria-pressed", String(this.colours));
    button.title = this.colours ? "Syntax colours on — show plain text" : "Syntax colours off — colour by language";
  }
  requestLayout() { this.schedule(); }
  private key(name: string) { return `${this.prefix}.${name}`; }
  private read(name: string) { try { return this.storage?.getItem(this.key(name)) ?? null; } catch { return null; } }
  private write(name: string, value: string) { try { this.storage?.setItem(this.key(name), value); } catch { /* Layout still works for this visit. */ } }
  private number(name: string, fallback: number, min: number, max: number) {
    const raw = this.read(name);
    const value = raw?.trim() ? Number(raw) : NaN;
    return Number.isFinite(value) && value > min && value < max ? value : fallback;
  }
  private rem() { return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16; }
  private limits() {
    const body = this.shell.querySelector<HTMLElement>(".body")!;
    const main = this.shell.querySelector<HTMLElement>(".main")!;
    const rem = this.rem();
    const maxWidth = Math.max(11, Math.min(24, (body.clientWidth - 20 * rem - 8) / rem));
    const height = Math.max(1, main.clientHeight - this.el("splitter").offsetHeight);
    const minHeight = Math.min(8 * rem, height * 0.4);
    return { maxWidth, height, minSplit: minHeight / height, maxSplit: 1 - minHeight / height };
  }
  private schedule() {
    if (this.disposed || this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.arrange(); this.onLayout(); });
  }
  private arrange() {
    if (this.disposed) return;
    const narrow = this.narrow.matches;
    const shown = narrow ? this.drawer : !this.hidden;
    this.shell.classList.toggle("narrow", narrow);
    this.shell.classList.toggle("drawer-open", this.drawer);
    this.shell.classList.toggle("no-sidebar", !shown);
    this.el("sidebar").hidden = !shown;
    this.el("sidebar-splitter").hidden = narrow || !shown;
    this.el("drawer-close").hidden = !narrow;
    this.el("drawer-backdrop").hidden = !this.drawer;
    this.el("side-toggle").setAttribute("aria-expanded", String(shown));
    const { maxWidth, height, minSplit, maxSplit } = this.limits();
    const width = clamp(this.width, 11, maxWidth);
    const split = clamp(this.split, minSplit, maxSplit);
    this.shell.style.setProperty("--sidebar-width", `${width}rem`);
    this.shell.style.setProperty("--editor-height", `${height * split}px`);
    this.range(this.el("sidebar-splitter"), 11, maxWidth, width, `${width.toFixed(1)} rem`);
    this.range(this.el("splitter"), minSplit * 100, maxSplit * 100, split * 100, `${Math.round(split * 100)}% editor`);
  }
  private range(el: HTMLElement, min: number, max: number, value: number, text: string) {
    el.setAttribute("aria-valuemin", String(Math.round(min)));
    el.setAttribute("aria-valuemax", String(Math.round(max)));
    el.setAttribute("aria-valuenow", String(Math.round(value)));
    el.setAttribute("aria-valuetext", text);
  }
  private bindSeparator(id: string, axis: "x" | "y") {
    const el = this.el(id);
    const signal = this.events.signal;
    const update = (value: number) => {
      const limits = this.limits();
      if (axis === "x") this.width = clamp(value, 11, limits.maxWidth);
      else this.split = clamp(value, limits.minSplit, limits.maxSplit);
      this.arrange(); this.schedule();
    };
    const persist = () => this.write(axis === "x" ? "sidebarWidth" : "split", String(axis === "x" ? this.width : this.split));
    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault(); el.focus(); el.setPointerCapture(event.pointerId);
      this.drag = { el, id: event.pointerId, axis }; el.classList.add("dragging");
    }, { signal });
    el.addEventListener("pointermove", (event) => {
      if (this.drag?.el !== el || this.drag.id !== event.pointerId) return;
      const box = this.shell.querySelector(axis === "x" ? ".body" : ".main")!.getBoundingClientRect();
      update(axis === "x" ? (event.clientX - box.left) / this.rem() : (event.clientY - box.top) / this.limits().height);
    }, { signal });
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) el.addEventListener(event, () => {
      if (this.drag?.el !== el) return;
      const drag = this.drag; this.drag = null; el.classList.remove("dragging");
      if (el.hasPointerCapture(drag.id)) el.releasePointerCapture(drag.id);
      persist();
    }, { signal });
    el.addEventListener("keydown", (event) => {
      const direction = event.key === (axis === "x" ? "ArrowLeft" : "ArrowUp") ? -1 : event.key === (axis === "x" ? "ArrowRight" : "ArrowDown") ? 1 : 0;
      if (!direction) return;
      event.preventDefault();
      const bounds = this.limits();
      const current = axis === "x" ? clamp(this.width, 11, bounds.maxWidth) : clamp(this.split, bounds.minSplit, bounds.maxSplit);
      update(current + direction * (axis === "x" ? 0.5 : 0.02) * (event.shiftKey ? 5 : 1));
      persist();
    }, { signal });
  }
  showFiles() {
    if (this.narrow.matches) this.setDrawer(true);
    else { this.hidden = false; this.write("sidebar", "shown"); this.arrange(); this.schedule(); this.focusFile(); }
  }
  private focusFile() {
    const visible = (selector: string) => [...this.el("sidebar").querySelectorAll<HTMLElement>(selector)].find((el) => el.getClientRects().length > 0);
    (visible(".tree-row.active, .row.on, .tree-row, .row") ?? visible("input:not(:disabled), select:not(:disabled), button:not(:disabled)") ?? this.el("drawer-close")).focus();
  }
  fileSelected() { const focus = this.drawer; this.setDrawer(false, false); return focus; }
  private setDrawer(open: boolean, restore = true) {
    const wasOpen = this.drawer;
    this.drawer = open && this.narrow.matches;
    const sidebar = this.el("sidebar");
    if (this.drawer) { sidebar.setAttribute("role", "dialog"); sidebar.setAttribute("aria-modal", "true"); }
    else { sidebar.removeAttribute("role"); sidebar.removeAttribute("aria-modal"); }
    for (const el of this.shell.querySelectorAll<HTMLElement>(".workspace-head, .preview-bar, .away, .main")) el.inert = this.drawer;
    this.arrange(); this.schedule();
    if (this.drawer) this.focusFile();
    else if (wasOpen && restore) this.el("side-toggle").focus();
  }
  private drawerKeys(event: KeyboardEvent) {
    if (!this.drawer) return;
    if (event.key === "Escape") { event.preventDefault(); this.setDrawer(false); return; }
    if (event.key !== "Tab") return;
    const items = [...this.el("sidebar").querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex="0"]')].filter(el => el.tabIndex >= 0 && el.getClientRects().length > 0);
    const first = items[0], last = items.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }
  dispose() {
    if (this.disposed) return;
    this.setDrawer(false, false);
    this.disposed = true;
    this.events.abort(); this.observer.disconnect(); cancelAnimationFrame(this.frame);
    if (this.drag && this.drag.el.hasPointerCapture(this.drag.id)) this.drag.el.releasePointerCapture(this.drag.id);
    this.drag?.el.classList.remove("dragging"); this.drag = null;
  }
}

/**
 * Monaco's button for a phone's or a tablet's keyboard is a textarea with no
 * name, which axe calls critical. Monaco makes it a moment after the editor,
 * only where it takes the device for iOS, and again each time the editor goes
 * from read-only to not; and an editor has no elements to look in until it
 * has a file. Looked for once, when the editor was made, it was never named.
 */
export function nameKeyboardButton(editor: { getDomNode(): HTMLElement | null; onDidChangeModel(run: () => void): unknown }): void {
  if (!navigator.maxTouchPoints || !/iPhone|iPad|Macintosh/.test(navigator.userAgent)) return;
  const name = () => editor.getDomNode()?.querySelector(".iPadShowKeyboard")?.setAttribute("aria-label", "Show the keyboard, to type in the editor");
  const watch = new MutationObserver(name);
  const look = () => {
    watch.disconnect();
    const widgets = editor.getDomNode()?.querySelector(".overlayWidgets");
    if (widgets) watch.observe(widgets, { childList: true });
    name();
  };
  editor.onDidChangeModel(look);
  look();
}
