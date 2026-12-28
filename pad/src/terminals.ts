/**
 * A terminal: its screen, the console that is its prompt and line editor
 * (console.ts), and the bash behind it (shell.ts).
 *
 * A pad has as many as somebody opens — a server in one, `curl` at it in
 * another — all in the one sandbox, so they share its files and its network,
 * and a port one listens on is one the others can reach. Each has its own
 * bash: its own directory, variables and history. Until 16 October there was
 * one, and a server running in it was the end of typing anything else.
 *
 * The page's own: they are not shared with the others on the pad, who each
 * have their own sandbox and their own terminals.
 */
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal as XTerm } from "@xterm/xterm";

import { Console } from "./console";
import { IMAGE_OSC } from "@ajar/workspace-ui/images";
import { type Place, placesIn } from "@ajar/workspace-ui/problems";
import type { Runtime } from "./runtime";
import { type Finished, Shell } from "./shell";

export interface SessionHooks {
  runtime: () => Promise<Runtime>;
  /** Before a typed line runs: the languages it needs, and the fresh shell that needs. */
  prepare: (session: TerminalSession, command: string, stopped: AbortSignal) => Promise<Shell | null>;
  onBusy: (session: TerminalSession, busy: boolean) => void;
  onFinished: (session: TerminalSession, finished: Finished | null) => void;
  /** How many changes there have been that a shell already open does not see: a language installed, a folder that became a file. */
  installs: () => number;
  /** A program asked for an image to be shown (`images.ts`): the escape's text. */
  onImage?: (data: string) => void;
  /** The pad file a path in the output is, or null when it is none of the pad's. */
  place?: (path: string) => string | null;
  /** A file and line in the output, clicked. */
  openPlace?: (place: Place) => void;
  /** Whether the runtime has started. */
  ready: () => boolean;
}

/** The most of a command's output kept for after it (`lastOutput`): its end. */
export const OUTPUT_KEPT = 64 * 1024;

/**
 * The most given to xterm and not drawn yet, before a program's output waits.
 * Read as fast as it came, it outran the drawing many times over: 20 MB were
 * read while 0.7 were drawn, and at 50 waiting xterm refuses more by throwing,
 * which ended the reading: 70 MB never gave the prompt back, nor did anything
 * typed after it. Waited for, they take 2.3 s (measured on 23 December).
 */
const UNDRAWN_MOST = 10_000_000;

export class TerminalSession {
  readonly console: Console;
  /**
   * What the shell printed for the command that ran last, typed or Run's —
   * its end, past [`OUTPUT_KEPT`]. For the errors in it (problems.ts) and the
   * pad's saved last run.
   */
  lastOutput = "";
  /** How many commands have ended here: what a check waits on, since free is also what the shell is before one begins. */
  ran = 0;
  private recording: string[] | null = null;
  private recorded = 0;
  /** Characters xterm has and has not drawn, and who waits for that to fall. */
  private undrawn = 0;
  private waiting: (() => void)[] = [];
  /** What a program has shown that is being run again (`repeat`), and how much of it has come again. */
  private shown: { text: string; at: number } | null = null;
  shell: Shell | null = null;
  /** To be run in the shell as it opens, once and unseen. */
  atOpening = "";
  /** A program that runs before there is a shell. */
  first: { resize(cols: number, rows: number): void } | null = null;
  private opening: Promise<Shell> | null = null;
  /** Closed, perhaps with a shell still opening for it: `ensureShell`. */
  private closed = false;
  cols: number;
  rows: number;
  /** `installs()` when this shell opened. */
  shellInstalls = -1;

  constructor(
    /** 1, 2, 3 — what its tab says, kept when one before it is closed. */
    readonly number: number,
    readonly element: HTMLElement,
    readonly term: XTerm,
    readonly fit: FitAddon,
    private readonly hooks: SessionHooks,
  ) {
    this.cols = term.cols;
    this.rows = term.rows;
    // plt.show(), and anything else that prints the pad's image escape: shown
    // over the editor, and taken off the screen rather than printed as junk.
    term.parser.registerOscHandler(IMAGE_OSC, (data) => {
      hooks.onImage?.(data);
      return true;
    });
    // A traceback's file and line, a compiler's, a stack frame's: a link to
    // the place, when it is one of the pad's files.
    term.registerLinkProvider({
      provideLinks: (y, callback) => {
        const text = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const links = placesIn(text).flatMap((found) => {
          const path = hooks.place?.(found.path);
          if (!path) return [];
          const place: Place = { path, line: found.line, ...(found.column ? { column: found.column } : {}) };
          return [{
            range: { start: { x: found.start + 1, y }, end: { x: found.end, y } },
            text: text.slice(found.start, found.end),
            decorations: { pointerCursor: true, underline: true },
            activate: () => hooks.openPlace?.(place),
          }];
        });
        callback(links.length ? links : undefined);
      },
    });
    // The console owns the prompt, the echo and the line editing — bash
    // provides none of them. It asks for a shell only when a line is entered,
    // and completes against one only if it is already open.
    this.console = new Console({ write: (d) => term.write(d) }, {
      shellFor: () => this.ensureShell(),
      onFinished: (finished) => hooks.onFinished(this, finished),
      openShell: () => (this.shell?.alive ? this.shell : null),
      columns: () => this.cols,
      onBusy: (busy) => {
        // Each command's output, from its start to its end, for after it.
        if (busy) {
          this.recording = [];
          this.recorded = 0;
        } else if (this.recording) {
          this.lastOutput = this.recording.join("").slice(-OUTPUT_KEPT);
          this.recording = null;
          this.shown = null;
          this.ran++;
        }
        hooks.onBusy(this, busy);
      },
      fullScreen: () => term.buffer.active.type === "alternate",
      prepare: (command, stopped) => hooks.prepare(this, command, stopped),
      ready: () => hooks.ready(),
    });
    term.onData((data) => this.console.handle(data));
    // Keys the page takes from the terminal, left to bubble to its own
    // handler: Ctrl/⌘-Enter runs the file, as anywhere else on the page, and
    // F6 leaves for the next part of it.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) return false;
      if (e.key === "F6") return false;
      return true;
    });
    term.onResize(({ cols, rows }) => {
      this.cols = cols;
      this.rows = rows;
      void this.shell?.resize(cols, rows);
      this.first?.resize(cols, rows);
    });
  }

  get busy(): boolean {
    return this.console.busy;
  }

  /** Whether a shell opened before the latest language arrived, and so cannot see it. */
  get stale(): boolean {
    return this.shell !== null && this.shellInstalls < this.hooks.installs();
  }

  write(text: string): void {
    this.term.write(text);
  }

  /**
   * What runs is to be run again, from its start: what it has shown is on the screen
   * and is not shown twice. Where it does not say the same again, all of it is shown.
   */
  repeat(): void {
    const text = this.recording?.join("") ?? "";
    if (text) this.shown = { text: text.replaceAll("\r", ""), at: 0 };
  }

  /** What is left to show of `text`, of a program that is run again. */
  private anew(text: string): string {
    const { shown } = this;
    if (!shown) return text;
    let i = 0;
    for (; i < text.length && shown.at < shown.text.length; i++) {
      if (text[i] === "\r") continue;
      if (text[i] !== shown.text[shown.at]) break;
      shown.at++;
    }
    if (shown.at === shown.text.length) {
      this.shown = null;
      return text.slice(i);
    }
    if (i === text.length) return "";
    this.shown = null;
    this.recording = [];
    this.recorded = 0;
    this.term.write("\r\n\x1b[90m(this needs all of Python, and was begun again with it)\x1b[0m\r\n");
    return shown.text.slice(0, shown.at) + text.slice(i);
  }

  /** What the shell prints: onto the screen, and kept while a command runs. */
  output(all: string, drawn?: () => void): void {
    const text = this.anew(all);
    if (!text) return drawn?.();
    this.undrawn += text.length;
    this.term.write(text, () => {
      this.undrawn -= text.length;
      drawn?.();
      if (this.undrawn < UNDRAWN_MOST) for (const go of this.waiting.splice(0)) go();
    });
    if (!this.recording) return;
    this.recording.push(text);
    this.recorded += text.length;
    // Only the end is wanted, and a loop printing for minutes is megabytes.
    if (this.recorded > OUTPUT_KEPT * 2) {
      const end = this.recording.join("").slice(-OUTPUT_KEPT);
      this.recording = [end];
      this.recorded = end.length;
    }
  }

  private async room(): Promise<void> {
    if (this.undrawn >= UNDRAWN_MOST) await new Promise<void>((go) => this.waiting.push(go));
  }

  start(): void {
    this.console.start();
  }

  ensureShell(): Promise<Shell> {
    // A shell that has exited cannot be reused. ctrl-d ends it, as does a
    // ctrl-c that a signal could not answer, so this is an ordinary path, not
    // an error case.
    const before = this.shell?.alive ? null : this.shell;
    if (before) this.shell = null;
    if (this.shell) return Promise.resolve(this.shell);
    // One opening at a time. The first shell is opened at load, so a Run
    // pressed while that is still in flight would otherwise start a second
    // bash and leave one of them orphaned.
    this.opening ??= (async () => {
      try {
        const rt = await this.hooks.runtime();
        const installs = this.hooks.installs();
        const shell = await Shell.open(rt, { columns: this.cols, rows: this.rows }, (t) => this.output(t), () => this.room());
        // Closed while it opened. Kept, it ran the line that had waited for it
        // with no terminal to stop it from, and a server held its port.
        if (this.closed) {
          void shell.close().catch(() => {});
          throw new Error("this terminal was closed");
        }
        if (this.atOpening) await shell.query(this.atOpening).catch(() => "");
        this.atOpening = "";
        this.shell = shell;
        this.shellInstalls = installs;
        // One that ctrl-c or ctrl-d ended, rather than `exit`: as it was.
        if (before?.lost) await this.shell.takeOver(before);
        return this.shell;
      } finally {
        this.opening = null;
      }
    })();
    return this.opening;
  }

  /**
   * A fresh shell where the old one was, and as it was: its directory,
   * variables, functions and aliases, as of its last command (`Shell.takeOver`).
   */
  async replaceShell(): Promise<Shell> {
    const old = this.shell?.alive ? this.shell : null;
    this.shell = null;
    await old?.close().catch(() => {});
    const sh = await this.ensureShell();
    if (old) await sh.takeOver(old);
    return sh;
  }

  /** Torn down with the page: nothing waited for. */
  dispose(): void {
    this.closed = true;
    void this.shell?.close().catch(() => {});
    this.term.dispose();
  }

  /** Gone, and what runs in it: see `Shell.close`. */
  async close(): Promise<void> {
    this.element.hidden = true;
    this.closed = true;
    await this.shell?.close().catch(() => {});
    this.shell = null;
    this.term.dispose();
    this.element.remove();
  }
}
