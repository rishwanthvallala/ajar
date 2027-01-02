// What the workers share beside a program's memory: who asks whom, and the modules made.
/** Threads there can be in one memory, and in all of them. */
export const THREADS = 120, SLOTS = 500;
/** A thread's state (emit.rs, `state`), below where any program is put. */
export const stateOf = (i) => 0x10000 + i * 0x8000;
/** A number for each 64 KB, not 0: code from a file, which stays as it is, and `mark` of what is
 *  there. And emit.rs's WRITTEN. */
export const FILED = 0xf0000000, WRITTEN = 0xec000000;
/** emit.rs's: from here up, memory in common, 192 MB but for the last 64 KB. */
export const COMMON = 0xf4000000;
/** A memory's `guard`, as emit.rs has it. */
export const MADE = 1, NULLS = 2, ALL = 3;
/** A number for some words: FNV-1a, and what it gives for other words is another. */
export const mark = (s, h = 0x811c9dc5) => { for (let k = 0; k < s.length; k++) h = Math.imul(h ^ s.charCodeAt(k), 0x01000193); return (h ^ h >>> 15) | 1; };
/** How many files there is code from, then of each [from, to, its `.eh_frame_hdr`]: region.rs finds
 *  there where a function ends. */
export const TABLES = 0x3f0000;
export const FS = 416, GS = 424, MXCSR = 432, FOUND = 1024, POKE = 520, POKED = 524, FAULT = 532, WHERE = 536, X87 = 544, X87_END = 688;

// `ctl`, one for all, in i32: the kernel's bell, and 32 numbers a thread.
// `own`, one to a memory: its translator's bell, how many modules there are, whether it is OVER,
// how many workers are LIVE in it, and the same.
/** POKE, in a thread's state: there is a signal. POKED: where it was when it saw that. */
/** In `ctl`: what was written is to be kept now, by the kernel; 2, and then it is done with that. 0 again when it is. */
export const SAVE = 7;
export const KERNEL = 0, TRANSLATOR = 1, MODULES = 2, DEAD = 3, AGAIN = 4, OVER = 5, LIVE = 6, STATS = 8;
export const chan = (n) => 64 + n * 32;
export const SYS = 0, ASK = 8, AT = 9, SLOT = 10, GO = 16, RIP = 17, CTID = 18, TID = 19;
/** SIGNAL: what the kernel's answer did beside answering (1: back from a handler, 2: into one, 3: from one into
 *  another). ALARM: there is a signal, ask. FUTEX: what the thread sleeps on. USED: it has a worker, and which.
 *  END: it is over, whatever it was at. A browser lets a worker that was terminated go on for two
 *  seconds, and even wake, so each looks for itself after every wait, and says so in USED. */
export const SIGNAL = 20, ALARM = 21, FUTEX = 22, USED = 23, END = 24;
export const DIR = chan(SLOTS + 1); // [offset, length] of each module in `code`, and where there is what it puts in the table
export const MOST_MODULES = 200000, MOST_PLACES = 1 << 20;
/** By place in the table: the last module, from 1, that has the function there. */
export const OWNER = DIR + MOST_MODULES * 3;
/** Where the one module's functions are, by address: [address, place * 2 + whether it is made],
 *  the first free one after its own; then FILED as it was. */
export const KNOWN = 1 << 18, home = (at) => Math.imul(at, 0x9e3779b1) >>> 14;
export const newKnown = () => new Int32Array(new SharedArrayBuffer(KNOWN * 8 + 65536 * 4));
export const newCtl = () => new Int32Array(new SharedArrayBuffer(DIR * 4));
export const make = () => ({ own: new Int32Array(new SharedArrayBuffer((OWNER + MOST_PLACES) * 4)), code: new SharedArrayBuffer(4 << 20, { maxByteLength: 1 << 30 }) });
/** Zeros: V8's own `fill` does a byte at a time where memory is shared. */
export const zero = (memory) => new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 2, 127, 127, 0, 2, 11, 1, 1, 101, 1, 109, 2, 3, 0, 128, 128, 4, 3, 2, 1, 0, 7, 5, 1, 1, 122, 0, 0, 10, 13, 1, 11, 0, 32, 0, 65, 0, 32, 1, 252, 11, 0, 11])), { e: { m: memory } }).exports.z;

export function over(memory) {
  const v = { dv: null, u8: null, i32: null, u32: null, r: null };
  return () => { if (!v.dv) { const b = memory.buffer; v.dv = new DataView(b); v.u8 = new Uint8Array(b); v.i32 = new Int32Array(b); v.u32 = new Uint32Array(b); v.r = new BigInt64Array(b); } return v; };
}
/** How often to look again before going to sleep: some microseconds, in which most answers come.
 *  To fall asleep and be woken is 6 of them, 30 in Firefox, and was most of what a system call
 *  cost. With 3,000 Firefox still slept. */
export const SPIN = 20000;
/** Ask at `at`, ring, and wait for it to be 0 again. `look` comes before every wait. */
export function ask(ctl, bell, at, what = 1, look) {
  Atomics.store(ctl, at, what);
  look?.();
  Atomics.add(ctl, bell, 1);
  Atomics.notify(ctl, bell);
  for (let n = SPIN; n && Atomics.load(ctl, at) !== 0; n--) ;
  while (Atomics.load(ctl, at) !== 0) Atomics.wait(ctl, at, what);
}
