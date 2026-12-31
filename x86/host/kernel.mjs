// The worker that is Linux: files, pipes, memory, threads. One question at a time; one that has
// to wait is asked again whenever something has changed.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { workerData, parentPort } from "node:worker_threads";
import { AGAIN, ASK, TRANSLATOR, ask, FILED, over, chan, stateOf, SYS, GO, RIP, CTID, TID, KERNEL, THREADS, FS, GS, MXCSR } from "./shared.mjs";

const { memory, ctl, argv, env, root, cwd: begin, trace } = workerData;
const views = over(memory);
const E = { EPERM: 1, ENOENT: 2, EBADF: 9, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EBUSY: 16, EEXIST: 17, EXDEV: 18, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, EMFILE: 24, ENOTTY: 25, ESPIPE: 29, EPIPE: 32, ERANGE: 34, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40 };
const PAGE = 4096, up = (n) => Math.ceil(n / PAGE) * PAGE;
const TOP = 0xf0000000, STACK_SIZE = 8 << 20, HEAP = 256 << 20;
const WAIT = Symbol("wait");
class Fail extends Error { constructor(code) { super(code); this.code = code; } }

// ---- memory ----

let brk = 0, least = 0, low = 0;
const mapped = []; // [from, to), in order
const used = new Uint8Array(65536); // 64 KB each: written to since it was last cleared
const touch = (at, len) => used.fill(1, at >>> 16, Math.ceil((at + len) / 65536));
const clear = (at, len) => { const { u8 } = views(), end = at + len; for (let k = at >>> 16; k * 65536 < end; k++) if (used[k]) { const a = Math.max(at, k * 65536), b = Math.min(end, (k + 1) * 65536); u8.fill(0, a, b); if (b - a === 65536) used[k] = 0; } };
const drop = (at, len) => { for (let k = mapped.length - 1; k >= 0; k--) { const [a, b] = mapped[k]; if (b <= at) break; if (a >= at + len) continue; const keep = []; if (a < at) keep.push([a, at]); if (b > at + len) keep.push([at + len, b]); mapped.splice(k, 1, ...keep); } };
const take = (at, len) => { drop(at, len); let k = mapped.length; while (k > 0 && mapped[k - 1][0] > at) k--; if (k && mapped[k - 1][1] === at) mapped[k - 1][1] = at + len; else mapped.splice(k, 0, [at, at + len]); };
const room = (len) => { let at = low; for (const [a, b] of mapped) { if (a - at >= len) break; at = Math.max(at, b); } if (at + len > TOP) throw new Fail("ENOMEM"); return at; };

/** Code from a file is one thing in a 64 KB, or the program's own code is; never both. */
const filed = (at, len, on) => { const { u8 } = views(); if (on) u8.fill(1, FILED + (at >>> 16), FILED + Math.ceil((at + len) / 65536)); else u8.fill(0, FILED + Math.ceil(at / 65536), FILED + ((at + len) >>> 16)); };

// ---- names ----

let cwd = begin;
const text = (at) => { const { u8 } = views(); const e = u8.indexOf(0, at); return Buffer.from(u8.slice(at, e)).toString(); };
/** Folders known to be no links: every part of every path is asked about otherwise. */
const plain = new Set(), moved = () => plain.clear();
/** A path as the program says it to where it is here; the last link followed or not. */
function real(p, follow = true, depth = 0) {
  if (depth > 40) throw new Fail("ELOOP");
  if (p === "/proc/self/exe") return root + exe;
  if (/^\/dev\/(null|zero|urandom|random|tty)$/.test(p)) return p;
  let at = "";
  const parts = p.split("/").filter((x) => x && x !== ".");
  for (let k = 0; k < parts.length; k++) {
    if (parts[k] === "..") { at = path.posix.dirname(at || "/"); if (at === "/") at = ""; continue; }
    const next = `${at}/${parts[k]}`;
    if ((k < parts.length - 1 || follow) && !plain.has(next)) {
      let to = null;
      try { to = fs.readlinkSync(root + next); } catch (e) { if (e.code === "ENOTDIR") throw e; }
      if (to === null && k < parts.length - 1) plain.add(next);
      if (to !== null) return real(path.posix.join(to.startsWith("/") ? to : `${at}/${to}`, ...parts.slice(k + 1)), follow, depth + 1);
    }
    at = next;
  }
  return root + (at || "/");
}
const full = (dir, p) => p.startsWith("/") ? p : `${dir === -100 ? cwd : fd(dir).name}/${p}`;
const find = (dir, at, follow = true) => { const p = text(at); if (!p) throw new Fail("ENOENT"); return real(full(dir | 0, p), follow); };

// ---- what a number stands for ----

const IN = 1, OUT = 4, ERR = 8, HUP = 16;
let changed = false;
class File {
  constructor(h, name, flags) { this.h = h; this.name = name; this.flags = flags; this.users = 1; this.pos = 0; this.dir = null; const s = fs.fstatSync(h); this.kind = h <= 2 ? "other" : s.isFile() ? "file" : s.isDirectory() ? "dir" : "other"; if (this.kind === "file" && flags & 0x400) this.append = true; }
  read(b, pos) { if (this.kind !== "file") return fs.readSync(this.h, b, 0, b.length, null); const n = fs.readSync(this.h, b, 0, b.length, pos ?? this.pos); if (pos === undefined) this.pos += n; return n; }
  write(b, pos) {
    if (this.kind !== "file") { let n = 0; while (n < b.length) try { n += fs.writeSync(this.h, b, n); } catch (e) { if (e.code !== "EAGAIN") throw e; } return n; }
    if (this.append) this.pos = fs.fstatSync(this.h).size;
    let n = 0; while (n < b.length) n += fs.writeSync(this.h, b, n, b.length - n, (pos ?? this.pos) + n);
    if (pos === undefined) this.pos += n; return n;
  }
  poll() { return IN | OUT; }
  stat() { return fs.fstatSync(this.h, { bigint: true }); }
  close() { if (this.h > 2) fs.closeSync(this.h); }
}
const made = (mode, size = 0) => ({ dev: 9, ino: 1, nlink: 1, mode, uid: 0, gid: 0, rdev: 0, size, blksize: 4096, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, birthtimeMs: 0 });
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
  close() { if (this.r) this.r.readers--; if (this.w) this.w.writers--; changed = true; }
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
class Timer {
  constructor(flags) { this.flags = flags; this.users = 1; this.at = Infinity; this.every = 0; this.turns = 0; }
  get due() { const t = performance.now(); return t < this.at ? 0 : this.every ? 1 + Math.floor((t - this.at) / this.every) : 1; }
  read(b) { const n = this.due; if (!n) return WAIT; this.at = this.every ? this.at + n * this.every : Infinity; new DataView(b.buffer, b.byteOffset).setBigUint64(0, BigInt(n), true); return 8; }
  poll() { return this.due ? IN : 0; }
  stat() { return made(0o600); }
  close() {}
}
class Epoll {
  constructor() { this.on = new Map(); this.users = 1; }
  ready(most) {
    const out = [];
    for (const [n, w] of this.on) {
      const f = fds[n]; if (f !== w.f) { if (!f || !w.f.users) this.on.delete(n); if (!w.f.users) continue; }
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
const fds = [], shut = new Set();
const fd = (n) => { const f = fds[n]; if (!f) throw new Fail("EBADF"); return f; };
const free = (from = 0) => { let n = from; while (fds[n]) n++; return n; };
const add = (f, from = 0, cloexec = false) => { const n = free(from); fds[n] = f; if (cloexec) shut.add(n); else shut.delete(n); return n; };
const close = (n) => { const f = fd(n); fds[n] = undefined; if (!--f.users) f.close(); };

const kinds = (s) => s;
function stat(at, s) {
  const { dv, u8 } = views(); u8.fill(0, at, at + 144);
  const q = (o, x) => dv.setBigUint64(at + o, BigInt(typeof x === "bigint" ? x : Math.trunc(x)), true), d = (o, x) => dv.setUint32(at + o, Number(x), true);
  q(0, s.dev); q(8, s.ino); q(16, s.nlink); d(24, s.mode); d(28, 0); d(32, 0); q(40, s.rdev); q(48, s.size); q(56, s.blksize); q(64, s.blocks);
  for (const [o, name] of [[72, "atime"], [88, "mtime"], [104, "ctime"]]) { const ns = s[`${name}Ns`] ?? 0n; q(o, ns / 1000000000n); q(o + 8, ns % 1000000000n); }
  return 0;
}
function statx(at, s) {
  const { dv, u8 } = views(); u8.fill(0, at, at + 256);
  const q = (o, x) => dv.setBigUint64(at + o, BigInt(x), true), d = (o, x) => dv.setUint32(at + o, Number(x), true);
  d(0, 0xfff); d(4, s.blksize); d(16, s.nlink); dv.setUint16(at + 28, Number(s.mode), true); q(32, s.ino); q(40, s.size); q(48, s.blocks);
  for (const [o, name] of [[64, "atime"], [80, "birthtime"], [96, "ctime"], [112, "mtime"]]) { const ns = s[`${name}Ns`] ?? 0n; q(o, ns / 1000000000n); d(o + 8, ns % 1000000000n); }
  d(140, s.dev);
  return 0;
}
const look = (p, follow) => { const h = real(p, follow); return (follow ? fs.statSync : fs.lstatSync)(h, { bigint: true }); };
const statAt = (dir, p, flags) => { const s = text(p); return !s && flags & 0x1000 ? fd(dir).stat() : look(full(dir | 0, s), !(flags & 0x100)); };
const vec = (at, n) => { const { dv } = views(); return Array.from({ length: n }, (_, k) => [dv.getUint32(at + k * 16, true), dv.getUint32(at + k * 16 + 8, true)]); };
const span = (at, n) => views().u8.subarray(at, at + n);
const put = (at, n, s) => { const b = Buffer.from(s); const k = Math.min(b.length, n); views().u8.set(b.subarray(0, k), at); return k; };
const block = (f, r) => { if (r === WAIT && f.flags & 0x800) throw new Fail("EAGAIN"); return r; };
const many = (f, at, n, what, pos) => { let s = 0; for (const [a, l] of vec(at, n)) { if (!l) continue; const r = f[what](span(a, l), pos === undefined ? undefined : pos + s); if (r === WAIT) return s || block(f, WAIT); s += r; if (r < l) break; } return s; };
const C = fs.constants;
const open = (dir, p, flags, mode) => {
  const name = path.posix.normalize(full(dir | 0, text(p)));
  if (name.startsWith("/proc/") && name !== "/proc/self/exe") { const v = proc(name); if (v === null) throw new Fail("ENOENT"); const f = new Pipe(stream(), null); f.r.parts.push(Buffer.from(v)); f.r.size = v.length; return add(f); }
  let f = [C.O_RDONLY, C.O_WRONLY, C.O_RDWR][flags & 3];
  for (const [bit, k] of [[0x40, "O_CREAT"], [0x80, "O_EXCL"], [0x200, "O_TRUNC"], [0x10000, "O_DIRECTORY"], [0x20000, "O_NOFOLLOW"]]) if (flags & bit) f |= C[k];
  const h = real(name, !(flags & 0x20000) && (flags & 0xc0) !== 0xc0);
  return add(new File(fs.openSync(h, f, mode & 0o777), name, flags), 0, !!(flags & 0x80000));
};
function proc(name) {
  switch (name) {
    case "/proc/self/maps": return `${low.toString(16).padStart(8, "0")}-${TOP.toString(16)} rw-p 00000000 00:00 0\n${(TOP).toString(16)}-${(TOP + STACK_SIZE).toString(16)} rw-p 00000000 00:00 0 [stack]\n`;
    case "/proc/meminfo": return "MemTotal:        4194304 kB\nMemFree:         3145728 kB\nMemAvailable:    3145728 kB\n";
    case "/proc/cpuinfo": return Array.from({ length: CPUS }, (_, k) => `processor\t: ${k}\nmodel name\t: x86\ncpu MHz\t\t: 1000\n\n`).join("");
    case "/proc/stat": return "cpu  0 0 0 0 0 0 0 0 0 0\n" + Array.from({ length: CPUS }, (_, k) => `cpu${k} 0 0 0 0 0 0 0 0 0 0\n`).join("");
    case "/proc/self/stat": return `1 (x) R 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 0 4000000000 10000 ${"0 ".repeat(28)}\n`;
  }
  return null;
}
const CPUS = +(process.env.CPUS ?? 4);
let runs = workerData.runs, ending = false;
let exe = "", threads = 0, tid = 100, handlers = new Map();

/** The numbers of the call, and of what asked. `c` is its own: a deadline is kept there. */
const calls = {
  0: (n, at, len) => { const f = fd(n); return block(f, f.read(span(at, len))); },
  1: (n, at, len) => { const f = fd(n); return block(f, f.write(span(at, len))); },
  2: (p, f, m) => open(-100, p, f, m),
  3: (n) => { close(n); return 0; },
  4: (p, at) => stat(at, look(full(-100, text(p)), true)), 6: (p, at) => stat(at, look(full(-100, text(p)), false)), 5: (n, at) => stat(at, fd(n).stat()),
  7: (at, n, ms, _4, _5, _6, c) => {
    const { dv } = views(); let k = 0;
    for (let i = 0; i < n; i++) { const a = at + i * 8, w = dv.getInt32(a, true), f = w < 0 ? null : fds[w], m = w < 0 ? 0 : f ? f.poll() & (dv.getUint16(a + 4, true) | ERR | HUP) : 32; dv.setUint16(a + 6, m, true); if (m) k++; }
    return k || until(c, ms | 0, 0);
  },
  8: (n, off, whence, _4, _5, _6, c) => { const f = fd(n); if (f.kind !== "file" && f.kind !== "dir") throw new Fail("ESPIPE"); const o = Number(c.q(6)), to = whence === 0 ? o : whence === 1 ? f.pos + o : Number(f.stat().size) + o; if (to < 0) throw new Fail("EINVAL"); f.pos = to; if (f.kind === "dir") f.dir = null; return to; },
  9: (at, len, prot, flags, n, off) => {
    len = up(len); if (!len) throw new Fail("EINVAL");
    if (!(flags & 0x10)) at = room(len); else if (at < 0x400000 || at + len > TOP + STACK_SIZE) throw new Fail("ENOMEM");
    take(at, len); clear(at, len);
    filed(at, len, !(flags & 0x20) && prot & 4 ? 1 : 0);
    if (!(flags & 0x20)) { const f = fd(n); touch(at, len); const { u8 } = views(); if (f.kind === "file") f.read(u8.subarray(at, at + len), off); }
    else if (prot & 2) touch(at, len);
    return at;
  },
  10: (at, len, prot) => { if (prot & 2) touch(at, up(len)); return 0; },
  11: (at, len) => { drop(at, up(len)); return 0; },
  12: (at) => { if (at >= least && at < least + HEAP) { if (at < brk) { views().u8.fill(0, at, brk); } brk = at; } return brk; },
  13: (n, act, old) => { const { u8 } = views(); if (old) { u8.fill(0, old, old + 32); const h = handlers.get(n); if (h) u8.set(h, old); } if (act) handlers.set(n, u8.slice(act, act + 32)); return 0; },
  14: (how, set, old) => { if (old) views().u8.fill(0, old, old + 8); return 0; },
  16: (n, what, at) => { const f = fd(n); if (what === 0x5421) { f.flags = views().u32[at >>> 2] ? f.flags | 0x800 : f.flags & ~0x800; return 0; } if (what === 0x5451) { shut.add(n); return 0; } if (what === 0x5450) { shut.delete(n); return 0; } throw new Fail("ENOTTY"); },
  17: (n, at, len, off) => fd(n).read(span(at, len), off), 18: (n, at, len, off) => fd(n).write(span(at, len), off),
  19: (n, at, k) => many(fd(n), at, k, "read"), 20: (n, at, k) => many(fd(n), at, k, "write"), 295: (n, at, k, off) => many(fd(n), at, k, "read", off), 296: (n, at, k, off) => many(fd(n), at, k, "write", off),
  21: (p) => calls[269](-100, p), 269: (dir, p, mode) => { fs.accessSync(find(dir, p), mode & 7); return 0; }, 439: (dir, p, mode) => calls[269](dir, p, mode),
  22: (at) => calls[293](at, 0), 293: (at, flags) => { const s = stream(), { i32 } = views(), x = !!(flags & 0x80000); i32[at >>> 2] = add(new Pipe(s, null, flags), 0, x); i32[(at >>> 2) + 1] = add(new Pipe(null, s, flags), 0, x); return 0; },
  53: (a, type, c, at) => { const x = stream(), y = stream(), { i32 } = views(), k = !!(type & 0x80000); i32[at >>> 2] = add(new Pipe(x, y, type), 0, k); i32[(at >>> 2) + 1] = add(new Pipe(y, x, type), 0, k); return 0; },
  25: (at, old, len, flags) => { old = up(old); len = up(len); if (len <= old) { drop(at + len, old - len); return at; } if (!(flags & 1)) throw new Fail("ENOMEM"); const to = room(len); take(to, len); clear(to, len); touch(to, len); views().u8.copyWithin(to, at, at + old); drop(at, old); return to; },
  28: (at, len, what) => { if (what === 4) clear(at, up(len)), touch(at, up(len)); return 0; },
  32: (n) => { const f = fd(n); f.users++; return add(f); }, 33: (n, to) => n === to ? (fd(n), to) : calls[292](n, to, 0),
  292: (n, to, flags) => { const f = fd(n); f.users++; if (fds[to]) close(to); fds[to] = f; if (flags & 0x80000) shut.add(to); else shut.delete(to); return to; },
  39: () => 100, 110: () => 1, 102: () => 0, 104: () => 0, 107: () => 0, 108: () => 0, 111: () => 100, 112: () => 100, 124: () => 100, 121: () => 100, 109: () => 0, 95: () => 0o22,
  118: (a, b, c) => { const { u32 } = views(); for (const x of [a, b, c]) u32[x >>> 2] = 0; return 0; }, 120: (a, b, c) => calls[118](a, b, c), 115: () => 0,
  56: (flags, stack, ptid, child, tls, _6, c) => {
    if (!(flags & 0x10000)) throw new Fail("ENOSYS");
    let n = 1; while (n < THREADS && ctl[chan(n) + TID]) n++;
    if (n === THREADS) throw new Fail("EAGAIN");
    if (n >= threads) { parentPort.postMessage({ thread: n }); threads = n + 1; }
    const { u8, r, u32 } = views(), k = chan(n), s = stateOf(n), id = ++tid;
    u8.copyWithin(s, c.s, c.s + 1024); u8.fill(0, s + 1024, s + 1024 + 16384);
    r[s / 8] = 0n; if (stack) r[s / 8 + 4] = BigInt(stack); if (flags & 0x80000) u32[(s + FS) >>> 2] = tls;
    ctl[k + TID] = id; ctl[k + RIP] = ctl[c.k + RIP]; ctl[k + CTID] = flags & 0x200000 ? child : 0;
    if (flags & 0x100000) u32[ptid >>> 2] = id; if (flags & 0x1000000) u32[child >>> 2] = id;
    Atomics.store(ctl, k + GO, 1); Atomics.notify(ctl, k + GO);
    return id;
  },
  60: (_1, _2, _3, _4, _5, _6, c) => { ctl[c.k + TID] = 0; return 0; },
  231: (code, _2, _3, _4, _5, _6, c) => { cost(); parentPort.postMessage({ exit: code & 255 }); if (runs > 1 && c.k === chan(0)) { runs--; ending = true; return 0; } return WAIT; },
  62: (pid, sig) => sig ? calls[231](128 + sig) : 0, 234: (g, t, sig) => calls[62](g, sig), 200: (t, sig) => calls[62](t, sig),
  63: (at) => { const { u8 } = views(); u8.fill(0, at, at + 390); ["Linux", "pad", "6.1.0", "#1 SMP", "x86_64"].forEach((s, k) => u8.set(Buffer.from(s), at + k * 65)); return 0; },
  72: (n, what, arg) => { const f = fd(n); switch (what) { case 0: case 1030: f.users++; return add(f, arg, what === 1030); case 1: return shut.has(n) ? 1 : 0; case 2: if (arg & 1) shut.add(n); else shut.delete(n); return 0; case 3: return f.flags & ~0x80000 | (f.kind === "file" ? 0x8000 : 0); case 4: f.flags = f.flags & 3 | arg & ~3; return 0; case 5: case 6: case 7: return 0; } throw new Fail("EINVAL"); },
  73: () => 0, 74: () => 0, 75: () => 0, 77: (n, len) => { fs.ftruncateSync(fd(n).h, len); return 0; }, 76: (p, len) => { fs.truncateSync(find(-100, p), len); return 0; }, 285: () => 0, 221: () => 0,
  217: (n, at, len) => {
    const f = fd(n), { dv, u8 } = views();
    f.dir ??= [".", ".."].map((name) => ({ name, t: 4 })).concat(fs.readdirSync(root ? real(f.name) : f.name, { withFileTypes: true }).map((d) => ({ name: d.name, t: d.isDirectory() ? 4 : d.isSymbolicLink() ? 10 : d.isFile() ? 8 : 0 })));
    let o = 0;
    while (f.pos < f.dir.length) { const d = f.dir[f.pos], b = Buffer.from(d.name), l = Math.ceil((19 + b.length + 1) / 8) * 8; if (o + l > len) { if (!o) throw new Fail("EINVAL"); break; } u8.fill(0, at + o, at + o + l); dv.setBigUint64(at + o, BigInt(f.pos + 1), true); f.pos++; dv.setBigUint64(at + o + 8, BigInt(f.pos), true); dv.setUint16(at + o + 16, l, true); u8[at + o + 18] = d.t; u8.set(b, at + o + 19); o += l; }
    return o;
  },
  79: (at, n) => { if (cwd.length + 1 > n) throw new Fail("ERANGE"); put(at, n, cwd + "\0"); return cwd.length + 1; },
  80: (p) => { const h = find(-100, p); if (!fs.statSync(h).isDirectory()) throw new Fail("ENOTDIR"); cwd = h.slice(root.length) || "/"; return 0; },
  82: (a, b) => calls[264](-100, a, -100, b), 264: (d, a, e, b) => { fs.renameSync(find(d, a, false), find(e, b, false)); moved(); return 0; }, 316: (d, a, e, b, f) => { if (f) throw new Fail("EINVAL"); return calls[264](d, a, e, b); },
  83: (p, m) => calls[258](-100, p, m), 258: (d, p, m) => { fs.mkdirSync(find(d, p), m & 0o777); return 0; },
  84: (p) => calls[263](-100, p, 0x200), 87: (p) => calls[263](-100, p, 0), 263: (d, p, f) => { const h = find(d, p, false); if (f & 0x200) { fs.rmdirSync(h); moved(); } else { if (fs.lstatSync(h).isDirectory()) throw new Fail("EISDIR"); fs.unlinkSync(h); } return 0; },
  86: (a, b) => calls[265](-100, a, -100, b, 0), 265: (d, a, e, b) => { fs.linkSync(find(d, a, false), find(e, b, false)); return 0; },
  88: (a, b) => calls[266](a, -100, b), 266: (a, d, b) => { fs.symlinkSync(text(a), find(d, b, false)); return 0; },
  89: (p, at, n) => calls[267](-100, p, at, n), 267: (d, p, at, n) => { const s = text(p); if (s === "/proc/self/exe") return put(at, n, exe); if (s.startsWith("/proc/self/fd/")) return put(at, n, fd(+s.slice(14)).name ?? "pipe:[1]"); return put(at, n, fs.readlinkSync(real(full(d | 0, s), false))); },
  90: (p, m) => { fs.chmodSync(find(-100, p), m & 0o777); return 0; }, 91: (n, m) => { fs.fchmodSync(fd(n).h, m & 0o777); return 0; }, 268: (d, p, m) => { fs.chmodSync(find(d, p), m & 0o777); return 0; }, 452: () => { throw new Fail("ENOSYS"); },
  92: () => 0, 93: () => 0, 94: () => 0, 260: () => 0,
  97: (what, at) => calls[302](0, what, 0, at), 160: () => 0,
  302: (pid, what, set, old) => { if (old) { const { dv } = views(), v = what === 3 ? BigInt(STACK_SIZE) : what === 7 ? 4096n : -1n; dv.setBigInt64(old, v, true); dv.setBigInt64(old + 8, v, true); } return 0; },
  98: (who, at) => { const u = process.cpuUsage(), { dv, u8 } = views(); u8.fill(0, at, at + 144); dv.setBigInt64(at, BigInt(Math.floor(u.user / 1e6)), true); dv.setBigInt64(at + 8, BigInt(u.user % 1e6), true); dv.setBigInt64(at + 32, 200000n, true); return 0; },
  99: (at) => { const { dv, u8 } = views(); u8.fill(0, at, at + 112); dv.setBigInt64(at, 1000n, true); dv.setBigInt64(at + 32, 4294967296n, true); dv.setBigInt64(at + 40, 3221225472n, true); dv.setUint32(at + 104, 1, true); return 0; },
  125: () => 0, 126: () => 0, 131: (ss, old) => { if (old) { const { u8, i32 } = views(); u8.fill(0, old, old + 24); i32[(old >>> 2) + 2] = 2; } return 0; }, 157: (what) => { if (what === 15 || what === 38 || what === 4) return 0; throw new Fail("EINVAL"); }, 324: () => 0, 141: () => 0, 140: () => 20, 203: () => 0, 144: () => 0, 145: () => 0, 146: () => 0, 147: () => 0, 143: () => 0, 314: () => 0, 315: () => { throw new Fail("ENOSYS"); },
  158: (what, at, _3, _4, _5, _6, c) => { const { u32 } = views(); if (what === 0x1002) u32[(c.s + FS) >>> 2] = at; else if (what === 0x1001) u32[(c.s + GS) >>> 2] = at; else throw new Fail("EINVAL"); return 0; },
  204: (pid, n, at) => { views().u8.fill(0, at, at + Math.min(n, 128)); views().u8[at] = (1 << CPUS) - 1; return 8; },
  213: () => add(new Epoll()), 291: (f) => add(new Epoll(), 0, !!(f & 0x80000)),
  229: (id, at) => { if (at) { const { dv } = views(); dv.setBigInt64(at, 0n, true); dv.setBigInt64(at + 8, 1n, true); } return 0; },
  232: (n, at, most, ms, _5, _6, c) => { const out = fd(n).ready(most); if (!out.length) return until(c, ms | 0, 0); const { dv } = views(); out.forEach(([m, d], k) => { dv.setUint32(at + k * 12, m, true); dv.setBigUint64(at + k * 12 + 4, d, true); }); return out.length; },
  281: (...a) => calls[232](...a),
  233: (n, op, w, at) => { const p = fd(n), f = fd(w), { dv } = views(); if (op === 2) { if (!p.on.delete(w)) throw new Fail("ENOENT"); return 0; } if (f.kind === "file" || f.kind === "dir") throw new Fail("EPERM"); if (op === 1 && p.on.has(w) && p.on.get(w).f === f) throw new Fail("EEXIST"); p.on.set(w, { f, events: dv.getUint32(at, true), data: dv.getBigUint64(at + 4, true) }); changed = true; return 0; },
  257: open, 262: (d, p, at, flags) => stat(at, statAt(d, p, flags)), 332: (d, p, flags, mask, at) => statx(at, statAt(d, p, flags)),
  137: (p, at) => { const { u8, dv } = views(); u8.fill(0, at, at + 120); for (const [o, x] of [[0, 0xef53n], [8, 4096n], [16, 1n << 24n], [24, 1n << 23n], [32, 1n << 23n], [40, 1n << 20n], [48, 1n << 20n], [64, 255n]]) dv.setBigInt64(at + o, x, true); return 0; }, 138: (n, at) => calls[137](0, at),
  273: () => 0, 318: (at, n) => { const { u8 } = views(); for (let k = 0; k < n; k += 65536) u8.set(crypto.randomBytes(Math.min(65536, n - k)), at + k); return n; },
  280: (d, p, at, flags) => { const { dv } = views(), t = (o) => { const ns = dv.getUint32(at + o + 8, true); return ns === 0x3fffffff ? Date.now() / 1000 : Number(dv.getBigInt64(at + o, true)) + ns / 1e9; }, a = at ? t(0) : Date.now() / 1000, m = at ? t(16) : Date.now() / 1000; if (!p) fs.futimesSync(fd(d).h, a, m); else (flags & 0x100 ? fs.lutimesSync : fs.utimesSync)(find(d, p, !(flags & 0x100)), a, m); return 0; },
  283: (id, flags) => add(new Timer(flags), 0, !!(flags & 0x80000)), 286: (n, flags, at) => { const { dv } = views(), ms = (o) => Number(dv.getBigInt64(at + o, true)) * 1000 + Number(dv.getBigInt64(at + o + 8, true)) / 1e6, f = fd(n); f.every = ms(0); const t = ms(16); f.at = t ? (flags & 1 ? t - Number(process.hrtime.bigint()) / 1e6 : t) + performance.now() : Infinity; f.turns++; changed = true; return 0; },
  284: (n) => add(new Event(n, 0)), 290: (n, flags) => add(new Event(n, flags), 0, !!(flags & 0x80000)),
  435: () => { throw new Fail("ENOSYS"); }, 425: () => { throw new Fail("ENOSYS"); }, 334: () => { throw new Fail("ENOSYS"); }, 330: () => { throw new Fail("ENOSYS"); }, 436: (a, b) => { for (let k = a; k <= Math.min(b, fds.length - 1); k++) if (fds[k]) close(k); return 0; },
  51: () => { throw new Fail("EBADF"); },
  41: () => { throw new Fail("EACCES"); },
};
/** Not yet: asked again when something changes, and by `ms` it is `over`. */
function until(c, ms, end) { if (ms === 0) return end; if (ms > 0) { c.by ??= performance.now() + ms; if (performance.now() >= c.by) return end; } return WAIT; }

const waiting = new Map(), spent = {};
const cost = () => { if (process.env.COST) { const l = Object.entries(spent).sort((a, b) => b[1][0] - a[1][0]).slice(0, 12); parentPort.postMessage({ say: `-- kernel ${l.reduce((s, [, x]) => s + x[0], 0).toFixed(0)} ms: ${l.map(([k, [ms, n]]) => `${k}:${ms.toFixed(0)}/${n}`).join(" ")}` }); } for (const k in spent) delete spent[k]; };
function answer(n, first) {
  const k = chan(n), s = stateOf(n), { r } = views(), g = s / 8;
  const c = first ? { k, s, nr: Number(r[g]), q: (i) => r[g + i], a: [7, 6, 2, 10, 8, 9].map((i) => Number(BigInt.asUintN(32, r[g + i]))) } : waiting.get(n);
  let out; const t0 = performance.now();
  const f = calls[c.nr];
  if (!f) { console.error(`-- call ${c.nr} is not known`); out = -E.ENOSYS; }
  else try { out = f(...c.a, c); } catch (e) { if (!e.code) { parentPort.postMessage({ say: `call ${c.nr}: ${e.stack}` }); parentPort.postMessage({ exit: 139 }); } out = -(E[e.code] ?? E.EINVAL); }
  const sp = spent[c.nr] ??= [0, 0]; sp[0] += performance.now() - t0; sp[1]++;
  if (out === WAIT) { waiting.set(n, c); return; }
  waiting.delete(n);
  if (trace) { let p = ""; if ([2, 4, 6, 21, 80, 87, 89].includes(c.nr)) p = text(c.a[0]); if ([257, 262, 267, 332, 269, 439].includes(c.nr)) p = text(c.a[1]); parentPort.postMessage({ say: `${ctl[k + TID]}: ${c.nr}(${c.a.map((x) => x.toString(16)).join(", ")}) ${p} = ${out < 0 ? out : out.toString(16)}` }); }
  if (c.nr !== 60) r[g] = BigInt(out);
  Atomics.store(ctl, k + SYS, 0); Atomics.notify(ctl, k + SYS);
}

// ---- the program ----

function place(file, base) {
  const b = fs.readFileSync(file), d = new DataView(b.buffer, b.byteOffset, b.length), { u8 } = views();
  if (d.getUint32(0) !== 0x7f454c46 || d.getUint16(18, true) !== 62) throw new Error(`${file} is not an x86-64 program`);
  if (d.getUint16(16, true) !== 3) base = 0;
  const q = (o) => Number(d.getBigUint64(o, true)), at = q(32), n = d.getUint16(56, true);
  let phdr = 0, end = 0, interp = null;
  for (let k = 0; k < n; k++) {
    const p = at + k * 56, type = d.getUint32(p, true);
    if (type === 3) interp = b.subarray(q(p + 8), q(p + 8) + q(p + 32) - 1).toString();
    if (type !== 1) continue;
    const off = q(p + 8), to = base + q(p + 16), len = q(p + 32), size = q(p + 40);
    u8.set(b.subarray(off, off + len), to); touch(to, size); if (d.getUint32(p + 4, true) & 1) filed(to, size, 1);
    if (at >= off && at < off + len) phdr = to + at - off;
    end = Math.max(end, to + size);
  }
  return { phdr, n, end: up(end), interp, base, entry: base + q(24) };
}
/** The same program again, as in a page where it ran before: its files' code is there, in one
 *  module, and workers wait for its threads. The main thread sees to those, between the two. */
function again() {
  Atomics.wait(ctl, AGAIN, 0);
  for (let n = 0; n < THREADS - 1; n++) ctl.fill(0, chan(n), chan(n) + 32);
  ask(ctl, TRANSLATOR, chan(THREADS - 1) + ASK, 4);
  clear(0x400000, TOP + STACK_SIZE - 0x400000); views().u8.fill(0, 0x10000, 0x10000 + THREADS * 0x8000);
  mapped.length = 0; waiting.clear(); handlers.clear(); shut.clear(); tid = 100; cwd = begin;
  for (let n = 3; n < fds.length; n++) if (fds[n]) close(n);
  ctl[AGAIN] = 0; parentPort.postMessage({ packed: true });
  Atomics.wait(ctl, AGAIN, 0); again.threads = ctl[AGAIN]; ctl[AGAIN] = 0;
  parentPort.postMessage({ start: true });
  start();
}
function start() {
  const { u8, dv, r } = views();
  let name = argv[0];
  if (!name.includes("/")) name = env.find((x) => x.startsWith("PATH=")).slice(5).split(":").map((d) => `${d}/${name}`).find((p) => { try { return fs.existsSync(real(p)); } catch { return false; } }) ?? name;
  const file = real(full(-100, name)); exe = file.slice(root.length);
  const p = place(file, 0x400000);
  brk = least = p.end; low = Math.ceil((least + HEAP) / 65536) * 65536;
  let from = p, base = 0;
  if (p.interp) { const f = real(p.interp); base = low; from = place(f, base); take(base, from.end - base); }
  let sp = TOP + STACK_SIZE;
  const put = (s) => { const x = Buffer.from(s + "\0"); sp -= x.length; u8.set(x, sp); return sp; };
  const own = put(name), rnd = (sp -= 16, u8.set(crypto.randomBytes(16), sp), sp), platform = put("x86_64");
  const words = [argv.length, ...argv.map(put), 0, ...env.map(put), 0];
  words.push(...[[3, p.phdr], [4, 56], [5, p.n], [6, PAGE], [7, base], [8, 0], [9, p.entry], [11, 0], [12, 0], [13, 0], [14, 0], [15, platform], [16, 0x178bfbff], [17, 100], [23, 0], [25, rnd], [31, own], [0, 0]].flat());
  sp = Math.floor((sp - words.length * 8) / 16) * 16;
  words.forEach((w, k) => dv.setBigUint64(sp + k * 8, BigInt(w), true));
  const s = stateOf(0), k = chan(0);
  r[s / 8 + 4] = BigInt(sp); dv.setUint32(s + MXCSR, 0x1f80, true);
  ctl[k + RIP] = from.entry; ctl[k + TID] = 100; threads = again.threads ?? workerData.threads;
  Atomics.store(ctl, k + GO, 1); Atomics.notify(ctl, k + GO);
}
for (const n of [0, 1, 2]) fds[n] = new File(n, ["/dev/stdin", "/dev/stdout", "/dev/stderr"][n], n ? 1 : 0);
try { start(); } catch (e) { parentPort.postMessage({ say: e.message }); parentPort.postMessage({ exit: 127 }); }
for (;;) {
  if (ending) { ending = false; again(); }
  const bell = Atomics.load(ctl, KERNEL);
  for (let n = 0; n < THREADS; n++) if (Atomics.load(ctl, chan(n) + SYS) === 1 && !waiting.has(n)) { answer(n, true); }
  let by = Infinity;
  for (;;) {
    const again = changed; changed = false;
    for (const n of [...waiting.keys()]) { const c = waiting.get(n); if (again || c.by <= performance.now()) answer(n, false); }
    if (!changed) break;
  }
  for (const c of waiting.values()) if (c.by < by) by = c.by;
  for (const f of fds) if (f instanceof Timer && f.at < by) { by = f.at; }
  if (waiting.size && fds.some((f) => f instanceof Timer && f.due)) changed = true;
  if (changed || ending) continue;
  Atomics.wait(ctl, KERNEL, bell, by === Infinity ? Infinity : Math.max(0, by - performance.now()));
}
