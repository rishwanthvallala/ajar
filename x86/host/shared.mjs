// What the workers share beside the program's memory: who asks whom, and the modules made.
export const THREADS = 120;
/** A thread's state (emit.rs, `state`), below where any program is put. */
export const stateOf = (n) => 0x10000 + n * 0x8000;
export const REG = { rax: 0, rcx: 1, rdx: 2, rbx: 3, rsp: 4, rbp: 5, rsi: 6, rdi: 7, r8: 8, r9: 9, r10: 10, r11: 11 };
/** A byte for each 64 KB: code from a file, which stays as it is. And emit.rs's WRITTEN. */
export const FILED = 0x3e0000, WRITTEN = 0xf4000000;
export const FS = 416, GS = 424, MXCSR = 432, FOUND = 1024;

// ctl, in i32: two bells, how many modules there are, and 32 numbers a thread
export const KERNEL = 0, TRANSLATOR = 1, MODULES = 2, DEAD = 3, AGAIN = 4, STATS = 8;
export const chan = (n) => 64 + n * 32;
export const SYS = 0, ASK = 8, AT = 9, SLOT = 10, UPTO = 11, GO = 16, RIP = 17, CTID = 18, TID = 19, SIGNAL = 20;
export const DIR = chan(THREADS); // [offset, length] of each module in `code`
export const MOST_MODULES = 200000;
export const make = () => ({ ctl: new Int32Array(new SharedArrayBuffer((DIR + MOST_MODULES * 2) * 4)), code: new SharedArrayBuffer(1 << 30) });

export function over(memory) {
  const v = { dv: null, u8: null, i32: null, u32: null, r: null };
  return () => { const b = memory.buffer; if (v.dv?.buffer !== b) { v.dv = new DataView(b); v.u8 = new Uint8Array(b); v.i32 = new Int32Array(b); v.u32 = new Uint32Array(b); v.r = new BigInt64Array(b); } return v; };
}
/** Ask at `at`, ring, and wait for it to be 0 again. */
export function ask(ctl, bell, at, what = 1) {
  Atomics.store(ctl, at, what);
  Atomics.add(ctl, bell, 1);
  Atomics.notify(ctl, bell);
  while (Atomics.load(ctl, at) !== 0) Atomics.wait(ctl, at, what);
}
