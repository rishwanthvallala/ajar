/**
 * What the page and a first Run's worker tell each other.
 *
 * The worker is inside a call for as long as the program runs, and hears no
 * message then. So what is typed, a ctrl-c, the size of the terminal and how much
 * of the output has been drawn are in memory both have (`Line`); only what the
 * worker says goes by message.
 */
import type { Tty } from "./host";

export interface Asked {
  /** The folder the build's files are in, ending in `/`. */
  from: string;
  line: SharedArrayBuffer;
  files: [string, Uint8Array][];
  /** The program, from the pad's folder, and what it is called on its command line. */
  program: string;
  name: string;
  /** Files of Python's own that it will want, and whether it will want the rest of Python. */
  ahead: { files: string[]; rest: boolean };
  tty: { cols: number; rows: number };
}

export type Told =
  /** Python is there, and where a ctrl-c is put in its memory. */
  | { kind: "ready"; memory: WebAssembly.Memory; interrupt: [number, number][] }
  /** More of Python has come, for the page to know that it does. */
  | { kind: "arrived" }
  | { kind: "wrote"; bytes: Uint8Array }
  /**
   * Files changed, `name/` for a new empty folder, and those no longer there: by their
   * names in the pad's folder, or whole where they are in none of it. And what was typed
   * and read by nothing, which is the prompt's.
   */
  | { kind: "ended"; code: number; changed: [string, Uint8Array][]; gone: string[]; left: string }
  /** It is the engine's to run: whether anything has been seen of it, and whether that was foreseen or a fault. */
  | { kind: "beyond"; why: string; seen: boolean; known: boolean };

const WROTE = 0, READ = 1, STOPS = 2, CLOSED = 3, TICK = 4, SENT = 5, DRAWN = 6, COLS = 7, ROWS = 8, WORDS = 16;
const TYPED = 64 * 1024;
/** The most the page has been sent and has not drawn before the program waits, as a shell's does (terminals.ts). */
const UNDRAWN = 4 * 1024 * 1024;

export class Line {
  private readonly at: Int32Array;
  private readonly typed: Uint8Array;
  /** Typed and not yet given to the program, and whether an end of input is after it. */
  private kept: number[] = [];
  private ready: Uint8Array[] = [];
  private stops = 0;

  constructor(readonly shared = new SharedArrayBuffer(WORDS * 4 + TYPED)) {
    this.at = new Int32Array(shared, 0, WORDS);
    this.typed = new Uint8Array(shared, WORDS * 4);
  }

  // ------------------------------------------------------------ the page's

  private wake(): void {
    Atomics.add(this.at, TICK, 1);
    Atomics.notify(this.at, TICK);
  }

  /** What was typed. What there is no room for is dropped, as a terminal's would be. */
  type(bytes: Uint8Array): void {
    const from = Atomics.load(this.at, WROTE), room = TYPED - (from - Atomics.load(this.at, READ));
    const n = Math.min(room, bytes.length);
    for (let i = 0; i < n; i++) this.typed[(from + i) % TYPED] = bytes[i]!;
    Atomics.store(this.at, WROTE, from + n);
    this.wake();
  }

  close(): void {
    Atomics.store(this.at, CLOSED, 1);
    this.wake();
  }

  stop(): void {
    Atomics.add(this.at, STOPS, 1);
    this.wake();
  }

  drew(bytes: number): void {
    Atomics.add(this.at, DRAWN, bytes);
    this.wake();
  }

  resize(cols: number, rows: number): void {
    Atomics.store(this.at, COLS, cols);
    Atomics.store(this.at, ROWS, rows);
  }

  // ---------------------------------------------------------- the worker's

  size(): { cols: number; rows: number } {
    return { cols: Atomics.load(this.at, COLS), rows: Atomics.load(this.at, ROWS) };
  }

  /** Whether there has been a ctrl-c since this was last asked. */
  private stopped(): boolean {
    const now = Atomics.load(this.at, STOPS);
    const any = now !== this.stops;
    this.stops = now;
    return any;
  }

  /** Until something happens on the line, or so long. */
  private pause(tick: number, ms = Infinity): void {
    Atomics.wait(this.at, TICK, tick, ms);
  }

  /** So much more has been sent: waits while the page is far behind with it. */
  sent(bytes: number): void {
    const all = Atomics.add(this.at, SENT, bytes) + bytes;
    for (;;) {
      const tick = Atomics.load(this.at, TICK);
      if (((all - Atomics.load(this.at, DRAWN)) | 0) <= UNDRAWN || Atomics.load(this.at, STOPS) !== this.stops) return;
      this.pause(tick);
    }
  }

  wait(ms: number): boolean {
    const until = performance.now() + ms;
    for (;;) {
      const tick = Atomics.load(this.at, TICK);
      if (this.stopped()) return true;
      const left = until - performance.now();
      if (left <= 0) return false;
      this.pause(tick, left);
    }
  }

  /**
   * What a terminal does with keys on their way to a program: echoes them, and
   * keeps a line back until Enter, so that it can be corrected. A program that
   * asked for each key as it comes (`tty.setcbreak`) is given each.
   */
  private take(tty: Tty, echo: (bytes: Uint8Array) => void): void {
    const from = Atomics.load(this.at, READ), to = Atomics.load(this.at, WROTE);
    const out: number[] = [];
    for (let i = from; i < to; i++) {
      const c = this.typed[i % TYPED]!;
      if (!tty.lines) {
        this.kept.push(c);
        if (tty.echo) out.push(c);
      } else if (c === 0x7f || c === 8) {
        // One character, whatever it takes in UTF-8.
        let gone: number | undefined;
        do gone = this.kept.pop(); while (gone !== undefined && (gone & 0xc0) === 0x80);
        if (gone !== undefined && tty.echo) out.push(8, 32, 8);
      } else if (c === 4) {
        // The end of input on an empty line, and otherwise what there is of it.
        this.ready.push(Uint8Array.from(this.kept.splice(0)));
      } else {
        this.kept.push(c);
        if (tty.echo) out.push(...(c === 10 ? [13, 10] : [c]));
        if (c === 10) this.ready.push(Uint8Array.from(this.kept.splice(0)));
      }
    }
    Atomics.store(this.at, READ, to);
    if (!tty.lines && this.kept.length) this.ready.push(Uint8Array.from(this.kept.splice(0)));
    if (out.length) echo(Uint8Array.from(out));
  }

  /** What was typed and read by nothing. */
  left(): string {
    const from = Atomics.load(this.at, READ), to = Atomics.load(this.at, WROTE), bytes = this.ready.flatMap((b) => [...b]).concat(this.kept);
    for (let i = from; i < to; i++) bytes.push(this.typed[i % TYPED]!);
    return Atomics.load(this.at, STOPS) ? "" : new TextDecoder().decode(Uint8Array.from(bytes));
  }

  readable(tty: Tty, echo: (bytes: Uint8Array) => void): boolean {
    this.take(tty, echo);
    return this.ready.length > 0 || Atomics.load(this.at, CLOSED) === 1;
  }

  read(max: number, tty: Tty, echo: (bytes: Uint8Array) => void): Uint8Array | null {
    for (;;) {
      const tick = Atomics.load(this.at, TICK);
      if (this.stopped()) {
        this.kept = [];
        this.ready = [];
        return null;
      }
      this.take(tty, echo);
      const line = this.ready.shift();
      if (line) {
        if (line.length > max) this.ready.unshift(line.subarray(max));
        return line.subarray(0, max);
      }
      if (Atomics.load(this.at, CLOSED)) return Uint8Array.from(this.kept.splice(0, max));
      this.pause(tick);
    }
  }
}
