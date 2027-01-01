// The worker that is Linux: files, pipes, memory, threads, processes. One question at a time;
// one that has to wait is asked again whenever something has changed.
import fs from "node:fs";
import { files } from "./files.mjs";
import crypto from "node:crypto";
import { workerData, parentPort } from "node:worker_threads";
import { Tty, ROWS, COLS } from "./tty.mjs";
import { AGAIN, ASK, TRANSLATOR, MODULES, ask, make, FILED, TABLES, mark, SPIN, over, chan, stateOf, SYS, GO, RIP, CTID, TID, USED, SIGNAL, ALARM, FUTEX, END, OVER, LIVE, KERNEL, SLOTS, THREADS, FS, GS, MXCSR, FOUND, POKE, zero } from "./shared.mjs";

const { ctl, argv, env: begun, root, cwd: begin, trace } = workerData;
const UID = workerData.uid;
const E = { EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, ENOEXEC: 8, EBADF: 9, ECHILD: 10, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EBUSY: 16, EEXIST: 17, EXDEV: 18, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, EMFILE: 24, ENOTTY: 25, ESPIPE: 29, EPIPE: 32, ERANGE: 34, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40 };
const PAGE = 4096, up = (n) => Math.ceil(n / PAGE) * PAGE;
const TOP = 0xf0000000, STACK_SIZE = 8 << 20, HEAP = 256 << 20;
const WAIT = Symbol("wait"), GONE = Symbol("gone");
class Fail extends Error { constructor(code) { super(code); this.code = code; } }

// ---- who asks: a process, and the memory it is in ----

/** A memory with its translator and its threads' workers. `fork` copies one, `exec` begins one,
 *  and after `vfork` two processes are in one until then. */
class Space {
  /** `key`: what is in it (files.mjs, `tag`). */
  constructor(exe, key) {
    this.id = ++Space.last; this.exe = exe; this.key = key; this.users = 1;
    const old = dead.findIndex((s) => !Atomics.load(s.own, LIVE));
    if (old >= 0) { const s = dead.splice(old, 1)[0]; s.wipe(); for (const k of ["memory", "views", "zeros", "own", "code", "used"]) this[k] = s[k]; }
    else { this.memory = new WebAssembly.Memory({ initial: 65536, maximum: 65536, shared: true }); this.views = over(this.memory); this.zeros = zero(this.memory); this.used = new Uint8Array(65536); Object.assign(this, make()); }
    this.brk = this.least = this.low = 0; this.mapped = []; this.at = new Set(); this.own[LIVE] = 1;
    parentPort.postMessage({ space: { id: this.id, exe, key, memory: this.memory, own: this.own, code: this.code } });
  }
  /** Nobody is in it any more. */
  leave() { if (--this.users) return; for (const t of threads) if (t?.m === this) threads[t.n] = null; parentPort.postMessage({ end: this.id }); this.own[OVER] = 1; Atomics.add(this.own, TRANSLATOR, 1); Atomics.notify(this.own, TRANSLATOR);
    // A new one costs what a small program does, and the browser is slow to take back an old one
    if (this.used.reduce((n, x) => n + x, 0) * 65536 + this.brk - this.least < 128 << 20 && dead.push(this) > 8) dead.shift();
  }
  /** As new, now that its workers have all left it. */
  wipe() {
    // Above `brk` there is nothing: it is cleared when it goes down
    this.zeros(0, 0x400000); if (this.brk > 0x400000) this.zeros(0x400000, this.brk - 0x400000); this.zeros(TOP, STACK_SIZE); this.zeros(FILED, 65536 * 4);
    for (let k = 0; k < 65536; k++) if (this.used[k]) this.zeros(k * 65536, 65536);
    this.used.fill(0); this.own.fill(0);
  }
}
/** Memories that nobody is in any more, to be used again. */
const dead = [];
Space.last = 0; Space.threads = 1;
class Process {
  constructor(parent) { this.pid = ++last; this.parent = parent; this.m = null; this.fds = []; this.shut = new Set(); this.cwd = begin; this.handlers = new Map(); this.pending = []; this.status = null; this.children = new Set(); this.group = parent?.group ?? this.pid; this.held = null; this.stopped = 0; this.news = 0; }
}
let last = 99, P = null, M = null, T = null; // the last number given; who asks now
const threads = [], processes = new Map();
const views = () => M.views();

// ---- memory ----

const touch = (at, len) => M.used.fill(1, at >>> 16, Math.ceil((at + len) / 65536));
const clear = (at, len) => { const { u8 } = views(), end = at + len; for (let k = at >>> 16; k * 65536 < end; k++) if (M.used[k]) { const a = Math.max(at, k * 65536), b = Math.min(end, (k + 1) * 65536); M.zeros(a, b - a); if (b - a === 65536) M.used[k] = 0; } };
const drop = (at, len) => { for (let k = M.mapped.length - 1; k >= 0; k--) { const [a, b] = M.mapped[k]; if (b <= at) break; if (a >= at + len) continue; const keep = []; if (a < at) keep.push([a, at]); if (b > at + len) keep.push([at + len, b]); M.mapped.splice(k, 1, ...keep); } };
const take = (at, len) => { drop(at, len); let k = M.mapped.length; while (k > 0 && M.mapped[k - 1][0] > at) k--; if (k && M.mapped[k - 1][1] === at) M.mapped[k - 1][1] = at + len; else M.mapped.splice(k, 0, [at, at + len]); };
const room = (len) => { let at = M.low; for (const [a, b] of M.mapped) { if (a - at >= len) break; at = Math.max(at, b); } if (at + len > TOP) throw new Fail("ENOMEM"); return at; };

/** Code from a file is one thing in a 64 KB, or the program's own code is; never both. */
const filed = (at, len, what) => { const { i32 } = views(), F = FILED >>> 2; if (what) i32.fill(mark(what), F + (at >>> 16), F + Math.ceil((at + len) / 65536)); else i32.fill(0, F + Math.ceil(at / 65536), F + ((at + len) >>> 16)); };
/** Code of the file `b`, from `off` on, is now at `at`: where is its table of functions? */
function tabled(b, off, at, len) {
  if (b.length < 64 || b[0] !== 127 || b[1] !== 69) return;
  const d = new DataView(b.buffer, b.byteOffset, b.length), q = (o) => Number(d.getBigUint64(o, true)), { u32 } = views(), T = TABLES >>> 2;
  let base = null, head = null;
  for (let k = 0, p = q(32); k < d.getUint16(56, true) && p + 56 <= b.length; k++, p += 56) {
    const type = d.getUint32(p, true), from = q(p + 8);
    if (type === 1 && off >= from && off < from + q(p + 32)) base = at - off + from - q(p + 16);
    if (type === 0x6474e550) head = q(p + 16);
  }
  if (base === null || head === null) return;
  // In place of what was there before
  let n = 0;
  for (let k = 0; k < u32[T]; k++) { const e = T + 1 + k * 3; if (u32[e] < at + len && at < u32[e + 1]) continue; u32.copyWithin(T + 1 + n * 3, e, e + 3); n++; }
  if (n < 5000) { u32.set([at, at + len, base + head], T + 1 + n * 3); n++; }
  u32[T] = n;
}

// ---- names ----

const text = (at) => { const { u8 } = views(); const e = u8.indexOf(0, at); return Buffer.from(u8.slice(at, e)).toString(); };
const vfs = files(root);
const full = (dir, p) => p.startsWith("/") ? p : `${dir === -100 ? P.cwd : fd(dir).name}/${p}`;
const name = (dir, at) => { const p = text(at); if (!p) throw new Fail("ENOENT"); return p === "/proc/self/exe" ? M.exe : full(dir | 0, p); };
const find = (dir, at, follow = true) => vfs.get(name(dir, at), follow);

// ---- what a number stands for ----

const IN = 1, OUT = 4, ERR = 8, HUP = 16;
let changed = false;
/** This process's own three, which are this machine's. */
class Outer {
  constructor(h, name, flags) { this.h = h; this.name = name; this.flags = flags; this.users = 1; this.kind = "other"; }
  read(b) { return fs.readSync(this.h, b, 0, b.length, null); }
  write(b) { let n = 0; while (n < b.length) try { n += fs.writeSync(this.h, b, n); } catch (e) { if (e.code !== "EAGAIN") throw e; } return n; }
  poll() { return IN | OUT; }
  stat() { return fs.fstatSync(this.h, { bigint: true }); }
  close() {}
}
/** One number for the terminal: they all have the same one. */
class Screen {
  constructor(name, flags) { this.name = name; this.flags = flags; this.users = 1; this.kind = "tty"; }
  read(b, _, c) {
    if (P.group !== tty.group) { if (about(P, 21) === "none" || has(c.t.mask, 21)) throw new Fail("EIO"); tell(P.group, 21); return WAIT; }
    const n = tty.read(b); if (n !== null) return n;
    const ms = tty.patience; return ms < 0 || !c ? WAIT : until(c, ms, 0);
  }
  write(b) { return tty.write(b); }
  poll() { return OUT | (tty.some ? IN : 0); }
  stat() { return vfs.get("/dev/pts/0"); }
  close() {}
  ioctl(what, at) {
    const { u8, dv } = views(), set = (x) => { dv.setUint32(at, x, true); return 0; };
    switch (what) {
      case 0x5401: u8.set(tty.settings, at); return 0;
      case 0x5404: tty.flush(); // falls through
      case 0x5402: case 0x5403: tty.settings = u8.slice(at, at + 36); changed = true; return 0;
      case 0x5413: dv.setUint16(at, tty.keys[ROWS], true); dv.setUint16(at + 2, tty.keys[COLS], true); dv.setUint32(at + 4, 0, true); return 0;
      case 0x5414: tty.keys[ROWS] = dv.getUint16(at, true); tty.keys[COLS] = dv.getUint16(at + 2, true); tell(tty.group, 28); return 0;
      case 0x540f: return set(tty.group);
      case 0x5410: tty.group = dv.getUint32(at, true); return 0;
      case 0x5429: return set(first);
      case 0x541b: return set(tty.left);
      case 0x540b: tty.flush(at); return 0;
      case 0x5409: case 0x540a: case 0x540e: case 0x5422: case 0x5425: return 0;
    }
    throw new Fail("EINVAL");
  }
}
/** A signal for everybody in a group, from the terminal. */
function tell(group, sig) { const was = [P, M]; for (const p of [...processes.values()]) if (p.group === group && p.status === null) send(p, sig, null, 128); [P, M] = was; changed = true; }
const out1 = new Outer(1, "screen", 1);
const tty = workerData.keys ? new Tty(workerData.keys, 0, (b) => out1.write(b), tell) : null;
class File {
  constructor(node, name, flags) { this.node = node; this.name = name; this.flags = flags; this.users = 1; this.pos = 0; this.dir = null; this.kind = node.isDir ? "dir" : node.isFile ? "file" : "other"; }
  read(b, pos) {
    const w = this.node.special;
    if (w) { if (w === "null" || w === "tty") return 0; if (w === "zero") b.fill(0); else random(b); return b.length; }
    if (this.kind === "dir") throw new Fail("EISDIR");
    const n = this.node.read(b, pos ?? this.pos); if (pos === undefined) this.pos += n; return n;
  }
  write(b, pos) {
    if (!(this.flags & 3)) throw new Fail("EBADF");
    if (this.node.special) return b.length;
    if (this.flags & 0x400) this.pos = this.node.len;
    const n = this.node.write(b, pos ?? this.pos); if (pos === undefined) this.pos += n; return n;
  }
  poll() { return IN | OUT; }
  stat() { return this.node; }
  close() {}
}
const random = (b) => { for (let k = 0; k < b.length; k += 65536) b.set(crypto.randomBytes(Math.min(65536, b.length - k)), k); };
const made = (mode, size = 0) => ({ dev: 9, ino: 1, nlink: 1, mode, uid: UID, gid: UID, rdev: 0, size, blksize: 4096, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0 });
class Pipe {
  /** `r` what is read from, `w` what is written to: {parts, size, writers, readers}. */
  constructor(r, w, flags = 0) { this.r = r; this.w = w; this.flags = flags; this.users = 1; this.gen = 0; if (r) r.readers++; if (w) w.writers++; }
  read(b) {
    if (!this.r) throw new Fail("EBADF");
    if (!this.r.size) return this.r.writers ? WAIT : 0;
    let n = 0;
    while (n < b.length && this.r.parts.length) { const p = this.r.parts[0], k = Math.min(p.length, b.length - n); b.set(p.subarray(0, k), n); n += k; if (k === p.length) this.r.parts.shift(); else this.r.parts[0] = p.subarray(k); }
    this.r.size -= n; changed = true; return n;
  }
  write(b) { if (!this.w) throw new Fail("EBADF"); if (!this.w.readers) throw new Fail("EPIPE"); if (!b.length) return 0; const k = Math.min(b.length, 65536 - this.w.size); if (k <= 0) return WAIT; this.w.parts.push(b.slice(0, k)); this.w.size += k; this.w.gen++; changed = true; return k; }
  poll() { let m = 0; if (this.r) { if (this.r.size) m |= IN; if (!this.r.writers) m |= HUP | (this.w ? IN : 0); } if (this.w) { if (!this.w.readers) m |= ERR; else if (this.w.size < 65536) m |= OUT; } return m; }
  get turns() { return this.r?.gen ?? 0; }
  stat() { return made(0o10600); }
  /** One way of a pair, or both. */
  shut(how) { if (how !== 1 && this.r && !this.deaf) { this.deaf = true; this.r.readers--; } if (how !== 0 && this.w && !this.dumb) { this.dumb = true; this.w.writers--; } changed = true; }
  close() { this.shut(2); }
}
const stream = () => ({ parts: [], size: 0, writers: 0, readers: 0, gen: 0 });
class Event {
  constructor(n, flags) { this.n = BigInt(n); this.one = flags & 1; this.flags = flags; this.users = 1; this.turns = 0; }
  read(b) { if (!this.n) return WAIT; const v = this.one ? 1n : this.n; this.n -= v; new DataView(b.buffer, b.byteOffset).setBigUint64(0, v, true); changed = true; return 8; }
  write(b) { this.n += new DataView(b.buffer, b.byteOffset).getBigUint64(0, true); this.turns++; changed = true; return 8; }
  poll() { return (this.n ? IN : 0) | OUT; }
  stat() { return made(0o600); }
  close() {}
}
/** Signals that are held back, read from a file instead: 128 bytes each. */
class Signals {
  constructor(mask, flags) { this.mask = mask; this.flags = flags; this.users = 1; }
  get next() { const on = (x) => this.mask >> BigInt(x.sig - 1) & 1n; for (const l of [T.pending, P.pending]) { const i = l.findIndex(on); if (i >= 0) return [l, i]; } return null; }
  read(b) { const n = this.next; if (!n) return WAIT; const [x] = n[0].splice(n[1], 1), dv = new DataView(b.buffer, b.byteOffset); b.fill(0, 0, 128); dv.setUint32(0, x.sig, true); dv.setInt32(8, x.code, true); dv.setUint32(12, x.pid, true); dv.setUint32(16, UID, true); return 128; }
  poll() { return this.next ? IN : 0; }
  stat() { return made(0o600); }
  close() {}
}
const timers = new Set(), alarms = new Map(); // by process: when its SIGALRM is due, and how often after
class Timer {
  constructor(flags) { this.flags = flags; this.users = 1; this.at = Infinity; this.every = 0; this.turns = 0; timers.add(this); }
  get due() { const t = performance.now(); return t < this.at ? 0 : this.every ? 1 + Math.floor((t - this.at) / this.every) : 1; }
  read(b) { const n = this.due; if (!n) return WAIT; this.at = this.every ? this.at + n * this.every : Infinity; new DataView(b.buffer, b.byteOffset).setBigUint64(0, BigInt(n), true); return 8; }
  poll() { return this.due ? IN : 0; }
  stat() { return made(0o600); }
  close() { timers.delete(this); }
}
class Epoll {
  constructor() { this.on = new Map(); this.users = 1; }
  ready(most) {
    const out = [];
    for (const [n, w] of this.on) {
      if (!w.f.users) { this.on.delete(n); continue; }
      const m = w.f.poll() & (w.events | ERR | HUP);
      if (!m || w.off) continue;
      if (w.events & 0x80000000) { const g = `${w.f.turns}/${m}`; if (w.seen === g) continue; w.seen = g; }
      if (w.events & 0x40000000) w.off = true;
      out.push([m, w.data]); if (out.length === most) break;
    }
    return out;
  }
  poll() { return this.ready(1).length ? IN : 0; }
  stat() { return made(0o600); }
  close() {}
}
const fd = (n) => { const f = P.fds[n]; if (!f) throw new Fail("EBADF"); return f; };
const free = (from = 0) => { let n = from; while (P.fds[n]) n++; return n; };
const add = (f, from = 0, cloexec = false) => { const n = free(from); P.fds[n] = f; if (cloexec) P.shut.add(n); else P.shut.delete(n); return n; };
const close = (n) => { const f = fd(n); P.fds[n] = undefined; if (!--f.users) f.close(); };

const kinds = (s) => s;
function stat(at, s) {
  const { dv, u8 } = views(); u8.fill(0, at, at + 144);
  const q = (o, x) => dv.setBigUint64(at + o, BigInt(typeof x === "bigint" ? x : Math.trunc(x)), true), d = (o, x) => dv.setUint32(at + o, Number(x), true);
  q(0, s.dev); q(8, s.ino); q(16, s.nlink); d(24, s.mode); d(28, UID); d(32, UID); q(40, s.rdev); q(48, s.size); q(56, s.blksize); q(64, s.blocks);
  for (const [o, name] of [[72, "atime"], [88, "mtime"], [104, "ctime"]]) { const ns = s[`${name}Ns`] ?? 0n; q(o, ns / 1000000000n); q(o + 8, ns % 1000000000n); }
  return 0;
}
function statx(at, s) {
  const { dv, u8 } = views(); u8.fill(0, at, at + 256);
  const q = (o, x) => dv.setBigUint64(at + o, BigInt(x), true), d = (o, x) => dv.setUint32(at + o, Number(x), true);
  d(0, 0xfff); d(4, s.blksize); d(16, s.nlink); d(20, UID); d(24, UID); dv.setUint16(at + 28, Number(s.mode), true); q(32, s.ino); q(40, s.size); q(48, s.blocks);
  for (const [o, name] of [[64, "atime"], [80, "birthtime"], [96, "ctime"], [112, "mtime"]]) { const ns = s[`${name}Ns`] ?? 0n; q(o, ns / 1000000000n); d(o + 8, ns % 1000000000n); }
  d(140, s.dev);
  return 0;
}
const look = (p, follow) => vfs.get(p, follow);
const statAt = (dir, p, flags) => { const s = text(p); return !s && flags & 0x1000 ? fd(dir).stat() : look(full(dir | 0, s), !(flags & 0x100)); };
const vec = (at, n) => { const { dv } = views(); return Array.from({ length: n }, (_, k) => [dv.getUint32(at + k * 16, true), dv.getUint32(at + k * 16 + 8, true)]); };
const span = (at, n) => views().u8.subarray(at, at + n);
const put = (at, n, s) => { const b = Buffer.from(s); const k = Math.min(b.length, n); views().u8.set(b.subarray(0, k), at); return k; };
const block = (f, r) => { if (r === WAIT && f.flags & 0x800) throw new Fail("EAGAIN"); return r; };
const chmod = (n, m) => { n.mode = n.mode & ~0o7777 | m & 0o7777; };
const many = (f, at, n, what, pos) => { let s = 0; for (const [a, l] of vec(at, n)) { if (!l) continue; const r = f[what](span(a, l), pos === undefined ? undefined : pos + s); if (r === WAIT) return s || block(f, WAIT); s += r; if (r < l) break; } return s; };
const open = (dir, p, flags, mode) => {
  const name = full(dir | 0, text(p));
  if (name === "/proc/self/exe") return add(new File(vfs.get(M.exe), M.exe, flags), 0, !!(flags & 0x80000));
  if (name.startsWith("/proc/")) { const v = proc(name); if (v === null) throw new Fail("ENOENT"); const f = new Pipe(stream(), null); f.r.parts.push(Buffer.from(v)); f.r.size = v.length; return add(f); }
  if (!text(p)) throw new Fail("ENOENT");
  const { node, path } = vfs.open(name, flags, mode & ~(P.umask ?? 0o22));
  if (node.special === "tty") { if (!tty) throw new Fail("ENXIO"); return add(new Screen("/dev/pts/0", flags), 0, !!(flags & 0x80000)); }
  return add(new File(node, path, flags), 0, !!(flags & 0x80000));
};
function proc(name) {
  switch (name) {
    case "/proc/self/maps": return `${M.low.toString(16).padStart(8, "0")}-${TOP.toString(16)} rw-p 00000000 00:00 0\n${(TOP).toString(16)}-${(TOP + STACK_SIZE).toString(16)} rw-p 00000000 00:00 0 [stack]\n`;
    case "/proc/meminfo": return "MemTotal:        4194304 kB\nMemFree:         3145728 kB\nMemAvailable:    3145728 kB\n";
    case "/proc/cpuinfo": return Array.from({ length: CPUS }, (_, k) => `processor\t: ${k}\nmodel name\t: x86\ncpu MHz\t\t: 1000\n\n`).join("");
    case "/proc/stat": return "cpu  0 0 0 0 0 0 0 0 0 0\n" + Array.from({ length: CPUS }, (_, k) => `cpu${k} 0 0 0 0 0 0 0 0 0 0\n`).join("");
    case "/proc/self/stat": return `1 (x) R 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 4000000000 10000 ${"0 ".repeat(28)}\n`;
  }
  return null;
}
const CPUS = +(process.env.CPUS ?? 4);
let runs = workerData.runs, ending = false;
/** The numbers of the call, and of what asked. `c` is its own: a deadline is kept there. */
let segment = 0; const segments = new Map();
const calls = {
  0: (n, at, len, _4, _5, _6, c) => { const f = fd(n); return block(f, f.read(span(at, len), undefined, c)); },
  1: (n, at, len) => { const f = fd(n); return block(f, f.write(span(at, len))); },
  2: (p, f, m) => open(-100, p, f, m),
  3: (n) => { close(n); return 0; },
  4: (p, at) => stat(at, look(full(-100, text(p)), true)), 6: (p, at) => stat(at, look(full(-100, text(p)), false)), 5: (n, at) => stat(at, fd(n).stat()),
  7: (at, n, ms, _4, _5, _6, c) => {
    const { dv } = views(); let k = 0;
    for (let i = 0; i < n; i++) { const a = at + i * 8, w = dv.getInt32(a, true), f = w < 0 ? null : P.fds[w], m = w < 0 ? 0 : f ? f.poll() & (dv.getUint16(a + 4, true) | ERR | HUP) : 32; dv.setUint16(a + 6, m, true); if (m) k++; }
    return k || until(c, ms | 0, 0);
  },
  8: (n, off, whence, _4, _5, _6, c) => { const f = fd(n); if (f.kind !== "file" && f.kind !== "dir") throw new Fail("ESPIPE"); const o = Number(c.q(6)), to = whence === 0 ? o : whence === 1 ? f.pos + o : Number(f.stat().size) + o; if (to < 0) throw new Fail("EINVAL"); f.pos = to; if (f.kind === "dir") f.dir = null; return to; },
  9: (at, len, prot, flags, n, off) => {
    len = up(len); if (!len) throw new Fail("EINVAL");
    if (!(flags & 0x10)) at = room(len); else if (at < 0x400000 || at + len > TOP + STACK_SIZE) throw new Fail("ENOMEM");
    take(at, len); clear(at, len);
    filed(at, len, !(flags & 0x20) && prot & 4 ? `${fd(n).node.special ?? fd(n).node.tag}@${off - at}` : null);
    if (!(flags & 0x20)) { const f = fd(n); touch(at, len); const { u8 } = views(); if (f.kind === "file") { f.read(u8.subarray(at, at + len), off); if (prot & 4 && !f.node.special) tabled(f.node.bytes.subarray(0, f.node.len), off, at, len); } }
    else if (prot & 2) touch(at, len);
    return at;
  },
  10: (at, len, prot) => { if (prot & 2) touch(at, up(len)); return 0; },
  11: (at, len) => { drop(at, up(len)); return 0; },
  12: (at) => { if (at >= M.least && at < M.least + HEAP) { if (at < M.brk) { views().u8.fill(0, at, M.brk); } M.brk = at; } return M.brk; },
  16: (n, what, at) => { const f = fd(n); if (what === 0x5421) { f.flags = views().u32[at >>> 2] ? f.flags | 0x800 : f.flags & ~0x800; return 0; } if (what === 0x5451) { P.shut.add(n); return 0; } if (what === 0x5450) { P.shut.delete(n); return 0; } if (f.ioctl) return f.ioctl(what, at); if (what === 0x541b && f.r) { views().i32[at >>> 2] = f.r.size; return 0; } throw new Fail("ENOTTY"); },
  17: (n, at, len, off) => fd(n).read(span(at, len), off), 18: (n, at, len, off) => fd(n).write(span(at, len), off),
  19: (n, at, k) => many(fd(n), at, k, "read"), 20: (n, at, k) => many(fd(n), at, k, "write"), 295: (n, at, k, off) => many(fd(n), at, k, "read", off), 296: (n, at, k, off) => many(fd(n), at, k, "write", off),
  21: (p) => calls[269](-100, p), 269: (dir, p, mode) => { find(dir, p); return 0; }, 439: (dir, p, mode) => calls[269](dir, p, mode),
  22: (at) => calls[293](at, 0), 293: (at, flags) => { const s = stream(), { i32 } = views(), x = !!(flags & 0x80000); i32[at >>> 2] = add(new Pipe(s, null, flags), 0, x); i32[(at >>> 2) + 1] = add(new Pipe(null, s, flags | 1), 0, x); return 0; },
  53: (a, type, c, at) => { const x = stream(), y = stream(), { i32 } = views(), k = !!(type & 0x80000); type = type & 0x800 | 2; i32[at >>> 2] = add(new Pipe(x, y, type), 0, k); i32[(at >>> 2) + 1] = add(new Pipe(y, x, type), 0, k); return 0; },
  25: (at, old, len, flags) => { old = up(old); len = up(len); if (len <= old) { drop(at + len, old - len); return at; } if (!(flags & 1)) throw new Fail("ENOMEM"); const to = room(len); take(to, len); clear(to, len); touch(to, len); views().u8.copyWithin(to, at, at + old); drop(at, old); return to; },
  28: (at, len, what) => { if (what === 4) clear(at, up(len)), touch(at, up(len)); return 0; },
  32: (n) => { const f = fd(n); f.users++; return add(f); }, 33: (n, to) => n === to ? (fd(n), to) : calls[292](n, to, 0),
  292: (n, to, flags) => { const f = fd(n); f.users++; if (P.fds[to]) close(to); P.fds[to] = f; if (flags & 0x80000) P.shut.add(to); else P.shut.delete(to); return to; },
  39: () => P.pid, 110: () => P.parent?.pid ?? 1, 102: () => UID, 104: () => UID, 107: () => UID, 108: () => UID, 105: () => 0, 106: () => 0, 113: () => 0, 114: () => 0, 116: () => 0, 117: () => 0, 119: () => 0, 122: () => 0, 123: () => 0,
  111: () => P.group, 121: (pid) => whose(pid).group, 109: (pid, to) => { const p = whose(pid); p.group = to || p.pid; return 0; }, 112: () => { P.group = P.pid; return P.pid; }, 124: (pid) => whose(pid).group,
  95: (m) => { const was = P.umask ?? 0o22; P.umask = m & 0o777; return was; },
  118: (a, b, c) => { const { u32 } = views(); for (const x of [a, b, c]) u32[x >>> 2] = UID; return 0; }, 120: (a, b, c) => calls[118](a, b, c), 115: () => 0,
  56: (flags, stack, ptid, child, tls, _6, c) => {
    if (c.child) return c.child.held ? WAIT : c.child.pid;
    if (flags & 0x10000) { const t = thread(P, M, c, flags & 0x80000 ? tls : 0, stack); P.count++; return begin1(t, flags, ptid, child); }
    const p = new Process(P); p.fds = P.fds.slice(); for (const f of p.fds) if (f) f.users++;
    p.shut = new Set(P.shut); p.cwd = P.cwd; p.umask = P.umask; p.handlers = new Map(P.handlers); P.children.add(p); processes.set(p.pid, p);
    if (flags & 0x100) { p.m = M; M.users++; } else p.m = copied(M, Number(c.q(4)));
    const t = thread(p, p.m, c, flags & 0x80000 ? tls : 0, stack, p.pid); p.count = 1; t.mask = c.t.mask; t.alt = c.t.alt;
    begin1(t, flags, ptid, child);
    if (flags & 0x4000) { p.held = true; c.child = p; c.firm = true; return WAIT; }
    return p.pid;
  },
  57: (_1, _2, _3, _4, _5, _6, c) => calls[56](0, 0, 0, 0, 0, 0, c), 58: (_1, _2, _3, _4, _5, _6, c) => calls[56](0x4100, 0, 0, 0, 0, 0, c),
  59: (at, args, vars) => { const list = (a) => { const out = []; if (a) for (const { dv } = views(); ; a += 8) { const s = dv.getUint32(a, true); if (!s) break; out.push(text(s)); } return out; }; exec(full(-100, text(at)), text(at), list(args), list(vars)); return GONE; },
  60: (code, _2, _3, _4, _5, _6, c) => { threads[c.n] = null; ctl[c.k + TID] = 0; c.t.m.at.delete(c.t.i); if (!--P.count) { end(P, (code & 255) << 8); return GONE; } return 0; },
  231: (code) => { end(P, (code & 255) << 8); return GONE; },
  23: (n, r, w, e, time, _6, c) => { const d = views().dv; return calls[270](n, r, w, e, 0, 0, c, time ? Number(d.getBigInt64(time, true)) * 1000 + Number(d.getBigInt64(time + 8, true)) / 1000 : -1); },
  270: (n, r, w, e, time, mask, c, ms) => {
    const { dv, u8 } = views(), t = c.t, size = Math.ceil(n / 64) * 8, set = (at, k) => at && u8[at + (k >> 3)] >> (k & 7) & 1;
    if (ms === undefined) ms = time ? Number(dv.getBigInt64(time, true)) * 1000 + Number(dv.getBigInt64(time + 8, true)) / 1e6 : -1;
    const own = mask && dv.getUint32(mask, true); if (own && t.was === null) { t.was = t.mask; t.mask = dv.getBigUint64(own, true) & ~0x40100n; }
    const got = [[], [], []]; let any = 0;
    for (let k = 0; k < n; k++) {
      const x = [set(r, k), set(w, k), set(e, k)]; if (!x[0] && !x[1] && !x[2]) continue;
      const m = fd(k).poll(); if (x[0] && m & (IN | HUP | ERR)) { got[0].push(k); any++; } if (x[1] && m & (OUT | ERR)) { got[1].push(k); any++; }
    }
    if (!any && until(c, ms, 0) === WAIT) return WAIT;
    [r, w, e].forEach((at, j) => { if (!at) return; u8.fill(0, at, at + size); for (const k of got[j]) u8[at + (k >> 3)] |= 1 << (k & 7); });
    if (own && !due(t)) { t.mask = t.was; t.was = null; }
    return any;
  },
  61: (pid, at, how, usage) => {
    const k = [...P.children].filter((p) => (pid | 0) === -1 || p.pid === (pid | 0) || (pid | 0) < -1 && p.group === -(pid | 0) || !pid && p.group === P.group);
    if (!k.length) throw new Fail("ECHILD");
    const p = k.find((p) => p.status !== null);
    const s = !p && k.find((p) => p.news && how & (p.news === 18 ? 8 : 2));
    if (s) { if (at) views().i32[at >>> 2] = s.news === 18 ? 0xffff : s.news << 8 | 0x7f; s.news = 0; return s.pid; }
    if (!p) return how & 1 ? 0 : WAIT;
    if (at) views().i32[at >>> 2] = p.status; if (usage) views().u8.fill(0, usage, usage + 144);
    P.children.delete(p); processes.delete(p.pid); return p.pid;
  },
  247: (what, pid, at, how) => {
    const k = [...P.children].filter((p) => what === 0 || p.pid === pid); if (!k.length) throw new Fail("ECHILD");
    const p = k.find((p) => p.status !== null), { u8, i32 } = views(); if (at) u8.fill(0, at, at + 128);
    if (!p) return how & 1 ? 0 : WAIT;
    if (at) { const i = at >>> 2, by = p.status & 127; i32[i] = 17; i32[i + 2] = by ? 2 : 1; i32[i + 4] = p.pid; i32[i + 6] = by || p.status >> 8; }
    if (!(how & 0x1000000)) { P.children.delete(p); processes.delete(p.pid); } return 0;
  },
  // Memory by a key. It is the process's own: enough for one that only wants to know it is alone.
  29: (key, len) => { const id = ++segment; segments.set(id, { len: up(len), users: 0 }); return id; },
  30: (id, at) => { const g = segments.get(id); if (!g) throw new Fail("EINVAL"); if (!at) at = room(g.len); take(at, g.len); clear(at, g.len); touch(at, g.len); g.users++; g.at = at; return at; },
  67: (at) => { for (const g of segments.values()) if (g.at === at) { drop(at, g.len); g.users--; return 0; } throw new Fail("EINVAL"); },
  31: (id, what, at) => { const g = segments.get(id); if (!g) throw new Fail("EINVAL"); if (what === 0) segments.delete(id); else if (what === 2) { const { u8, dv } = views(); u8.fill(0, at, at + 112); dv.setUint32(at + 48, g.len, true); dv.setUint32(at + 88, g.users, true); } return 0; },
  62: (pid, sig) => { pid |= 0; const to = pid > 0 ? [processes.get(pid)] : [...processes.values()].filter((p) => p.status === null && (pid === -1 ? p.pid !== 100 : p.group === (pid ? -pid : P.group))); if (!to[0]) throw new Fail("ESRCH"); for (const p of to) if (p.status === null) send(p, sig); return P.status === null ? 0 : GONE; },
  234: (g, id, sig) => { const t = threads.find((t) => t?.tid === id); if (!t) throw new Fail("ESRCH"); send(t.p, sig, t, -6); return P.status === null ? 0 : GONE; }, 200: (id, sig) => calls[234](0, id, sig),
  13: (n, act, old) => { const { u8 } = views(); if (old) { u8.fill(0, old, old + 32); const h = P.handlers.get(n); if (h) u8.set(h, old); } if (act) P.handlers.set(n, u8.slice(act, act + 32)); return 0; },
  14: (how, set, old, _4, _5, _6, c) => { const { dv } = views(), t = c.t, was = t.mask; if (set) { const m = dv.getBigUint64(set, true); t.mask = (how === 0 ? was | m : how === 1 ? was & ~m : m) & ~0x40100n; } if (old) dv.setBigUint64(old, was, true); return 0; },
  15: (_1, _2, _3, _4, _5, _6, c) => { back(c); return GONE; },
  34: (_1, _2, _3, _4, _5, _6, c) => WAIT,
  127: (at, _2, _3, _4, _5, _6, c) => { let m = 0n; for (const x of [...c.t.pending, ...P.pending]) m |= 1n << BigInt(x.sig - 1); views().dv.setBigUint64(at, m, true); return 0; },
  130: (at, _2, _3, _4, _5, _6, c) => { if (c.t.was === null) { c.t.was = c.t.mask; c.t.mask = views().dv.getBigUint64(at, true) & ~0x40100n; } return WAIT; },
  131: (ss, old, _3, _4, _5, _6, c) => { const { u8, i32 } = views(), was = c.t.alt; if (old) { u8.fill(0, old, old + 24); if (was) u8.set(was, old); else i32[(old >>> 2) + 2] = 2; } if (ss) c.t.alt = i32[(ss >>> 2) + 2] & 2 ? null : u8.slice(ss, ss + 24); return 0; },
  63: (at) => { const { u8 } = views(); u8.fill(0, at, at + 390); ["Linux", "pad", "6.1.0", "#1 SMP", "x86_64"].forEach((s, k) => u8.set(Buffer.from(s), at + k * 65)); return 0; },
  72: (n, what, arg) => { const f = fd(n); switch (what) { case 0: case 1030: f.users++; return add(f, arg, what === 1030); case 1: return P.shut.has(n) ? 1 : 0; case 2: if (arg & 1) P.shut.add(n); else P.shut.delete(n); return 0; case 3: return f.flags & ~0x80000 | (f.kind === "file" ? 0x8000 : 0); case 4: f.flags = f.flags & 3 | arg & ~3; return 0; case 5: case 6: case 7: return 0; } throw new Fail("EINVAL"); },
  73: () => 0, 74: () => 0, 75: () => 0, 77: (n, len) => { fd(n).node.cut(len); return 0; }, 76: (p, len) => { find(-100, p).cut(len); return 0; }, 285: (n, mode, _3, _4, _5, _6, c) => { if (mode & ~1) throw new Fail("EOPNOTSUPP"); const f = fd(n).node, to = Number(c.q(2) + c.q(10)); if (!mode && f.size < to) f.cut(to); return 0; }, 277: () => 0, 221: () => 0,
  217: (n, at, len) => {
    const f = fd(n), { dv, u8 } = views();
    f.dir ??= [".", ".."].map((name) => ({ name, t: 4 })).concat([...f.node.list.keys()].map((name) => { const n = f.node.get(name); return { name, t: n.isDir ? 4 : n.isLink ? 10 : n.isFile ? 8 : 2 }; }));
    let o = 0;
    while (f.pos < f.dir.length) { const d = f.dir[f.pos], b = Buffer.from(d.name), l = Math.ceil((19 + b.length + 1) / 8) * 8; if (o + l > len) { if (!o) throw new Fail("EINVAL"); break; } u8.fill(0, at + o, at + o + l); dv.setBigUint64(at + o, BigInt(f.pos + 1), true); f.pos++; dv.setBigUint64(at + o + 8, BigInt(f.pos), true); dv.setUint16(at + o + 16, l, true); u8[at + o + 18] = d.t; u8.set(b, at + o + 19); o += l; }
    return o;
  },
  79: (at, n) => { if (P.cwd.length + 1 > n) throw new Fail("ERANGE"); put(at, n, P.cwd + "\0"); return P.cwd.length + 1; },
  80: (p) => { const w = vfs.walk(name(-100, p)); if (!w.node) throw new Fail("ENOENT"); if (!w.node.isDir) throw new Fail("ENOTDIR"); P.cwd = w.path; return 0; },
  82: (a, b) => calls[264](-100, a, -100, b), 264: (d, a, e, b) => { vfs.rename(name(d, a), name(e, b)); return 0; }, 316: (d, a, e, b, f) => { if (f) throw new Fail("EINVAL"); return calls[264](d, a, e, b); },
  83: (p, m) => calls[258](-100, p, m), 258: (d, p, m) => { vfs.mkdir(name(d, p), m & ~(P.umask ?? 0o22)); return 0; },
  84: (p) => calls[263](-100, p, 0x200), 87: (p) => calls[263](-100, p, 0), 263: (d, p, f) => { if (f & 0x200) vfs.rmdir(name(d, p)); else vfs.unlink(name(d, p)); return 0; },
  86: (a, b) => calls[265](-100, a, -100, b, 0), 265: (d, a, e, b) => { vfs.link(name(d, a), name(e, b)); return 0; },
  88: (a, b) => calls[266](a, -100, b), 266: (a, d, b) => { vfs.symlink(text(a), name(d, b)); return 0; },
  89: (p, at, n) => calls[267](-100, p, at, n), 267: (d, p, at, n) => { const s = text(p); if (s === "/proc/self/exe") return put(at, n, M.exe); if (/^\/(proc\/self|dev)\/fd\//.test(s)) return put(at, n, fd(+s.slice(s.lastIndexOf("/") + 1)).name ?? "pipe:[1]"); return put(at, n, vfs.readlink(full(d | 0, s))); },
  90: (p, m) => { const n = find(-100, p); n.mode = n.mode & ~0o7777 | m & 0o7777; return 0; }, 91: (n, m) => { chmod(fd(n).node, m); return 0; }, 268: (d, p, m) => { const n = find(d, p); n.mode = n.mode & ~0o7777 | m & 0o7777; return 0; }, 452: () => { throw new Fail("ENOSYS"); },
  92: () => 0, 93: () => 0, 94: () => 0, 260: () => 0,
  97: (what, at) => calls[302](0, what, 0, at), 160: () => 0,
  302: (pid, what, set, old) => { if (old) { const { dv } = views(), v = what === 3 ? BigInt(STACK_SIZE) : what === 7 ? 4096n : -1n; dv.setBigInt64(old, v, true); dv.setBigInt64(old + 8, v, true); } return 0; },
  98: (who, at) => { const u = process.cpuUsage(), { dv, u8 } = views(); u8.fill(0, at, at + 144); dv.setBigInt64(at, BigInt(Math.floor(u.user / 1e6)), true); dv.setBigInt64(at + 8, BigInt(u.user % 1e6), true); dv.setBigInt64(at + 32, 200000n, true); return 0; },
  99: (at) => { const { dv, u8 } = views(); u8.fill(0, at, at + 112); dv.setBigInt64(at, 1000n, true); dv.setBigInt64(at + 32, 4294967296n, true); dv.setBigInt64(at + 40, 3221225472n, true); dv.setUint32(at + 104, 1, true); return 0; },
  125: () => 0, 126: () => 0, 157: (what) => { if (what === 15 || what === 38 || what === 4) return 0; throw new Fail("EINVAL"); }, 324: () => 0, 141: () => 0, 140: () => 20, 203: () => 0, 144: () => 0, 145: () => 0, 146: () => 0, 147: () => 0, 143: () => 0, 314: () => 0, 315: () => { throw new Fail("ENOSYS"); },
  158: (what, at, _3, _4, _5, _6, c) => { const { u32 } = views(); if (what === 0x1002) u32[(c.s + FS) >>> 2] = at; else if (what === 0x1001) u32[(c.s + GS) >>> 2] = at; else throw new Fail("EINVAL"); return 0; },
  204: (pid, n, at) => { views().u8.fill(0, at, at + Math.min(n, 128)); views().u8[at] = (1 << CPUS) - 1; return 8; },
  213: () => add(new Epoll()), 291: (f) => add(new Epoll(), 0, !!(f & 0x80000)),
  229: (id, at) => { if (at) { const { dv } = views(); dv.setBigInt64(at, 0n, true); dv.setBigInt64(at + 8, 1n, true); } return 0; },
  232: (n, at, most, ms, _5, _6, c) => { const out = fd(n).ready(most); if (!out.length) return until(c, ms | 0, 0); const { dv } = views(); out.forEach(([m, d], k) => { dv.setUint32(at + k * 12, m, true); dv.setBigUint64(at + k * 12 + 4, d, true); }); return out.length; },
  281: (...a) => calls[232](...a),
  233: (n, op, w, at) => { const p = fd(n), f = fd(w), { dv } = views(); if (op === 2) { if (!p.on.delete(w)) throw new Fail("ENOENT"); return 0; } if (f.kind === "file" || f.kind === "dir") throw new Fail("EPERM"); if (op === 1 && p.on.has(w) && p.on.get(w).f === f) throw new Fail("EEXIST"); p.on.set(w, { f, events: dv.getUint32(at, true), data: dv.getBigUint64(at + 4, true) }); changed = true; return 0; },
  257: open, 262: (d, p, at, flags) => stat(at, statAt(d, p, flags)), 332: (d, p, flags, mask, at) => statx(at, statAt(d, p, flags)),
  137: (p, at) => { const { u8, dv } = views(); u8.fill(0, at, at + 120); for (const [o, x] of [[0, 0xef53n], [8, 4096n], [16, 1n << 24n], [24, 1n << 23n], [32, 1n << 23n], [40, 1n << 20n], [48, 1n << 20n], [64, 255n]]) dv.setBigInt64(at + o, x, true); return 0; }, 138: (n, at) => calls[137](0, at),
  273: () => 0, 318: (at, n) => { random(span(at, n)); return n; },
  280: (d, p, at, flags) => {
    const { dv } = views(), n = p ? find(d, p, !(flags & 0x100)) : fd(d).node, t = Date.now(), set = (o, k) => { const ns = at ? dv.getUint32(at + o + 8, true) : 0x3fffffff; if (ns !== 0x3ffffffe) n[k] = ns === 0x3fffffff ? BigInt(t) * 1000000n : dv.getBigInt64(at + o, true) * 1000000000n + BigInt(ns); };
    set(0, "atimeNs"); set(16, "mtimeNs"); return 0;
  },
  283: (id, flags) => add(new Timer(flags), 0, !!(flags & 0x80000)), 286: (n, flags, at) => { const { dv } = views(), ms = (o) => Number(dv.getBigInt64(at + o, true)) * 1000 + Number(dv.getBigInt64(at + o + 8, true)) / 1e6, f = fd(n); f.every = ms(0); const t = ms(16); f.at = t ? (flags & 1 ? t - Number(process.hrtime.bigint()) / 1e6 : t) + performance.now() : Infinity; f.turns++; changed = true; return 0; },
  289: (n, at, _3, flags) => { const mask = views().dv.getBigUint64(at, true); if ((n | 0) === -1) return add(new Signals(mask, flags), 0, !!(flags & 0x80000)); fd(n).mask = mask; return n; }, 282: (n, at) => calls[289](n, at, 8, 0),
  37: (sec) => { const a = alarms.get(P), left = a ? Math.ceil((a.at - performance.now()) / 1000) : 0; if (sec) alarms.set(P, { at: performance.now() + sec * 1000, every: 0 }); else alarms.delete(P); return left; },
  36: (what, at) => { if (what) throw new Fail("EINVAL"); const { dv } = views(), a = alarms.get(P), tell = (o, ms) => { const us = Math.max(0, Math.round(ms * 1000)); dv.setBigInt64(at + o, BigInt(Math.floor(us / 1e6)), true); dv.setBigInt64(at + o + 8, BigInt(us % 1e6), true); }; tell(0, a?.every ?? 0); tell(16, a ? a.at - performance.now() : 0); return 0; },
  38: (what, at, old) => { if (what) throw new Fail("EINVAL"); if (old) calls[36](what, old); const { dv } = views(), ms = (o) => Number(dv.getBigInt64(at + o, true)) * 1000 + Number(dv.getBigInt64(at + o + 8, true)) / 1000, t = ms(16); if (t) alarms.set(P, { at: performance.now() + t, every: ms(0) }); else alarms.delete(P); return 0; },
  284: (n) => add(new Event(n, 0)), 290: (n, flags) => add(new Event(n, flags), 0, !!(flags & 0x80000)),
  435: () => { throw new Fail("ENOSYS"); }, 425: () => { throw new Fail("ENOSYS"); }, 334: () => { throw new Fail("ENOSYS"); }, 330: () => { throw new Fail("ENOSYS"); }, 436: (a, b) => { for (let k = a; k <= Math.min(b, P.fds.length - 1); k++) if (P.fds[k]) close(k); return 0; },
  48: (n, how) => { const f = fd(n); if (!f.shut) throw new Fail("ENOTTY"); f.shut(how); return 0; },
  51: () => { throw new Fail("EBADF"); }, 52: () => { throw new Fail("ENOTTY"); }, 54: () => { throw new Fail("ENOTTY"); }, 55: () => { throw new Fail("ENOTTY"); },
  41: () => { throw new Fail("EACCES"); },
};
/** Not yet: asked again when something changes, and by `ms` it is `over`. */
function until(c, ms, end) { if (ms === 0) return end; if (ms > 0) { c.by ??= performance.now() + ms; if (performance.now() >= c.by) return end; } return WAIT; }

const waiting = new Map(), pokes = new Set(), spent = {};
const cost = () => { if (process.env.COST) { const l = Object.entries(spent).sort((a, b) => b[1][0] - a[1][0]).slice(0, 12); parentPort.postMessage({ say: `-- kernel ${l.reduce((s, [, x]) => s + x[0], 0).toFixed(0)} ms: ${l.map(([k, [ms, n]]) => `${k}:${ms.toFixed(0)}/${n}`).join(" ")}` }); } for (const k in spent) delete spent[k]; };
const NAMED = { 2: 0, 4: 0, 6: 0, 21: 0, 59: 0, 80: 0, 87: 0, 89: 0, 257: 1, 262: 1, 267: 1, 332: 1, 269: 1, 439: 1 };
const strange = new Set(); // calls there are not, each said once
function answer(n, first) {
  const t = T = threads[n], k = chan(n); P = t.p; M = t.m;
  const { r } = views(), g = t.s / 8;
  const c = first ? { n, t, k, s: t.s, nr: Number(r[g]), q: (i) => r[g + i], a: [7, 6, 2, 10, 8, 9].map((i) => Number(BigInt.asUintN(32, r[g + i]))) } : waiting.get(n);
  let out; const t0 = performance.now(), said = trace && c.nr in NAMED ? text(c.a[NAMED[c.nr]]) : "";
  const f = calls[c.nr];
  if (!f) { if (!strange.has(c.nr)) { strange.add(c.nr); console.error(`-- call ${c.nr} is not known`); } out = -E.ENOSYS; }
  else try { out = f(...c.a, c); } catch (e) { if (!e.code) { parentPort.postMessage({ say: `call ${c.nr}: ${e.stack}` }); parentPort.postMessage({ exit: 139 }); } out = -(E[e.code] ?? E.EINVAL); }
  const sp = spent[c.nr] ??= [0, 0]; sp[0] += performance.now() - t0; sp[1]++;
  if (out === WAIT) { if (c.firm || !due(t)) { waiting.set(n, c); return; } out = -E.EINTR; }
  waiting.delete(n);
  if (trace) parentPort.postMessage({ say: `${t.tid}: ${c.nr}(${c.a.map((x) => x.toString(16)).join(", ")}) ${said} = ${out === GONE ? "" : out < 0 ? out : out.toString(16)}` });
  if (out === GONE) return;
  if (c.nr !== 60) { r[g] = BigInt(out); if (due(t)) into(t, out === -E.EINTR ? c.nr : -1); }
  done(k);
}
const done = (k) => { Atomics.store(ctl, k + SYS, 0); Atomics.notify(ctl, k + SYS); };

// ---- signals ----

const has = (mask, sig) => mask >> BigInt(sig - 1) & 1n, IGNORED = new Set([17, 18, 23, 28]), STOPS = new Set([19, 20, 21, 22]);
/** What a process does about one: "end", "none", "stop", or the bytes of its handler. */
function about(p, sig) { const h = p.handlers.get(sig), to = h && sig !== 9 && sig !== 19 ? new DataView(h.buffer).getUint32(0, true) : 0; return to > 1 ? h : to === 1 || IGNORED.has(sig) ? "none" : STOPS.has(sig) ? "stop" : "end"; }
/** Is there nobody who could go on with a group that stopped? Then it does not. */
const alone = (g) => ![...processes.values()].some((p) => p.group === g && p.status === null && p.parent && p.parent.status === null && p.parent.group !== g);
/** It does nothing until it is told to go on, and who began it hears. */
function halt(p, sig) {
  if (p.stopped || sig !== 19 && alone(p.group)) return;
  p.stopped = p.news = sig; for (const t of threads) if (t?.p === p && !waiting.has(t.n)) rouse(t);
  heard1(p, 5);
}
function resume(p) { if (!p.stopped) return; p.stopped = 0; p.news = 18; p.pending = p.pending.filter((x) => !STOPS.has(x.sig)); heard1(p, 6); }
function heard1(p, code) { changed = true; const q = p.parent, h = q?.handlers.get(17); if (q && !(h && new DataView(h.buffer).getUint32(8, true) & 1)) send(q, 17, null, code); }
/** The first that this thread is to have now. */
const due = (t) => t.pending.length || t.p.pending.length ? t.pending.find((x) => !has(t.mask, x.sig)) ?? t.p.pending.find((x) => !has(t.mask, x.sig)) : undefined;
function send(p, sig, t = null, code = 0) {
  if (!sig) return;
  if (sig === 18) resume(p);
  const what = about(p, sig), all = threads.filter((x) => x?.p === p);
  if (what === "none" && !(t ? [t] : all).every((x) => has(x.mask, sig))) return;
  const list = (t ?? p).pending; if (!list.some((x) => x.sig === sig)) list.push({ sig, code, pid: P?.pid ?? 0 });
  t ??= all.find((x) => !has(x.mask, sig)); if (!t || has(t.mask, sig)) { changed = true; return; } // a Signals may be waited for
  if (what === "end") return end(p, sig);
  if (what === "stop") { (list === p.pending ? p : t).pending = list.filter((x) => x.sig !== sig); return halt(p, sig); }
  rouse(t);
}
/** It is to hear of a signal: now if it waits here, and else when it next asks for anything. */
function rouse(t) {
  Atomics.store(ctl, chan(t.n) + ALARM, 1); Atomics.notify(ctl, chan(t.n) + ALARM);
  if (waiting.has(t.n)) { const p = P, m = M; if (!waiting.get(t.n).firm) changed = true; P = p; M = m; }
  else {
    pokes.add(t);
    // It may be computing, and ask for nothing: its loops look at this now and then, and its jumps by
    // address find nothing they know any more, and come to where it looks
    const { i32 } = t.m.views(), f = (t.s + FOUND) >>> 2; i32[(t.s + POKE) >>> 2] = 1; for (let k = 0; k < 4096; k += 2) i32[f + k] = 0;
  }
}
/** Into its handler: what it was at goes on its stack, as Linux would have it there. */
function into(t, nr = -1) {
  const x = due(t); if (!x) return;
  for (const l of [t.pending, t.p.pending]) { const i = l.indexOf(x); if (i >= 0) l.splice(i, 1); }
  const h = about(t.p, x.sig); if (h === "none") return into(t, nr); if (h === "end") return end(t.p, x.sig); if (h === "stop") { halt(t.p, x.sig); return into(t, nr); }
  const a = new DataView(h.buffer), flags = a.getUint32(8, true), { dv, u8, r } = t.m.views(), g = t.s / 8, k = chan(t.n);
  // Asked for again when the handler is done, if it wants that: rip is at the syscall then
  if (nr >= 0 && flags & 0x10000000 && [0, 1, 19, 20, 61, 247].includes(nr)) { r[g] = BigInt(nr); ctl[k + RIP] -= 2; }
  let sp = Number(BigInt.asUintN(32, r[g + 4]));
  const alt = t.alt && new DataView(t.alt.buffer), low = alt?.getUint32(0, true), high = alt && low + alt.getUint32(16, true), on = alt && sp > low && sp <= high;
  sp = flags & 0x8000000 && alt && !on ? high : sp - 128;
  const fp = sp = (sp - 512) & ~63; u8.fill(0, fp >>> 0, (fp >>> 0) + 512); u8.copyWithin((fp >>> 0) + 160, t.s + 128, t.s + 384); dv.setUint32((fp >>> 0) + 24, dv.getUint32(t.s + MXCSR, true), true); dv.setUint16(fp >>> 0, 0x37f, true);
  sp = (((sp >>> 0) - 440 & ~15) - 8) >>> 0; // so that it is as after a call
  const uc = sp + 8, info = uc + 304, mc = uc + 40; u8.fill(0, sp, sp + 440);
  dv.setBigUint64(sp, a.getBigUint64(16, true), true);
  if (t.alt) u8.set(t.alt, uc + 16); else dv.setUint32(uc + 24, 2, true);
  [8, 9, 10, 11, 12, 13, 14, 15, 7, 6, 5, 3, 2, 0, 1, 4].forEach((n, i) => dv.setBigInt64(mc + i * 8, r[g + n], true));
  dv.setBigUint64(mc + 128, BigInt(ctl[k + RIP] >>> 0), true); dv.setUint32(mc + 136, 0x202, true); dv.setUint16(mc + 144, 0x33, true); dv.setBigUint64(mc + 184, BigInt(fp >>> 0), true);
  dv.setBigUint64(uc + 296, t.was ?? t.mask, true); t.was = null;
  dv.setInt32(info, x.sig, true); dv.setInt32(info + 8, x.code, true); dv.setInt32(info + 16, x.pid, true);
  t.mask |= a.getBigUint64(24, true) | (flags & 0x40000000 ? 0n : 1n << BigInt(x.sig - 1)); t.mask &= ~0x40100n;
  if (flags & 0x80000000) t.p.handlers.delete(x.sig);
  r[g + 7] = BigInt(x.sig); r[g + 6] = BigInt(info); r[g + 2] = BigInt(uc); r[g] = 0n; r[g + 4] = BigInt(sp);
  ctl[k + RIP] = a.getUint32(0, true); ctl[k + SIGNAL] = 2;
  Atomics.store(ctl, k + ALARM, due(t) ? 1 : 0);
}
/** Back from one, to what is on the stack now, which the handler may have changed. */
function back(c) {
  const t = c.t, { dv, u8, r } = views(), g = t.s / 8, uc = Number(BigInt.asUintN(32, r[g + 4])), mc = uc + 40, fp = dv.getUint32(mc + 184, true);
  [8, 9, 10, 11, 12, 13, 14, 15, 7, 6, 5, 3, 2, 0, 1, 4].forEach((n, i) => { r[g + n] = dv.getBigInt64(mc + i * 8, true); });
  if (fp) { u8.copyWithin(t.s + 128, fp + 160, fp + 416); dv.setUint32(t.s + MXCSR, dv.getUint32(fp + 24, true), true); }
  t.mask = dv.getBigUint64(uc + 296, true) & ~0x40100n; ctl[c.k + RIP] = dv.getUint32(mc + 128, true);
  ctl[c.k + SIGNAL] = 1; if (due(t)) { into(t); if (ctl[c.k + SIGNAL] === 2) ctl[c.k + SIGNAL] = 3; }
  if (t.p.status === null) done(c.k);
}

// ---- processes ----

const whose = (pid) => { const p = pid ? processes.get(pid) : P; if (!p) throw new Fail("ESRCH"); return p; };
const bound = []; // the memory that a thread's worker is in, and its place there
/** A thread that is as `c` was, in `m`; it does not run yet. */
function thread(p, m, c, tls, stack, tid = ++last) {
  let n = 0; while (n < SLOTS && !(bound[n]?.m === m && !threads[n])) n++;
  if (n === SLOTS) {
    n = 0; while (n < SLOTS && (bound[n] || Atomics.load(ctl, chan(n) + USED))) n++;
    let i = 0; while (m.at.has(i) || bound.some((b) => b?.m === m && b.i === i)) i++;
    if (n === SLOTS || i >= THREADS) throw new Fail("EAGAIN");
    ctl.fill(0, chan(n), chan(n) + 32); const used = ctl[chan(n) + USED] = ++Space.threads; bound[n] = { m, i }; m.own.fill(0, chan(n), chan(n) + 32);
    Atomics.add(m.own, LIVE, 1); parentPort.postMessage({ thread: { space: m.id, n, i, used } });
  }
  const i = bound[n].i, s = stateOf(i), { u8, r, dv, u32 } = m.views(), k = chan(n);
  if (c) u8.set(M.views().u8.subarray(c.s, c.s + 1024), s); else u8.fill(0, s, s + 1024);
  u8.fill(0, s + POKE, s + 1024 + 16384); m.at.add(i);
  r[s / 8] = 0n; if (stack) r[s / 8 + 4] = BigInt(stack); if (tls) u32[(s + FS) >>> 2] = tls;
  ctl[k + TID] = tid; ctl[k + RIP] = c ? ctl[c.k + RIP] : 0; ctl[k + CTID] = ctl[k + ALARM] = ctl[k + SIGNAL] = ctl[k + FUTEX] = 0;
  return threads[n] = { n, i, s, m, p, tid, mask: c ? c.t.mask : 0n, was: null, alt: null, pending: [] };
}
function begin1(t, flags, ptid, child) {
  const k = chan(t.n);
  if (flags & 0x200000) ctl[k + CTID] = child;
  if (flags & 0x100000) views().u32[ptid >>> 2] = t.tid; if (flags & 0x1000000) t.m.views().u32[child >>> 2] = t.tid;
  Atomics.store(ctl, k + GO, 1); Atomics.notify(ctl, k + GO);
  return t.tid;
}
const NONE = Buffer.alloc(65536);
/** What `fork` makes of a memory: what is in use of it. Most of what a program has is still as
 *  it was given, stacks above all, and nothing is what a new memory has too. */
function copied(m, sp) {
  const x = new Space(m.exe, m.key), from = m.views().u8, to = x.views().u8;
  const copy = (a, b) => { for (let k = a, e; k < b; k = e) { e = Math.min(b, (Math.floor(k / 65536) + 1) * 65536); const c = Buffer.from(from.buffer, k, e - k); if (c.compare(NONE, 0, e - k)) to.set(c, k); else if (e - k === 65536 && k >= m.brk && k < TOP) x.used[k >>> 16] = 0; } };
  x.brk = m.brk; x.least = m.least; x.low = m.low; x.mapped = m.mapped.map((r) => r.slice()); x.used.set(m.used);
  copy(TABLES, 0x400000); copy(FILED, FILED + 65536 * 4); copy(0x400000, m.brk); copy(sp < TOP ? TOP : (sp - 256 & ~63) >>> 0, TOP + STACK_SIZE);
  for (const [a, b] of m.mapped) for (let k = a >>> 16; k < b / 65536; k++) if (m.used[k]) copy(Math.max(a, k * 65536), Math.min(b, (k + 1) * 65536));
  return x;
}
/** To the worker of thread `n`, in `m`: it is over. Wherever it waits, it is woken. */
function over1(n, m) {
  const k = chan(n), at = Atomics.load(ctl, k + FUTEX);
  Atomics.store(ctl, k + END, 1);
  for (const [a, w, v] of [[ctl, k + SYS, 0], [ctl, k + GO, -1], [ctl, k + ALARM, 1], [m.own, k + ASK, 0]]) { Atomics.store(a, w, v); Atomics.notify(a, w); }
  if (at) Atomics.notify(m.views().i32, at >>> 2);
}
/** The workers of these are over, whatever they were doing. */
function stop(list) {
  for (const t of list) { waiting.delete(t.n); pokes.delete(t); threads[t.n] = null; t.m.at.delete(t.i); bound[t.n] = null; over1(t.n, t.m); }
  parentPort.postMessage({ stop: list.map((t) => t.n) });
}
function leave(p) {
  const m = p.m; p.m = null; stop(threads.filter((t) => t?.p === p));
  if (p.held) { p.held = null; changed = true; }
  if (m.users === 1) bound.forEach((b, n) => { if (b?.m === m) { bound[n] = null; over1(n, m); } });
  m.leave();
}
function end(p, status) {
  if (p.status !== null) return;
  p.status = status; leave(p); alarms.delete(p);
  p.fds.forEach((f) => { if (f && !--f.users) f.close(); }); p.fds = [];
  for (const c of p.children) { c.parent = null; if (c.status !== null) processes.delete(c.pid); } p.children.clear();
  changed = true;
  if (p.pid === first) { for (const x of [...processes.values()]) if (x.status === null) end(x, 9); cost(); ending = true; parentPort.postMessage({ exit: status & 127 ? 128 + (status & 127) : status >> 8 }); return; }
  if (!p.parent) processes.delete(p.pid); else send(p.parent, 17, null, status & 127 ? 2 : 1);
}

// ---- the program ----

function place(file, base) {
  const f = vfs.get(file), b = Buffer.from(f.bytes.buffer, 0, f.len), d = new DataView(b.buffer, 0, b.length), { u8 } = views();
  if (d.getUint32(0) !== 0x7f454c46 || d.getUint16(18, true) !== 62) throw new Error(`${file} is not an x86-64 program`);
  if (d.getUint16(16, true) !== 3) base = 0;
  const q = (o) => Number(d.getBigUint64(o, true)), at = q(32), n = d.getUint16(56, true);
  let phdr = 0, end = 0, interp = null;
  for (let k = 0; k < n; k++) {
    const p = at + k * 56, type = d.getUint32(p, true);
    if (type === 3) interp = b.subarray(q(p + 8), q(p + 8) + q(p + 32) - 1).toString();
    if (type !== 1) continue;
    const off = q(p + 8), to = base + q(p + 16), len = q(p + 32), size = q(p + 40);
    u8.set(b.subarray(off, off + len), to); touch(to, size); if (d.getUint32(p + 4, true) & 1) filed(to, size, `${f.tag}@${off - to}`), tabled(b, off, to, size);
    if (at >= off && at < off + len) phdr = to + at - off;
    end = Math.max(end, to + size);
  }
  return { phdr, n, end: up(end), interp, base, entry: base + q(24) };
}
let first = 0;
/** `p` becomes the program at `path`, in a memory of its own. */
function exec(path, said, args, vars) {
  let w = vfs.walk(path); if (!w.node) throw new Fail("ENOENT"); if (!w.node.isFile || !(w.node.mode & 0o111)) throw new Fail("EACCES");
  for (let k = 0; w.node.len > 1 && w.node.bytes[0] === 35 && w.node.bytes[1] === 33; k++) {
    if (k > 4) throw new Fail("ELOOP");
    const l = Buffer.from(w.node.bytes.slice(2, 258)).toString().split("\n")[0].trim(), x = /^(\S+)\s*(.*)$/.exec(l); if (!x) throw new Fail("ENOEXEC");
    args = [x[1], ...(x[2] ? [x[2]] : []), said, ...args.slice(1)]; said = x[1];
    w = vfs.walk(full(-100, x[1])); if (!w.node) throw new Fail("ENOENT");
  }
  const b = w.node.bytes; if (w.node.len < 64 || b[0] !== 127 || b[1] !== 69 || b[18] !== 62) throw new Fail("ENOEXEC");
  const p = P; if (p.m) leave(p);
  for (const n of p.shut) if (p.fds[n]) close(n); p.shut.clear();
  for (const [sig, h] of p.handlers) if (h[0] !== 1 || new DataView(h.buffer).getUint32(0, true) !== 1) p.handlers.delete(sig);
  M = p.m = new Space(w.path, w.node.tag); p.count = 1;
  if (warming) { warming = false; parentPort.postMessage({ pool: M.id }); Atomics.wait(ctl, AGAIN, 0); ready = ctl[AGAIN]; ctl[AGAIN] = 0; parentPort.postMessage({ start: true }); }
  return enter(p, M, said, args, vars);
}
function enter(p, m, said, args, vars) {
  const { u8, dv, r } = views(), i = place(m.exe, 0x400000);
  M.brk = M.least = i.end; M.low = Math.ceil((M.least + HEAP) / 65536) * 65536;
  let from = i, base = 0;
  if (i.interp) { base = M.low; from = place(i.interp, base); take(base, from.end - base); }
  let sp = TOP + STACK_SIZE;
  const put = (s) => { const x = Buffer.from(s + "\0"); sp -= x.length; u8.set(x, sp); return sp; };
  const own = put(said), rnd = (sp -= 16, u8.set(crypto.randomBytes(16), sp), sp), platform = put("x86_64");
  const words = [args.length, ...args.map(put), 0, ...vars.map(put), 0];
  words.push(...[[3, i.phdr], [4, 56], [5, i.n], [6, PAGE], [7, base], [8, 0], [9, i.entry], [11, 0], [12, 0], [13, 0], [14, 0], [15, platform], [16, 0x178bfbff], [17, 100], [23, 0], [25, rnd], [31, own], [0, 0]].flat());
  sp = Math.floor((sp - words.length * 8) / 16) * 16;
  words.forEach((w, k) => dv.setBigUint64(sp + k * 8, BigInt(w), true));
  if (ready) for (let n = 0; n < ready; n++) { ctl[chan(n) + USED] = 1; bound[n] = { m, i: n }; }
  ready = 0;
  const t = thread(p, m, null, 0, sp, p.pid), k = chan(t.n);
  dv.setUint32(t.s + MXCSR, 0x1f80, true); ctl[k + RIP] = from.entry;
  begin1(t, 0);
}
let ready = 0; // workers that wait in the memory about to be used
/** The program, or the same again: as in a page where it ran before, its files' code is there in
 *  one module, and workers wait for its threads. The main thread sees to those. */
function start(warm) {
  P = new Process(null); first = P.pid; processes.clear(); alarms.clear(); processes.set(first, P); P.cwd = begin; pokes.clear();
  if (tty) { tty.group = P.group; tty.flush(); }
  for (const n of [0, 1, 2]) P.fds[n] = tty ? new Screen("/dev/pts/0", 2) : new Outer(n, ["/dev/stdin", "/dev/stdout", "/dev/stderr"][n], n ? 1 : 0);
  let name = argv[0];
  if (!name.includes("/")) name = begun.find((x) => x.startsWith("PATH=")).slice(5).split(":").map((d) => `${d}/${name}`).find((p) => { try { return vfs.get(p); } catch { return false; } }) ?? name;
  warming = !!warm;
  exec(full(-100, name), name, argv, begun);
}
let warming = false;
try { start(); } catch (e) { parentPort.postMessage({ say: `${argv[0]}: ${e.message}` }); parentPort.postMessage({ exit: 127 }); }
for (;;) {
  if (ending) { ending = false; if (--runs < 1) break; Atomics.wait(ctl, AGAIN, 0); ctl[AGAIN] = 0; start(true); }
  const bell = Atomics.load(ctl, KERNEL);
  if (tty?.listen()) changed = true;
  for (let n = 0; n < threads.length; n++) {
    const what = threads[n] ? Atomics.load(ctl, chan(n) + SYS) : 0;
    if (what && threads[n].p.stopped) continue;
    if (what === 1 && !waiting.has(n)) answer(n, true);
    // It has heard that there is a signal
    if (what === 2) { const t = threads[n]; P = t.p; M = t.m; pokes.delete(t); ctl[chan(n) + ALARM] = 0; into(t); if (threads[n] === t) done(chan(n)); }
  }
  for (const [p, a] of alarms) if (a.at <= performance.now()) { if (a.every) a.at += a.every; else alarms.delete(p); send(p, 14, null, 128); }
  let by = Infinity;
  for (;;) {
    const again = changed; changed = false;
    for (const n of [...waiting.keys()]) { const c = waiting.get(n); if (c && !c.t.p.stopped && (again || c.by <= performance.now())) answer(n, false); }
    if (!changed) break;
  }
  for (const c of waiting.values()) if (c.by < by) by = c.by;
  for (const f of timers) if (f.at < by) by = f.at;
  for (const a of alarms.values()) if (a.at < by) by = a.at;
  if (waiting.size && [...timers].some((f) => f.due)) changed = true;
  // Asleep on something of the program's own: woken until it has asked
  for (const t of pokes) if (threads[t.n] !== t || !ctl[chan(t.n) + ALARM]) pokes.delete(t); else { const at = ctl[chan(t.n) + FUTEX]; if (at) Atomics.notify(t.m.views().i32, at >>> 2); by = Math.min(by, performance.now() + 2); }
  if (changed || ending) continue;
  let k = SPIN; while (k && Atomics.load(ctl, KERNEL) === bell) k--; if (k) continue;
  Atomics.wait(ctl, KERNEL, bell, by === Infinity ? Infinity : Math.max(0, by - performance.now()));
}
