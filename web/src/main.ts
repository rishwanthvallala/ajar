import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { applyStoredTheme, applyTheme, isDark, onThemeChange, THEME_CHOICES, themeChoice } from "@ajar/workspace-ui/theme";
import "@ajar/workspace-ui/theme.css";
import "./style.css";
import "@ajar/workspace-ui/workspace.css";
import "@ajar/workspace-ui/tools.css";
import "@ajar/workspace-ui/kit.css";
import "./session.css";
import { clearToasts, confirmDialog, progressToast, toast, toastRegions } from "@ajar/workspace-ui/kit";
import { droppedFiles, pickFiles } from "@ajar/workspace-ui/uploads";
import type { Place } from "@ajar/workspace-ui/problems";
import { ProjectSearch } from "@ajar/workspace-ui/search";
import { matchesIn, type ReplacementPlan } from "@ajar/workspace-ui/search-match";

import { colourFor } from "./colours";
import { Connection, ConnState } from "./connection";
import { type FindOptions, HostFiles, sumOf } from "./ops";
import { placeLinks, Places, screenReaderToggle, screenReaderWanted, touchKeys } from "./terminal-extras";
import { FileTree } from "./tree";
import { Workspace } from "./workspace";
import { SessionDocuments } from "./documents";
import { Sealer } from "./sealed";
import { codeFontPx } from "./scale";
import {
  Channel,
  Control,
  Frame,
  Fs,
  isStream,
  jsonFrame,
  parseJson,
  Person,
  Presence,
  Pty,
  SnapshotBody,
  SNAPSHOT_STREAM,
  Store,
  streamFrame,
  TARGET_ALL,
  textEncoder,
  PROTOCOL_VERSION,
} from "./proto";

applyStoredTheme("ajar");

const app = document.getElementById("app")!;

/** `/j/quiet-ember-4417` → `quiet-ember-4417` */
function sessionFromPath(): string | null {
  const m = location.pathname.match(/^\/j\/([a-z0-9-]+)\/?$/i);
  return m ? m[1] : null;
}

const session = sessionFromPath();
if (import.meta.env.DEV && new URLSearchParams(location.search).get("preview") === "workspace") {
  void import("./workspace-preview").then(({ renderPreview }) => renderPreview(app));
} else if (/^\/help\/?$/.test(location.pathname)) {
  // The guide, as a page of the site — as the pad's is of its own.
  void import("./help").then(({ renderHelp }) => renderHelp(app, themeButton));
} else if (!session) {
  renderLanding();
} else if (!hasKey(location.hash)) {
  // Every host sends a key, after the #. Without it — or with it cut short,
  // as a narrow terminal used to cut it — the page joined anyway, could read
  // nothing, and sat on "Loading…" for good.
  incompleteLink(session);
} else {
  renderJoin(session);
}

// ------------------------------------------------------------ dead ends

/** Whether the link carries a whole key: 32 bytes, as 43 base64url characters. */
function hasKey(hash: string): boolean {
  return /[#&]k=[A-Za-z0-9_-]{43}(?:&|$)/.test(hash);
}

interface GateOptions {
  title: string;
  /** The session it is about, shown as a chip. */
  session?: string;
  lines: string[];
  /** A command to copy, shown whole and scrollable. */
  command?: string;
  /** The one thing to do next. */
  action?: { label: string; run: () => void };
  /** "alert" for something wrong, "info" for a plain end. */
  tone?: "alert" | "info";
}

/**
 * A screen with nowhere further to go: what happened, in a sentence or two,
 * and the one thing to do about it. It takes the page's title and the
 * focus, so it is announced rather than silently swapped in.
 */
function gate(options: GateOptions) {
  const icon =
    options.tone === "info"
      ? `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v5M12 8h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`
      : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l9.5 17h-19z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M12 10v4M12 17h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
  // What the session last said is not true of the end of it: "You're still
  // in" stood under "The host ended the session".
  clearToasts();
  app.innerHTML = `
    <main class="centered">
      <section class="gate ${options.tone ?? "alert"}">
        <div class="gate-icon">${icon}</div>
        <h1 tabindex="-1">${escapeHtml(options.title)}</h1>
        ${options.session ? `<code class="name-chip">${escapeHtml(options.session)}</code>` : ""}
        ${options.lines.map((l) => `<p class="muted">${escapeHtml(l)}</p>`).join("")}
        ${options.command ? `<div class="install gate-command"><code id="gate-command" tabindex="0">${escapeHtml(options.command)}</code><button type="button" id="gate-copy">copy</button></div>` : ""}
        ${options.action ? `<button type="button" id="gate-action" class="gate-action">${escapeHtml(options.action.label)}</button>` : ""}
      </section>
    </main>`;
  document.title = `${options.title} · ajar`;
  if (options.action) (document.getElementById("gate-action") as HTMLButtonElement).onclick = options.action.run;
  const copy = document.getElementById("gate-copy") as HTMLButtonElement | null;
  if (copy && options.command) {
    const text = options.command;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        copy.textContent = "copied";
      } catch {
        copy.textContent = "select it";
      }
    };
  }
  (app.querySelector(".gate h1") as HTMLElement).focus();
}

function incompleteLink(session: string) {
  gate({
    title: "This link is incomplete",
    session,
    lines: [
      "The part after #k= is missing or cut short, and without it nothing in the session can be read.",
      "Ask the host to send the whole link — [c] on their panel copies it.",
    ],
  });
}

// ------------------------------------------------------------ landing page

/** The same three choices as the workspace, kept under the same name: for the pages that are not one. */
function themeButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "theme-toggle landing-theme";
  const paint = () => {
    const now = themeChoice();
    const next = THEME_CHOICES[(THEME_CHOICES.indexOf(now) + 1) % THEME_CHOICES.length]!;
    button.textContent = `Theme: ${now[0]!.toUpperCase()}${now.slice(1)}`;
    button.setAttribute("aria-label", `Theme: ${now}. Switch to ${next}.`);
  };
  button.onclick = () => {
    const now = themeChoice();
    const next = THEME_CHOICES[(THEME_CHOICES.indexOf(now) + 1) % THEME_CHOICES.length]!;
    try {
      localStorage.setItem("ajar.theme", next);
    } catch {
      // Not kept, but still applied for this page.
    }
    applyTheme(next);
    paint();
  };
  paint();
  return button;
}

function renderLanding() {
  app.innerHTML = `
    <main class="landing">
      <header class="landing-head">
        <h1>ajar</h1>
        <p class="tagline">Leave a machine open to someone.</p>
        <span id="landing-theme"></span>
      </header>

      <p class="lede">
        One command turns a folder on your machine into a live workspace —
        real terminals, the real toolchain, your actual files. Whoever you
        send the link to opens it and starts working. Nothing to install on
        their side, no account, no port forwarding.
      </p>

      <div class="install">
        <code id="install-cmd" tabindex="0">curl -sSf ${location.origin}/run.sh | sh</code>
        <button id="copy" title="Copy">copy</button>
      </div>

      <ol class="steps">
        <li><code>ajar ~/projects/api</code> — it prints a link and keeps running</li>
        <li>Send the link. They type a name and they're in.</li>
        <li>Press <kbd>q</kbd>. Every terminal ends and the link stops working.</li>
      </ol>

      <section class="caveats">
        <h2>What a guest can and cannot do</h2>
        <p>
          A guest gets a shell with your real toolchain, confined by the
          operating system: they cannot write outside the folder you shared,
          and they cannot read your SSH keys or cloud credentials. Temp
          directories and build caches stay writable, because otherwise
          nothing compiles.
        </p>
        <p>
          <strong>macOS</strong> uses Seatbelt, which denies a named list of
          credential locations. <strong>Linux</strong> uses Landlock, which
          only grants — so the whole of your home directory is invisible
          apart from the shell config and build caches handed back. Linux is
          the stricter of the two.
        </p>
        <p>
          <strong>It is a sandbox, not a virtual machine.</strong> It stops
          the ordinary case — a stray <code>rm -rf</code>, an idle look
          through <code>~/.ssh</code>. It does not stop someone determined
          with a kernel bug.
        </p>
        <p>
          Either way: anything inside the shared folder is theirs to read,
          including a <code>.env</code> sitting next to the code. The agent
          points that out before it prints the link.
        </p>
      </section>

      <section class="facts">
        <h2>What it does today</h2>
        <ul>
          <li>Shared terminals — everyone sees the same output, everyone can type</li>
          <li>A live file tree, with the project's own ignore rules applied</li>
          <li>Files two people can edit at once, with cursors</li>
          <li>End-to-end encryption — the relay routes what it cannot read</li>
          <li>Reconnects invisibly; terminals keep running while you're away</li>
          <li>macOS and Linux hosts. Windows works through WSL2, untested</li>
        </ul>
        <h2>What it doesn't</h2>
        <ul>
          <li>Keep anything once you close it. While it is open the relay holds a
            sealed copy of the folder, which it cannot read, so guests can still
            read the files if you drop off; <code>--no-sync</code> turns that off</li>
        </ul>
      </section>

      <footer class="landing-foot">
        Already have a link? It looks like <code>/j/quiet-ember-4417#k=…</code>,
        and needs everything after the <code>#</code>.
        <a href="/help">The guide</a> has the rest: what a guest can do, the
        panel's keys, and what happens when your connection drops.
      </footer>
    </main>`;

  document.getElementById("landing-theme")!.replaceWith(themeButton());

  const copy = document.getElementById("copy") as HTMLButtonElement;
  copy.onclick = async () => {
    const cmd = document.getElementById("install-cmd")!.textContent ?? "";
    try {
      await navigator.clipboard.writeText(cmd);
      copy.textContent = "copied";
      setTimeout(() => (copy.textContent = "copy"), 1500);
    } catch {
      copy.textContent = "select it";
    }
  };
}

// --------------------------------------------------------------- join screen

function renderJoin(session: string) {
  // Read the key before the fragment can be lost to navigation.
  const sealerReady = Sealer.fromHash(location.hash).catch(() => "cannot" as const);
  app.innerHTML = `
    <main class="centered">
      <h1>ajar</h1>
      <p class="muted">Joining <code>${session}</code></p>
      <form id="join">
        <label for="name" class="join-label">Your name, as others will see it</label>
        <input id="name" placeholder="Ada" autocomplete="nickname" maxlength="32" required />
        <button type="submit">Join</button>
      </form>
      <p class="notice">
        You'll get a shell on someone else's machine. Everything you run there
        runs as them, in the folder they shared.
      </p>
    </main>`;

  const form = document.getElementById("join") as HTMLFormElement;
  const input = document.getElementById("name") as HTMLInputElement;
  // Storage a browser refuses is a name typed again, not a page that cannot
  // join: these two threw, and Join did nothing but reload.
  try {
    input.value = localStorage.getItem("ajar.name") ?? "";
  } catch {
    // None kept, then.
  }
  input.focus();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    try {
      localStorage.setItem("ajar.name", name);
    } catch {
      // As above.
    }
    const sealer = await sealerReady;
    if (!sealer) return incompleteLink(session);
    // It threw where nobody was listening, and Join did nothing.
    if (sealer === "cannot") {
      return gate({
        title: "This address can't open an encrypted session",
        session,
        lines: ["Everything in a session is encrypted, and a browser only does that on an https:// address. Ask the host for a link that begins with https://."],
      });
    }
    renderSession(session, name, sealer);
  };
}

// ------------------------------------------------------------ session screen

interface TerminalTab {
  ptyId: number;
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
}

function renderSession(session: string, name: string, sealer: Sealer) {
  const workspace = new Workspace(app, session);
  // There before the first thing is said: a live region made together with
  // its first message is one screen readers often miss.
  toastRegions();

  const statusEl = document.getElementById("status")!;
  /** Beside the status, not in it: the retry countdown is not news. */
  const statusDetailEl = document.createElement("span");
  statusDetailEl.className = "status-detail";
  statusEl.after(statusDetailEl);
  const dotEl = document.getElementById("dot")!;
  const peopleEl = document.getElementById("people")!;
  const tabsEl = document.getElementById("tabs")!;
  const termsEl = document.getElementById("terms")!;
  const emptyEl = document.getElementById("empty")!;
  const newBtn = document.getElementById("new-terminal") as HTMLButtonElement;
  const splitBtn = document.getElementById("split") as HTMLButtonElement;
  // Said where the keys are needed, and to screen readers on the terminal.
  const termHint = document.createElement("span");
  termHint.className = "term-hint";
  termHint.id = "term-hint";
  termHint.textContent = "F6 leaves the terminal";
  document.querySelector(".terminal-head .region-label")?.after(termHint);
  /** Why the last New terminal did nothing, until one opens. */
  const termNotice = document.createElement("span");
  termNotice.className = "term-notice";
  termNotice.setAttribute("role", "status");
  document.getElementById("terminal-actions")!.prepend(termNotice);

  const awayEl = document.getElementById("away")!;
  const lockedEl = document.getElementById("locked") as HTMLElement;
  const readOnlyEl = document.getElementById("readonly") as HTMLElement;
  /** Set by the host. Enforced there too — this only stops us wasting bytes. */
  let readOnly = false;
  /**
   * Whether this page has decided about opening a first terminal. Once per
   * page: someone who closes their last terminal meant to.
   */
  let firstTerminalSettled = false;
  /**
   * The editor's files fetched ahead of the first file opened, once: when the
   * page is next idle after the first terminal has printed, so that nothing
   * a guest is waiting for — the page, the tree, the prompt — shares the
   * link with it.
   */
  let editorWarmed = false;
  function warmEditor() {
    if (editorWarmed) return;
    editorWarmed = true;
    const idle = (window as { requestIdleCallback?: (run: () => void, options: { timeout: number }) => void }).requestIdleCallback;
    if (idle) idle(() => workspace.editor.warm(), { timeout: 2000 });
    else setTimeout(() => workspace.editor.warm(), 600);
  }
  /**
   * Files from the copy the relay keeps, used while the host is away.
   *
   * Read-only on purpose: the host is authoritative whenever it is online,
   * and a store nobody can write to can never disagree with it.
   */
  let offlineFiles: Map<string, string> | null = null;
  /** Between `host_away` and `host_back`: the relay is here, the host is not. */
  let hostAway = false;
  /** When the relay stops holding the session, for the countdown. */
  let awayUntil = 0;
  let awayTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * The relay stopped holding the session, and this page has typing the host
   * never had. It ends for everyone else; here it goes on asking, since a
   * host's agent takes its link back however long it was gone.
   */
  let letGo = false;
  /** Whether the relay has said if the session is locked: the first time is how it is, not news. */
  let lockHeard = false;
  /** What the away banner says about the saved copy, once the relay answers. */
  let copyNote = "";
  /**
   * Terminals the host has named since we last lost touch with it, or null
   * when nothing is being checked. The host names every live one and then
   * says whether they are read-only, so at that point any tab it did not name
   * is a terminal that ended while we could not hear about it.
   */
  let announced: Set<number> | null = null;
  let connState: ConnState = "connecting";
  /**
   * Whether the host has said anything on this socket. Until it does, the
   * session is connected only as far as the relay: a host whose laptop is
   * asleep holds its socket open and answers nothing, and the page used to
   * look like an empty, working session with a button that did nothing.
   */
  let hostHeard = false;
  let waitingTimer: ReturnType<typeof setTimeout> | null = null;
  let connDetail: string | undefined;
  /**
   * Typing that has gone nowhere yet: made while the socket was down or the
   * host away. It is handed back when they return — unless the tab is closed
   * first, which is what the leave prompt is for.
   */
  let unsent = false;
  const fileCountEl = document.getElementById("filecount")!;
  let disposed = false;
  let editorsRestored = false;
  // ---- downloads ------------------------------------------------------
  // A file comes as itself; a folder, or everything, as a zip the host makes.
  // It arrives in pieces, each acknowledged, so the host never sends more
  // than the relay will queue for a slow connection.
  const downloads = new Map<number, { name: string; bytes: number; chunks: Uint8Array[]; received: number; acked: number }>();
  let downloadWait: ReturnType<typeof setTimeout> | null = null;
  /** What was asked for and has not begun to arrive. */
  let preparing: string[] = [];

  function requestDownload(path: string) {
    conn.send(jsonFrame(Channel.Fs, TARGET_ALL, { t: "download", path } satisfies Fs));
    toast(`Preparing ${path || "the whole workspace"} to download…`);
    preparing.push(path || "the whole workspace");
    if (downloadWait) clearTimeout(downloadWait);
    // An agent from before downloads says nothing at all. A minute, not
    // less: a large folder is read whole before the host answers.
    downloadWait = setTimeout(() => {
      downloadWait = null;
      preparing = [];
      toast("No answer from the host after a minute. Their ajar may be too old to send downloads — ask them to update.", "error");
    }, 60_000);
  }

  function downloadAnswered(which: (path: string) => boolean) {
    if (downloadWait) clearTimeout(downloadWait);
    downloadWait = null;
    preparing.splice(Math.max(0, preparing.findIndex(which)), 1);
  }

  /**
   * The socket or the host went, and with it every download on its way: said,
   * and let go. "Downloading big.bin…" was the last word on one that would
   * never come, and what had arrived of it stayed in memory.
   */
  function downloadsLost(why: string) {
    const names = [...[...downloads.values()].map((d) => d.name), ...preparing];
    if (downloadWait) clearTimeout(downloadWait);
    downloadWait = null;
    preparing = [];
    downloads.clear();
    if (names.length) toast(`Not downloaded — ${names.join(", ")}: ${why}. Ask for ${names.length === 1 ? "it" : "them"} again once you are connected to the host.`, "error");
  }

  function startReceiving(id: number, name: string, bytes: number) {
    downloadAnswered((path) => [path.split("/").pop(), `${path.split("/").pop()}.zip`].includes(name));
    downloads.set(id, { name, bytes, chunks: [], received: 0, acked: 0 });
    if (bytes > 1024 * 1024) toast(`Downloading ${name} (${(bytes / (1024 * 1024)).toFixed(1)} MB)…`);
    if (bytes === 0) finishDownload(id);
  }

  function receiveDownload(id: number, chunk: Uint8Array) {
    const d = downloads.get(id);
    if (!d) return;
    d.chunks.push(chunk.slice());
    d.received += chunk.length;
    if (d.received >= d.bytes || d.received - d.acked >= 256 * 1024) {
      d.acked = d.received;
      conn.send(jsonFrame(Channel.Fs, TARGET_ALL, { t: "received", id, received: d.received } satisfies Fs));
    }
    if (d.received >= d.bytes) finishDownload(id);
  }

  function finishDownload(id: number) {
    const d = downloads.get(id);
    if (!d) return;
    downloads.delete(id);
    const url = URL.createObjectURL(new Blob(d.chunks as BlobPart[]));
    const a = document.createElement("a");
    a.href = url;
    a.download = d.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    toast(`Downloaded ${d.name}.`);
  }

  // ---- what the host does for a guest ----------------------------------
  // Beyond reading: making, renaming, removing and taking uploads; searching
  // every file's text; a file's bytes to look at. Asked only of a host that
  // has said it can, in its roster — an older ajar is never shown a button
  // it would not answer.
  const files = new HostFiles((frame) => conn.send(frame));
  /** Whether the host would change the folder for this guest now. */
  const writable = () => files.does("write") && connState === "open" && hostHeard && !hostAway && !readOnly;
  const whyNot = () => (readOnly ? "the host made this session read-only" : hostAway ? "the host is away" : "not connected to the host");
  /** What was asked of the host and did not come out: not done, and why — or, its answer lost, that this page cannot say. */
  const notDone = (what: string, done: string, outcome: { message: string; unknown?: boolean }) =>
    toast(outcome.unknown ? `The host did not say whether ${what} was ${done}: ${outcome.message}. The list of files shows it once the host answers again.` : `${what} was not ${done}: ${outcome.message}.`, "error");
  let wasWritable = false;
  /** What the page may do changed: the tree's buttons, the search's Replace and a terminal's cross follow. */
  function abilityChanged() {
    wasWritable = writable();
    tree.refresh();
    search.invalidate();
    drawTabs();
  }

  const documents = new SessionDocuments(workspace.editor, {
    send: frame => conn.send(frame), online: () => connState === "open", away: () => hostAway,
    readOnly: () => readOnly, user: () => ({ id: me, name }), unsent: setUnsent, copy: () => offlineFiles,
    skip: path => workspace.editor.image(path),
  });

  async function openFile(path: string) {
    const focus = workspace.fileSelected();
    await workspace.editor.open(path);
    documents.retry(path);
    if (focus) workspace.editor.focus();
    requestAnimationFrame(layout);
  }

  /** A file made from the tree, to open once the host's tree has it. */
  let openWhenMade: string | null = null;

  /**
   * Files from this computer to the host's folder — picked, or dropped where
   * they should go; of any kind; a folder dropped going in whole, under its
   * own name. One at a time, each sent a window at a time: said as they go,
   * and how it ended.
   */
  async function upload(folder: string, dropped: DataTransfer | null) {
    // What was dropped is taken hold of before anything is awaited: the
    // browser empties it when the drop's handler returns.
    const reading = dropped ? droppedFiles(dropped, { max: UPLOAD_FILES, skip: (dir) => /(^|\/)(node_modules|\.git)$/.test(dir) }) : null;
    const brought = reading ?? pickFiles().then((files) => ({ files: files.map((file) => ({ path: file.name, file })), empty: [], unreadable: [], skipped: [], more: false }));
    const { files: chosen, empty, unreadable, skipped, more } = await brought;
    if (!chosen.length && !empty.length && !unreadable.length && !skipped.length) return;
    // Taken away while they were being picked.
    if (!writable()) return void toast(`Nothing was uploaded: ${whyNot()}.`, "error");
    const tooBig = chosen.filter((f) => f.file.size > UPLOAD_MAX);
    const taking = chosen.filter((f) => f.file.size <= UPLOAD_MAX);
    const where = folder ? `${folder}/` : "the top of the folder";
    const pathOf = (rel: string) => (folder ? `${folder}/${rel}` : rel);
    const taken = taking.filter((f) => tree.has(pathOf(f.path)));
    if (taken.length) {
      const names = taken.length === 1 ? taken[0]!.path : `${taken.length} files`;
      const yes = await confirmDialog({
        title: `Replace ${names}?`,
        body: `${taken.length === 1 ? "A file of that name is" : "Files of those names are"} already in ${where}. ${taken.length === 1 ? "Yours replaces it" : "Yours replace them"} on the host's machine, for everyone here.`,
        confirm: "Replace",
        danger: true,
      });
      if (!yes) return;
    }
    let done = 0;
    const failed: string[] = [];
    // On screen for as long as it takes: one line, saying which file it is at.
    const progress = progressToast();
    for (const [at, chosen] of taking.entries()) {
      const { path, file } = chosen;
      // The rest of them would each have waited out the host's answer.
      if (!writable()) {
        failed.push(`${path}: ${whyNot()}`);
        continue;
      }
      progress.say(`Uploading ${path}${taking.length > 1 ? ` (${at + 1} of ${taking.length})` : ""}…`);
      let data: Uint8Array;
      try {
        data = new Uint8Array(await file.arrayBuffer());
      } catch {
        failed.push(`${path}: it could not be read from this computer`);
        continue;
      }
      // Over another file only where that was agreed to above. A file made
      // there since is the host's to keep, and it says so.
      const outcome = await files.put(pathOf(path), data, taken.includes(chosen));
      if (outcome.ok) done++;
      else failed.push(`${path}: ${outcome.unknown ? `the host did not say whether it has it — ${outcome.message}` : outcome.message}`);
    }
    // A folder that came with nothing in it: nothing made it on the way.
    for (const dir of empty) {
      if (tree.has(pathOf(dir))) continue;
      const outcome = await files.make(pathOf(dir), true);
      if (!outcome.ok) failed.push(`${dir}/: ${outcome.message}`);
    }
    progress.end();
    for (const { path } of tooBig) failed.push(`${path}: over ${UPLOAD_MAX / 1024 / 1024} MB, more than is taken in one upload`);
    for (const path of unreadable) failed.push(`${path}: it could not be read from this computer`);
    for (const dir of skipped) failed.push(`${dir}/: not uploaded with the rest — it is not what a folder is shared for`);
    if (more) failed.push(`and more: it stopped looking after ${UPLOAD_FILES} files`);
    if (done) toast(`Uploaded ${done} ${done === 1 ? "file" : "files"} to ${where}.`);
    if (failed.length) toast(`Not uploaded — ${failed.slice(0, 3).join("; ")}${failed.length > 3 ? `; and ${failed.length - 3} more` : ""}.`, "error");
  }

  const tree = new FileTree(document.getElementById("tree")!, {
    onOpen: (path) => void openFile(path),
    onDownload: (path) => requestDownload(path),
    offered: () => files.does("write"),
    writable,
    whyNot,
    onCreate: async (path, dir, open) => {
      if (open && !dir) openWhenMade = path;
      const outcome = await files.make(path, dir);
      if (!outcome.ok) {
        if (openWhenMade === path) openWhenMade = null;
        notDone(path, "made", outcome);
      }
    },
    onMove: async (from, dir, to) => {
      let replace = false;
      if (tree.has(to)) {
        // Dragged onto a name that is taken. A folder never goes over anything.
        if (dir || tree.kindOf(to) === "dir") return void toast(`There is already something called ${to}.`, "error");
        replace = await confirmDialog({
          title: `Replace ${to}?`,
          body: `${to} is already there. Moving ${from} onto it replaces it on the host's machine, for everyone here.`,
          confirm: "Replace",
          danger: true,
        });
        if (!replace) return;
      }
      const outcome = await files.rename(from, to, replace);
      if (!outcome.ok) notDone(from, "moved", outcome);
    },
    onDelete: async (path, dir) => {
      const yes = await confirmDialog({
        title: ["Delete ", Object.assign(document.createElement("span"), { className: "mono", textContent: path }), "?"],
        body: dir
          ? "The folder and everything in it — what this list does not show of it too — are deleted on the host's machine, for everyone here. There is no bin to take them back out of."
          : "It is deleted on the host's machine, for everyone here. There is no bin to take it back out of.",
        confirm: "Delete",
        danger: true,
      });
      if (!yes) return;
      const outcome = await files.remove(path);
      if (outcome.ok) toast(`Deleted ${path}.`);
      else notDone(path, "deleted", outcome);
    },
    onUpload: (folder, dropped) => void upload(folder, dropped),
  });
  workspace.editor.onSelect = path => {
    tree.setActive(path);
    documents.sync();
  };
  workspace.editor.onViews = () => documents.sync();
  (document.getElementById("close-file") as HTMLButtonElement).onclick = () => {
    workspace.editor.close(); workspace.editor.focus(); requestAnimationFrame(layout);
  };

  // ---- a file's bytes, to look at ---------------------------------------
  // An image opens as a picture, and a formatted Markdown file shows its
  // own. Kept until the file changes: a file formatted again at every key
  // would ask the host for its pictures at every key.
  const pictures = new Map<string, Promise<{ url: string; bytes: number } | { why: string }>>();
  workspace.editor.use({
    say: (text, kind) => toast(text, kind),
    kind: (path) => tree.kindOf(path),
    viewable: () => files.does("bytes"),
    bytes: (path, type) => {
      let got = pictures.get(path);
      if (!got) {
        got = files.bytes(path).then((bytes) => (typeof bytes === "string" ? { why: bytes } : { url: `data:${type};base64,${toBase64(bytes)}`, bytes: bytes.length }));
        pictures.set(path, got);
        // What could not be had is asked for again next time.
        void got.then((result) => { if ("why" in result && pictures.get(path) === got) pictures.delete(path); });
      }
      return got;
    },
    download: (path) => requestDownload(path),
  });

  // ---- reading a file whole, for a replacement's preview ----------------
  const reads = new Map<string, Array<(text: string | null) => void>>();
  function readText(path: string): Promise<string | null> {
    return new Promise((resolve) => {
      const waiting = reads.get(path);
      if (waiting) return void waiting.push(resolve);
      reads.set(path, [resolve]);
      conn.send(jsonFrame(Channel.Fs, TARGET_ALL, { t: "read", path } satisfies Fs));
      setTimeout(() => answerRead(path, null), 30_000);
    });
  }
  function answerRead(path: string, text: string | null) {
    const waiting = reads.get(path);
    if (!waiting) return;
    reads.delete(path);
    for (const resolve of waiting) resolve(text);
  }

  // ---- search -------------------------------------------------------------
  // Names are matched here, from the tree. Contents are searched on the
  // host's disk, where the files are: the page holds only the ones open.
  let searched: FindOptions | null = null;
  const search = new ProjectSearch(workspace.search, {
    words: { here: "this folder", whole: "Whole folder", everyone: "everyone in this session, on the host's machine" },
    files: () => tree.paths.files.map((path) => ({ path })),
    folders: () => tree.paths.folders.sort(),
    canReplace: () => files.does("search") && writable(),
    // Away before old: until the host has spoken, what it can do is not known
    // to be nothing.
    unavailable: () =>
      hostAway || connState !== "open" || !hostHeard ? "The host is away: file contents can be searched when they are back."
        : !files.does("search") ? "The host's ajar is too old to search inside files (it needs 0.0.9). File names can still be searched — or ask them to run the install command again." : null,
    find: async (options) => {
      searched = { query: options.query, folder: options.folder, matchCase: options.matchCase, wholeWord: options.wholeWord };
      const found = await files.find(searched);
      return { groups: found.groups.map((g) => ({ path: g.path, revision: 0, matches: g.matches })), truncated: found.truncated };
    },
    texts: async (groups) => {
      const texts = new Map<string, string>();
      for (const group of groups) {
        const text = await readText(group.path);
        if (text !== null) texts.set(group.path, text);
      }
      return texts;
    },
    open: (path, match) => {
      if (match) void workspace.editor.openAt(path, match.line, match.column, match.end - match.start).then(() => documents.retry(path));
      else void openFile(path).then(() => workspace.editor.focus());
      workspace.fileSelected();
    },
    prepare: async (found, replacement) => {
      // Only where what the host found is still what the file says: a file
      // changed since the search is left out, and said to be.
      const options = searched;
      const plan: ReplacementPlan = { files: [], replacement, skipped: [] };
      for (const file of found) {
        const now = options ? matchesIn(file.before, { ...options, mode: "contents" }) : [];
        const same = now.length === file.matches.length && now.every((m, i) => m.start === file.matches[i]!.start && m.end === file.matches[i]!.end);
        if (same) plan.files.push(file);
        else plan.skipped.push(`${file.path} (changed since it was searched)`);
      }
      return plan;
    },
    apply: async (plan) => {
      if (!searched) throw new Error("search again first");
      const sums = await Promise.all(plan.files.map(async (f) => ({ path: f.path, sum: await sumOf(f.before) })));
      const outcome = await files.replace(searched, plan.replacement, sums);
      if (!outcome.ok) throw new Error(outcome.unknown ? `${outcome.message}, and the host did not say how much of it was done. Search again to see` : outcome.message);
      return outcome.message;
    },
  });

  /** The folder's files, as a terminal's output may name them. */
  const places = new Places();
  function filesChanged() {
    places.set(tree.paths.files);
    search.invalidate();
    if (openWhenMade && tree.has(openWhenMade)) {
      const path = openWhenMade;
      openWhenMade = null;
      void openFile(path).then(() => workspace.editor.focus());
    }
  }
  /** A file and line from a terminal, opened there in the editor. */
  function openPlace(place: Place) {
    void workspace.editor.openAt(place.path, place.line, place.column).then(() => documents.retry(place.path));
  }

  const tabs = new Map<number, TerminalTab>();
  /** From the host's roster. The relay never sends names. */
  let people: Person[] = [];
  /** participant id → the terminal they're looking at. */
  const watching = new Map<number, number | null>();
  let me = 0;
  /**
   * Which terminal is in each pane. One entry means a single view, two means
   * split — a dev server in one and a shell in the other is the shape this
   * exists for.
   */
  let panes: (number | null)[] = [null];
  /** The pane a tab click lands in. */
  let focused = 0;
  /** Split was pressed with one terminal: the second, asked for, goes beside it. */
  let splitWanted = false;
  /** Opened by someone else and not looked at here yet: marked in the tabs. */
  const unseen = new Set<number>();
  const active = () => panes[focused] ?? null;
  const themeEvents = new AbortController();
  onThemeChange(() => {
    for (const tab of tabs.values()) tab.term.options.theme = terminalTheme();
    drawPeople();
  }, themeEvents.signal);

  const resume = resumeSecret(session);
  const conn = new Connection({
    session,
    name,
    sealer,
    resume,
    // Every frame from the host fails to open: the key is the wrong one —
    // whole, so it passed the check above, but not this session's.
    onUnreadable: () => {
      dispose();
      conn.close();
      gate({
        title: "This link's key doesn't fit",
        session,
        lines: [
          "The part after #k= is not the one this session was opened with, so nothing in it can be read.",
          "Ask the host to send the link again — [c] on their panel copies it.",
        ],
      });
    },
    onState: setState,
    onFrame: onFrame,
  });

  function setState(s: ConnState, detail?: string) {
    connState = s;
    connDetail = detail;
    paintStatus();
    // Typing the host has not sent back may have gone down with the socket.
    if (s === "reconnecting") documents.disconnected();
    // And nothing asked of the host on it will be answered.
    if (s !== "open") nothingComes("the connection to the host dropped");
  }

  /** What was asked of the host and has not come yet will not. */
  function nothingComes(why: string) {
    splitWanted = false;
    files.lost(why);
    downloadsLost(why);
  }

  /**
   * The connection, as far as the person here can tell. "Connected" with the
   * host gone was true of the socket and wrong about everything they cared
   * about.
   */
  function paintStatus() {
    const away = hostAway && connState === "open";
    const waiting = !away && connState === "open" && !hostHeard;
    const word = away ? "host away" : waiting ? "waiting for the host" : STATE_WORDS[connState];
    // The live region says only what changed state. The countdown to the
    // next retry is beside it, not in it, or it was read out at every step.
    statusEl.textContent = word;
    statusDetailEl.textContent = connDetail && !away && !waiting ? ` · ${connDetail}` : "";
    dotEl.className = `dot ${away || waiting ? "away" : connState}`;
    newBtn.disabled = connState !== "open" || hostAway || readOnly || !hostHeard;
    newBtn.title = readOnly ? "The host made terminals read-only" : hostAway ? "The host is away" : "";
    for (const tab of tabs.values()) tab.term.options.disableStdin = readOnly || hostAway;
    paintSplit();
    if (writable() !== wasWritable) abilityChanged();
  }

  /** Whether closing the tab now would lose typing, and the prompt if so. */
  function setUnsent(value: boolean) {
    if (unsent === value) return;
    unsent = value;
    if (value) window.addEventListener("beforeunload", warnUnsent);
    else window.removeEventListener("beforeunload", warnUnsent);
  }
  function warnUnsent(e: BeforeUnloadEvent) {
    e.preventDefault();
    e.returnValue = "";
  }
  function leaveAway() {
    if (!hostAway) return;
    hostAway = letGo = false;
    if (awayTimer) clearInterval(awayTimer);
    awayTimer = null; offlineFiles = null;
    paintAway(); paintStatus();
  }

  let welcomedOnce = false;

  function waitingForHost(code: string) {
    if (letGo) return paintAway();
    awayEl.textContent =
      code === "rate_limited"
        ? "The relay is turning away new connections for a moment. Trying again…"
        : code === "unavailable"
        ? "The relay can't let anyone in for a moment. Trying again…"
        : "The relay restarted and the host's agent hasn't reconnected yet. Trying again — terminals keep running on their machine.";
    awayEl.hidden = false;
  }

  function paintAway() {
    if (!hostAway) {
      awayEl.hidden = true;
      return;
    }
    if (letGo) {
      // Once, and then left alone: this is asked for at every try, and the
      // button may have the keyboard.
      if (awayEl.querySelector("button")) return;
      const save = document.createElement("button");
      save.type = "button";
      save.textContent = "Save a copy";
      save.onclick = () => documents.saveCopies();
      awayEl.replaceChildren(
        "The host has been away too long, and the relay has stopped waiting for them. What you typed since is only in this tab. It is sent if they come back, for as long as this page is open. ",
        save,
      );
      awayEl.hidden = false;
      return;
    }
    const left = Math.max(0, Math.ceil((awayUntil - Date.now()) / 1000));
    const holding = left > 0
      ? `Holding this session for ${left < 60 ? `${left}s` : `${Math.floor(left / 60)}m ${String(left % 60).padStart(2, "0")}s`}`
      : "Still waiting";
    awayEl.textContent = `The host's connection dropped. ${holding} — terminals are still running on their machine, but take no typing until they are back. Typing in a file you have open is kept and sent when they return.${copyNote}`;
    awayEl.hidden = false;
  }

  function drawPeople() {
    // A list, read as one: it was a span whose label screen readers ignored,
    // the names run together, and which one was you shown only by an
    // outline nobody could see.
    peopleEl.setAttribute("role", "list");
    peopleEl.setAttribute("aria-label", "People here");
    // It scrolls sideways where they do not fit, and the keyboard has to be
    // able to.
    peopleEl.tabIndex = 0;
    const span = (className: string, text = "") => Object.assign(document.createElement("span"), { className, textContent: text });
    // Elements, not a string of HTML: a guest chooses their name, and a quote
    // in one ended the attribute it was put in and began another.
    const chips = people.map((p) => {
      // "…" is someone who has not said who they are yet.
      const name = p.name === "…" ? "someone joining" : p.name;
      const tags = [p.role === "host" ? "host" : "", p.id === me ? "you" : ""].filter(Boolean).join(", ");
      const chip = span(`person${p.role === "host" ? " host" : ""}${p.id === me ? " me" : ""}`);
      chip.setAttribute("role", "listitem");
      chip.dataset.id = String(p.id);
      chip.title = `${name}${tags ? ` (${tags})` : ""}`;
      // A dot in their cursor's colour, so who is typing where can be told
      // at a glance; on a phone, the dots and a count are all that fit.
      const dot = span("person-dot");
      dot.style.background = colourFor(p.id);
      dot.setAttribute("aria-hidden", "true");
      chip.append(dot, span("person-name", name), ...(tags ? [" ", span("person-tag", `(${tags})`)] : []));
      return chip;
    });
    const count = span("people-count", `${people.length} here`);
    count.setAttribute("aria-hidden", "true");
    peopleEl.replaceChildren(...chips, count);
  }

  function onFrame(f: Frame) {
    if (disposed) return;
    // Anything on a content channel is the host speaking.
    if (f.channel !== Channel.Control && f.channel !== Channel.Store && !hostHeard) {
      hostHeard = true;
      if (waitingTimer) clearTimeout(waitingTimer);
      waitingTimer = null;
      if (!hostAway) awayEl.hidden = true;
      paintStatus();
    }
    if (f.channel === Channel.Control) {
      const msg = parseJson<Control>(f);
      switch (msg.t) {
        case "welcome": {
          // Checked before anything else, because everything else is sealed.
          //
          // A host on a different protocol cannot read a byte this client
          // sends, and nothing anywhere reports that: both ends drop what they
          // cannot decrypt. Left alone the session connects, the terminal
          // draws, and typing does nothing — which reads as the product being
          // broken rather than the agent being old.
          // Absent and zero are different answers. A relay that predates this
          // field sends nothing, and knows nothing — blocking on that would
          // refuse working sessions during a partial rollout. A current relay
          // always serialises it, so a zero is that relay saying the host it
          // is connected to is older than this client.
          const hostProtocol = msg.host_protocol;
          if (hostProtocol !== undefined && hostProtocol !== PROTOCOL_VERSION) {
            dispose();
            conn.close();
            if (hostProtocol < PROTOCOL_VERSION) {
              gate({
                title: "The host's ajar is older than this page",
                session,
                lines: [
                  "This page cannot talk to it, so the session was not opened.",
                  "Send them this to update, then ask for a new link:",
                ],
                command: `curl -sSf ${location.origin}/install.sh | sh`,
              });
            } else {
              gate({
                title: "This page is out of date",
                session,
                lines: ["The host is running a newer ajar than this page. Reloading picks up the current one."],
                action: { label: "Reload", run: () => location.reload() },
              });
            }
            break;
          }
          me = msg.participant_id;
          welcomedOnce = true;
          // Heard from the relay; the host has yet to answer on this socket.
          hostHeard = false;
          if (waitingTimer) clearTimeout(waitingTimer);
          waitingTimer = setTimeout(() => {
            waitingTimer = null;
            if (hostHeard || hostAway || disposed) return;
            awayEl.textContent =
              "Waiting for the host's machine to answer. If their laptop is asleep, this connects when it wakes — nothing to do here.";
            awayEl.hidden = false;
          }, 10_000);
          paintStatus();
          if (!hostAway) awayEl.hidden = true;
          // A new socket: any terminal that ended while we were gone is
          // still a tab here. The host is about to name the live ones.
          announced = new Set();
          // Whatever we last heard about the host is from before the gap.
          // The relay says `host_away` again, straight after this, if it is
          // still true.
          leaveAway();
          // The relay has no idea who we are. Say so on the encrypted
          // channel; the host answers with a roster.
          conn.send(
            jsonFrame(Channel.Presence, TARGET_ALL, { t: "iam", name, resume } satisfies Presence),
          );
          documents.welcome();
          break;
        }
        case "joined":
          // A roster follows once they have introduced themselves.
          break;
        case "left":
          watching.delete(msg.participant_id);
          documents.forget(msg.participant_id);
          drawTabs();
          break;
        case "host_away":
          // Terminals stay alive on the host the whole time; this is only
          // the socket between us and them.
          hostAway = true;
          // What was asked of it and not yet answered went with it.
          nothingComes("the host is away");
          awayUntil = Date.now() + msg.grace_secs * 1000;
          copyNote = "";
          if (awayTimer) clearInterval(awayTimer);
          awayTimer = setInterval(paintAway, 1000);
          paintAway();
          paintStatus();
          // Fall back to the copy the relay keeps, so the folder does not
          // simply go dead while we wait.
          conn.send(jsonFrame(Channel.Store, TARGET_ALL, { t: "fetch" } satisfies Store));
          documents.copyChanged();
          break;
        case "host_back": {
          if (hostAway) toast("The host is back.");
          leaveAway();
          // The host names its terminals again on the way back.
          announced = new Set();
          // Everything said while the host was away was dropped by the relay,
          // not queued: an introduction made in the gap, where we are
          // looking, and — the one that matters — any typing. Say them again.
          // The host treats a repeated name as no news, and a whole document
          // state as nothing it did not already have.
          conn.send(jsonFrame(Channel.Presence, TARGET_ALL, { t: "iam", name, resume } satisfies Presence));
          reportPresence();
          documents.hostBack();
          break;
        }
        case "locked":
          if (lockHeard && lockedEl.hidden === msg.locked) {
            toast(msg.locked ? "The host locked this session: nobody new can join. You're still in." : "The host unlocked this session.");
          }
          lockHeard = true;
          lockedEl.hidden = !msg.locked;
          lockedEl.title = msg.locked ? "Nobody new can join. You're still in, and a reload keeps you in." : "";
          break;
        case "closed":
          // The relay is done waiting for the host. Ending here threw away
          // everything typed since they went, with the banner above it still
          // promising to send it.
          if (unsent && hostAway && /did not come back/i.test(msg.reason)) {
            letGo = true;
            if (awayTimer) clearInterval(awayTimer);
            awayTimer = null;
            paintAway();
            conn.resume();
            break;
          }
          dispose();
          conn.close();
          // Not necessarily the end: a host that went away for longer than
          // the relay would wait can still come back on the same link, and
          // this page was the only one that did not know it.
          gate({ ...ended(msg.reason), session });
          break;
        case "error":
          // Once in, a refusal on the way back is usually a pause, not an
          // end. A restarted relay knows nothing of this session until the
          // host's agent reconnects — often a second or two after the guests
          // — and a page that gave up on the first "no such session" lost
          // everyone for good while a fresh load of the same link worked.
          if (welcomedOnce && RETRYABLE.has(msg.code)) {
            waitingForHost(msg.code);
            break;
          }
          dispose();
          conn.close();
          gate({ ...refused(msg.code, msg.message), session });
          break;
      }
      return;
    }

    if (f.channel === Channel.Pty) {
      if (isStream(f)) {
        // Hot path: raw terminal bytes, written straight through so UTF-8
        // sequences split across frames still land correctly.
        tabs.get(f.streamId)?.term.write(f.payload);
        // The session is here now: the tree, and a terminal with something
        // in it. Next comes a file, nearly always.
        if (!editorWarmed) warmEditor();
        return;
      }
      const msg = parseJson<Pty>(f);
      if (msg.t === "opened") {
        announced?.add(msg.pty_id);
        openTab(msg.pty_id, msg.cols, msg.rows, msg.opened_by);
        if (msg.opened_by === me) termNotice.textContent = "";
      } else if (msg.t === "refused") {
        // Said out loud: a button that silently does nothing reads as a bug.
        splitWanted = false;
        termNotice.textContent = `No new terminal: ${msg.reason}`;
        toast(`No new terminal: ${msg.reason}.`, "error");
      } else if (msg.t === "closed") {
        closeTab(msg.pty_id);
      } else if (msg.t === "resize") {
        const tab = tabs.get(msg.pty_id);
        if (tab) resizeFromHost(tab.term, msg.cols, msg.rows);
      } else if (msg.t === "read_only") {
        // The end of the host naming its terminals, after a join or its own
        // return: a tab it did not name ended while we could not hear.
        if (announced) {
          for (const id of [...tabs.keys()]) if (!announced.has(id)) closeTab(id);
          announced = null;
          // And to a host that has just (re)met us, our own size. The tabs we
          // already had were set to its size, not measured, so nothing else
          // would say — and with no size from us, the host kept the smallest
          // guest's long after they had gone.
          requestAnimationFrame(reportOwnSize);
        }
        const flipped = readOnly !== msg.read_only;
        readOnly = msg.read_only;
        readOnlyEl.hidden = !readOnly;
        if (readOnly) search.invalidate();
        if (flipped) documents.permissionsChanged();
        readOnlyEl.title = readOnly ? "The host has made this session read-only: you can watch and read, not type or edit." : "";
        if (flipped && firstTerminalSettled) {
          toast(readOnly ? "The host made this session read-only: you can watch and read, not type or edit." : "You can type and edit again.");
        }
        for (const tab of tabs.values()) tab.term.options.cursorBlink = !readOnly;
        paintStatus();

        // Arriving to "No terminals yet" meant a click before anything worked,
        // and a shell is what most people came for. The host sends every live
        // terminal before this message, on one ordered stream, so an empty set
        // here means there really are none — opening one sooner could race a
        // terminal still being announced and leave two.
        if (!firstTerminalSettled) {
          firstTerminalSettled = true;
          if (tabs.size === 0 && !readOnly) requestTerminal();
          // And if no terminal ever prints — a session that is read-only
          // and has none — the editor is fetched anyway, a little later.
          setTimeout(warmEditor, 3000);
        }
      }
      return;
    }

    if (f.channel === Channel.Presence) {
      const msg = parseJson<Presence>(f);
      if (msg.t === "update") {
        watching.set(msg.participant_id, msg.active_pty);
        drawTabs();
      } else if (msg.t === "roster") {
        people = msg.people.map((p) => ({ ...p, name: shownName(p.name) }));
        document.getElementById("workspace")!.textContent = msg.workspace;
        document.getElementById("workspace")!.title = msg.workspace;
        // Which of several sessions a browser tab is.
        document.title = `${msg.workspace} · ajar`;
        drawPeople();
        drawTabs();
        // What this host's ajar does for a guest. Absent from an older one,
        // which does none of it — and then none of it is offered.
        if (files.learn(msg.can)) {
          abilityChanged();
          workspace.editor.refreshImages();
          documents.sync();
        }
        if (writable() !== wasWritable) abilityChanged();
      }
      return;
    }

    if (f.channel === Channel.Doc) { void documents.frame(f); return; }

    if (f.channel === Channel.Store) {
      if (f.streamId === SNAPSHOT_STREAM) {
        void useOfflineCopy(f.payload);
      } else {
        const msg = parseJson<Store>(f);
        if (msg.t === "empty") {
          offlineFiles = new Map();
          copyNote = " No copy of the files was kept, so they open again when the host is back.";
          paintAway();
          documents.copyChanged();
        }
      }
      return;
    }

    if (f.channel === Channel.Fs) {
      if (isStream(f)) {
        if (!files.stream(f.streamId, f.payload)) receiveDownload(f.streamId, f.payload);
        return;
      }
      const msg = parseJson<Fs>(f);
      if (files.message(msg)) return;
      switch (msg.t) {
        case "moved": {
          // Renamed or moved, by anyone here: the tabs open on it follow,
          // each asking for its file again under the new name.
          const within = (path: string) => path === msg.from || path.startsWith(`${msg.from}/`);
          const moves = [...workspace.editor.groups.paths].filter(within).map((path) => [path, msg.to + path.slice(msg.from.length)] as const);
          for (const [from] of moves) {
            documents.moved(from);
            workspace.editor.forget(from);
            pictures.delete(from);
          }
          if (moves.length) {
            workspace.editor.groups.renameMany(moves);
            documents.sync();
          }
          break;
        }
        case "archive":
          startReceiving(msg.id, msg.name, msg.bytes);
          break;
        case "download_error":
          downloadAnswered((path) => path === (msg.path || "the whole workspace"));
          toast(`Can't download ${msg.path || "the workspace"}: ${msg.message}.`, "error");
          break;
        case "tree":
          pictures.clear();
          tree.setEntries(msg.entries);
          filesChanged();
          if (!editorsRestored) {
            editorsRestored = true;
            const paths = new Set(msg.entries.filter(entry => entry.kind === "file").map(entry => entry.path));
            workspace.editor.groups.prune(path => paths.has(path)); workspace.editor.groups.refresh(); documents.sync();
          }
          fileCountEl.textContent = fileCount(tree.count);
          break;
        case "patch":
          tree.applyPatch(msg.added, msg.changed, msg.removed);
          fileCountEl.textContent = fileCount(tree.count);
          // A picture that changed is fetched again where it is on screen.
          for (const path of [...msg.changed.map((e) => e.path), ...msg.removed]) {
            if (pictures.delete(path)) workspace.editor.refreshImages(path);
          }
          filesChanged();
          break;
        case "content":
          // Whole, as text, or not at all: half a file is not one to replace in.
          answerRead(msg.path, msg.binary || msg.truncated ? null : msg.text);
          documents.content(msg.path, msg.text, msg.truncated, msg.binary);
          break;
        case "read_error":
          if (reads.has(msg.path)) answerRead(msg.path, null);
          else workspace.editor.problem(msg.path, msg.message);
          break;
      }
    }
  }

  function openTab(ptyId: number, cols: number, rows: number, openedBy: number) {
    const existing = tabs.get(ptyId);
    if (existing) {
      // The host re-announced this terminal, which happens when it comes
      // back from a drop. A full replay follows, so start from a blank
      // screen rather than appending to what we already had.
      existing.term.reset();
      resizeFromHost(existing.term, cols, rows);
      return;
    }
    emptyEl.remove();

    const term = new Terminal({
      cols,
      rows,
      fontSize: codeFontPx(),
      fontFamily:
        'ui-monospace, "SF Mono", "IBM Plex Mono", Menlo, Consolas, monospace',
      cursorBlink: !readOnly,
      disableStdin: readOnly || hostAway,
      allowProposedApi: true,
      theme: terminalTheme(),
      // What it prints, for screen readers too, when asked for (the Screen
      // reader button beside New terminal).
      screenReaderMode: screenReaderWanted(),
      // Text held to WCAG AA against its background in either theme — grey
      // notes included, which programs print dim.
      minimumContrastRatio: 4.5,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);

    const el = document.createElement("div");
    el.className = "term";
    el.onmousedown = () => {
      const pane = panes.indexOf(ptyId);
      if (pane >= 0 && pane !== focused) {
        focused = pane;
        layout();
        reportPresence();
      }
    };
    termsEl.appendChild(el);
    term.open(el);
    term.textarea?.setAttribute("aria-describedby", "term-hint");
    term.textarea?.setAttribute("aria-label", `Terminal ${ptyId}`);

    // A terminal takes every key, Tab and Escape included, so keyboard focus
    // that went in could not come out. F6 is the conventional way between
    // regions, left to bubble to the page's own handler (`cycleRegion`).
    term.attachCustomKeyEventHandler((e) => e.key !== "F6");
    // A traceback's file and line, a compiler's: a link to the place, when
    // it is one of the folder's files.
    term.registerLinkProvider(placeLinks(term, places, openPlace));

    term.onData((data) => {
      // The host drops these anyway when terminals are read-only; not
      // sending them just saves the round trip.
      if (readOnly) return;
      conn.send(streamFrame(Channel.Pty, ptyId, textEncoder.encode(data)));
    });

    term.onResize(({ cols, rows }) => {
      // The host's size for everyone is not this window's size. Reported back
      // as ours, it stuck: the smallest guest left and the terminal stayed
      // their size, because everyone else had "agreed" to it.
      if (resizingFromHost) return;
      conn.send(
        jsonFrame(Channel.Pty, TARGET_ALL, {
          t: "resize",
          pty_id: ptyId,
          cols,
          rows,
        } satisfies Pty),
      );
    });

    tabs.set(ptyId, { ptyId, term, fit, el });
    if (openedBy === me) {
      if (splitWanted && panes.length === 1 && panes[0] !== null) {
        panes = [panes[0]!, ptyId];
        focused = 1;
      }
      splitWanted = false;
      return select(ptyId);
    }
    // Someone else's. Shown where nothing is, with the keyboard only if
    // nothing has it; otherwise it waits in the tabs, marked. It took
    // everybody's screen and keyboard: half a command typed in one terminal
    // went into the other.
    const empty = panes.indexOf(null);
    if (empty >= 0) {
      panes[empty] = ptyId;
      const idle = document.activeElement === null || document.activeElement === document.body;
      layout();
      if (idle && empty === focused) term.focus();
      return reportPresence();
    }
    // Not while the host is naming the ones there were already.
    if (!announced && firstTerminalSettled) {
      unseen.add(ptyId);
      const who = people.find((p) => p.id === openedBy)?.name;
      toast(`${who ? `${who} opened` : "There is a new"} terminal ${ptyId}.`, "ok", true);
    }
    drawTabs();
  }

  /**
   * The tab strip as it is now, including who else is watching each terminal.
   * It is asked for whenever anyone changes terminal, so a tab that has not
   * changed is left alone, and one that has keeps the keyboard if it had it.
   */
  function drawTabs() {
    const had = new Map([...tabsEl.querySelectorAll<HTMLElement>(".tab-wrap")].map((el) => [el.dataset.terminal, el]));
    for (const [id, el] of had) if (!tabs.has(Number(id))) el.remove();
    for (const ptyId of [...tabs.keys()].sort((a, b) => a - b)) {
      const now = drawTab(ptyId);
      const old = had.get(String(ptyId));
      if (old?.isEqualNode(now)) continue;
      if (!old) {
        const after = [...tabsEl.querySelectorAll<HTMLElement>(".tab-wrap")].find((el) => Number(el.dataset.terminal) > ptyId);
        tabsEl.insertBefore(now, after ?? null);
        continue;
      }
      const held = old.contains(document.activeElement) ? document.activeElement!.className.split(" ")[0] : null;
      old.replaceWith(now);
      if (held) now.querySelector<HTMLElement>(`.${held}`)?.focus();
    }
  }

  /**
   * A terminal's tab, and the cross that closes it, as a pad's has — for
   * everyone here, since the terminal is the host's and everyone's, so it
   * asks first. The host has always closed one when asked; the page never
   * asked.
   */
  function drawTab(ptyId: number): HTMLElement {
    const others = people
      .filter((p) => p.id !== me && watching.get(p.id) === ptyId)
      .map((p) => p.name);

    const pane = panes.indexOf(ptyId);
    const wrap = document.createElement("span");
    wrap.className = "tab-wrap";
    wrap.dataset.terminal = String(ptyId);
    const b = document.createElement("button");
    b.className =
      "tab" + (pane === focused ? " active" : pane >= 0 ? " shown" : unseen.has(ptyId) ? " unseen" : "");
    b.dataset.pty = String(ptyId);
    b.textContent = `terminal ${ptyId}`;
    if (unseen.has(ptyId)) {
      const fresh = document.createElement("span");
      fresh.className = "tab-new";
      fresh.textContent = "new";
      b.append(" ", fresh);
    }
    if (others.length) {
      const w = document.createElement("span");
      w.className = "watchers";
      // Read as "terminal 1, also here: bob", not "terminal 1bob".
      const said = document.createElement("span");
      said.className = "visually-hidden";
      said.textContent = ", also here: ";
      b.appendChild(said);
      w.textContent = others.join(", ");
      w.title = `${others.join(", ")} ${others.length === 1 ? "is" : "are"} here`;
      b.appendChild(w);
    }
    b.onclick = () => select(ptyId);
    b.setAttribute("aria-pressed", String(pane === focused));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.textContent = "×";
    close.title = `Close terminal ${ptyId}, for everyone`;
    close.setAttribute("aria-label", `Close terminal ${ptyId}`);
    close.hidden = readOnly || hostAway || connState !== "open";
    close.onclick = async () => {
      const yes = await confirmDialog({
        title: `Close terminal ${ptyId}?`,
        body: `It closes for everyone here${others.length ? ` — ${others.join(", ")} ${others.length === 1 ? "is" : "are"} in it` : ""}, and whatever is running in it stops.`,
        confirm: "Close it",
        danger: true,
      });
      if (yes && tabs.has(ptyId)) conn.send(jsonFrame(Channel.Pty, TARGET_ALL, { t: "close", pty_id: ptyId } satisfies Pty));
    };
    wrap.append(b, close);
    return wrap;
  }

  /** Tell the host what fits in this window — one size per guest is all it keeps. */
  function reportOwnSize() {
    if (disposed) return;
    for (const id of panes) {
      const dims = id === null ? undefined : tabs.get(id)?.fit.proposeDimensions();
      if (id === null || !dims || !(dims.cols > 0 && dims.rows > 0)) continue;
      conn.send(jsonFrame(Channel.Pty, TARGET_ALL, { t: "resize", pty_id: id, cols: dims.cols, rows: dims.rows } satisfies Pty));
      return;
    }
  }

  /** Set while applying the host's size, which xterm reports like any other. */
  let resizingFromHost = false;
  function resizeFromHost(term: Terminal, cols: number, rows: number) {
    resizingFromHost = true;
    try {
      term.resize(cols, rows);
    } finally {
      resizingFromHost = false;
    }
  }

  function select(ptyId: number) {
    // A terminal already on screen gets focus rather than being duplicated
    // into both panes.
    const existing = panes.indexOf(ptyId);
    if (existing >= 0) focused = existing;
    else panes[focused] = ptyId;
    unseen.delete(ptyId);
    layout();
    tabs.get(ptyId)?.term.focus();
    reportPresence();
  }

  /** Show whatever the panes point at, and size it to the space it got. */
  function layout() {
    if (disposed) return;
    for (const [id, tab] of tabs) {
      const pane = panes.indexOf(id);
      tab.el.classList.toggle("shown", pane >= 0);
      tab.el.classList.toggle("focused", pane === focused && panes.length > 1);
      tab.el.style.order = String(pane);
    }
    drawTabs();
    paintSplit();
    // Fitting has to wait for the browser to apply the new widths, or every
    // terminal measures itself against the layout it had a moment ago.
    requestAnimationFrame(() => {
      if (disposed) return;
      for (const id of panes) {
        if (id !== null) tabs.get(id)?.fit.fit();
      }
      workspace.editor.layout();
    });
  }

  function toggleSplit() {
    if (panes.length > 1) {
      panes = [panes[focused] ?? panes[0] ?? null];
      focused = 0;
    } else {
      // On a different terminal if there is one. If not, another is opened,
      // as a pad's Split does, and the split waits for it: an empty half is
      // no use to anyone, and the next terminal came up in place of the first.
      const other = [...tabs.keys()].find((id) => id !== panes[0]) ?? null;
      if (other === null) {
        if (splitWanted) return;
        splitWanted = true;
        return requestTerminal();
      }
      panes = [panes[0] ?? null, other];
      focused = 1;
      unseen.delete(other);
    }
    layout();
    reportPresence();
  }

  /** Split as it stands: whether it is on, and off where it would have nothing to put in its other half. */
  function paintSplit() {
    const on = panes.length > 1;
    termsEl.classList.toggle("split", on);
    splitBtn.setAttribute("aria-pressed", String(on));
    splitBtn.disabled = !on && tabs.size < 2 && (tabs.size === 0 || newBtn.disabled);
    splitBtn.title = !splitBtn.disabled ? "" : tabs.size === 0 ? "There is no terminal to split" : `There is one terminal, and another cannot be opened: ${whyNot()}`;
  }

  /** The stored copy arrives sealed; the key is the one from the link. */
  async function useOfflineCopy(sealed: Uint8Array<ArrayBuffer>) {
    const opened = await sealer.openPayload(sealed);
    if (!opened) return;
    let body: SnapshotBody;
    try {
      body = JSON.parse(new TextDecoder().decode(opened));
    } catch {
      return;
    }
    if (!hostAway) return;
    offlineFiles = new Map(body.files.map((f) => [f.path, f.text]));
    // Which ones, roughly: the copy leaves out what it cannot usefully keep.
    const all = tree.count;
    // Joined since they went: the list of files is the host's to send.
    copyNote = all === 0 ? " The files are listed once they are back."
      : offlineFiles.size < all
        ? ` ${offlineFiles.size} of ${all} files are still readable from a saved copy — large and binary files aren't kept.`
        : ` All ${all} files are still readable from a saved copy.`;
    paintAway();
    documents.copyChanged();
  }

  /**
   * Tell the host where we're looking. It stamps our id and rebroadcasts —
   * the relay has no idea what a participant is, and we would like to keep
   * it that way.
   */
  function reportPresence() {
    conn.send(
      jsonFrame(Channel.Presence, TARGET_ALL, {
        t: "report",
        active_pty: active(),
      } satisfies Presence),
    );
  }

  function closeTab(ptyId: number) {
    const tab = tabs.get(ptyId);
    if (!tab) return;
    // In it, or on its tab: the keyboard goes to the terminal now in front.
    const held = tab.el.contains(document.activeElement) || !!document.activeElement?.closest(`.tab-wrap[data-terminal="${ptyId}"]`);
    tab.term.dispose();
    tab.el.remove();
    tabs.delete(ptyId);
    unseen.delete(ptyId);

    // Backfill any pane that was showing it, so a split doesn't collapse to
    // a blank half the moment one side exits.
    const spare = [...tabs.keys()].filter((id) => !panes.includes(id));
    panes = panes.map((id) => (id === ptyId ? spare.shift() ?? null : id));
    if (panes.length > 1 && panes.includes(null)) {
      panes = [panes.find((id) => id !== null) ?? null];
      focused = 0;
    }
    for (const id of panes) if (id !== null) unseen.delete(id);

    if (tabs.size === 0) {
      termsEl.appendChild(emptyEl);
    }
    layout();
    if (held) {
      const id = active();
      if (id !== null) tabs.get(id)?.term.focus();
      else newBtn.focus();
    }
    reportPresence();
  }

  function requestTerminal() {
    const { cols, rows } = probeSize();
    conn.send(jsonFrame(Channel.Pty, TARGET_ALL, { t: "open", cols, rows } satisfies Pty));
  }
  newBtn.onclick = requestTerminal;

  // The terminal's text for a screen reader, and on a touch screen the keys
  // a phone's keyboard lacks: both the pad's, for every terminal here.
  newBtn.before(screenReaderToggle((on) => {
    for (const tab of tabs.values()) tab.term.options.screenReaderMode = on;
  }));
  const keys = touchKeys((data) => {
    const id = active();
    if (id === null || readOnly || hostAway) return;
    conn.send(streamFrame(Channel.Pty, id, textEncoder.encode(data)));
    tabs.get(id)?.term.focus();
  });
  if (keys) document.querySelector(".terminal-head")?.append(keys);

  /**
   * Focus to the next part of the page, or the one before: the header, the
   * files, the editor, the terminal. What a keyboard needs to leave the
   * terminal, where Tab completes and Esc belongs to the program (WCAG
   * 2.1.2). It went from the terminal to its buttons and nowhere else until
   * 19 November.
   */
  function cycleRegion(back: boolean) {
    const sidebar = document.getElementById("sidebar")!;
    const viewer = document.getElementById("viewer-pane")!;
    const head = document.querySelector<HTMLElement>(".workspace-head")!;
    const regions: Array<{ holds: (el: Element) => boolean; focus: () => void }> = [
      { holds: (el) => head.contains(el), focus: () => document.getElementById("side-toggle")!.focus() },
      {
        holds: (el) => sidebar.contains(el),
        focus: () => {
          // Shown first, where it is folded away or a drawer.
          if (sidebar.hidden) workspace.showFiles();
          (sidebar.querySelector<HTMLElement>('.tree-row[tabindex="0"], .tree-viewport[tabindex="0"]') ?? sidebar.querySelector<HTMLElement>("input, button"))?.focus();
        },
      },
      { holds: (el) => viewer.contains(el), focus: () => workspace.editor.focus() },
      { holds: (el) => termsEl.parentElement!.contains(el), focus: () => { const id = active(); if (id !== null) tabs.get(id)?.term.focus(); else newBtn.focus(); } },
    ];
    const at = document.activeElement;
    const here = at ? regions.findIndex((r) => r.holds(at)) : -1;
    const next = here < 0 ? (back ? regions.length - 1 : 0) : (here + (back ? -1 : 1) + regions.length) % regions.length;
    regions[next]!.focus();
  }

  workspace.onLayout = () => {
    const px = codeFontPx();
    for (const tab of tabs.values()) {
      if (tab.term.options.fontSize !== px) tab.term.options.fontSize = px;
    }
    layout();
  };
  splitBtn.onclick = toggleSplit;
  function dispose() {
    if (disposed) return;
    documents.dispose();
    search.dispose();
    files.lost("the session ended");
    if (downloadWait) clearTimeout(downloadWait);
    downloads.clear();
    disposed = true;
    if (awayTimer) clearInterval(awayTimer);
    awayTimer = null;
    if (waitingTimer) clearTimeout(waitingTimer);
    waitingTimer = null;
    setUnsent(false);
    tree.dispose();
    workspace.dispose();
    themeEvents.abort();
    for (const tab of tabs.values()) tab.term.dispose();
    tabs.clear();
    pageEvents.abort();
  }

  // Leaving for good ends the session here. Going into the back/forward cache
  // is not leaving: the page may come back exactly as it is, and tearing it
  // down then meant a Back that showed a dead page — and, worse, a socket the
  // dead page still reconnected, so everyone's roster gained a nameless "…".
  const pageEvents = new AbortController();
  window.addEventListener("pagehide", (e) => {
    if (e.persisted) return;
    dispose();
    conn.close();
  }, { signal: pageEvents.signal });
  // Back from the cache: its socket died while it was frozen, whatever it
  // says now. A new one goes as a reconnect, which re-opens the file being
  // edited and has the host name its terminals again.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted && !disposed) conn.resume();
  }, { signal: pageEvents.signal });
  // F6 and Shift-F6: to the next part of the page and back.
  window.addEventListener("keydown", (e) => {
    if (e.key !== "F6" || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]")) return;
    e.preventDefault();
    cycleRegion(e.shiftKey);
  }, { signal: pageEvents.signal });
}

const rejoin = { label: "Rejoin", run: () => location.reload() };
const tryAgain = { label: "Try again", run: () => location.reload() };

/** Why the session ended, in words someone joining would use. */
function ended(reason: string): GateOptions {
  if (/removed by the host/i.test(reason)) {
    return { title: "You were removed from this session", lines: ["If that was a mistake, ask the host to let you back in."], action: rejoin };
  }
  if (/did not come back/i.test(reason)) {
    return {
      title: "The host has been away too long",
      lines: [
        "The relay stopped waiting for them. Their terminals may still be running on their machine.",
        "If their ajar is still running, it takes this link back when their machine reconnects, and you can rejoin then.",
      ],
      action: rejoin,
      tone: "info",
    };
  }
  if (/closed this session/i.test(reason)) {
    return { title: "The host ended the session", lines: ["Every terminal has stopped, and this link no longer works."], tone: "info" };
  }
  return { title: "Session ended", lines: [sentence(reason)], action: rejoin, tone: "info" };
}

/** Why the relay would not let us in, and what to do about it. */
function refused(code: string, message: string): GateOptions {
  switch (code) {
    case "no_such_session":
      return {
        title: "This link isn't open right now",
        lines: ["The host may have closed it, or the link was mistyped. Ask them for a fresh one."],
        action: tryAgain,
      };
    case "locked":
      return {
        title: "This session is locked",
        lines: ["The host has locked it, so nobody new can join. Ask them to press x to unlock it, then try again."],
        action: tryAgain,
      };
    case "rate_limited":
      return {
        title: "Too many connections from your network",
        lines: ["The relay is turning some away for a moment. Try again in a minute."],
        action: tryAgain,
      };
    case "wrong_shape":
      return { title: "This address is a pad, not a session", lines: ["Pads open at their own address, without /j/."] };
    default:
      return { title: "Can't join", lines: [sentence(message)], action: tryAgain };
  }
}

/** The relay's lowercase reasons, as sentences. */
function sentence(text: string): string {
  const t = text.trim();
  if (!t) return "";
  const s = t[0]!.toUpperCase() + t.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/**
 * This tab's secret for a session, made once and kept for the tab: a reload
 * is someone already in, coming back. Not shared between tabs, and gone with
 * the tab — a new tab is a new arrival, which a lock is for.
 */
function resumeSecret(session: string): string {
  const key = `ajar.resume.${session}`;
  try {
    const kept = sessionStorage.getItem(key);
    if (kept && /^[0-9a-f]{32}$/.test(kept)) return kept;
  } catch {
    // Storage refused: the secret lives as long as the page.
  }
  const made = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    sessionStorage.setItem(key, made);
  } catch {
    // As above.
  }
  return made;
}

function fileCount(n: number): string {
  return `${n} ${n === 1 ? "file" : "files"}`;
}

/** The words for each state, as someone joining would put them. */
const STATE_WORDS: Record<ConnState, string> = {
  connecting: "connecting",
  open: "connected",
  reconnecting: "reconnecting",
  closed: "disconnected",
};

/** The most the host takes in one upload (`UPLOAD_MAX_BYTES` in the protocol). */
const UPLOAD_MAX = 50 * 1024 * 1024;

/** The most files of a dropped folder that are looked at: each is a round trip to the host. */
const UPLOAD_FILES = 2000;

/** Bytes as base64, a piece at a time: a whole image spread into one call's arguments overflows the stack. */
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Refusals worth waiting out, for a page that has been in the session. */
const RETRYABLE = new Set(["no_such_session", "rate_limited", "unavailable"]);

/** A rough size for a brand-new terminal before its element is measured. */
function probeSize(): { cols: number; rows: number } {
  // Only used for the moment between asking for a terminal and measuring the
  // element it lands in; `fit()` corrects it. Derived from the actual font
  // size so a zoomed-in reader does not start with a wildly wrong guess.
  const px = codeFontPx();
  const cell = { w: px * 0.6, h: px * 1.35 };
  const w = Math.max(320, window.innerWidth - 32);
  const h = Math.max(200, window.innerHeight * 0.5);
  return {
    cols: Math.max(20, Math.floor(w / cell.w)),
    rows: Math.max(6, Math.floor(h / cell.h)),
  };
}

/** The terminal in the page's own colours, as the pad's is. */
function terminalTheme() {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const dark = isDark();
  return {
    background: token("--surface", dark ? "#161a22" : "#ffffff"),
    foreground: token("--ink", dark ? "#e7eaf0" : "#13171e"),
    cursor: token("--accent", dark ? "#8ca6ff" : "#2447c9"),
  };
}

/** For text put into HTML, attributes included: `innerHTML` alone leaves quotes as they are. */
function escapeHtml(s: string): string {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * A person's name as this page shows it. They chose it, so what would break
 * the line it is on, or turn the text after it around, is left out.
 */
function shownName(name: string): string {
  return String(name).replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, " ").trim() || "someone";
}
