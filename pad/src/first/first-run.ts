/**
 * The page's side of a first Run (docs/dev/first-result.md): a program run by the
 * small host while the engine and its packages are still to come.
 *
 * The program has a copy of the pad's files, so all of it but what it printed can
 * be thrown away. That is what makes it safe to begin here with any program:
 * where it wants what is not to be had here, it is run again by the engine.
 */
import { Line, type Told } from "./line";

export interface FirstEnded {
  /** `ended`, with the files as it left them; or it is the engine's, from the start. */
  how: "ended" | "engine";
  code: number;
  /** Ended by a ctrl-c or by Stop, and not in spite of one. */
  interrupted: boolean;
  changed: [string, Uint8Array][];
  gone: string[];
  /** Typed, and read by nothing. */
  left: string;
  /** Whether it had printed or asked for anything, when it is to be run again. */
  seen: boolean;
  why: string;
}

export interface FirstOptions {
  from: string;
  files: [string, Uint8Array][];
  program: string;
  name: string;
  /** What it will want of Python's own, fetched as it starts (`wanted`). */
  ahead: { files: string[]; rest: boolean };
  cols: number;
  rows: number;
  /** Draws it, and says when it has. */
  write: (bytes: Uint8Array, drawn: () => void) => void;
}

/**
 * One function with a variable that holds an exception. Python is built with these,
 * and a browser that knows `WebAssembly.Tag` need not have them: Chrome has the one
 * since 95 and the other since 137.
 */
const EXCEPTIONS = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 1, 1, 0x69, 0x0b]);

/** Whether this browser has what it takes: memory shared with a worker, and WebAssembly's exceptions. */
export const canRunFirst = (): boolean =>
  globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== "undefined" && "Tag" in WebAssembly && WebAssembly.validate(EXCEPTIONS);

/** Modules whose whole use is what the small host has not got: not begun here, since it would only be begun again. */
const ENGINES = new Set(["subprocess", "multiprocessing", "threading", "concurrent", "asyncio", "socket", "socketserver", "ssl", "http", "urllib", "ftplib", "smtplib", "imaplib", "poplib", "xmlrpc", "select", "selectors", "signal", "pty", "ctypes", "tkinter", "turtle", "curses", "readline", "venv", "ensurepip", "pip"]);

/** What the build found that importing a module opens: whether the rest of Python, and then which files. */
export interface Ahead {
  files: string[];
  modules: Record<string, number[]>;
}

/** The modules a file names in its imports, in full; for `from a import b` both `a` and `a.b`, which may be one. */
export function importsOf(text: string): Set<string> {
  const names = new Set<string>();
  for (const [, from, what, list] of text.matchAll(/(?:^|[;:])[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import\b[ \t]*\(?([^#\n;)]*)|import[ \t]+([^#\n;]+))/gm)) {
    const words = (s: string) => s.split(",").map((w) => w.trim().split(/\s/)[0]!).filter((w) => /^[\w.]+$/.test(w));
    if (from) {
      names.add(from);
      for (const name of words(what!)) names.add(`${from}.${name}`);
    } else for (const name of words(list!)) names.add(name);
  }
  return names;
}

/**
 * What a program will want of Python's own, or null where it does not look to be one
 * for here: all it imports, and all that those of the pad's files it imports do, is to
 * be Python's or the pad's. `read` gives a pad file's text.
 */
export function wanted(program: string, read: (path: string) => string | undefined, ahead: Ahead): { files: string[]; rest: boolean } | null {
  const files = new Set<number>(), seen = new Set<string>(), home = program.slice(0, program.lastIndexOf("/") + 1);
  let rest = false;
  /** One of the pad's modules, by its name under `dir`, with the packages it is in. */
  const own = (dir: string, name: string): boolean => {
    let at = dir, found = false;
    for (const part of name.split(".")) {
      const here = [`${at}${part}.py`, `${at}${part}/__init__.py`].filter((path) => read(path) !== undefined);
      // A folder is a package without a file to say so; what is in it is asked for next.
      for (const path of here) if (!follow(path)) return false;
      found ||= here.length > 0;
      at += `${part}/`;
    }
    return found;
  };
  let ours = true;
  const follow = (path: string): boolean => {
    if (seen.has(path)) return true;
    seen.add(path);
    for (const name of importsOf(read(path) ?? "")) {
      const dots = /^\.*/.exec(name)![0].length, dir = path.slice(0, path.lastIndexOf("/") + 1);
      if (dots) {
        let from = dir;
        for (let i = 1; i < dots; i++) from = from.replace(/[^/]*\/$/, "");
        own(from, name.slice(dots));
        continue;
      }
      const first = name.split(".")[0]!;
      if (own(home, name) || own(home, first)) continue;
      if (ENGINES.has(first) || !Object.hasOwn(ahead.modules, first)) return (ours = false);
      // `a.b` may be a name in `a` and no module: then what `a` opens is all.
      for (let at = name; at; at = at.slice(0, Math.max(0, at.lastIndexOf(".")))) {
        if (!Object.hasOwn(ahead.modules, at)) continue;
        const [more, ...opens] = ahead.modules[at]!;
        rest ||= more === 1;
        for (const i of opens) files.add(i);
        break;
      }
    }
    return true;
  };
  follow(program);
  return ours ? { files: [...files].map((i) => ahead.files[i]!), rest } : null;
}

/** How long nothing may come before it is left to the engine, whose own files may do better. */
const SILENT_MS = 15_000;

export class FirstRun {
  readonly ended: Promise<FirstEnded>;
  /** Once Python is here, or never will be: the line is free for the engine's files. */
  readonly started: Promise<void>;
  /** All that was typed for it, should the engine have to be asked it again. */
  typed = "";
  private readonly line = new Line();
  private readonly worker: Worker;
  private settle!: (e: FirstEnded) => void;
  private begun!: () => void;
  private silence: ReturnType<typeof setTimeout> | undefined;
  private python: { memory: WebAssembly.Memory; interrupt: [number, number][] } | null = null;
  private stopping = false;
  private asked = false;

  constructor(options: FirstOptions) {
    this.ended = new Promise((resolve) => (this.settle = resolve));
    this.started = new Promise((resolve) => (this.begun = resolve));
    this.worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    this.line.resize(options.cols, options.rows);
    const { from, files, program, name, ahead, cols, rows } = options;
    this.worker.onmessage = ({ data }: MessageEvent<Told>) => {
      if (data.kind === "arrived") {
        this.listen();
      } else if (data.kind === "ready") {
        clearTimeout(this.silence);
        this.python = data;
        this.begun();
      } else if (data.kind === "wrote") {
        const { length } = data.bytes;
        options.write(data.bytes, () => this.line.drew(length));
      } else if (data.kind === "ended") {
        this.end({ how: "ended", code: data.code, interrupted: this.asked && data.code === 130, changed: data.changed, gone: data.gone, left: data.left });
      } else {
        this.end({ how: "engine", seen: data.seen, why: data.why });
      }
    };
    this.worker.onerror = (e) => this.end({ how: "engine", why: e.message });
    this.listen();
    this.worker.postMessage({ from, line: this.line.shared, files, program, name, ahead, tty: { cols, rows } });
  }

  private listen(): void {
    clearTimeout(this.silence);
    this.silence = setTimeout(() => this.end({ how: "engine", why: "Python did not come" }), SILENT_MS);
  }

  private end(e: Partial<FirstEnded> & { how: FirstEnded["how"] }): void {
    clearTimeout(this.silence);
    this.worker.terminate();
    this.begun();
    this.settle({ code: 0, interrupted: false, changed: [], gone: [], left: "", seen: false, why: "", ...e });
  }

  type(text: string): void {
    this.typed += text;
    this.line.type(new TextEncoder().encode(text));
  }

  resize(cols: number, rows: number): void {
    this.line.resize(cols, rows);
  }

  /**
   * A ctrl-c: seen by a program that waits, and by one that only computes. With
   * `insist`, as Stop does it, one that goes on all the same is ended, and what it
   * had written goes with it.
   */
  interrupt(insist = false): void {
    // Nothing has begun: there is nobody to ask.
    if (!this.python) return this.end({ how: "ended", code: 130, interrupted: true });
    this.asked = true;
    this.typed = "";
    this.line.stop();
    const words = new Int32Array(this.python.memory.buffer);
    for (const [at, bits] of this.python.interrupt) Atomics.or(words, at >> 2, bits);
    if (!insist || this.stopping) return;
    this.stopping = true;
    setTimeout(() => this.end({ how: "ended", code: 130, interrupted: true }), 1500);
  }
}
