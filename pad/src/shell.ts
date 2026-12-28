/**
 * The session's one shell, and how the page knows when a command has finished.
 *
 * ## bash here does not behave like a terminal, whatever it reports
 *
 * Measured, twice, because the first answer looked self-inflicted and was not:
 *
 * ```text
 *   test -t 0          ->  TTY        (a real pty is attached)
 *   after spawn        ->  ""         (no prompt)
 *   after `PS1=...`    ->  ""         (not even echoed)
 *   after `echo hi`    ->  "hi\n"     (output only)
 * ```
 *
 * So `PS1` cannot be the "I am idle" signal, and nothing a person types will
 * appear on screen by itself. This build of bash runs commands and returns
 * their output; everything else a terminal normally does is the page's job.
 *
 * ## The sentinel
 *
 * Each command is sent with a `printf` of `$?` after it, wrapped in `\x01` —
 * a control character no ordinary tool emits — with a token of this shell's
 * own beside it. That needs no prompt to work and carries the exit status
 * back for free. The marker is stripped before anything reaches the screen,
 * including one split across two chunks.
 *
 * The token is random and never shown: a program that printed `\x01130\x01`
 * ended its own command as far as the page could tell — "exit 130", Run back
 * to Run, and the folder saved half written while it went on running.
 */
import { BIN, DEPS, HOME, installCommands, KEPT, LIB, SITE } from "./commands";
import type { Runtime } from "./runtime";

/**
 * Wasmer's index of packages built for this runtime — numpy, pandas,
 * matplotlib, pillow — which PyPI has no wheels of. Asked beside PyPI.
 */
export const WHEELS = "https://python-registry.wasmer.app/simple/";

/**
 * `text` as one shell word, on one line whatever is in it: a line break goes
 * as `$'\\n'`, so that what the terminal reads is never half a command, and so
 * does a tab, which bash's own line editor takes for a completion and drops.
 */
function word(text: string): string {
  if (!/[\n\r\t]/.test(text)) return `'${text.replaceAll("'", `'\\''`)}'`;
  return `$'${text.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\r", "\\r").replaceAll("\t", "\\t").replaceAll("\n", "\\n")}'`;
}

/** Added to a run's number where its status would be: `Shell.interrupt`. */
const ASKED = 1000;

const MARK = "";

/** A shell's marker token: random, so nothing a program prints can be its sentinel. */
function token(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// `$'...'` — ANSI-C quoting. Inside ordinary single quotes bash takes `\001`
// as four literal characters and the marker never appears, which reads exactly
// like the prompt not being printed at all.

export interface Finished {
  exitCode: number;
  /** Ended by `interrupt()`, so its status is the signal's, not the program's. */
  interrupted?: boolean;
  /**
   * Not stopped by the interrupt, so ended with the shell — and what it
   * started may still be running: see `Shell.interrupt`.
   */
  forced?: boolean;
  /** Typed while it ran, without Enter, and read by nothing: for the next line. */
  left?: string;
}

/**
 * The runtime's own word when a pipe's reader leaves first, taken out of what
 * reaches the terminal.
 *
 * `awk … | head -1` printed its line and then, on a slow machine — CI's Mac on
 * 11 October — `Program recieved termination signal: Broken pipe` and a run of
 * `Program recieved fatal signal: Aborted`, typo and all: the runtime ending
 * the writer at its next write, and saying so. A real tool dies of SIGPIPE
 * without a word, which is what the pad's own tools now do too. So the broken
 * pipe notice goes, always; an abort notice goes only after one, in the same
 * command — a program that aborts by itself is still told about.
 *
 * Text arrives in pieces, so a piece that could be the start of a notice is
 * held until its line is whole, and never long: a program that prints
 * "Program re" and waits gets it on screen in 50 ms (`HOLD_MS`).
 */
export class RuntimeNotices {
  private held = "";
  private brokenPipe = false;
  /** In a Node stack, past the program's own frames: the runtime's, left out. */
  private runtimeFrames = false;
  /** After a Node syntax error: the parser's own fields, left out. */
  private parserDump = false;

  /** Text to show now, of what has arrived. */
  push(text: string): string {
    let rest = this.held + text;
    this.held = "";
    let out = "";
    for (;;) {
      const nl = rest.indexOf("\n");
      if (nl === -1) break;
      const line = rest.slice(0, nl + 1);
      rest = rest.slice(nl + 1);
      const bare = line.replace(/\r?\n$/, "");
      if (bare === BROKEN_PIPE) {
        this.brokenPipe = true;
        continue;
      }
      if (bare === ABORTED && this.brokenPipe) continue;
      const after = rest.indexOf("\n");
      // What the line after it says decides a syntax error's: held for it.
      if (after === -1 && SYNTAX_ERROR.test(bare) && (!rest || "    at ".startsWith(rest.slice(0, 7)))) {
        this.held = line + rest;
        return out;
      }
      const node = this.nodeLine(bare, after === -1 ? rest : rest.slice(0, after));
      if (node === null) continue;
      if (node !== bare) {
        out += node + line.slice(bare.length);
        continue;
      }
      // The runtime's own spelling, mended where people read it.
      out += bare.startsWith(NOTICE_START) ? line.replace(NOTICE_START, "Program received ") : line;
    }
    // Held until its line is whole: the start of a notice, or of a stack
    // frame or the loader's line, which are taken out or rewritten whole.
    if (rest && (this.parserDump || NOTICE_START.startsWith(rest) || rest.startsWith(NOTICE_START) || NODE_FAILED.startsWith(rest) || /^\s+(a|at( .*)?)?$/.test(rest) || "SyntaxError".startsWith(rest) || rest.startsWith("SyntaxError"))) this.held = rest;
    else out += rest;
    return out;
  }

  /**
   * A line of a Node error as it should read. The runtime's node shows its
   * own machinery around a program's error: a line about its loader, then the
   * program's frames as `eval at wasmer_napi_compile_function (…), <anonymous>:5:3`
   * — three lines past where they are, for the wrapper it compiles each file
   * in — and then a dozen of its loader's frames and the browser's
   * (`wasm-function[6457]`, `wasm_bindgen…`). Review of 17 October, M4. What
   * is left is the error and the program's frames, at their own lines. Null
   * for a line left out. `next`: the line after it, when that has arrived.
   */
  private nodeLine(bare: string, next: string): string | null {
    if (bare === NODE_FAILED) return null;
    // A syntax error, as the runtime's node says one: a line past where it
    // is — counted in the wrapper it parses each file in — and then the
    // parser's own `pos`, `loc` and `raisedAt`, which say nothing a person
    // needs. `let b = ;` on line 1 was "(2:8)" (review of 18 October, N3).
    // Told by the frame under it, which is the runtime's parser: Babel and
    // Prettier write the same first line, with the right one in it.
    const syntax = SYNTAX_ERROR.exec(bare);
    if (syntax && PARSER_FRAME.test(next)) {
      this.parserDump = true;
      return `${syntax[1]} (${Math.max(1, Number(syntax[2]) - 1)}:${syntax[3]})`;
    }
    // The parser's own frames come between, and go as the runtime's do.
    if (this.parserDump && !/^\s+at /.test(bare)) {
      if (/^\s+(pos|loc|raisedAt): /.test(bare)) return null;
      this.parserDump = false;
      if (bare === "}") return null;
    }
    // Four spaces, and a space before the place: V8's own. Java's frames
    // start with a tab, and one in a class called Module went with the rest.
    if (!/^ {4}at /.test(bare)) {
      this.runtimeFrames = false;
      return bare;
    }
    if (this.runtimeFrames) return null;
    // The program's place first, so what is left to tell the runtime's frames
    // by is not the address every frame carries in its `eval at`.
    const frame = bare.replace(/eval at wasmer_napi_compile_\w+ \(.*?\), <anonymous>:(\d+):(\d+)/, (_, line: string, column: string) => `<anonymous>:${Math.max(1, Number(line) - 3)}:${column}`);
    if (/\/vendor\/wasmer\/|wasm-function\[|^\s+at (wasm_bindgen|real \(|Module\.(_\w+|load|require) \(|TracingChannel\.|wrapModuleLoad|Function\.executeUserEntryPoint|node:internal)/.test(frame)) {
      this.runtimeFrames = true;
      if (/\bacorn\b/.test(frame)) this.parserDump = true;
      return null;
    }
    return frame;
  }

  /** Whether part of a line is being held. */
  get holding(): boolean {
    return this.held !== "";
  }

  /** What is held, now: it was not a notice after all, or not yet. */
  flush(): string {
    const held = this.held;
    this.held = "";
    return held.startsWith(NOTICE_START) ? held.replace(NOTICE_START, "Program received ") : held;
  }

  /** A command is over: the next one's abort is its own. */
  end(): void {
    this.brokenPipe = false;
    this.runtimeFrames = false;
    this.parserDump = false;
  }
}

const SYNTAX_ERROR = /^(SyntaxError: .*) \((\d+):(\d+)\)( \{)?$/;
/** A frame of the parser the runtime's node reads each file with. */
const PARSER_FRAME = /^ {4}at .*\/vendor\/wasmer\//;

const NOTICE_START = "Program recieved ";
const BROKEN_PIPE = "Program recieved termination signal: Broken pipe";
const ABORTED = "Program recieved fatal signal: Aborted";
/** The runtime's node, before an uncaught error: its loader, not the program. */
const NODE_FAILED = "Failed to execute builtin 'internal/main/run_main_module':";
const HOLD_MS = 50;

export class Shell {
  /** Discards output. Set while the shell is being configured. */
  silent = false;
  /** False once bash has exited; this shell can serve nothing more. */
  alive = true;
  /**
   * Bytes we wrote that the terminal may hand straight back.
   *
   * `stty -echo` is asked for at startup, and mostly holds — but a program
   * that touches termios on its way out can leave it on again, so some
   * commands come back echoed and others do not, with no pattern worth
   * guessing at. Rather than fight the terminal, whatever was written is
   * remembered and consumed off the front of the output if it reappears.
   */
  private echoed = "";
  private buffer = "";
  /** This shell's sentinel: `\x01<token>:<status>\x01`, and the start of one. */
  private readonly token = token();
  private readonly done = new RegExp(`${MARK}${this.token}:(\\d+)${MARK}`);
  private readonly opening = `${MARK}${this.token}:`;
  private readonly asksForEnter = `${MARK}${this.token}?${MARK}`;
  /** Printed as a person's line begins, by when the terminal is the program's. */
  private readonly begins = `${MARK}${this.token}!${MARK}`;
  /**
   * Typed while the terminal is changing hands, and kept until it is known whose it is.
   *
   * Bash's line editor reads what is typed as it comes, and a program a line at a time,
   * from another place: a letter typed as one gave way to the other was read out of its
   * turn, or by nobody. Of a line typed as the runtime came up, a few letters from the
   * middle came at the end of the next (28 December). So it is kept from when a line is
   * sent until it has begun, and from when it has ended until `leftOver` has asked.
   */
  private kept = "";
  /** The line sent has not said that it begins. */
  private beginning = false;
  /** `leftOver` is asking. */
  private returning = false;
  private notices = new RuntimeNotices();
  private releasing: ReturnType<typeof setTimeout> | null = null;
  /** While a `query` runs, what the shell says is collected here, not shown. */
  private captured: string | null = null;
  private waiting: ((f: Finished) => void) | null = null;
  /** Whether what runs is the person's command, and not the page's own question. */
  private typed = false;
  /** Set by `interrupt()` until the command it interrupted is over. */
  private interrupted = false;
  /** The Stop button's doing, and not ctrl-c's: `interrupt`. */
  private stopping = false;
  /** The last line typed was an `exit`. */
  private left = false;
  private watching = false;
  /** Bash gave the line up by itself, and has been asked: `noticeAbandoned`. */
  private abandoned = false;
  /** Set when an interrupt was not enough and the shell was ended for it. */
  private forced = false;
  /** Set by `close()`; nothing this shell says afterwards is shown. */
  private closed = false;
  /** Set up, so that what `open` defines is there to use. */
  private ready = false;
  /** What the person's last command left in `$?`. */
  private status = 0;
  /** How many commands have been run: which one `interrupt` asks about. */
  private runs = 0;
  /** The line under way has been sent: what is typed, and a ctrl-c, go after it. */
  private sent: Promise<unknown> = Promise.resolve();
  /** Whether a whole line was typed while a command ran, for it or for bash after it. */
  private ahead = false;
  /** When the last command's end was told. */
  private endedAt = 0;
  /** Whether what was typed last had no Enter after it, and may be left over. */
  private loose = false;
  /** While bash runs what was typed ahead: `run`. */
  private catchingUp = false;
  /** One of them was stopped: its read may be waiting still, as `interrupt` says. */
  private readPending = false;
  /** When bash's line editor last drew, and whether that left a prompt. */
  private drewAt = 0;
  private prompting = false;
  /** The end of what it drew. */
  private drawn = "";
  private readonly drawing = new TextDecoder();
  /** Output since `interrupt` asked, shown only if the program ends by itself. */
  private asked: string | null = null;
  /** What this shell was after its last command, for bash to read back: `afterEach`. */
  private state = "";
  private readonly telling = new RegExp(`${MARK}${this.token}=([^${MARK}]*)${MARK}`);
  /**
   * Ended by the page's own doing — a ctrl-c it did not survive, a ctrl-d —
   * rather than by `exit`: the one that takes its place starts as it was.
   */
  lost = false;
  private readonly decoder = new TextDecoder();

  private constructor(
    private readonly rt: Runtime,
    private readonly proc: Awaited<ReturnType<Runtime["spawnShell"]>>,
    private readonly onOutput: (text: string) => void,
    private readonly room?: () => Promise<void>,
  ) {}

  static async open(
    rt: Runtime,
    size: { columns: number; rows: number },
    onOutput: (text: string) => void,
    /** Settles once whoever is given the output can take more of it. */
    room?: () => Promise<void>,
  ): Promise<Shell> {
    const proc = await rt.spawnShell(size.columns, size.rows);
    const shell = new Shell(rt, proc, onOutput, room);
    void shell.drain();
    void shell.discard();
    void shell.watchForExit();
    // What *the shell* reads is not echoed, while what a *running program*
    // reads is: bash saves and restores the terminal around a foreground job.
    // Which is exactly the division wanted: the command this page writes stays
    // off the screen, and anything typed into `cat` appears because the
    // terminal put it there.
    shell.silent = true;
    await installCommands(rt, (command) => shell.run(command));

    // One `run` for all of it rather than one each: each is a round trip
    // through the pty, and fourteen of them is a visible pause before the
    // first prompt.
    const setup = [
      "shopt -s expand_aliases",
      // Exported, as it was not: a program looking for another by name —
      // `which`, Python's shutil.which — found nothing outside /bin. First on
      // it the pad's own commands (commands.ts), and last those pip installs
      // with a package: black, pytest, http.
      `export PATH="${BIN}:$PATH:${DEPS}/bin"`,
      "export USER=root LOGNAME=root SHELL=/bin/bash TERM=xterm-256color LANG=C.UTF-8 PAGER=cat MORE=-EX GIT_PAGER=less GIT_SSH_COMMAND=git-remote-https EDITOR=nano",
      // Where `pip install` puts things, and where python looks for them.
      //
      // Neither is a convenience. python's own site-packages is under a
      // read-only /nix/store path: a plain `pip install` reports success and
      // the package is then not importable, because the write landed in a
      // layer that does not outlive the process. PIP_TARGET sends it to the
      // folder instead, which is somewhere real. Not saved with the pad since
      // 18 October — numpy alone is over a thousand files — so what reaches
      // whoever opens the link is requirements.txt, which a typed install adds
      // to (App.recordInstalled) and Run installs from.
      `export PIP_TARGET=${DEPS}`,
      `export PYTHONPATH=${DEPS}:${SITE}`,
      // For sitecustomize.py alone, which takes it back: commands.ts, FIRST_PY.
      "export PYTHONDONTWRITEBYTECODE=pad",
      // No warning about running as root, or check for a newer pip: the
      // first is true of every install here and says nothing, the second is a
      // network request and a notice on every one.
      //
      // And no cache: with no home directory pip kept it in the folder, as
      // `~/.cache/pip` — see the `~` rule in sync.ts.
      //
      // And upgrade, which with PIP_TARGET means only this: a package's
      // folder that is already in .deps is replaced. Without it pip keeps
      // the old one ("Target directory … already exists. Specify --upgrade")
      // and still says it installed — so an install stopped halfway, by
      // ctrl-c or a closed tab, left half a package that no later install
      // repaired: `aws`, 8,000 files, then failed with "No module named
      // 'awscli.utils'" until .deps was deleted by hand (16 December).
      // And that it may change what is installed: this python is Nix's, which
      // says that it is managed from outside, and `pip uninstall` refused.
      "export PIP_BREAK_SYSTEM_PACKAGES=1 PIP_ROOT_USER_ACTION=ignore PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1 PIP_UPGRADE=1",
      // numpy, pandas, matplotlib and the rest that are not pure python:
      // Wasmer builds them for this runtime and keeps them in an index of its
      // own, beside PyPI, which pip asks too. The egress endpoint lets it
      // through (deploy/wisp-server.mjs). See docs/dev/pad.md, "numpy".
      //
      // Those wheels are tagged wasix_wasm32 and this python calls itself
      // wasi_0_0_0_wasm32, so pip is told the platform, and pip then takes
      // wheels only. Without it, `pip install numpy` passed over the wheel and
      // spent two minutes failing to compile the source (16 October). The
      // cost: a package published only as source does not install, which is
      // rare, and most of those would not build here anyway.
      `export PIP_EXTRA_INDEX_URL=${WHEELS} PIP_PLATFORM=wasix_wasm32 PIP_ONLY_BINARY=:all:`,
      // matplotlib draws without a window, and keeps its font cache beside the
      // packages rather than building it again for every program.
      `export MPLBACKEND=Agg MPLCONFIGDIR=${DEPS}/.matplotlib`,
      // A home, which the sandbox has none of: `~` was `/`, and Python's
      // expanduser('~') gave back '~'. Where, and why there: commands.ts.
      `export HOME=${HOME}`,
      // Python 3.13's new prompt needs a terminfo database this runtime does
      // not find, so `python` on its own opened with "warning: can't use
      // pyrepl: setupterm: could not find terminfo database" and then used
      // the basic prompt anyway. Asked for directly, the basic prompt comes
      // without the warning.
      "export PYTHON_BASIC_REPL=1",
      // The history is the console's (console.ts), and what bash has of it is
      // what `run` tells it: left on, `history` listed the line this page
      // wraps each command in, marker and all.
      "set +o history; history -c",
      `source ${LIB}/functions.sh; export BASH_ENV=${LIB}/functions.sh`,
      // Sets `$?` to what the person's last command left there: the marker's
      // own printf had made it 0 by the next line, always.
      "__pad_status() { return $1; }",
      shell.afterEach(),
    ];
    await shell.run(setup.join("; "));

    shell.ready = true;
    shell.silent = false;
    return shell;
  }

  /**
   * What runs after each command typed or Run, before its marker.
   *
   * It says what the shell then is — variables, functions, aliases, the
   * directory — which the page keeps (`state`), so that a ctrl-c the shell
   * does not survive (`interrupt`), or a ctrl-d, does not cost it all: AWS
   * keys exported by hand among them. Said rather than written to a file, as
   * the next shell has a /tmp of its own, and in the folder those keys would
   * be one `zip -r` from being shared. 2 ms, all of it bash's own builtins.
   *
   * And of the jobs that have ended or stopped since it last did, as bash does
   * before its own prompt, which is not shown here.
   */
  private afterEach(): string {
    return `__pad_after() {
      __pad_s=$1
      unset __pad_c
      [[ $PS1 ]] || PS1='$ '
      local __l
      jobs -n > ${KEPT}/jobs
      while IFS= read -r __l; do [[ $__l == *' Running '* ]] || printf '%s\\n' "$__l"; done < ${KEPT}/jobs
      printf '\\001${this.token}='
      shopt -p; declare -p; declare -f; declare -Fx; alias; printf 'cd %q\\n' "$PWD"
      printf '\\001'
    }`.replace(/\n\s*/g, "\n");
  }

  /** Take up where `from` left off, as it was after its last command. Whether there was anything to take. */
  async takeOver(from: Shell): Promise<boolean> {
    if (!from.state) return false;
    // Its own `__pad_after` comes with the rest, with its marker: this
    // shell's, again, after.
    //
    // Bash's own are left out: setting a read-only one, BASHOPTS or UID, ends
    // the whole of it there and then.
    const state = from.state.replace(/^declare -\S+ (BASH\w*|DIRSTACK|EPOCH\w+|EUID|FUNCNAME|GROUPS|HIST\w+|PIPESTATUS|PPID|RANDOM|SECONDS|SHELLOPTS|SRANDOM|UID|__pad_\w+)(=.*)?\n/gm, "");
    await this.query(`{ ${state}\n} 2>/dev/null; BASH_ENV=${LIB}/functions.sh; ${this.afterEach()}`);
    this.state = from.state;
    return true;
  }

  /**
   * Bash's own stderr, read and dropped. Its line editor draws there every line
   * it is sent and a prompt after each, which is nothing to show — only
   * that it drew (`caughtUp`); a command's errors come with its output (`run`).
   * Unread until 22 December, it filled its pipe, and then bash stopped for
   * good, ctrl-c and all: after 43 commands of 300 letters, or a few hundred
   * short ones.
   */
  private async discard(): Promise<void> {
    try {
      for await (const drawn of this.proc.stderr ?? []) {
        if (!drawn.length) continue;
        this.drewAt = performance.now();
        this.prompting = drawn[drawn.length - 1] !== 10;
        this.drawn = (this.drawn + this.drawing.decode(drawn, { stream: true })).slice(-600);
        this.noticeAbandoned();
      }
    } catch {
      // Gone with the shell.
    }
  }

  /**
   * Bash gives a whole line up, the sentinel with it, for more than a ctrl-c:
   * a program in a loop that ended by SIGINT, `${name:?}`, a name that is not
   * set under `set -u`. The terminal then waited for good. Its editor drew the
   * line, which ends in the number of the command, so what it draws after that
   * is the next prompt; and with no sentinel by then, it is asked for.
   *
   * A question of the page's own as well as a command: before most lines bash is
   * asked whether they are whole, in a program of its own, and with no room for
   * one (`fork: Resource temporarily unavailable`) that was what was given up.
   */
  private noticeAbandoned(): void {
    const { waiting, runs } = this;
    if (!waiting || !this.ready || !this.prompting || this.interrupted) return;
    const plain = this.drawn.replace(/\x1b\[[0-9;?]*[A-Za-z]|[ \r]/g, "");
    if (!plain.includes(`'#${runs}'\n`)) return;
    setTimeout(() => {
      if (this.waiting !== waiting || this.runs !== runs || !this.alive || !this.prompting || this.interrupted || this.abandoned) return;
      this.abandoned = true;
      this.ask("$?");
    }, 100);
  }

  /** Bash, back at its prompt, is asked what the line it gave up would have said. */
  private ask(status: string): void {
    const first = ASKED + this.runs * 256;
    const line = this.ready && this.typed
      ? `__pad_after ${status} 2>/dev/null || :; printf '\\001${this.token}:%s\\001' $((${first} + __pad_s))`
      : `printf '\\001${this.token}:${first + 130}\\001'`;
    this.proc.stdin!.write(`${line}\n`).catch(() => {});
  }

  /** Everything the shell says, with the sentinel taken out of it. */
  private async drain(): Promise<void> {
    for await (const chunk of this.proc.stdout!) {
      this.absorb(this.decoder.decode(chunk, { stream: true }));
      await this.room?.();
    }
  }

  /**
   * Notice when bash exits.
   *
   * `wait()` and not the end of the output stream: interrupting a command
   * takes the shell down with it here, and the stream stays open afterwards,
   * so a shell that could serve nothing more still looked healthy and every
   * command sent to it hung forever.
   */
  private async watchForExit(): Promise<void> {
    // `exit 3`, or a program put in its place with `exec`: its own status.
    let code: number | undefined;
    try {
      code = (await this.proc.wait({ check: false }) as { exitCode?: number } | undefined)?.exitCode;
    } catch {
      // Exiting badly is still exiting.
    }
    this.alive = false;
    // What it left running goes with it: the shell after it knows no such jobs.
    this.proc.terminate().catch(() => {});
    const waiting = this.waiting;
    this.waiting = null;
    if (this.interrupted) this.lost = true;
    waiting?.({ exitCode: this.interrupted ? 130 : (code ?? 130), interrupted: this.interrupted, forced: this.forced });
  }

  private absorb(text: string): void {
    this.buffer += text;
    this.dropEcho();
    if (this.buffer.includes(this.asksForEnter)) {
      this.buffer = this.buffer.replace(this.asksForEnter, "");
      void this.proc.stdin!.write("\n").catch(() => {});
    }
    if (this.buffer.includes(this.begins)) {
      this.buffer = this.buffer.replace(this.begins, "");
      // One that is over in no time reads nothing, and it is then bash's turn again.
      const run = this.runs;
      setTimeout(() => {
        if (!this.beginning || this.runs !== run || !this.waiting) return;
        this.beginning = false;
        void this.passOn();
      }, 50);
    }
    const told = this.telling.exec(this.buffer);
    if (told) {
      this.state = told[1]!.replace(/\r\n/g, "\n");
      this.buffer = this.buffer.slice(0, told.index) + this.buffer.slice(told.index + told[0].length);
    }
    for (;;) {
      const found = this.done.exec(this.buffer);
      if (!found) break;
      // The answer to `interrupt`'s question, which can come after the command
      // has ended by itself, and then says nothing — about this one or the next.
      const answer = Number(found[1]) - ASKED;
      const asking = answer >= 0;
      if (asking && (!(this.interrupted || this.abandoned) || answer >> 8 !== this.runs)) {
        this.buffer = this.buffer.slice(found.index + found[0].length);
        continue;
      }
      const exitCode = asking ? answer & 255 : Number(found[1]);
      const kept = this.asked;
      this.asked = null;
      // Without the question, which the terminal echoed if a program was up.
      if (kept && !asking) this.emit(kept.replace(/(\r?\n)?(__pad_after 130 [^\r\n]*|printf '[^\r\n]*:\d+\\001')\r?\n/, ""));
      // Everything before the marker is real output; the marker itself is
      // bookkeeping and never reaches the terminal.
      // So is what it said of itself, if a control character in a variable
      // kept that from being read above.
      const [before = ""] = this.buffer.slice(0, found.index).split(`${MARK}${this.token}=`);
      if (before && !asking) this.emit(before);
      this.buffer = this.buffer.slice(found.index + found[0].length);
      // The command is over, so anything still expected as an echo is not
      // coming — holding the tail past this point would swallow real output.
      this.echoed = "";
      const done = this.waiting;
      this.waiting = null;
      this.beginning = false;
      this.endedAt = performance.now();
      // A program may take ctrl-c for something else and end as it likes later.
      const interrupted = (this.interrupted && this.stopping) || ((this.interrupted || this.abandoned) && exitCode === 130);
      this.abandoned = false;
      if (this.typed) this.status = exitCode;
      if (this.interrupted) {
        this.interrupted = this.stopping = false;
        // Before anything else is written: see `interrupt()`.
        void this.proc.stdin!.write("\n").catch(() => {});
      }
      // Whatever was held is shown before the command is over, so what a
      // query captures is all of it.
      if (this.releasing) clearTimeout(this.releasing);
      this.releasing = null;
      this.show(this.notices.flush());
      this.notices.end();
      done?.({ exitCode, interrupted });
    }
    // Only a partial marker is held back, which would otherwise render as a
    // control character for an instant.
    //
    // Not the echo. Holding the tail until an expected echo arrived seemed
    // tidier and was much worse: the echo often never comes — bash silences
    // its own input — so everything after it was held forever and a running
    // `cat` printed nothing at all. A split echo showing for one frame is a
    // far smaller price than swallowing output.
    // Only what could still become this shell's sentinel: a `\x01` a program
    // printed is its output, shown now rather than held to the command's end.
    const marker = this.buffer.lastIndexOf(MARK);
    const tail = marker === -1 ? "" : this.buffer.slice(marker);
    const partial = tail !== "" && (this.opening.startsWith(tail) || new RegExp(`^${this.opening}\\d*$`).test(tail) || tail.startsWith(`${MARK}${this.token}=`) || this.asksForEnter.startsWith(tail) || this.begins.startsWith(tail));
    const flushable = partial ? this.buffer.slice(0, marker) : this.buffer;
    if (flushable) {
      this.emit(flushable);
      this.buffer = this.buffer.slice(flushable.length);
    }
  }

  private emit(text: string): void {
    if (this.asked !== null) {
      this.asked += text;
      return;
    }
    this.show(this.notices.push(text));
    if (this.releasing) clearTimeout(this.releasing);
    this.releasing = this.notices.holding
      ? setTimeout(() => {
          this.releasing = null;
          this.show(this.notices.flush());
        }, HOLD_MS)
      : null;
  }

  private show(text: string): void {
    if (!text || this.closed) return;
    if (this.captured !== null) this.captured += text;
    else if (!this.silent) this.onOutput(text);
  }

  /**
   * Run a command for the page's own use and hand back what it printed,
   * without any of it reaching the screen. Nothing if a command is running.
   */
  async query(command: string): Promise<string> {
    if (!this.alive || this.busy) return "";
    this.captured = "";
    try {
      await this.run(command, false);
      return this.captured ?? "";
    } finally {
      this.captured = null;
    }
  }

  /**
   * What `word` could complete to, asked of bash itself so it follows the
   * shell's own directory, aliases and builtins.
   *
   * Not `compgen -c`: it answers nothing here. The package commands are
   * files in /usr/bin and /bin like anywhere else, but this filesystem gives
   * them no execute bit, and that is what `-c` looks for. So commands are
   * the directories' files by name, plus aliases, builtins and keywords. Directories come back with a trailing `/`, as bash shows them.
   */
  async complete(word: string, asCommand: boolean): Promise<string[]> {
    const w = `'${word.replaceAll("'", `'\\''`)}'`;
    const script = asCommand
      ? `compgen -abk -- ${w}; for d in ${BIN} /usr/bin /bin ${DEPS}/bin; do compgen -f -- "$d/"${w}; done`
      : `compgen -f -- ${w} | while IFS= read -r f; do if [ -d "\${f/#\\~\\//$HOME/}" ]; then printf '%s/\\n' "$f"; else printf '%s\\n' "$f"; fi; done`;
    const found = (await this.query(script))
      .split(/\r?\n/)
      .map((s) => (asCommand ? s.replace(/^\/(\S+\/)?bin\//, "") : s))
      .filter(Boolean);
    return [...new Set(found)].sort();
  }

  /**
   * Whether bash needs more before it can run `text`: a quote or a here-document
   * still open, a `for` with no `done`, a line ending in `|` or a backslash.
   * And what would end it, when it is a quote or a here-document, so that a
   * long one need not be asked about again at every line of it.
   *
   * Asked of bash itself (`-n` reads and does not run), as nothing else knows
   * its grammar — and only when there is something in the text that could be
   * left open, since asking takes 10 ms.
   */
  async unfinished(text: string): Promise<{ until?: string; heredoc?: boolean } | null> {
    if (/(^|[^\\])(\\\\)*\\$/.test(text)) return {};
    if (!/['"`{(|&]|<<|\[\[|\b(if|for|while|until|case|select|then|do|else|function)\b/.test(text)) return null;
    // In a file: an argument with a line break in it arrives as two.
    const said = await this.query(`printf '%s\\n' ${word(text)} > ${KEPT}/asked; BASH_ENV= /bin/bash -n ${KEPT}/asked`);
    const heredoc = /here-document .*\(wanted `(.*)'\)/.exec(said);
    if (heredoc) return { until: heredoc[1]!, heredoc: true };
    const quote = /unexpected EOF while looking for matching `(.)'/.exec(said);
    if (quote) return { until: quote[1]! };
    return /unexpected end of file/.test(said) ? {} : null;
  }

  /** `line` with its `!!`, `!$` and `!name` filled in from history, as bash would at a prompt; as it is when none is. */
  async recalled(line: string): Promise<string> {
    if (!/(^|[^\\])![^\s=(]/.test(line)) return line;
    const said = (await this.query(`history -p ${word(line)}`)).replace(/\r?\n$/, "").replace(/\r\n/g, "\n");
    return !said || /history expansion failed|event not found/.test(said) ? line : said;
  }

  /**
   * Consume an echo of what we sent, if one comes back.
   *
   * All three cases have to be distinguished, and a character-at-a-time
   * comparison cannot do it: `grep …` and its output `gamma …` share a first
   * letter, so matching greedily ate the real output's `g`.
   *
   *   buffer is a prefix of what we sent   -> still arriving, wait
   *   buffer starts with what we sent      -> a real echo, drop it
   *   neither                              -> no echo; leave the output alone
   *
   * The wait always ends, because the sentinel follows every command.
   */
  private dropEcho(): void {
    if (!this.echoed || !this.buffer) return;
    // Anywhere, not only at the front. The previous command can leave a
    // trailing newline in the buffer, and requiring position zero meant the
    // echo was missed and every command appeared twice from then on.
    const at = this.buffer.indexOf(this.echoed);
    if (at !== -1) {
      // The line ending the terminal chose goes with it, whatever it was.
      let end = at + this.echoed.length;
      while (this.buffer[end] === "\r" || this.buffer[end] === "\n") end += 1;
      this.buffer = this.buffer.slice(0, at) + this.buffer.slice(end);
      this.echoed = "";
    }
    // Not found yet: it may still be arriving a chunk at a time. `absorb`
    // holds back the tail until this resolves, and the sentinel clears it
    // either way, so nothing is held for longer than one command.
  }

  /**
   * Run one command and resolve when it finishes — and so has whatever was
   * typed while it ran.
   *
   * A line typed under a program that does not read it is bash's next, as in
   * any terminal, and bash ran it with nobody waiting: the prompt was back
   * over it, Stop did not stop it, and what it made was not saved until some
   * later command was (review of 22 December). So a command is not over until
   * bash has nothing left to read (`caughtUp`). Its status stays its own.
   * What was typed with no Enter goes back to the line editor (`leftOver`).
   *
   * Rejects if another is already running: two commands interleaved in one
   * shell would return their sentinels in an order nothing can attribute.
   */
  async run(command: string, typed = this.ready): Promise<Finished> {
    const finished = await this.send(command, typed);
    if (!typed || !this.alive || this.lost) return finished;
    if (!(this.ahead || this.loose)) {
      const left = this.kept;
      this.kept = "";
      return left ? { ...finished, left } : finished;
    }
    this.catchingUp = true;
    try {
      await this.caughtUp();
      if (this.readPending && this.alive) {
        // On its own, or that read takes `leftOver`'s line along with it, and
        // the prompt never comes. Bash draws if it was the one to get it.
        const [before, since] = [this.drewAt, performance.now()];
        await this.proc.stdin!.write("\n").catch(() => {});
        while (this.drewAt === before && performance.now() - since < 300) await new Promise((r) => setTimeout(r, 20));
        await this.caughtUp();
      }
    } finally {
      this.catchingUp = this.ahead = this.readPending = false;
    }
    const left = await this.leftOver();
    return left ? { ...finished, left } : finished;
  }

  /**
   * What was typed and is on no line yet, taken from the terminal.
   *
   * A terminal that a program is running in keeps what is typed until Enter,
   * and here it still had it when bash was back at its prompt. The next
   * command written then went after it — `ls__pad_c='echo hi'; …`, which ran
   * nothing and said nothing — or, a moment later, past it, and the text came
   * out in front of whatever was typed next: `lscat: command not found`
   * (23 December). So bash reads it, which it can do only with an Enter of
   * the page's own at its end, sent once bash is there to read.
   * In front, ctrl-e and ctrl-u, for what a program that takes its keys raw
   * left on bash's own line, wherever in it the cursor stands.
   *
   * Asked too when there was only a whole line typed, for what the shell is
   * after it: a `cd` typed ahead, or a variable.
   */
  private async leftOver(): Promise<string> {
    if (!this.alive || this.lost) return "";
    this.loose = false;
    this.captured = "";
    this.returning = true;
    try {
      // Refused by a shell that has gone, a line typed ahead being `exit`.
      await this.send(null, false).catch(() => {});
      return this.captured.replace(/^\r?\n/, "") + this.kept;
    } finally {
      this.captured = null;
      this.returning = false;
      this.kept = "";
    }
  }

  /**
   * Until bash is at a prompt, and stays there. Told by what its line editor
   * draws (`discard`): a prompt, which ends in anything but a line break,
   * then each line it reads, which ends in one. Not by the marker sent once
   * more: a `cat` typed ahead read that, printed it, and waited for more.
   */
  private async caughtUp(): Promise<void> {
    while (this.alive && !this.lost && !(this.prompting && performance.now() - this.drewAt > 150)) {
      // It had another line to run, whose program may want what was kept.
      if (!this.prompting && this.drewAt > this.endedAt && performance.now() - this.drewAt > 50) await this.passOn();
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** One line to bash, with the marker after it — or, for null, one that reads what `leftOver` says. */
  private send(command: string | null, typed: boolean): Promise<Finished> {
    if (!this.alive) return Promise.reject(new Error("the shell has exited"));
    if (this.busy) return Promise.reject(new Error("a command is already running"));
    return new Promise<Finished>((resolve, reject) => {
      this.waiting = resolve;
      this.typed = typed;
      this.beginning = typed && this.ready;
      this.runs += 1;
      // One line, joined with `;` rather than a newline.
      //
      // Sent as a second line, the sentinel is sitting in the terminal's input
      // buffer when the command starts — so anything that reads stdin eats it.
      // `cat` with no arguments consumed it, printed it as data, and then
      // waited forever for more, with nothing left to mark the command
      // finished. On one line bash parses both before running either, and the
      // command's stdin is the terminal, where it belongs.
      //
      // The command goes through `eval`, as one single-quoted word, so nothing
      // in it can reach the sentinel. Written straight onto the line, a `#`
      // commented the `printf` out, and an unclosed quote or `if` swallowed it
      // into the command — either way the marker never came and the terminal
      // hung until ctrl-c. Now the outer line always parses: a comment is an
      // empty command, a syntax error is `eval` failing with status 2, and the
      // sentinel follows both. `eval` runs in this shell, so `cd`, variables,
      // aliases and a trailing `&` behave exactly as typed.
      //
      // `2>&1` because this terminal is two pipes, not one: the SDK keeps
      // stderr apart even with a pty attached, and only stdout is read. Every
      // error went nowhere — a traceback was a bare "exit 1", `ls` of a
      // missing folder said nothing — until 27 September. Joined here, errors
      // arrive in the same stream as the output and the sentinel, so they
      // land in order and before the prompt. Reading stderr as a second
      // stream could not promise that. A redirect typed in the command still
      // wins, as it would in a terminal: `2>/dev/null` silences, `>file`
      // leaves errors on screen.
      //
      // A person's command (`typed`) goes by way of a variable, so that it is
      // written once and bash's history has it as well. `||` and `&&` because
      // `__pad_status 1` on its own would end a shell under `set -e`.
      let text = command?.trimEnd() ?? "";
      // `exit` says there are stopped jobs, and a second one straight after is
      // meant. Bash cannot tell that it is: what runs after each command here
      // came in between.
      const leaves = /^\s*(exit|logout)\b/.test(text);
      if (typed && leaves && this.left && this.status === 1) text = `disown -a; ${text}`;
      if (typed) this.left = leaves;
      let set = `__pad_c=${word(text)}`;
      // A terminal's line is 4,096 bytes and no more: past that it hung. So a
      // long command — a pasted script — goes by way of a file.
      let filed: Promise<unknown> = Promise.resolve();
      if (this.ready && text.length > 1000) {
        const file = `.ajar/command-${this.token}`;
        filed = this.rt.write(file, text);
        set = `IFS= read -rd '' __pad_c < /workspace/${file}; /usr/bin/rm -f /workspace/${file}`;
      }
      // The number for `noticeAbandoned`; `printf` has no use for it.
      const after = `__pad_after $? 2>/dev/null || :; printf '\\001${this.token}:%s\\001%.0s' "$__pad_s" '#${this.runs}'`;
      const line = command === null
        ? `\x05\x15printf '\\001${this.token}?\\001'; IFS= read -r __pad_l; printf %s "$__pad_l"; ${after}`
        : typed && this.ready
        ? `printf '\\001${this.token}!\\001'; ${set}; history -s "$__pad_c"; __pad_status ${this.status} ${this.status ? "||" : "&&"} eval "$__pad_c" 2>&1; ${after}`
        : `${set}; eval "$__pad_c" 2>&1; printf '\\001${this.token}:%s\\001%.0s' "$?" '#${this.runs}'`;
      // Without the newline. The terminal echoes CRLF where this writes LF, so
      // including it meant the two strings never matched and every command
      // after the first foreground job appeared twice.
      this.echoed = line;
      const failed = (e: unknown) => {
        this.waiting = null;
        this.beginning = false;
        reject(e);
      };
      this.sent = filed.then(() => void this.proc.stdin!.write(`${line}\n`).catch(failed), failed);
    });
  }

  /**
   * Ctrl-c, through the pty: the signal goes to the job in front, as in any
   * terminal, and what comes of it is the program's to say. Python's prompt
   * goes on to another; most programs end.
   *
   * When it lands on bash itself — a builtin such as `read`, a loop — or ends
   * the job of a line, bash abandons the whole line, sentinel included, and
   * nothing would ever say the command ended. Bash is back at its prompt then,
   * which `discard` sees it draw, and is asked for the sentinel again.
   *
   * With `insist`, the Stop button: a program that is still there after a
   * second and a half is sent ctrl-\\, which few have an answer to, and a
   * second later the shell is ended, and it with it (`forced`). `nano`, which
   * has the terminal raw, takes both for keys.
   */
  interrupt(insist = false): void {
    const waiting = this.waiting;
    if (!this.alive || (!waiting && !this.catchingUp)) return;
    const at = performance.now();
    const over = (): boolean => !this.alive || this.waiting !== waiting || (!waiting && !(this.catchingUp && this.drewAt < at));
    this.kept = "";
    if (waiting) {
      this.interrupted = true;
      this.stopping ||= insist;
    } else {
      this.readPending = true;
    }
    void this.sent.then(() => this.proc.stdin!.write("\x03")).catch(() => {});
    if (insist) {
      setTimeout(() => {
        if (!over()) this.proc.stdin!.write("\x1c").catch(() => {});
      }, 1500);
      setTimeout(() => {
        if (over()) return;
        this.forced = true;
        this.close().catch(() => {});
      }, 2500);
    }
    if (!waiting || this.watching) return;
    // One question for however many ctrl-c: `watching`.
    this.watching = true;
    const watch = setInterval(() => {
      const now = performance.now();
      const back = this.prompting && this.drewAt > at && now - this.drewAt > 60;
      if (this.waiting === waiting && this.alive && !back) return;
      clearInterval(watch);
      this.watching = false;
      if (this.waiting !== waiting || !this.alive) return;
      this.asked = "";
      this.ask("130");
    }, 30);
  }

  /**
   * Raw bytes straight to the shell, bypassing the sentinel.
   *
   * For the one thing a line editor cannot express: an interrupt has to reach
   * a *running* process, so it cannot wait for a prompt that will not come.
   */
  async type(data: string): Promise<void> {
    this.kept += data;
    if (!this.beginning && !this.catchingUp && !this.returning) await this.passOn();
  }

  /** What was `kept`, to whoever has the terminal. */
  private async passOn(): Promise<void> {
    const data = this.kept;
    if (!data) return;
    this.kept = "";
    if (data.includes("\n")) this.ahead = true;
    // Ctrl-z and ctrl-\\ leave nothing on the line, as ctrl-c does.
    this.loose = !/[\n\x03\x1a\x1c]$/.test(data);
    await this.sent;
    await this.proc.stdin!.write(data);
  }

  /** Close the guest's stdin, which is EOF to whatever is reading it. */
  async closeStdin(): Promise<void> {
    await this.passOn().catch(() => {});
    this.lost = true;
    await this.sent;
    await this.proc.stdin!.close();
  }

  get busy(): boolean {
    return this.waiting !== null || this.catchingUp;
  }

  resize(columns: number, rows: number): void {
    this.proc.resizeTerminal(columns, rows);
  }

  /**
   * End the shell and everything it started, as closing a terminal does, and
   * stop listening to it. By the time this is called the page has moved on, so
   * nothing a program says as it ends is shown.
   */
  close(): Promise<void> {
    this.closed = true;
    // Gone as far as anyone asking is concerned, from now: a shell replaced
    // for a language just fetched is handed on before bash has finished dying.
    this.alive = false;
    return this.proc.terminate();
  }
}
