// The program's terminal: what Linux does between the keys and the program, and between the
// program and the screen. The keys come by a ring of bytes that the main thread writes.

/** `keys`, in i32: how many bytes were ever put in and taken out, the screen's size, and whether
 *  that is new. Then the bytes. */
export const PUT = 0, TAKEN = 1, ROWS = 2, COLS = 3, SIZED = 4, BYTES = 64, RING = 1 << 16;
export const newKeys = (rows, cols) => { const k = new Int32Array(new SharedArrayBuffer(BYTES + RING)); k[ROWS] = rows; k[COLS] = cols; return k; };
/** The main thread's end: what does not fit waits for the program. */
export function typing(keys, ring) {
  const u8 = new Uint8Array(keys.buffer, BYTES); let rest = [];
  const push = () => {
    while (rest.length) {
      const b = rest[0], at = Atomics.load(keys, PUT), n = Math.min(b.length, RING - (at - Atomics.load(keys, TAKEN)));
      if (!n) { setTimeout(push, 20); break; }
      for (let k = 0; k < n; k++) u8[(at + k) & (RING - 1)] = b[k];
      Atomics.store(keys, PUT, at + n); if (n < b.length) rest[0] = b.subarray(n); else rest.shift();
    }
    ring();
  };
  return {
    type(x) { const b = typeof x === "string" ? new TextEncoder().encode(x) : x; if (!b.length) return; rest.push(b); if (rest.length === 1) push(); },
    resize(rows, cols) { keys[ROWS] = rows; keys[COLS] = cols; Atomics.store(keys, SIZED, 1); ring(); },
  };
}

const ICRNL = 0x100, INLCR = 0x40, IGNCR = 0x80, ISTRIP = 0x20, IXON = 0x400, OPOST = 1, ONLCR = 4, OCRNL = 8;
const ISIG = 1, ICANON = 2, ECHO = 8, ECHOE = 0x10, ECHOK = 0x20, ECHONL = 0x40, NOFLSH = 0x80, ECHOCTL = 0x200, IEXTEN = 0x8000;
const INTR = 0, QUIT = 1, ERASE = 2, KILL = 3, EOF = 4, TIME = 5, MIN = 6, START = 8, STOP = 9, SUSP = 10, EOL = 11, REPRINT = 12, WERASE = 14, LNEXT = 15, EOL2 = 16;

/** `emit(bytes)` is the screen, `signal(group, number)` tells those of a group. */
export class Tty {
  constructor(keys, group, emit, signal) {
    Object.assign(this, { keys, group, emit, signal });
    this.i = ICRNL | IXON | 0x4000; this.o = OPOST | ONLCR; this.c = 0xbf; this.l = ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | 0x800 | IEXTEN;
    this.cc = new Uint8Array(19); this.cc.set([3, 0x1c, 0x7f, 0x15, 4, 0, 1, 0, 0x11, 0x13, 0x1a, 0, 0x12, 0xf, 0x17, 0x16, 0]);
    this.ready = []; this.line = []; this.literal = false;
  }
  /** What was typed since: whether there was anything. */
  listen() {
    const { keys } = this; let did = false;
    if (Atomics.exchange(keys, SIZED, 0)) { this.signal(this.group, 28); did = true; }
    const to = Atomics.load(keys, PUT), from = keys[TAKEN];
    if (to !== from) { const u8 = new Uint8Array(keys.buffer, BYTES), b = []; for (let k = from; k < to; k++) b.push(u8[k & (RING - 1)]); Atomics.store(keys, TAKEN, to); this.input(b); did = true; }
    return did;
  }
  input(bytes) {
    const { cc } = this, out = [], on = (k, c) => cc[k] !== 0 && cc[k] === c;
    const shown = (c) => c < 32 && c !== 9 && c !== 10 && this.l & ECHOCTL ? [94, c + 64] : c === 127 && this.l & ECHOCTL ? [94, 63] : [c];
    const echo = (c) => { if (this.l & ECHO || c === 10 && this.l & ECHONL && this.l & ICANON) out.push(...shown(c)); };
    /** Takes the last one off the line, and off the screen. */
    const rub = () => {
      let c; do c = this.line.pop(); while (c !== undefined && (c & 0xc0) === 0x80 && this.line.length); // all of a UTF-8 one
      if (c !== undefined && this.l & ECHO && this.l & ECHOE) for (const _ of shown(c)) out.push(8, 32, 8);
      return c;
    };
    const end = () => { this.ready.push(Uint8Array.from(this.line)); this.line = []; };
    for (let c of bytes) {
      if (this.i & ISTRIP) c &= 127;
      if (this.literal) { this.literal = false; this.line.push(c); echo(c); continue; }
      if (this.l & ISIG) {
        const sig = on(INTR, c) ? 2 : on(QUIT, c) ? 3 : on(SUSP, c) ? 20 : 0;
        if (sig) { if (!(this.l & NOFLSH)) { this.line = []; this.ready = []; } echo(c); this.write(Uint8Array.from(out.splice(0))); this.signal(this.group, sig); continue; }
      }
      if (this.i & IXON && (on(START, c) || on(STOP, c))) continue;
      if (c === 13) { if (this.i & IGNCR) continue; if (this.i & ICRNL) c = 10; } else if (c === 10 && this.i & INLCR) c = 13;
      if (!(this.l & ICANON)) { this.ready.push(Uint8Array.of(c)); echo(c); continue; }
      if (on(ERASE, c)) { rub(); continue; }
      if (on(KILL, c)) { while (rub() !== undefined) ; continue; }
      if (this.l & IEXTEN) {
        if (on(WERASE, c)) { const blank = (x) => x === 32 || x === 9; while (this.line.length && blank(this.line.at(-1))) rub(); while (this.line.length && !blank(this.line.at(-1))) rub(); continue; }
        if (on(LNEXT, c)) { this.literal = true; continue; }
        if (on(REPRINT, c)) { echo(c); out.push(10, ...this.line.flatMap(shown)); continue; }
      }
      // A line that has nothing in it, when this comes, is the end
      if (on(EOF, c)) { end(); continue; }
      this.line.push(c); echo(c);
      if (c === 10 || on(EOL, c) || on(EOL2, c)) end();
    }
    if (out.length) this.write(Uint8Array.from(out));
  }
  get some() { return this.l & ICANON ? this.ready.length > 0 : this.ready.some((x) => x.length) || this.line.length > 0; }
  /** Null when there is nothing yet. `waited`: with `min` 0, whether the time is over. */
  read(b) {
    if (!this.some) return null;
    if (this.l & ICANON) {
      const x = this.ready[0], n = Math.min(x.length, b.length); b.set(x.subarray(0, n));
      if (n < x.length) this.ready[0] = x.subarray(n); else this.ready.shift();
      return n;
    }
    if (this.line.length) { this.ready.push(Uint8Array.from(this.line)); this.line = []; }
    let n = 0;
    while (this.ready.length && n < b.length) { const x = this.ready[0], k = Math.min(x.length, b.length - n); b.set(x.subarray(0, k), n); n += k; if (k < x.length) this.ready[0] = x.subarray(k); else this.ready.shift(); }
    return n;
  }
  /** How long a read waits for a first key: for ever, or this many ms. */
  get patience() { return this.l & ICANON || this.cc[MIN] ? -1 : this.cc[TIME] * 100; }
  write(b) {
    if (!(this.o & OPOST)) { this.emit(b); return b.length; }
    let n = 0; if (this.o & ONLCR) for (const c of b) if (c === 10) n++;
    const out = new Uint8Array(b.length + n); let k = 0;
    for (const c of b) { if (c === 10 && this.o & ONLCR) out[k++] = 13; out[k++] = c === 13 && this.o & OCRNL ? 10 : c; }
    this.emit(out); return b.length;
  }
  flush(what) { if (what !== 1) { this.ready = []; this.line = []; } }
  get left() { return this.ready.reduce((n, x) => n + x.length, 0); }
  /** `struct termios`, as the kernel has it. */
  get settings() { const b = new Uint8Array(36), d = new DataView(b.buffer); [this.i, this.o, this.c, this.l].forEach((x, k) => d.setUint32(k * 4, x, true)); b.set(this.cc, 17); return b; }
  set settings(b) { const d = new DataView(b.buffer, b.byteOffset); [this.i, this.o, this.c, this.l] = [0, 4, 8, 12].map((k) => d.getUint32(k, true)); this.cc.set(b.subarray(17, 36)); }
}
