import { WorkspaceShell, EditorGroups, type EditorGroupView, type LayoutStorage } from "@ajar/workspace-ui";

import { ICONS } from "@ajar/workspace-ui/icons";

const RUN_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5l7 4.5-7 4.5V3.5Z" fill="currentColor"/></svg>`;
const PREVIEW_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h9A1.5 1.5 0 0 1 14 4.5v7A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M2 6h12" stroke="currentColor" stroke-width="1.2"/></svg>`;
const SHARE_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5a2.5 2.5 0 0 0 3.6.1l2.2-2.2a2.5 2.5 0 0 0-3.5-3.5l-1 1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><path d="M9.5 6.5a2.5 2.5 0 0 0-3.6-.1L3.7 8.6a2.5 2.5 0 0 0 3.5 3.5l1-1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>`;

export interface PadElements {
  files: HTMLElement;
  editor: HTMLElement;
  terminal: HTMLElement;
  /** Where the terminals are, and their tabs once there is more than one. */
  terms: HTMLElement;
  tabs: HTMLElement;
  newTerminal: HTMLButtonElement;
  split: HTMLButtonElement;
  run: HTMLButtonElement;
  share: HTMLButtonElement;
  preview: HTMLButtonElement;
  backToEditor: HTMLButtonElement;
  /** Format the file in the editor; hidden where nothing formats it. */
  format: HTMLButtonElement;
  /** The indent, 4 spaces or 2. */
  indent: HTMLButtonElement;
  /** A Markdown file formatted, or not; hidden for other files. */
  markdown: HTMLButtonElement;
  /** Suggestions as you type, on or off (complete.ts). */
  suggest: HTMLButtonElement;
  previewPane: HTMLElement;
  imagePane: HTMLElement;
  /** Where a Markdown file shows formatted, beside the editor or over it. */
  markdownPane: HTMLElement;
  status: HTMLElement;
  presence: HTMLElement;
  title: HTMLElement;
}

function button(id: string, label: string, icon: string, title: string, primary = false) {
  const element = document.createElement("button");
  element.id = id;
  element.className = `pad-action${primary ? " primary" : ""}`;
  element.title = title;
  element.innerHTML = `${icon}<span>${label}</span>`;
  return element;
}

/** Pad's product controls and tool hosts mounted into the shared workspace shell. */
export class PadWorkspace {
  readonly shell: WorkspaceShell;
  readonly elements: PadElements;
  readonly groups: EditorGroups;
  private readonly layoutStorage: LayoutStorage | null;
  private readonly viewKey: string;
  readonly searchHost: HTMLElement;
  readonly searchButtons: HTMLButtonElement[];
  onSearch = () => {};
  private readonly tools: HTMLElement;

  constructor(root: HTMLElement, title: string, storage?: LayoutStorage | null) {
    this.shell = new WorkspaceShell(root, {
      title,
      storage,
      preferencePrefix: "pad",
      terminalActions: true,
    });
    this.shell.shell.classList.add("pad-shell");

    const searchButton = (mobile: boolean) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `icon search-toggle${mobile ? " search-mobile" : ""}`;
      b.setAttribute("aria-label", "Search files and contents");
      b.setAttribute("aria-controls", "project-search");
      b.setAttribute("aria-expanded", "false");
      b.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="m10 10 3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
      b.onclick = () => this.onSearch();
      return b;
    };
    this.searchButtons = [searchButton(false), searchButton(true)];
    this.shell.el("sidebar").querySelector(".side-head strong")!.after(this.searchButtons[0]!);
    this.shell.el("side-toggle").after(this.searchButtons[1]!);
    this.searchHost = document.createElement("section");
    this.searchHost.id = "project-search";
    this.searchHost.className = "project-search";
    this.searchHost.setAttribute("aria-label", "Project search");
    this.searchHost.hidden = true;
    this.shell.el("tree").after(this.searchHost);

    const titleText = document.createElement("span");
    titleText.id = "title";
    titleText.textContent = title;
    this.shell.el("workspace").replaceChildren(titleText);

    const presence = document.createElement("span");
    presence.id = "presence";
    presence.className = "presence";
    this.shell.el("people").replaceChildren(presence);

    const run = button("run", "Run", RUN_ICON, "Run this file", true);
    const preview = button("preview", "Preview", PREVIEW_ICON, "Open the server running in this folder");
    preview.hidden = true;
    const share = button("share", "Share", SHARE_ICON, "Copy the link");
    // Where accounts start. A link, not a button: it goes somewhere.
    const pads = document.createElement("a");
    pads.id = "your-pads";
    pads.className = "pad-action pad-link";
    pads.href = "/dashboard";
    pads.innerHTML = `${ICONS.pads}<span>Your pads</span>`;
    pads.title = "Your pads";
    pads.setAttribute("aria-label", "Your pads");
    this.shell.el("workspace-actions").append(run, preview, share, pads);
    // Again under the files on a phone, for the narrowest header drops it.
    const again = pads.cloneNode(true) as HTMLAnchorElement;
    again.removeAttribute("id");
    again.className = "";
    this.shell.addHelp("What a pad can do", again);

    const backToEditor = button("back-to-editor", "Back to editor", "", "Return to the editor");
    backToEditor.hidden = true;
    // What the editor does to the file in it, quiet beside Colours as an
    // editor's status bar has them: no more than a word each until wanted.
    this.tools = document.createElement("span");
    this.tools.className = "editor-tools";
    const tool = (id: string, label: string) => {
      const element = document.createElement("button");
      element.id = id;
      element.className = "editor-tool";
      element.textContent = label;
      return element;
    };
    const format = tool("format-file", "Format");
    format.hidden = true;
    const indent = tool("indent", "Spaces: 4");
    const markdown = tool("markdown-view", "Preview");
    markdown.hidden = true;
    markdown.setAttribute("aria-pressed", "false");
    // Shown by complete.ts once the editor is up and it knows the setting.
    const suggest = tool("suggest", "Suggest");
    suggest.hidden = true;
    this.tools.append(format, markdown, indent, suggest);
    this.shell.el("editor-actions").append(this.tools, backToEditor);
    this.shell.el("close-file").hidden = true;

    const files = this.shell.el("tree");
    files.id = "files";
    files.className = "files";

    this.shell.el("editor-empty").hidden = true;
    const viewer = this.shell.el("viewer");
    viewer.hidden = false;
    const editor = document.createElement("div");
    editor.id = "editor";
    editor.className = "editor";
    const previewPane = document.createElement("div");
    previewPane.id = "preview-pane";
    previewPane.className = "preview";
    previewPane.hidden = true;
    // An image the pad shows in place of the editor: a plot, a picture.
    const imagePane = document.createElement("div");
    imagePane.id = "image-pane";
    imagePane.className = "image-view";
    imagePane.hidden = true;
    // After the editor, which it sits beside or covers (style.css), and
    // which it leaves with when an image or the server preview replaces it.
    const markdownPane = document.createElement("article");
    markdownPane.id = "markdown-pane";
    markdownPane.className = "md-view";
    markdownPane.tabIndex = 0;
    markdownPane.hidden = true;
    viewer.replaceChildren(editor, markdownPane, previewPane, imagePane);

    const terms = this.shell.el("terms");
    this.shell.el("empty").remove();
    const terminal = document.createElement("div");
    terminal.id = "terminal";
    terminal.className = "terminal shown";
    terms.append(terminal);

    this.shell.el("status").textContent = "opening…";
    this.shell.el("viewer-title").textContent = "No file selected";
    this.elements = {
      files,
      editor,
      terminal,
      terms,
      tabs: this.shell.el("tabs"),
      newTerminal: this.shell.el<HTMLButtonElement>("new-terminal"),
      split: this.shell.el<HTMLButtonElement>("split"),
      run,
      share,
      preview,
      backToEditor,
      format,
      indent,
      markdown,
      suggest,
      previewPane,
      imagePane,
      markdownPane,
      status: this.shell.el("status"),
      presence,
      title: titleText,
    };
    const groupContent = document.createElement("div");
    groupContent.append(editor, markdownPane, imagePane);
    let preferences = storage;
    if (preferences === undefined) { try { preferences = localStorage; } catch { preferences = null; } }
    this.layoutStorage = preferences ?? null;
    this.viewKey = `pad.editors.${title}.views`;
    viewer.classList.add("has-editor-groups");
    this.groups = new EditorGroups(viewer, { content: groupContent, storage: preferences, key: `pad.editors.${title}` });
    viewer.append(previewPane);
    this.groups.onChange = () => this.shell.requestLayout();

  }

  readViewStates(id: string): Record<string, unknown> {
    try { const value = JSON.parse(this.layoutStorage?.getItem(this.viewKey) ?? "{}"); return value?.[id] ?? {}; } catch { return {}; }
  }
  readMarkdownModes(id: string): string[] {
    try { const paths = JSON.parse(this.layoutStorage?.getItem(`${this.viewKey}.markdown`) ?? "{}")[id]; return Array.isArray(paths) ? paths.filter(path => typeof path === "string") : []; } catch { return []; }
  }
  saveViewStates(value: Record<string, Record<string, unknown>>, markdown: Record<string, string[]>) {
    try { this.layoutStorage?.setItem(this.viewKey, JSON.stringify(value)); this.layoutStorage?.setItem(`${this.viewKey}.markdown`, JSON.stringify(markdown)); } catch { /* Layout still works for this visit. */ }
  }

  /** Each group owns its tool hosts; elements always points at the focused group. */
  groupHosts(view: EditorGroupView) {
    let editor = view.content.querySelector<HTMLElement>(".editor");
    let markdownPane = view.content.querySelector<HTMLElement>(".md-view");
    let imagePane = view.content.querySelector<HTMLElement>(".image-view");
    if (!editor) {
      editor = document.createElement("div"); editor.className = "editor";
      markdownPane = document.createElement("article"); markdownPane.className = "md-view"; markdownPane.tabIndex = 0; markdownPane.hidden = true;
      imagePane = document.createElement("div"); imagePane.className = "image-view"; imagePane.hidden = true;
      view.content.append(editor, markdownPane, imagePane);
    }
    return { editor, markdownPane: markdownPane!, imagePane: imagePane! };
  }
  useGroup(view: EditorGroupView) { const hosts = this.groupHosts(view); Object.assign(this.elements, hosts); return hosts; }

  setActiveFile(path: string) {
    const title = this.shell.el("viewer-title");
    title.textContent = path || "No file selected";
    title.title = path;
  }

  setFileCount(count: number) {
    this.shell.el("filecount").textContent = `${count} ${count === 1 ? "file" : "files"}`;
  }

  /**
   * The bar under the header, for someone who can only view: what they can
   * do instead, always on screen. `null` takes it away.
   *
   * A labelled region, not the live status the shell gives it: it is
   * redrawn as files are opened, and a live region would read the whole bar
   * aloud again each time.
   */
  setBanner(content: HTMLElement | null) {
    const bar = this.shell.el("away");
    if (!content && bar.hidden) return;
    bar.classList.add("pad-banner");
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Viewing");
    bar.removeAttribute("aria-live");
    bar.replaceChildren(...(content ? [content] : []));
    bar.hidden = !content;
    this.shell.requestLayout();
  }

  setPreview(open: boolean) {
    this.elements.preview.classList.toggle("on", open);
    this.elements.backToEditor.hidden = !open;
    this.shell.el("viewer-pane").setAttribute("aria-label", open ? "Server preview" : "Editor");
    this.shell.el("highlight-toggle").hidden = open;
    this.tools.hidden = open;
    this.shell.el("viewer-title").textContent = open ? "Server preview" : this.elements.editor.dataset.active ?? "No file selected";
    this.groups.root.hidden = open;
    this.groups.switcher.hidden = open || this.groups.model.groups.length < 2;
    this.shell.requestLayout();
  }

  /** An image in place of the editor, or the editor back: `null`. */
  setImage(path: string | null) {
    this.elements.backToEditor.hidden = path === null;
    this.shell.el("viewer-pane").setAttribute("aria-label", path === null ? "Editor" : "Image");
    this.shell.el("highlight-toggle").hidden = path !== null;
    this.tools.hidden = path !== null;
    this.shell.el("viewer-title").textContent = path ?? this.elements.editor.dataset.active ?? "No file selected";
    this.shell.requestLayout();
  }

  fileSelected() { return this.shell.fileSelected(); }
  showSearch(open: boolean) {
    this.elements.files.hidden = open;
    this.searchHost.hidden = !open;
    this.shell.el("sidebar").setAttribute("aria-label", open ? "Files and search" : "Files");
    for (const b of this.searchButtons) b.setAttribute("aria-expanded", String(open));
    if (open) this.shell.showFiles();
    this.shell.requestLayout();
  }
  onLayout(callback: () => void) { this.shell.onLayout = callback; }
  get highlight() { return this.shell.highlight; }
  onHighlightChange(callback: (on: boolean) => void) { this.shell.onHighlightChange = callback; }
  dispose() { this.groups.dispose(); this.shell.dispose(); }
}
