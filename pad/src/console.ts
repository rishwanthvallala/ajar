/**
 * The typing half of the terminal.
 *
 * This exists because the shell will not do it. bash in this runtime prints no
 * prompt and echoes nothing, even with a real pty attached — see the
 * measurement at the top of `shell.ts`. Left alone, a terminal here is a place
 * output appears and keystrokes vanish.
 *
 * So the page draws the prompt, echoes what you type, edits the line, and
 * sends it when you press enter — and it does that the way bash's readline
 * does, because that is what every hand on a keyboard expects: history on the
 * arrows, Tab completion, Ctrl+R, the emacs keys, Home and End. What it cannot
 * be is a full terminal for interactive programs: a shell that never echoes
 * cannot host one, so while a command runs, keys go to it raw.
 */
import type { Finished, Shell } from "./shell";

const PROMPT = "\x1b[90m$\x1b[0m ";
/** While a command goes on over more lines: bash's PS2. */
const MORE = "\x1b[90m>\x1b[0m ";
/** Visible width of either prompt, for placing the cursor on a wrapped line. */
const PROMPT_WIDTH = 2;

export interface Screen {
  write(data: string): void;
}

export interface ConsoleHooks {
  /**
   * Asked for only when a line is entered — the terminal is usable before the
   * runtime exists, and most of the time it arrives during the typing of the
   * first command.
   */
  shellFor: () => Promise<Shell>;
  /** After a typed command, with how it ended — null when it could not start. For the folder's sync. */
  onFinished: (finished: Finished | null) => void;
  /** The shell if one is open already, for completion — never starts one. */
  openShell?: () => Shell | null;
  /** The terminal's width, so a line longer than it is redrawn correctly. */
  columns?: () => number;
  /** A command started or finished, typed or Run's, so Run can become Stop. */
  onBusy?: (busy: boolean) => void;
  /** Whether a program has the whole screen — the alternate buffer is up. */
  fullScreen?: () => boolean;
  /**
   * Called with each line before it runs. Fetches a language the line names
   * that this pad does not have yet, and hands back the fresh shell that then
   * runs it — or nothing, when the shell it has will do. `stopped` is aborted
   * when the line is given up on meanwhile: from then on it does nothing to
   * the shell, which may be running something else.
   */
  prepare?: (command: string, stopped: AbortSignal) => Promise<Shell | null>;
  /** Whether the runtime is up already — a second terminal's first line has nothing to wait for. */
  ready?: () => boolean;
}

/** A line, or a Run, given up on before the shell had it. */
export class Stopped extends Error {
  constructor() {
    super("stopped before it had begun");
  }
}

/** What has the terminal in a shell's place: a program that waits for none (first/first-run.ts). */
export interface Foreground {
  type(text: string): void;
  interrupt(insist: boolean): void;
}

interface Search {
  query: string;
  /** Index into history of the current match; history.length means none yet. */
  index: number;
  failed: boolean;
  saved: string;
}

export class Console {
  private shell: Shell | null = null;
  private line = "";
  /** Where the cursor sits within `line`, so arrow keys mean something. */
  private at = 0;
  private history: string[] = [];
  /** Position while walking history with the arrows; null when not walking. */
  private browsing: number | null = null;
  /** What was being typed before walking history, restored by ↓ past the end. */
  private draft = "";
  /** The last text cut with Ctrl+U, Ctrl+K or Ctrl+W, for Ctrl+Y. */
  private killed = "";
  private search: Search | null = null;
  /** The line as it was at the last Tab, so a second Tab can list choices. */
  private tabbedAt: string | null = null;
  private warned = false;
  private running = false;
  /**
   * The line under way, or the Run: aborted by ctrl-c, Stop, and its terminal
   * closing, and looked at before anything is run. Until 23 December those
   * reached only what was already in the shell. While the runtime started, or
   * a language was on its way, they printed `^C`, and seconds later the line
   * ran all the same — an `rm -rf` as well.
   */
  private turn = new AbortController();
  /** Whether the shell has it yet, and with it whatever is typed. */
  private handed = false;
  /** Who has it, where that is not the shell. */
  private foreground: Foreground | null = null;
  /** Typed before that, for it: a terminal keeps what is typed ahead. */
  private early: string[] = [];
  /** A terminal may split one escape sequence across several callbacks. */
  private pendingInput = "";
  /** Input after a line that started a command — the rest of a paste. */
  private queued = "";
  /** Which row of a wrapped line the cursor is on, counted from the prompt. */
  private cursorRow = 0;

  /** The lines typed so far of a command that is not whole yet, and what would end it. */
  private begun: { text: string; until?: string; heredoc?: boolean } | null = null;
  /** While bash is asked about the line, or to complete a word of it: keys wait. */
  private asking: "line" | "word" | null = null;
  /** Whether what is being read was pasted, where a tab is a tab. */
  private pasting = false;

  private get prompt(): string {
    return this.begun ? MORE : PROMPT;
  }

  /** Whether a command is in the foreground, or one is being asked about. */
  get busy(): boolean {
    return this.running || this.asking !== null;
  }

  /** The line or Run under way: `Stopped`, once it has been. */
  get stopped(): AbortSignal {
    return this.turn.signal;
  }

  constructor(
    private readonly screen: Screen,
    private readonly hooks: ConsoleHooks,
  ) {}

  /** Hand over a shell that already exists: Run's, for the next line typed. */
  attach(shell: Shell): void {
    if (!this.shell?.alive) this.shell = shell;
  }

  /** Draw the first prompt. Nothing is on screen until this. */
  start(): void {
    this.screen.write(PROMPT);
    this.cursorRow = 0;
  }

  /** Bytes from the terminal. */
  handle(data: string): void {
    // While something is running, typing belongs to *it*, not to the line
    // editor. `cat` with no arguments, `python` with no script, anything that
    // reads input — all of them need what is typed, and swallowing it here is
    // why `cat` looked like a hang rather than a program waiting for you.
    //
    // Enter arrives from the terminal as a carriage return, and a program
    // reading lines wants a newline — that translation is normally the
    // line discipline's job, and there is not one here. Without it `cat`
    // receives characters and never a complete line, so it answers nothing
    // and still looks hung.
    //
    // Not echoed here. The terminal echoes what a running program reads —
    // bash only silences it for its own input — so doing both showed every
    // keystroke twice: `ttyyppeedd` for `typed`.
    //
    // ctrl-c is a signal to the program, through the pty — see
    // `Shell.interrupt` for why that replaced ending the shell.
    //
    // ctrl-d closes the program's input. The byte alone does nothing: this pty
    // has no canonical mode to turn it into end-of-file, so `input()` waited
    // on and `cat > notes.txt` could never be finished. Closing stdin is a real
    // end-of-file, and it is bash's stdin too, so bash exits once the program
    // does and the next command starts a fresh shell — the price ctrl-c used
    // to pay every time, now paid only here.
    //
    // Neither, to a full-screen program. `nano` has the terminal raw, so both
    // are keys to it like any other — ctrl-d deletes a character — and
    // stopping it or closing its input would throw away whatever it had not
    // saved. The Stop button still ends it.
    if (this.asking) {
      if (data !== "\x03") {
        this.queued += data;
        return;
      }
      if (this.asking === "line") return this.stop();
      // A completion that does not come is no reason to keep the line.
      this.asking = null;
      this.queued = "";
    }
    if (this.running) {
      const fullScreen = this.hooks.fullScreen?.() ?? false;
      if (data === "\x03" && !fullScreen) return this.stop();
      // Kept whole and in order, with the ctrl-d or ctrl-z in it, for `handOver`.
      if (!this.handed) {
        this.early.push(data);
        return;
      }
      // It has a line discipline of its own, and knows a ctrl-d.
      if (this.foreground) return this.foreground.type(data.replace(/\r/g, "\n"));
      if (data === "\x04" && !fullScreen) {
        void this.shell?.closeStdin().catch(() => {});
        return;
      }
      // Refused after a ctrl-d, by an input that is closed.
      void this.shell?.type(data.replace(/\r/g, "\n")).catch(() => {});
      return;
    }
    this.pendingInput += data;
    // Keys arrive one at a time; what is longer, and no key's escape
    // sequence, was pasted — or says it was, for a program that asked for that
    // and never took it back.
    this.pasting = data.length > 1 && (data[0] !== "\x1b" || data.startsWith("\x1b[200~"));
    while (this.pendingInput) {
      // A pasted script is a line per command. Once one of them is running,
      // the rest waits its turn instead of being typed into it — which is
      // what "a command is already running" used to be.
      if (this.running || this.asking) {
        this.queued += this.pendingInput;
        this.pendingInput = "";
        return;
      }
      // Plain text in one go: drawn again for each of its characters, a line
      // of 14,000 was more than xterm would take, and never ran.
      const plain = this.pasting && !this.search ? /^[^\x00-\x1f\x7f]+/.exec(this.pendingInput)?.[0] : "";
      if (plain) {
        this.pendingInput = this.pendingInput.slice(plain.length);
        this.tabbedAt = null;
        this.insert(plain);
        continue;
      }
      const taken = takeKey(this.pendingInput);
      if (taken === null) return; // the start of a sequence; wait for the rest
      this.pendingInput = this.pendingInput.slice(taken.length);
      this.key(taken.key);
    }
  }

  private key(key: string): void {
    if (this.search) return this.searchKey(key);
    if (key !== "\t") this.tabbedAt = null;
    switch (key) {
      case "\r":
      case "\n":
        return void this.submit();
      case "\x7f":
      case "\b":
        return this.backspace();
      case "\t":
        return this.pasting ? this.insert("\t") : void this.complete();
      case "\x03": // ctrl-c: abandon the line, like a real shell
        this.begun = null;
        this.screen.write("^C\r\n" + PROMPT);
        this.cursorRow = 0;
        this.setLine("", false);
        this.browsing = null;
        return;
      case "\x04": // ctrl-d: delete forward; on an empty line there is nothing to end
        return this.deleteForward();
      case "\x01": // ctrl-a
      case "home":
        return this.moveTo(0);
      case "\x05": // ctrl-e
      case "end":
        return this.moveTo(this.line.length);
      case "\x02": // ctrl-b
      case "left":
        return this.moveTo(charBefore(this.line, this.at));
      case "\x06": // ctrl-f
      case "right":
        return this.moveTo(charAfter(this.line, this.at));
      case "word-left":
        return this.moveTo(wordStart(this.line, this.at));
      case "word-right":
        return this.moveTo(wordEnd(this.line, this.at));
      case "up":
      case "\x10": // ctrl-p
        return this.recall(-1);
      case "down":
      case "\x0e": // ctrl-n
        return this.recall(1);
      case "delete":
        return this.deleteForward();
      case "\x15": // ctrl-u: cut to the start
        return this.cut(0, this.at);
      case "\x0b": // ctrl-k: cut to the end
        return this.cut(this.at, this.line.length);
      case "\x17": // ctrl-w: cut the whitespace-separated word before the cursor
        return this.cut(bigWordStart(this.line, this.at), this.at);
      case "kill-word-back": // alt-backspace
        return this.cut(wordStart(this.line, this.at), this.at);
      case "kill-word": // alt-d
        return this.cut(this.at, wordEnd(this.line, this.at));
      case "\x19": // ctrl-y: paste back what was cut
        return this.insert(this.killed);
      case "\x0c": // ctrl-l: clear the screen, keep the line
        this.screen.write("\x1b[H\x1b[2J");
        this.cursorRow = 0;
        return this.redraw();
      case "\x12": // ctrl-r
        return this.startSearch();
      default:
        // Named keys this editor has no use for, and control characters.
        if (key.length !== 1 || key < " " || key === "\x7f") return;
        return this.insert(key);
    }
  }

  // ------------------------------------------------------------- editing

  private insert(text: string): void {
    if (!text) return;
    this.line = this.line.slice(0, this.at) + text + this.line.slice(this.at);
    this.at += text.length;
    this.redraw();
  }

  private backspace(): void {
    if (this.at === 0) return;
    const from = charBefore(this.line, this.at);
    this.line = this.line.slice(0, from) + this.line.slice(this.at);
    this.at = from;
    this.redraw();
  }

  private deleteForward(): void {
    if (this.at >= this.line.length) return;
    this.line = this.line.slice(0, this.at) + this.line.slice(charAfter(this.line, this.at));
    this.redraw();
  }

  private cut(from: number, to: number): void {
    if (to <= from) return;
    this.killed = this.line.slice(from, to);
    this.line = this.line.slice(0, from) + this.line.slice(to);
    this.at = from;
    this.redraw();
  }

  private moveTo(position: number): void {
    const next = Math.max(0, Math.min(this.line.length, position));
    if (next === this.at) return;
    this.at = next;
    this.placeCursor();
  }

  private setLine(text: string, draw = true): void {
    this.line = text;
    this.at = text.length;
    if (draw) this.redraw();
  }

  /**
   * Repaint from the prompt, and put the cursor where it belongs.
   *
   * Aware of the terminal's width: a line longer than it wraps, and a repaint
   * that only returned to the start of the current row left the rows above it
   * stale — every edit to a long command smeared a copy of it up the screen.
   *
   * One write per keystroke, and no cursor move when typing at the end. Two
   * writes a key was enough for a slow machine to fall behind fast typing —
   * the UI suite read `$ pend` for `pending-command` on macOS CI.
   */
  private redraw(prefix = this.prompt, line = this.line, width = PROMPT_WIDTH): void {
    const text = drawn(line);
    let out = `${this.cursorRow > 0 ? `\x1b[${this.cursorRow}A` : ""}\r\x1b[J${prefix}${text}`;
    const end = this.cell(text, width);
    // At an exact multiple of the width xterm parks the cursor on the last
    // column rather than the next row; a space moves it on so the arithmetic
    // below holds, and is erased by the next repaint.
    if (end.parked) out += " \b";
    this.cursorRow = end.row;
    if (prefix === this.prompt && this.at !== text.length) out += this.cursorMoves();
    this.screen.write(out);
  }

  /** Where the cursor is after `text`, drawn from column `from` of the prompt's row. */
  private cell(text: string, from: number): { row: number; column: number; parked: boolean } {
    const cols = Math.max(1, this.hooks.columns?.() ?? 80);
    let row = Math.floor(from / cols), column = from % cols;
    if (/^[ -~]*$/.test(text)) {
      row = Math.floor((from + text.length) / cols);
      column = (from + text.length) % cols;
    } else {
      for (const c of text) {
        const w = cellsOf(c);
        // One two cells wide does not start in the last column.
        if (column + w > cols) [row, column] = [row + 1, 0];
        column += w;
        if (column === cols) [row, column] = [row + 1, 0];
      }
    }
    return { row, column, parked: column === 0 && row > 0 };
  }

  /** Move the cursor to character `at` of the line, from wherever it is. */
  private placeCursor(at = this.at): void {
    this.screen.write(this.cursorMoves(at));
  }

  private cursorMoves(at = this.at): string {
    const { row, column } = this.cell(drawn(this.line.slice(0, at)), PROMPT_WIDTH);
    const moves = (this.cursorRow > row ? `\x1b[${this.cursorRow - row}A` : "")
      + (row > this.cursorRow ? `\x1b[${row - this.cursorRow}B` : "")
      + `\x1b[${column + 1}G`;
    this.cursorRow = row;
    return moves;
  }

  // ------------------------------------------------------------- history

  private recall(delta: number): void {
    if (this.history.length === 0) return;
    if (this.browsing === null) {
      if (delta > 0) return;
      this.draft = this.line;
      this.browsing = this.history.length;
    }
    const next = this.browsing + delta;
    if (next < 0) return;
    if (next >= this.history.length) {
      // Past the newest: back to what was being typed, as bash does.
      this.browsing = null;
      return this.setLine(this.draft);
    }
    this.browsing = next;
    this.setLine(this.history[next] ?? "");
  }

  private remember(command: string): void {
    if (!command.trim() || this.history[this.history.length - 1] === command) return;
    this.history.push(command);
    // A tab left open for a day should not accumulate a day of commands.
    if (this.history.length > 500) this.history.shift();
  }

  // ------------------------------------------------------ reverse search

  private startSearch(): void {
    this.search = { query: "", index: this.history.length, failed: false, saved: this.line };
    this.drawSearch();
  }

  private searchKey(key: string): void {
    const s = this.search!;
    switch (key) {
      case "\x12": // ctrl-r again: the next older match
        this.find(s.index - 1);
        return this.drawSearch();
      case "\x7f":
      case "\b":
        s.query = s.query.slice(0, -1);
        this.find(this.history.length - 1);
        return this.drawSearch();
      case "\x07": // ctrl-g: give up, put back what was there
        return this.endSearch(s.saved);
      case "\x03":
        this.search = null;
        return this.key("\x03");
      case "\r":
      case "\n": {
        this.endSearch(this.match() ?? s.saved);
        return void this.submit();
      }
      case "escape":
        return this.endSearch(this.match() ?? s.saved);
      default:
        if (key.length === 1 && key >= " " && key !== "\x7f") {
          s.query += key;
          this.find(Math.min(s.index, this.history.length - 1));
          return this.drawSearch();
        }
        // Anything else — an arrow, ctrl-a, Tab — takes the match to the line
        // and then does what it would have done there.
        this.endSearch(this.match() ?? s.saved);
        return this.key(key);
    }
  }

  private find(from: number): void {
    const s = this.search!;
    for (let i = from; i >= 0; i--) {
      if (this.history[i]!.includes(s.query)) {
        s.index = i;
        s.failed = false;
        return;
      }
    }
    s.failed = s.query !== "";
  }

  private match(): string | null {
    const s = this.search;
    if (!s || s.failed || s.index >= this.history.length) return null;
    return this.history[s.index] ?? null;
  }

  private drawSearch(): void {
    const s = this.search!;
    const label = `(${s.failed ? "failed " : ""}reverse-i-search)\`${s.query}': `;
    const shown = this.match() ?? "";
    this.redraw(label, shown, label.length);
  }

  private endSearch(line: string): void {
    this.search = null;
    this.setLine(line);
  }

  // ---------------------------------------------------------- completion

  /**
   * Complete the word before the cursor, the way bash does: a command name
   * in command position, a path anywhere else. One match is written out in
   * full; several are narrowed to what they share, and a second Tab lists
   * them. Asked of the open shell, so it knows the current directory — and
   * with no shell open yet there is nothing to ask, so Tab does nothing.
   */
  private async complete(): Promise<void> {
    const shell = this.hooks.openShell?.() ?? (this.shell?.alive ? this.shell : null);
    if (!shell || shell.busy) return;
    const before = this.line.slice(0, this.at);
    const { start, text: word } = wordBefore(before);
    const asCommand = /^\s*$|(?:[;|&(]|&&|\|\|)\s*$/.test(before.slice(0, start)) && !word.includes("/");
    // Keys wait for the answer: an Enter just after Tab ran the half-typed
    // word, or was refused by a shell still busy being asked about it.
    this.asking = "word";
    const found = await shell.complete(word, asCommand).catch(() => []);
    if (this.asking !== "word") return; // ctrl-c, meanwhile
    this.asking = null;
    if (!this.running) this.completed(found, word, start, asCommand);
    this.drainQueued();
  }

  /** What Tab does with what bash said the word before the cursor could be. */
  private completed(found: string[], word: string, start: number, asCommand: boolean): void {
    if (found.length === 0) return;

    const shared = found.reduce((a, b) => {
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      return a.slice(0, i);
    });
    const done = found.length === 1 && !found[0]!.endsWith("/");
    const text = escapeWord(shared) + (done ? " " : "");
    if (done || shared !== word) {
      this.line = this.line.slice(0, start) + text + this.line.slice(this.at);
      this.at = start + text.length;
      this.tabbedAt = null;
      return this.redraw();
    }
    if (this.tabbedAt !== this.line) {
      this.tabbedAt = this.line;
      return;
    }
    // A second Tab with nothing more to add: show the choices, as bash does.
    const names = found.map((f) => (asCommand ? f : f.replace(/.*\/(?=.)/, "")));
    const width = Math.max(...names.map((n) => n.length)) + 2;
    const cols = Math.max(1, Math.floor((this.hooks.columns?.() ?? 80) / width));
    const rows: string[] = [];
    for (let i = 0; i < names.length; i += cols) {
      rows.push(names.slice(i, i + cols).map((n) => n.padEnd(width)).join("").trimEnd());
    }
    // Below the whole line, then the line again with the cursor where it was.
    this.placeCursor(this.line.length);
    this.screen.write(`\r\n${rows.join("\r\n")}\r\n`);
    this.cursorRow = 0;
    this.redraw();
  }

  // --------------------------------------------------------------- running

  /**
   * Stop whatever is running: ctrl-c, and with `insist` the Stop button, which
   * does not leave it to the program.
   *
   * The pending command resolves as the program goes, so the prompt comes back
   * on its own, in the same shell.
   */
  stop(insist = false): void {
    if (!this.running && this.asking !== "line") return;
    this.queued = "";
    this.early = [];
    // Not written over a full-screen program's display.
    if (!this.hooks.fullScreen?.()) this.screen.write("^C\r\n");
    if (this.foreground) return this.foreground.interrupt(insist);
    this.turn.abort();
    // What is in the shell now, which before the line itself can be pip,
    // installing what it needs. Not the question about a line: it is short.
    if (this.running) this.openShell()?.interrupt(insist);
  }

  /** The terminal's shell as it is now: a language's arrival puts another in its place. */
  private openShell(): Shell | null {
    return this.hooks.openShell?.() ?? this.shell;
  }

  /** A line or a Run begins: busy from here, and not in the shell yet. */
  private newTurn(): AbortSignal {
    this.turn = new AbortController();
    this.handed = false;
    this.foreground = null;
    this.early = [];
    return this.turn.signal;
  }

  /** What `begin` starts, unless the line is stopped first. What was begun goes on by itself. */
  async unlessStopped<T>(begin: () => Promise<T>): Promise<T> {
    const { signal } = this.turn;
    if (signal.aborted) throw new Stopped();
    let stop!: () => void;
    const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", (stop = () => reject(new Stopped())), { once: true }));
    try {
      return await Promise.race([begin(), stopped]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  /** How a line that was stopped before it began ended, once the shell is free of what was got ready for it. */
  async halted(): Promise<Finished> {
    await this.idle();
    return { exitCode: 130, interrupted: true };
  }

  private async idle(): Promise<void> {
    while (this.openShell()?.busy) await new Promise((r) => setTimeout(r, 20));
  }

  /** The shell has the line, or `to` has, and is given what was typed since Enter. */
  handOver(to: Foreground | null = null): void {
    this.handed = true;
    this.foreground = to;
    for (const data of this.early.splice(0)) this.handle(data);
  }

  /** The line is nobody's again, and goes to the shell: with `typed`, which had been given to another. */
  takeBack(typed: string): void {
    this.handed = false;
    this.foreground = null;
    if (typed) this.early.unshift(typed);
  }

  private setRunning(running: boolean): void {
    if (this.running === running) return;
    this.running = running;
    this.hooks.onBusy?.(running);
  }

  /**
   * Move to the start of a fresh row, unless the cursor is at one already.
   *
   * Output that ends without a newline — `print(x, end="")`, a progress bar —
   * left the cursor after it, and the prompt went on the same row. Worse, the
   * line editor redraws its row from the start, so the first key typed erased
   * that output. zsh's trick, without its marker: a row's worth of spaces
   * wraps onto a new row only if the cursor was not at the start of this one,
   * and the carriage return then lands at the start either way.
   */
  private freshRow(): string {
    return `${" ".repeat(Math.max(1, this.hooks.columns?.() ?? 80))}\r`;
  }

  /** What a finished command leaves on screen before the next prompt. */
  private finish(finished: Finished | null): void {
    // A full-screen program that was stopped never got to put the screen
    // back, and the prompt would land inside its display. Whatever raised the
    // alternate buffer is over now, so it comes down, cursor showing.
    if (this.hooks.fullScreen?.()) this.screen.write("\x1b[?1049l\x1b[?25h");
    // An interrupted program's status is the signal's — this runtime reports
    // 27 — and says nothing a ^C has not already said. bash shows none either.
    if (finished && finished.exitCode !== 0 && !finished.interrupted) {
      this.screen.write(`${this.freshRow()}\x1b[31mexit ${finished.exitCode}\x1b[0m\r\n`);
    }
    if (finished?.forced) {
      this.screen.write(`${this.freshRow()}\x1b[90m(it did not stop when asked, so the shell was ended, and it with it)\x1b[0m\r\n`);
    }
    this.screen.write(`${this.freshRow()}${PROMPT}`);
    this.cursorRow = 0;
  }

  private async submit(): Promise<void> {
    const command = this.line;
    // The cursor may be mid-line; the output belongs after all of it.
    this.placeCursor(this.line.length);
    this.screen.write("\r\n");
    this.cursorRow = 0;
    this.line = "";
    this.at = 0;
    this.browsing = null;

    if (!command.trim() && !this.begun) {
      this.screen.write(PROMPT);
      return;
    }
    let whole = this.begun ? `${this.begun.text}\n${command}` : command;
    const signal = this.newTurn();
    // Known to go on, without asking: inside a here-document or a quote, and
    // this line does not end it.
    const { until, heredoc } = this.begun ?? {};
    if (until && (heredoc ? command.replace(/^\t+/, "") !== until && command !== until : !command.includes(until))) {
      return this.goOn({ ...this.begun!, text: whole });
    }
    // With a shell to ask, asked before anything is said to be running.
    if (this.shell?.alive && !this.shell.busy) {
      this.asking = "line";
      let more: Awaited<ReturnType<Shell["unfinished"]>> = null;
      const typed = whole;
      try {
        more = await this.shell.unfinished(whole);
        if (!more) whole = await this.shell.recalled(whole);
      } catch {
        // The shell went as it was asked; the line is run, and says so.
      }
      this.asking = null;
      if (signal.aborted) {
        this.begun = null;
        this.remember(whole);
        this.screen.write(PROMPT);
        return this.drainQueued();
      }
      if (more) {
        this.goOn({ text: whole, ...more });
        return this.drainQueued();
      }
      // `!!` and its like: shown as what they came to, as bash shows it.
      if (whole !== typed) this.screen.write(`${whole.replaceAll("\n", "\r\n")}\r\n`);
    }
    this.begun = null;

    this.setRunning(true);
    // Said once, the first time something waits: a prompt that has vanished
    // and a program waiting for input look exactly the same from here.
    if (!this.warned) {
      this.warned = true;
      this.screen.write("\x1b[90m(ctrl-c stops a running command · F6 leaves the terminal)\x1b[0m\r\n");
    }
    let finished: Finished | null = null;
    let goingOn = false;
    try {
      // A shell that has exited is replaced rather than reused — after a
      // ctrl-d, or a ctrl-c that had to end it — and a fresh shell starts in
      // the folder root with none of the previous one's variables, which is
      // worth saying rather than letting somebody discover their `cd` was
      // forgotten.
      const gone = this.shell && !this.shell.alive ? this.shell : null;
      if (gone) {
        this.shell = null;
        this.screen.write(
          gone.lost
            ? "\x1b[90m(the shell restarted — your folder and variables are as they were before the last command)\x1b[0m\r\n"
            : "\x1b[90m(the shell restarted — you are back in the folder root)\x1b[0m\r\n",
        );
      }
      if (!this.shell) {
        if (!this.hooks.ready?.()) this.screen.write("\x1b[90mstarting the runtime, first command only…\x1b[0m\r\n");
        this.shell = await this.unlessStopped(() => this.hooks.shellFor());
        // The first line there is, which there was no shell to ask about.
        const more = await this.shell.unfinished(whole);
        if (more && !signal.aborted) {
          goingOn = true;
          this.setRunning(false);
          this.goOn({ text: whole, ...more });
          this.drainQueued();
          return;
        }
      }
      this.remember(whole);
      const fresh = await this.unlessStopped(async () => this.hooks.prepare?.(whole, signal));
      if (fresh) this.shell = fresh;
      // Still completing a word, when ctrl-c gave up on the answer.
      await this.unlessStopped(() => this.idle());
      const running = this.shell.run(whole);
      this.handOver();
      finished = await running;
    } catch (e) {
      // In history even so, to be tried again with ↑.
      this.remember(whole);
      if (signal.aborted && !this.handed) finished = await this.halted();
      else this.screen.write(`${this.freshRow()}\x1b[31m${(e as Error).message}\x1b[0m\r\n`);
    } finally {
      if (!goingOn) {
        this.setRunning(false);
        this.finish(finished);
      }
    }
    // After the prompt is back, so a slow sync never delays the next command.
    this.hooks.onFinished(finished);
    this.carryOn(finished);
  }

  /** What waits for the prompt: the rest of a paste, then what was typed and read by nothing. */
  private carryOn(finished: Finished | null): void {
    this.queued += finished?.left ?? "";
    this.drainQueued();
  }

  /** The next line of a command that is not whole yet. */
  private goOn(begun: { text: string; until?: string; heredoc?: boolean }): void {
    this.begun = begun;
    this.screen.write(MORE);
    this.cursorRow = 0;
  }

  /** Carry on with the rest of a paste, now that the prompt is back. */
  private drainQueued(): void {
    if (!this.queued) return;
    const rest = this.queued;
    this.queued = "";
    this.handle(rest);
  }

  /**
   * Text above the prompt, from the page — the pad's last run, on opening
   * it. Only at a prompt with nothing typed on it: while a command runs the
   * screen is its, and half a typed line would be drawn over. Whether it was.
   */
  printAbove(text: string): boolean {
    if (this.running || this.asking || this.begun || this.line || this.search) return false;
    this.screen.write(`\r\x1b[K${text}${PROMPT}`);
    this.cursorRow = 0;
    return true;
  }

  /**
   * Run was pressed: busy from now, while the runtime, a language or the
   * packages may still be on their way. So the button is Stop, and a line
   * typed meanwhile is kept for the shell rather than racing Run to it.
   */
  hold(): void {
    this.begun = null;
    if (this.search) this.endSearch(this.search.saved);
    this.newTurn();
    // No prompt while there is nobody to type at one, as under a command.
    this.screen.write(`${this.cursorRow > 0 ? `\x1b[${this.cursorRow}A` : ""}\r\x1b[J`);
    this.cursorRow = 0;
    this.setRunning(true);
  }

  /** Echo a command the page is running on the user's behalf. */
  announce(command: string): void {
    // In history too: the button is a shortcut for typing it, so ↑ should
    // find it like anything typed.
    this.remember(command);
    this.screen.write(`\r\x1b[K${PROMPT}${command}\r\n`);
    this.cursorRow = 0;
  }

  /** The prompt again after a command the page ran, with how it ended. */
  resume(finished: Finished | null = null): void {
    this.setRunning(false);
    this.finish(finished);
    if (this.line) this.redraw();
    this.carryOn(finished);
  }
}

/**
 * The next key at the front of `input`: one character, or a whole escape
 * sequence named by what it means. Null when `input` is the start of a
 * sequence that has not finished arriving.
 *
 * Every sequence is consumed whole. The old reader knew the four arrows and
 * dropped only the ESC of anything else, so Home typed `[H` into the command,
 * Delete typed `[3~` and ctrl-← typed `[1;5D`.
 */
export function takeKey(input: string): { key: string; length: number } | null {
  if (input[0] !== "\x1b") return { key: input[0]!, length: 1 };
  if (input.length === 1) return null;
  const second = input[1]!;
  if (second === "[") {
    // CSI: parameters, intermediates, then one final byte.
    const m = /^\x1b\[([0-?]*)([ -/]*)([@-~])/.exec(input);
    if (!m) return /^\x1b\[[0-?]*[ -/]*$/.test(input) ? null : { key: "escape", length: 1 };
    const [whole, params, , final] = m;
    const mod = Number(params!.split(";")[1] ?? 1);
    const ctrlOrAlt = mod >= 3; // 3 alt, 5 ctrl, and combinations
    const named: Record<string, string> = {
      A: "up", B: "down", C: ctrlOrAlt ? "word-right" : "right", D: ctrlOrAlt ? "word-left" : "left",
      H: "home", F: "end",
    };
    const tilde: Record<string, string> = { "1": "home", "7": "home", "4": "end", "8": "end", "3": "delete" };
    const key = final === "~" ? tilde[params!.split(";")[0]!] : named[final!];
    return { key: key ?? "ignored", length: whole!.length };
  }
  if (second === "O") {
    // SS3, which xterm sends for the arrows, Home and End in application mode.
    if (input.length < 3) return null;
    const named: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
    return { key: named[input[2]!] ?? "ignored", length: 3 };
  }
  // Alt plus a key arrives as ESC and the key.
  const alt: Record<string, string> = { b: "word-left", f: "word-right", d: "kill-word", "\x7f": "kill-word-back", "\b": "kill-word-back" };
  if (alt[second]) return { key: alt[second]!, length: 2 };
  return { key: "escape", length: 1 };
}

/** The line as it is drawn: one of several lines, and a pasted tab, are edited on one row, each a character wide. */
const drawn = (line: string) => line.replaceAll("\n", "↵").replaceAll("\t", " ");

/** How many cells xterm gives a character (its Unicode 6 table: an emoji is one, and takes the room of one). */
function cellsOf(c: string): number {
  if (/^[\p{Mn}\p{Me}\p{Cf}\u1160-\u11ff]$/u.test(c)) return 0;
  return /^[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]$/u.test(c) ? 2 : 1;
}

/**
 * Where the character before `at`, or at it, starts and ends: a character as
 * a person counts them. Half of an emoji was deleted, and the other half ran.
 */
// Not in Firefox before 125, where the page has to load all the same.
const characters = "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
function charBefore(line: string, at: number): number {
  return Math.max(0, characters?.segment(line).containing(at - 1)?.index ?? at - 1);
}
function charAfter(line: string, at: number): number {
  const here = characters?.segment(line).containing(at);
  return here ? here.index + here.segment.length : Math.min(line.length, at + 1);
}

/** The word a completion is for: where it starts, and what it says without its quotes and backslashes. */
export function wordBefore(line: string): { start: number; text: string } {
  let start = 0, text = "", quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === "\\" && quote !== "'") text += line[++i] ?? "";
    else if (quote) c === quote ? (quote = "") : (text += c);
    else if (c === "'" || c === '"') quote = c;
    else if (/[\s;|&()<>]/.test(c)) [start, text] = [i + 1, ""];
    else text += c;
  }
  return { start, text };
}

const isWordChar = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

/** The start of the word before `at`, as readline's alt-b counts words. */
export function wordStart(line: string, at: number): number {
  let i = at;
  while (i > 0 && !isWordChar(line[i - 1])) i--;
  while (i > 0 && isWordChar(line[i - 1])) i--;
  return i;
}

/** The end of the word after `at`, as readline's alt-f counts words. */
export function wordEnd(line: string, at: number): number {
  let i = at;
  while (i < line.length && !isWordChar(line[i])) i++;
  while (i < line.length && isWordChar(line[i])) i++;
  return i;
}

/** Ctrl+W's word: everything back to whitespace, as unix-word-rubout. */
export function bigWordStart(line: string, at: number): number {
  let i = at;
  while (i > 0 && /\s/.test(line[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(line[i - 1]!)) i--;
  return i;
}

/** A completed name, made safe to type: spaces and shell syntax escaped. A `~` is not, so `~/` stays home. */
function escapeWord(word: string): string {
  return word.replace(/([ \t'"\\$`!&;|<>()*?[\]#{}])/g, "\\$1");
}
