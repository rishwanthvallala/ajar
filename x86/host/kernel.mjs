// The worker that is Linux: files, pipes, memory, threads, processes. One question at a time;
// one that has to wait is asked again whenever something has changed.
import fs from "node:fs";
import { files, live } from "./files.mjs";
import { Keep, disk } from "./keep.mjs";
import crypto from "node:crypto";
import { workerData, parentPort } from "node:worker_threads";
import { reader } from "./image.mjs";
import { ADDRESS, net } from "./net.mjs";
import { Tty, ROWS, COLS } from "./tty.mjs";
import { AGAIN, SAVE, ASK, TRANSLATOR, MODULES, ask, make, FILED, TABLES, mark, SPIN, DIR, OWNER, STATS, over, chan, stateOf, SYS, GO, RIP, CTID, TID, USED, SIGNAL, ALARM, FUTEX, END, OVER, LIVE, KERNEL, SLOTS, THREADS, FS, GS, MXCSR, FOUND, POKE, WHERE, COMMON, MADE, NULLS, ALL, X87, X87_END, zero } from "./shared.mjs";

const { ctl, argv, env: begun, root, cwd: begin, trace, image } = workerData;
const UID = workerData.uid, HOST = begun.find((x) => x.startsWith("HOSTNAME="))?.slice(9) ?? "pad";
const E = { EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, ENOEXEC: 8, EBADF: 9, ECHILD: 10, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EBUSY: 16, EEXIST: 17, EXDEV: 18, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, EMFILE: 24, ENOTTY: 25, ESPIPE: 29, EPIPE: 32, ERANGE: 34, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40, EAFNOSUPPORT: 97, EOPNOTSUPP: 95, EIO: 5, ENXIO: 6, ENODEV: 19, ENOTSOCK: 88, EDESTADDRREQ: 89, EMSGSIZE: 90, EPROTOTYPE: 91, ESOCKTNOSUPPORT: 94, EADDRINUSE: 98, EADDRNOTAVAIL: 99, ENETUNREACH: 101, ECONNRESET: 104, EISCONN: 106, ENOTCONN: 107, ETIMEDOUT: 110, ECONNREFUSED: 111, ENODATA: 61 };
const PAGE = 4096, up = (n) => Math.ceil(n / PAGE) * PAGE;
const TOP = 0xe8000000, STACK_SIZE = 8 << 20, HEAP = 256 << 20;
const WAIT = Symbol("wait"), GONE = Symbol("gone");
class Fail extends Error { constructor(code) { super(code); this.code = code; } }

// ---- who asks: a process, and the memory it is in ----

/** A memory with its translator and its threads' workers. `fork` copies one, `exec` begins one,
 *  and after `vfork` two processes are in one until then. */
class Space {
  /** `key`: what is in it (files.mjs, `tag`). */
  constructor(exe, key, got = Space.room(), guard = false, nulls = 0) {
    this.id = ++Space.last; this.exe = exe; this.key = key; this.users = 1;
    Object.assign(this, got);
    this.brk = this.least = this.low = 0; this.mapped = []; this.shared = []; this.areas = []; this.at = new Set(); this.own[LIVE] = 1;
    this.nulls = nulls ||= +(process.env.NULLS ?? 0); this.guard = guard || !!process.env.GUARD; if (this.guard) { pool(); key += " guarded"; } else if (nulls === NULLS) key += " nulls";
    parentPort.postMessage({ space: { id: this.id, exe, key, guard: this.guard ? ALL : nulls, common: this.guard ? common : undefined, memory: this.memory, own: this.own, code: this.code } });
  }
  /** What one is made of, used before or new. A browser has room for some only (WebKit on a machine of 12 GB for
   *  8), and is slow to take one back: then, if there is time to `wait`, one whose workers are about to leave it. */
  static room(wait = 40) {
    for (let k = 0; ; k++) {
      const old = dead.findIndex((s) => !Atomics.load(s.own, LIVE));
      if (old >= 0) { const s = dead.splice(old, 1)[0]; s.wipe(); const { memory, views, zeros, own, code, used } = s; return { memory, views, zeros, own, code, used }; }
      try { const memory = new WebAssembly.Memory({ initial: 65536, maximum: 65536, shared: true }); return { memory, views: over(memory), zeros: zero(memory), used: new Uint8Array(65536), ...make() }; } catch { if (k >= wait) throw new Fail("ENOMEM"); }
      Atomics.wait(never, 0, 0, 50);
    }
  }
  /** Nobody is in it any more. */
  leave() { if (--this.users) return; for (const a of this.areas.splice(0)) release(a); for (const t of threads) if (t?.m === this) threads[t.n] = null; parentPort.postMessage({ end: this.id }); this.own[OVER] = 1; Atomics.add(this.own, TRANSLATOR, 1); Atomics.notify(this.own, TRANSLATOR);
    // A new one costs what a small program does, and the browser is slow to take back an old one
    this.size = this.used.reduce((n, x) => n + x, 0) * 65536 + this.brk - this.least; if (this.size >= 512 << 20) return;
    dead.push(this); while (dead.length > 20 || dead.reduce((n, s) => n + s.size, 0) > 1024 << 20) dead.shift();
  }
  /** As new, now that its workers have all left it. */
  wipe() {
    // Above `brk` there is nothing: it is cleared when it goes down
    this.zeros(0, 0x400000); if (this.brk > 0x400000) this.zeros(0x400000, this.brk - 0x400000); this.zeros(TOP, STACK_SIZE); this.zeros(FILED, 65536 * 4);
    for (let k = 0; k < 65536; k++) if (this.used[k]) this.zeros(k * 65536, 65536);
    this.used.fill(0); this.own.fill(0, OWNER, OWNER + this.own[STATS + 4] + 1); this.own.fill(0, 0, DIR + this.own[MODULES] * 3);
  }
}
/** Memories that nobody is in any more, to be used again. */
const dead = [], never = new Int32Array(new SharedArrayBuffer(4)); // and nobody rings it
Space.last = 0; Space.threads = 1;
/** What processes have in common: one memory for all that do, and `areas` of it, in their order. One that a single process
 *  has is only its own yet, in its own memory at the same address: it is `live` when it is here. A process for which
 *  that matters is `guarded`, and slower for it: so it is made so when it forks, or comes to have what another may have. */
let common = null; const areas = [], FROM = COMMON + 4096, END_COMMON = 2 ** 32 - 65536;
const pool = () => common ??= new WebAssembly.Memory({ initial: -COMMON >>> 16, maximum: -COMMON >>> 16, shared: true });
const inCommon = (at, n) => new Uint8Array(pool().buffer, at - COMMON, n);
/** Room for `len`; null if there is none. Nobody has it yet. */
function area(len) {
  let at = FROM, k = 0; for (; k < areas.length && areas[k].at - at < len; k++) at = areas[k].at + areas[k].len;
  if (at + len > END_COMMON) return null; const a = { at, len, users: 0, live: false, node: null }; areas.splice(k, 0, a); return a;
}
/** Its bytes are in common from now on: `b`, or none. */
function bring(a, b) { const to = inCommon(a.at, a.len); for (let k = 0; k < a.len; k += 65536) to.set(NONE.subarray(0, Math.min(65536, a.len - k)), k); if (b) to.set(b); a.live = true; }
function release(a) { if (--a.users) return; areas.splice(areas.indexOf(a), 1); if (a.node) { a.node.data = a.node.data.slice(0, a.node.len); a.node.area = null; } }
/** Can it be made guarded? Of one with more threads they would all have to stand still at once. */
const single = (p = P) => p.count === 1 && p.m.users === 1;
/** From the call `c` on, the process is a guarded one: what it has goes to another memory, and its one thread with it.
 *  Gives the call as the new thread's, who is still to be told what came of it: `go`. */
function guard(c) {
  const was = M, t = c.t, x = copied(M, Number(c.q(4)), true); x.shared = was.shared.splice(0);
  for (const a of was.areas) if (!a.live) bring(a, was.views().u8.subarray(a.at, a.at + a.len));
  const n = thread(P, x, c, 0, 0, t.tid); Object.assign(n, { mask: t.mask, alt: t.alt, was: t.was, pending: t.pending }); for (const a of alarms.values()) if (a.t === t) a.t = n;
  stop([t]); bound.forEach((b, k) => { if (b?.m === was) { bound[k] = null; over1(k, was); } }); P.m = M = x; T = n; was.leave();
  const { r } = views(), g = n.s / 8; P.wanted = false; return { ...c, n: n.n, t: n, k: chan(n.n), s: n.s, q: (i) => r[g + i], fresh: true };
}
function go(c, out) { if (out !== undefined) views().r[c.s / 8] = BigInt(out); ctl[c.k + ALARM] = due(c.t) ? 1 : 0; begin1(c.t, 0); return GONE; }
/** Somebody is to have what only `p` has yet: it is to be guarded from its next call on, or from the one it waits in. */
function want(p) {
  if (p.wanted) return; const t = threads.find((t) => t?.p === p), c = waiting.get(t.n);
  if (!c) { p.wanted = true; rouse(t); return; }
  const was = [P, M, T]; P = p; M = p.m; T = t; waiting.delete(t.n); const own = guard(c); waiting.set(own.n, own); [P, M, T] = was;
}
/** Memory that others may have: [where, and the call, if that is another's now], or null if it can only be the process's own.
 *  `mine`: an area there is, or what makes one; `known`: others can find it, by a name or a number. */
function shareable(c, len, known, find) {
  if (known && !M.guard && !single()) return null; const a = find(); if (!a) return null;
  if (known && !M.guard) c = guard(c); a.users++; M.areas.push(a);
  if (M.guard) { if (!a.live) bring(a); } else { clear(a.at, a.len); touch(a.at, a.len); }
  return [a.at, c];
}
class Process {
  constructor(parent) { this.pid = ++last; this.parent = parent; this.m = null; this.fds = []; this.shut = new Set(); this.cwd = begin; this.handlers = new Map(); this.pending = []; this.status = null; this.children = new Set(); this.session = parent?.session ?? this.pid; this.since = Date.now(); this.args = parent?.args ?? []; this.vars = parent?.vars ?? [];
    /** Real, effective and saved: the user's three, and the group's. */
    this.ids = parent ? parent.ids.slice() : [UID, UID, UID, UID, UID, UID]; this.groups = parent?.groups ?? [];
    this.group = parent?.group ?? this.pid; this.held = null; this.stopped = 0; this.news = 0; }
}
let last = 0, P = null, M = null, T = null; // the last number given; who asks now
const threads = [], processes = new Map();
const views = () => M.views();

// ---- memory ----

const touch = (at, len) => M.used.fill(1, at >>> 16, Math.ceil((at + len) / 65536));
const clear = (at, len) => { const { u8 } = views(), end = at + len; for (let k = at >>> 16; k * 65536 < end; k++) if (M.used[k]) { const a = Math.max(at, k * 65536), b = Math.min(end, (k + 1) * 65536); M.zeros(a, b - a); if (b - a === 65536) M.used[k] = 0; } };
/** What was written to a file by way of memory, to the file. It is told when that is given back, or
 *  asked for: nobody sees it before, and another process with the same file not at all. */
function keep(s, from = s.at, to = s.at + s.len) {
  const at = s.off + from - s.at, n = Math.min(to - from, s.node.len - at); if (n <= 0) return; const b = views().u8.subarray(from, from + n), was = s.node.bytes.subarray(at, at + n);
  if (Buffer.from(b.buffer, b.byteOffset, n).compare(was, 0, n)) s.node.write(b.slice(), at);
}
function unmap(at, len) {
  for (const s of M.shared.splice(0)) {
    const a = Math.max(at, s.at), b = Math.min(at + len, s.at + s.len); if (a >= b) { M.shared.push(s); continue; } keep(s, a, b);
    if (s.at < a) M.shared.push({ ...s, len: a - s.at }); if (b < s.at + s.len) M.shared.push({ ...s, at: b, len: s.at + s.len - b, off: s.off + b - s.at });
  }
}
const drop = (at, len) => { for (let k = M.mapped.length - 1; k >= 0; k--) { const [a, b] = M.mapped[k]; if (b <= at) break; if (a >= at + len) continue; const keep = []; if (a < at) keep.push([a, at]); if (b > at + len) keep.push([at + len, b]); M.mapped.splice(k, 1, ...keep); } };
const take = (at, len) => { drop(at, len); let k = M.mapped.length; while (k > 0 && M.mapped[k - 1][0] > at) k--; if (k && M.mapped[k - 1][1] === at) M.mapped[k - 1][1] = at + len; else M.mapped.splice(k, 0, [at, at + len]); };
const room = (len) => { let at = M.low; for (const [a, b] of M.mapped) { if (a - at >= len) break; at = Math.max(at, b); } if (at + len > TOP) throw new Fail("ENOMEM"); return at; };

/** Code from a file is one thing in a 64 KB, or the program's own code is; never both. */
const filed = (at, len, what) => { const { i32 } = views(), F = FILED >>> 2; if (what) i32.fill(mark(what), F + (at >>> 16), F + Math.ceil((at + len) / 65536)); else i32.fill(0, F + Math.ceil(at / 65536), F + ((at + len) >>> 16)); };
/** A Go program has a table of its own kind, in a section with a name: where, and 1 more to say so. */
function golang(b, d, q) {
  const at = q(40), n = d.getUint16(60, true), names = at + d.getUint16(62, true) * 64; if (!n || at + n * 64 > b.length) return null;
  for (let k = 0; k < n; k++) { const s = at + k * 64, x = q(names + 24) + d.getUint32(s, true); let e = x; while (b[e]) e++; if (Buffer.from(b.slice(x, e)).toString().endsWith(".gopclntab")) return q(s + 16) + 1; }
  return null;
}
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
  if (head === null) head = golang(b, d, q);
  if (base === null || head === null) return;
  // In place of what was there before
  let n = 0;
  for (let k = 0; k < u32[T]; k++) { const e = T + 1 + k * 3; if (u32[e] < at + len && at < u32[e + 1]) continue; u32.copyWithin(T + 1 + n * 3, e, e + 3); n++; }
  if (n < 5000) { u32.set([at, at + len, base + head], T + 1 + n * 3); n++; }
  u32[T] = n;
}

// ---- names ----

const text = (at) => { if (M.guard && at >= COMMON) { const b = inCommon(at, END_COMMON - at); return Buffer.from(b.slice(0, b.indexOf(0))).toString(); } const { u8 } = views(); const e = u8.indexOf(0, at); return Buffer.from(u8.slice(at, e)).toString(); };
/** A piece of an unpacked layer, and a file of a folder's by its hash: a page has its own ways (node.mjs). */
const layers = new Map(), part = fs.part ?? ((file, at, len) => { let h = layers.get(file); if (h === undefined) layers.set(file, h = fs.openSync(file)); const b = new Uint8Array(len); for (let n = 0; n < len;) { const k = fs.readSync(h, b, n, len - n, at + n); if (!k) throw new Fail("EIO"); n += k; } return b; });
const vfs = files(root, {
  from: image && reader(image.tree, (n) => n.b ? part(image.layers[n.b[0]], n.b[1], n.s) : fs.whole(image.at + n.h, n.s)),
  owner: [UID, UID], asks: () => ({ ids: P ? [P.ids[1], P.ids[4]] : [UID, UID], may: allowed }),
});
/** Whether who asks may: 4 read, 2 write, 1 go through or run. Root may, but for running what nobody may. */
function allowed(n, bits) {
  if (!P) return true; const [, u, , , g] = P.ids; if (!u) return !(bits & 1) || n.isDir || !!(n.mode & 0o111);
  return ((n.uid === u ? n.mode >> 6 : n.gid === g || P.groups.includes(n.gid) ? n.mode >> 3 : n.mode) & bits) === bits;
}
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
  /** A socket of this machine's is a pipe to it: it could ask it for nothing. */
  stat() { const s = fs.fstatSync(this.h, { bigint: true }); if ((Number(s.mode) & 0o170000) === 0o140000) s.mode = 0o010600n; return s; }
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
  close() { if (this.node.flocks?.delete(this)) changed = true; }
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
const close = (n) => { const f = fd(n); P.fds[n] = undefined; unlock(P, f.node); if (!--f.users) f.close(); };

const kinds = (s) => s;
function stat(at, s) {
  const { dv, u8 } = views(); u8.fill(0, at, at + 144);
  const q = (o, x) => dv.setBigUint64(at + o, BigInt(typeof x === "bigint" ? x : Math.trunc(x)), true), d = (o, x) => dv.setUint32(at + o, Number(x), true);
  q(0, s.dev); q(8, s.ino); q(16, s.nlink); d(24, s.mode); d(28, s.uid ?? UID); d(32, s.gid ?? UID); q(40, s.rdev); q(48, s.size); q(56, s.blksize); q(64, s.blocks);
  for (const [o, name] of [[72, "atime"], [88, "mtime"], [104, "ctime"]]) { const ns = s[`${name}Ns`] ?? 0n; q(o, ns / 1000000000n); q(o + 8, ns % 1000000000n); }
  return 0;
}
function statx(at, s) {
  const { dv, u8 } = views(); u8.fill(0, at, at + 256);
  const q = (o, x) => dv.setBigUint64(at + o, BigInt(x), true), d = (o, x) => dv.setUint32(at + o, Number(x), true);
  d(0, 0xfff); d(4, s.blksize); d(16, s.nlink); d(20, s.uid ?? UID); d(24, s.gid ?? UID); dv.setUint16(at + 28, Number(s.mode), true); q(32, s.ino); q(40, s.size); q(48, s.blocks);
  for (const [o, name] of [[64, "atime"], [80, "birthtime"], [96, "ctime"], [112, "mtime"]]) { const ns = s[`${name}Ns`] ?? 0n; q(o, ns / 1000000000n); d(o + 8, ns % 1000000000n); }
  d(140, s.dev);
  return 0;
}
const look = (p, follow) => vfs.get(p, follow);
const statAt = (dir, p, flags) => { const s = text(p); return !s && flags & 0x1000 ? fd(dir).stat() : look(full(dir | 0, s), !(flags & 0x100)); };
const vec = (at, n) => { const { dv } = views(); return Array.from({ length: n }, (_, k) => [dv.getUint32(at + k * 16, true), dv.getUint32(at + k * 16 + 8, true)]); };
const span = (at, n) => M.guard && at >= COMMON ? inCommon(at, n) : views().u8.subarray(at, at + n);
const put = (at, n, s) => { const b = Buffer.from(s); const k = Math.min(b.length, n); views().u8.set(b.subarray(0, k), at); return k; };
const block = (f, r) => { if (r === WAIT && f.flags & 0x800) throw new Fail("EAGAIN"); return r; };
/** Of a file, by process: who has which bytes. One that closes any of its numbers for it has none. */
function locked(f, what, at) {
  const { dv } = views(), all = f.node ? f.node.locks ??= [] : [], type = dv.getInt16(at, true), from = Number(dv.getBigInt64(at + 8, true)) + [0, f.pos, f.node?.len ?? 0][dv.getInt16(at + 2, true)], len = Number(dv.getBigInt64(at + 16, true)), to = len ? from + len : Infinity;
  const on = (l) => l.from < to && from < l.to, other = type !== 2 && all.find((l) => l.p !== P && on(l) && (type === 1 || l.type === 1));
  if (what === 5) { if (!other) dv.setInt16(at, 2, true); else { dv.setInt16(at, other.type, true); dv.setInt16(at + 2, 0, true); dv.setBigInt64(at + 8, BigInt(other.from), true); dv.setBigInt64(at + 16, other.to === Infinity ? 0n : BigInt(other.to - other.from), true); dv.setInt32(at + 24, other.p.pid, true); } return 0; }
  if (other) { if (what === 6) throw new Fail("EAGAIN"); return WAIT; }
  for (const l of all.splice(0)) { if (l.p !== P || !on(l)) { all.push(l); continue; } if (l.from < from) all.push({ ...l, to: from }); if (l.to > to) all.push({ ...l, from: to }); }
  if (type !== 2) all.push({ p: P, type, from, to }); changed = true; return 0;
}
const unlock = (p, node) => { if (node?.locks?.length) { node.locks = node.locks.filter((l) => l.p !== p); changed = true; } };
const chmod = (n, m) => { if (!n) throw new Fail("EINVAL"); if (P.ids[1] && n.uid !== P.ids[1]) throw new Fail("EPERM"); n.mode = n.mode & ~0o7777 | m & 0o7777; vfs.changed(); return 0; };
const chown = (n, u, g) => {
  if (!n) return 0; u |= 0; g |= 0; const [, e, , , eg] = P.ids;
  if (e && (n.uid !== e || u !== -1 && u !== e || g !== -1 && g !== eg && !P.groups.includes(g))) throw new Fail("EPERM");
  vfs.changed(); if (u !== -1) n.uid = u; if (g !== -1) n.gid = g; if (n.isFile && e) n.mode &= ~0o6000; return 0;
};
/** Its user's three from 0 on, or its group's from 3 on: -1 leaves one. Who is not root may only be who they were. */
const become = (from, to) => { const was = P.ids.slice(from, from + 3); to = to.slice(0, 3).map((x) => x | 0); if (P.ids[1] && to.some((x) => x !== -1 && !was.includes(x))) throw new Fail("EPERM"); to.forEach((x, k) => { if (x !== -1) P.ids[from + k] = x; }); return 0; };
const many = (f, at, n, what, pos) => { let s = 0; for (const [a, l] of vec(at, n)) { if (!l) continue; const r = f[what](span(a, l), pos === undefined ? undefined : pos + s); if (r === WAIT) return s || block(f, WAIT); s += r; if (r < l) break; } return s; };
/** A pipe with a name: whoever opens one end waits for the other. */
function fifo(node, flags, c) {
  const how = flags & 3, s = node.pipe ??= stream();
  if (!c.fifo) { if (how === 1 && flags & 0x800 && !s.readers) throw new Fail("ENXIO"); c.fifo = new Pipe(how === 1 ? null : s, how ? s : null, flags); c.fifo.kind = "fifo"; c.seen = [s.opened ?? 0]; s.opened = (s.opened ?? 0) + 1; changed = true; }
  if (how === 2 || flags & 0x800 || (how ? s.readers : s.writers) || s.opened > c.seen[0] + 1) return add(c.fifo, 0, !!(flags & 0x80000));
  return WAIT;
}
const open = (dir, p, flags, mode, _5, _6, c) => {
  if (c?.fifo) return fifo(c.node, flags, c);
  const name = full(dir | 0, text(p));
  if (name === "/proc/self/exe") return add(new File(vfs.get(M.exe), M.exe, flags), 0, !!(flags & 0x80000));
  if (!text(p)) throw new Fail("ENOENT");
  // One of its own by number: what is open there, again. Links to it are followed first: a log may be one
  let own = name; for (let k = 0; k < 9 && !OWN.test(own); k++) { let n; try { n = vfs.get(own, false); } catch { break; } if (!n.isLink) break; const to = n.to.toString(); own = to.startsWith("/") ? to : `${own.slice(0, own.lastIndexOf("/"))}/${to}`; }
  const which = OWN.exec(own);
  if (which) { const f = (which[1] === "self" || !which[1] ? P : whose(+which[1])).fds[+which[2]]; if (!f) throw new Fail("ENOENT"); if (f.kind === "file" || f.kind === "dir") return add(new File(f.node, f.name, flags & ~0x40), 0, !!(flags & 0x80000)); f.users++; return add(f, 0, !!(flags & 0x80000)); }
  const { node, path } = vfs.open(name, flags, mode & ~(P.umask ?? 0o22));
  if ((node.mode & 0o170000) === 0o010000) { c.node = node; return fifo(node, flags, c); }
  if ((node.mode & 0o170000) === 0o140000) throw new Fail("ENXIO");
  if (node.special === "tty") { if (!tty) throw new Fail("ENXIO"); return add(new Screen("/dev/pts/0", flags), 0, !!(flags & 0x80000)); }
  return add(new File(node, path, flags), 0, !!(flags & 0x80000));
};
const OWN = /^\/(?:proc\/(self|\d+)|dev)\/fd\/(\d+)$/;
const names = (o) => new Map(Object.entries(o).map(([k, v]) => [k, typeof v === "function" ? v : () => live.file(() => v)])), said = (make) => () => live.file(make);
/** A process as /proc has it. */
function told(p) {
  const exe = p.m?.exe ?? "", comm = (exe.split("/").pop() || "x").slice(0, 15), state = () => p.status !== null ? "Z" : p.stopped ? "T" : threads.some((t) => t?.p === p && !waiting.has(t.n)) ? "R" : "S", parent = () => p.parent?.pid ?? 0;
  const size = () => { let n = 0; for (const x of p.m?.used ?? []) n += x; return n * 16; }; // pages
  const stat = () => { const s = size(); return `${p.pid} (${comm}) ${state()} ${parent()} ${p.group} ${p.session} ${tty ? 0x8800 : 0} ${tty ? tty.group : -1} 0 0 0 0 0 0 0 0 0 20 0 ${p.count ?? 1} 0 ${Math.round((p.since - BORN) / 10)} ${s * 4096} ${s} 4294967295 ${"0 ".repeat(26)}0\n`; };
  const all = {
    stat: said(stat), comm: `${comm}\n`, cmdline: p.args.map((a) => a + "\0").join(""), environ: p.vars.map((a) => a + "\0").join(""), statm: said(() => `${size()} ${size()} 0 0 0 ${size()} 0\n`),
    status: said(() => `Name:\t${comm}\nUmask:\t${(p.umask ?? 0o22).toString(8).padStart(4, "0")}\nState:\t${{ R: "R (running)", S: "S (sleeping)", T: "T (stopped)", Z: "Z (zombie)" }[state()]}\nTgid:\t${p.pid}\nPid:\t${p.pid}\nPPid:\t${parent()}\nTracerPid:\t0\nUid:\t${[...p.ids.slice(0, 3), p.ids[1]].join("\t")}\nGid:\t${[...p.ids.slice(3), p.ids[4]].join("\t")}\nFDSize:\t64\nGroups:\t${p.groups.join(" ")} \nVmPeak:\t${size() * 4} kB\nVmSize:\t${size() * 4} kB\nVmRSS:\t${size() * 4} kB\nThreads:\t${p.count ?? 1}\nSigPnd:\t0000000000000000\nSigBlk:\t0000000000000000\nSigIgn:\t0000000000000000\nSigCgt:\t0000000000000000\nCapEff:\t${p.ids[1] ? "0000000000000000" : "00000000a80425fb"}\nCpus_allowed:\t${((1 << CPUS) - 1).toString(16)}\nCpus_allowed_list:\t0-${CPUS - 1}\n`),
    maps: said(() => proc("/proc/self/maps")), cgroup: "0::/\n", mounts: MOUNTS, mountinfo: "1 0 0:1 / / rw - overlay overlay rw\n", limits: "Limit                     Soft Limit           Hard Limit           Units     \nMax open files            4096                 4096                 files     \n", oom_score_adj: "0\n", loginuid: "4294967295",
    cwd: () => live.link(p.cwd), root: () => live.link("/"),
    fd: () => live.dir(() => new Map(p.fds.map((f, n) => f && [`${n}`, () => live.link(f.name ?? "pipe:[1]")]).filter(Boolean))),
    task: () => live.dir(() => new Map(threads.filter((t) => t?.p === p).map((t) => [`${t.tid}`, () => live.dir(() => names({ stat: said(stat), comm: `${comm}\n` }))]))),
  };
  if (exe) all.exe = () => live.link(exe);
  return live.dir(() => names(all));
}
const BORN = Date.now(), MOUNTS = "overlay / overlay rw,relatime 0 0\nproc /proc proc rw 0 0\ndevtmpfs /dev tmpfs rw 0 0\n";
if (root) vfs.get("/").put("proc", live.dir(() => {
  const out = names({
    self: () => live.link(`${P.pid}`), "thread-self": () => live.link(`${P.pid}/task/${P.pid}`), mounts: () => live.link("self/mounts"), version: "Linux version 6.1.0 (pad) #1 SMP\n", filesystems: "nodev\tproc\n\toverlay\n", swaps: "Filename\tType\tSize\tUsed\tPriority\n", cmdline: "\n",
    uptime: said(() => { const s = ((Date.now() - BORN) / 1000).toFixed(2); return `${s} ${s}\n`; }), loadavg: said(() => `0.00 0.00 0.00 1/${processes.size} ${last}\n`), stat: said(() => proc("/proc/stat")), meminfo: said(() => proc("/proc/meminfo")), cpuinfo: said(() => proc("/proc/cpuinfo")), vmstat: "pgpgin 0\npgpgout 0\npswpin 0\npswpout 0\n",
    sys: () => live.dir(() => names({ kernel: () => live.dir(() => names({ hostname: `${HOST}\n`, osrelease: "6.1.0\n", ostype: "Linux\n", pid_max: "32768\n", "threads-max": "500\n", ngroups_max: "65536\n", cap_last_cap: "40\n", random: () => live.dir(() => names({ uuid: said(() => { const h = Buffer.from(crypto.randomBytes(16)).toString("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}\n`; }), boot_id: "6d0c9f0e-1f6b-4a57-9d3c-2f8f6b1d7c11\n", entropy_avail: "256\n" })) })), vm: () => live.dir(() => names({ overcommit_memory: "1\n", max_map_count: "262144\n" })), net: () => live.dir(() => names({ core: () => live.dir(() => names({ somaxconn: "4096\n" })) })), fs: () => live.dir(() => names({ "file-max": "65536\n", "nr_open": "65536\n" })) })),
  });
  for (const p of processes.values()) out.set(`${p.pid}`, () => told(p));
  return out;
}));
function proc(name) {
  switch (name) {
    case "/proc/self/maps": return `${M.low.toString(16).padStart(8, "0")}-${TOP.toString(16)} rw-p 00000000 00:00 0\n${(TOP).toString(16)}-${(TOP + STACK_SIZE).toString(16)} rw-p 00000000 00:00 0 [stack]\n`;
    case "/proc/meminfo": return "MemTotal:        4194304 kB\nMemFree:         3145728 kB\nMemAvailable:    3145728 kB\nBuffers:               0 kB\nCached:                0 kB\nSwapCached:            0 kB\nActive:                0 kB\nInactive:              0 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\nShmem:                 0 kB\nSlab:                  0 kB\nSReclaimable:          0 kB\n";
    case "/proc/cpuinfo": return Array.from({ length: CPUS }, (_, k) => `processor\t: ${k}\nmodel name\t: x86\ncpu MHz\t\t: 1000\n\n`).join("");
    case "/proc/stat": return [CPUS, ...Array(CPUS).fill(1)].map((n, k) => { const t = Math.round((Date.now() - BORN) / 10) + 1, busy = Math.min(Math.round(performance.now() / 10), t); return `cpu${k ? k - 1 : " "} ${busy} 0 0 ${t * n - busy} 0 0 0 0 0 0\n`; }).join("") + `intr 0\nctxt 0\nbtime ${Math.round(BORN / 1000)}\nprocesses ${last}\nprocs_running 1\nprocs_blocked 0\n`;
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
  2: (p, f, m, _4, _5, _6, c) => open(-100, p, f, m, 0, 0, c), 133: (p, m) => calls[259](-100, p, m), 259: (d, p, m) => { const k = m & 0o170000; if (k && k !== 0o100000 && k !== 0o010000) throw new Fail("EPERM"); vfs.make(name(d, p), (k || 0o100000) | m & 0o7777 & ~(P.umask ?? 0o22)); return 0; },
  3: (n) => { close(n); return 0; },
  4: (p, at) => stat(at, look(full(-100, text(p)), true)), 6: (p, at) => stat(at, look(full(-100, text(p)), false)), 5: (n, at) => stat(at, fd(n).stat()),
  7: (at, n, ms, _4, _5, _6, c) => {
    const { dv } = views(); let k = 0;
    for (let i = 0; i < n; i++) { const a = at + i * 8, w = dv.getInt32(a, true), f = w < 0 ? null : P.fds[w], m = w < 0 ? 0 : f ? f.poll() & (dv.getUint16(a + 4, true) | ERR | HUP) : 32; dv.setUint16(a + 6, m, true); if (m) k++; }
    return k || until(c, ms | 0, 0);
  },
  8: (n, off, whence, _4, _5, _6, c) => { const f = fd(n); if (f.kind !== "file" && f.kind !== "dir") throw new Fail("ESPIPE"); const o = Number(c.q(6)), to = whence === 0 ? o : whence === 1 ? f.pos + o : Number(f.stat().size) + o; if (to < 0) throw new Fail("EINVAL"); f.pos = to; if (f.kind === "dir") f.dir = null; return to; },
  9: (at, len, prot, flags, n, off, c) => {
    len = up(len); if (!len) throw new Fail("EINVAL");
    if (flags & 1 && !(flags & 0x10)) {
      const node = flags & 0x20 ? null : fd(n).node, ours = node && fd(n).name?.startsWith("/dev/shm/") && !off;
      const x = !node ? shareable(c, len, false, () => area(len)) : ours && shareable(c, len, true, () => {
        if (node.area && node.area.len >= len) return node.area; if (node.area) return null;
        const a = area(len); if (!a) return null; bring(a, node.bytes.subarray(0, Math.min(len, node.len))); node.area = a; a.node = node; node.data = inCommon(a.at, a.len); return a;
      });
      if (x) return x[1] === c ? x[0] : go(x[1], x[0]);
    }
    if (!(flags & 0x10)) at = room(len); else if (at < 0x400000 || at + len > TOP + STACK_SIZE) throw new Fail("ENOMEM");
    unmap(at, len); take(at, len); clear(at, len);
    filed(at, len, !(flags & 0x20) && prot & 4 ? `${fd(n).node.special ?? fd(n).node.tag}@${off - at}` : null);
    if (!(flags & 0x20)) { const f = fd(n); touch(at, len); const { u8 } = views(); if (f.kind === "file") { f.read(u8.subarray(at, at + len), off); if (prot & 4 && !f.node.special) tabled(f.node.bytes.subarray(0, f.node.len), off, at, len); } }
    else if (prot & 2) touch(at, len);
    if (flags & 1 && !(flags & 0x20) && fd(n).kind === "file" && fd(n).flags & 2) M.shared.push({ at, len, node: fd(n).node, off });
    return at;
  },
  10: (at, len, prot) => { if (prot & 2) touch(at, up(len)); return 0; },
  11: (at, len) => { if (at >= COMMON) { const k = M.areas.findIndex((a) => a.at === at && a.len <= up(len)); if (k >= 0) release(M.areas.splice(k, 1)[0]); return 0; } unmap(at, up(len)); drop(at, up(len)); return 0; }, 26: (at, len) => { for (const s of M.shared) if (s.at < at + len && at < s.at + s.len) keep(s); return 0; },
  12: (at) => { if (at >= M.least && at < M.least + HEAP) { if (at < M.brk) { views().u8.fill(0, at, M.brk); } M.brk = at; } return M.brk; },
  16: (n, what, at) => { const f = fd(n); if (what === 0x5421) { f.flags = views().u32[at >>> 2] ? f.flags | 0x800 : f.flags & ~0x800; return 0; } if (what === 0x5452) return 0; if (what === 0x5451) { P.shut.add(n); return 0; } if (what === 0x5450) { P.shut.delete(n); return 0; } if (f.ioctl) return f.ioctl(what, at); if (what === 0x541b && f.r) { views().i32[at >>> 2] = f.r.size; return 0; } throw new Fail("ENOTTY"); },
  327: (n, at, k, off, _5, flags) => (off === 0xffffffff ? calls[19](n, at, k) : calls[295](n, at, k, off)), 328: (n, at, k, off) => (off === 0xffffffff ? calls[20](n, at, k) : calls[296](n, at, k, off)),
  17: (n, at, len, off) => fd(n).read(span(at, len), off), 18: (n, at, len, off) => fd(n).write(span(at, len), off),
  19: (n, at, k) => many(fd(n), at, k, "read"), 20: (n, at, k) => many(fd(n), at, k, "write"), 295: (n, at, k, off) => many(fd(n), at, k, "read", off), 296: (n, at, k, off) => many(fd(n), at, k, "write", off),
  21: (p, mode) => calls[269](-100, p, mode), 269: (dir, p, mode) => { if (!allowed(find(dir, p), mode & 7)) throw new Fail("EACCES"); return 0; }, 439: (dir, p, mode) => calls[269](dir, p, mode),
  22: (at) => calls[293](at, 0), 293: (at, flags) => { const s = stream(), { i32 } = views(), x = !!(flags & 0x80000); i32[at >>> 2] = add(new Pipe(s, null, flags), 0, x); i32[(at >>> 2) + 1] = add(new Pipe(null, s, flags | 1), 0, x); return 0; },
  25: (at, old, len, flags) => { old = up(old); len = up(len); if (at >= COMMON) { if (len <= old) return at; throw new Fail("ENOMEM"); } if (len <= old) { drop(at + len, old - len); return at; } if (!(flags & 1)) throw new Fail("ENOMEM"); const to = room(len); take(to, len); clear(to, len); touch(to, len); views().u8.copyWithin(to, at, at + old); drop(at, old); return to; },
  28: (at, len, what) => { if (what === 4 && at < COMMON) clear(at, up(len)), touch(at, up(len)); return 0; },
  32: (n) => { const f = fd(n); f.users++; return add(f); }, 33: (n, to) => n === to ? (fd(n), to) : calls[292](n, to, 0),
  292: (n, to, flags) => { const f = fd(n); f.users++; if (P.fds[to]) close(to); P.fds[to] = f; if (flags & 0x80000) P.shut.add(to); else P.shut.delete(to); return to; },
  39: () => P.pid, 110: () => P.parent?.pid ?? 1, 102: () => P.ids[0], 104: () => P.ids[3], 107: () => P.ids[1], 108: () => P.ids[4], 122: () => P.ids[1], 123: () => P.ids[4],
  105: (u) => become(0, P.ids[1] ? [-1, u, -1] : [u, u, u]), 106: (g) => become(3, P.ids[1] ? [-1, g, -1] : [g, g, g]), 117: (...a) => become(0, a), 119: (...a) => become(3, a),
  113: (r, e) => become(0, [r, e, r !== -1 || e !== -1 ? e === -1 ? P.ids[1] : e : -1]), 114: (r, e) => become(3, [r, e, r !== -1 || e !== -1 ? e === -1 ? P.ids[4] : e : -1]),
  116: (n, at) => { if (P.ids[1]) throw new Fail("EPERM"); const { u32 } = views(); P.groups = Array.from({ length: n }, (_, k) => u32[(at >>> 2) + k]); return 0; },
  115: (n, at) => { if (n && n < P.groups.length) throw new Fail("EINVAL"); if (n) P.groups.forEach((g, k) => { views().u32[(at >>> 2) + k] = g; }); return P.groups.length; },
  111: () => P.group, 121: (pid) => whose(pid).group, 109: (pid, to) => { const p = whose(pid); p.group = to || p.pid; return 0; }, 112: () => { P.group = P.session = P.pid; return P.pid; }, 124: (pid) => whose(pid).session,
  95: (m) => { const was = P.umask ?? 0o22; P.umask = m & 0o777; return was; },
  118: (...a) => { a.slice(0, 3).forEach((x, k) => { views().u32[x >>> 2] = P.ids[k]; }); return 0; }, 120: (...a) => { a.slice(0, 3).forEach((x, k) => { views().u32[x >>> 2] = P.ids[3 + k]; }); return 0; },
  56: (flags, stack, ptid, child, tls, _6, c) => {
    if (c.child) return c.child.held ? WAIT : c.child.pid;
    if (flags & 0x10000) { const t = thread(P, M, c, flags & 0x80000 ? tls : 0, stack); P.count++; return begin1(t, flags, ptid, child); }
    if (!(flags & 0x100) && !(flags & 0x4000) && M.areas.length && !M.guard && single()) { const own = guard(c); return go(own, calls[56](flags, stack, ptid, child, tls, 0, own)); }
    // First what there may be none of: then there is no half a process
    const m = flags & 0x100 ? M : copied(M, Number(c.q(4))), p = new Process(P); p.fds = P.fds.slice(); for (const f of p.fds) if (f) f.users++;
    p.shut = new Set(P.shut); p.cwd = P.cwd; p.umask = P.umask; p.handlers = new Map(P.handlers); P.children.add(p); processes.set(p.pid, p);
    p.m = m; if (flags & 0x100) M.users++;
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
  // Memory by a key. Of one that nobody else has yet, as of any, it is the process's own until it forks
  29: (key, len, flags) => { for (const [id, g] of segments) if (key && g.key === key) { if ((flags & 0x600) === 0x600) throw new Fail("EEXIST"); if (up(len) > g.len) throw new Fail("EINVAL"); return id; } if (key && !(flags & 0x200)) throw new Fail("ENOENT"); const id = ++segment; segments.set(id, { key, len: up(len), area: null }); return id; },
  30: (id, at, _3, _4, _5, _6, c) => {
    const g = segments.get(id); if (!g) throw new Fail("EINVAL"); const had = g.area?.users;
    if (had && !g.area.live && !M.areas.includes(g.area)) { const p = [...processes.values()].find((p) => p.m?.areas.includes(g.area)); if (!p || !single(p)) throw new Fail("ENOMEM"); want(p); if (!g.area.live) return WAIT; }
    const x = shareable(c, g.len, !!had, () => had ? g.area : g.area = area(g.len)); if (!x) throw new Fail("ENOMEM"); return x[1] === c ? x[0] : go(x[1], x[0]);
  },
  67: (at) => { const k = M.areas.findIndex((a) => a.at === at); if (k < 0) throw new Fail("EINVAL"); release(M.areas.splice(k, 1)[0]); return 0; },
  31: (id, what, at) => { const g = segments.get(id); if (!g) throw new Fail("EINVAL"); if (what === 0) segments.delete(id); else if (what === 2) { const { u8, dv } = views(); u8.fill(0, at, at + 112); dv.setUint32(at + 48, g.len, true); dv.setUint32(at + 88, g.area?.users ?? 0, true); } return 0; },
  62: (pid, sig) => { pid |= 0; const to = pid > 0 ? [processes.get(pid)] : [...processes.values()].filter((p) => p.status === null && (pid === -1 ? p.pid !== first : p.group === (pid ? -pid : P.group))); if (!to[0]) throw new Fail("ESRCH"); for (const p of to) if (p.status === null) send(p, sig); return P.status === null ? 0 : GONE; },
  234: (g, id, sig) => { const t = threads.find((t) => t?.tid === id); if (!t) throw new Fail("ESRCH"); send(t.p, sig, t, -6); return P.status === null ? 0 : GONE; }, 200: (id, sig) => calls[234](0, id, sig),
  13: (n, act, old) => { const { u8 } = views(); if (old) { u8.fill(0, old, old + 32); const h = P.handlers.get(n); if (h) u8.set(h, old); } if (act) P.handlers.set(n, u8.slice(act, act + 32)); return 0; },
  14: (how, set, old, _4, _5, _6, c) => { const { dv } = views(), t = c.t, was = t.mask; if (set) { const m = dv.getBigUint64(set, true); t.mask = (how === 0 ? was | m : how === 1 ? was & ~m : m) & ~0x40100n; } if (old) dv.setBigUint64(old, was, true); return 0; },
  15: (_1, _2, _3, _4, _5, _6, c) => { back(c); return GONE; },
  34: (_1, _2, _3, _4, _5, _6, c) => WAIT,
  127: (at, _2, _3, _4, _5, _6, c) => { let m = 0n; for (const x of [...c.t.pending, ...P.pending]) m |= 1n << BigInt(x.sig - 1); views().dv.setBigUint64(at, m, true); return 0; },
  130: (at, _2, _3, _4, _5, _6, c) => { if (c.t.was === null) { c.t.was = c.t.mask; c.t.mask = views().dv.getBigUint64(at, true) & ~0x40100n; } return WAIT; },
  131: (ss, old, _3, _4, _5, _6, c) => { const { u8, i32 } = views(), was = c.t.alt; if (old) { u8.fill(0, old, old + 24); if (was) u8.set(was, old); else i32[(old >>> 2) + 2] = 2; } if (ss) c.t.alt = i32[(ss >>> 2) + 2] & 2 ? null : u8.slice(ss, ss + 24); return 0; },
  63: (at) => { const { u8 } = views(); u8.fill(0, at, at + 390); ["Linux", HOST, "6.1.0", "#1 SMP", "x86_64"].forEach((s, k) => u8.set(Buffer.from(s), at + k * 65)); return 0; },
  72: (n, what, arg) => { const f = fd(n); switch (what) { case 0: case 1030: f.users++; return add(f, arg, what === 1030); case 1: return P.shut.has(n) ? 1 : 0; case 2: if (arg & 1) P.shut.add(n); else P.shut.delete(n); return 0; case 3: return f.flags & ~0x80000 | (f.kind === "file" ? 0x8000 : 0); case 4: f.flags = f.flags & 3 | arg & ~3; return 0; case 5: case 6: case 7: return locked(f, what, arg); case 8: case 9: case 10: case 11: case 1032: return 0; case 1031: return 65536; } throw new Fail("EINVAL"); },
  73: (n, how) => { const f = fd(n), all = f.node ? f.node.flocks ??= new Map() : new Map(), kind = how & 3; if (how & 8) { all.delete(f); changed = true; return 0; } for (const [g, k] of all) if (g !== f && (k === 2 || kind === 2)) { if (how & 4) throw new Fail("EAGAIN"); return WAIT; } all.set(f, kind); return 0; }, 74: () => 0, 75: () => 0, 77: (n, len) => { fd(n).node.cut(len); return 0; }, 76: (p, len) => { find(-100, p).cut(len); return 0; }, 285: (n, mode, _3, _4, _5, _6, c) => { if (mode & ~1) throw new Fail("EOPNOTSUPP"); const f = fd(n).node, to = Number(c.q(2) + c.q(10)); if (!mode && f.size < to) f.cut(to); return 0; }, 277: () => 0, 221: () => 0,
  217: (n, at, len) => {
    const f = fd(n), { dv, u8 } = views();
    f.dir ??= [".", ".."].map((name) => ({ name, t: 4 })).concat([...f.node.list.keys()].map((name) => { const n = f.node.get(name); return { name, t: n.isDir ? 4 : n.isLink ? 10 : n.isFile ? 8 : 2 }; }));
    let o = 0;
    while (f.pos < f.dir.length) { const d = f.dir[f.pos], b = Buffer.from(d.name), l = Math.ceil((19 + b.length + 1) / 8) * 8; if (o + l > len) { if (!o) throw new Fail("EINVAL"); break; } u8.fill(0, at + o, at + o + l); dv.setBigUint64(at + o, BigInt(f.pos + 1), true); f.pos++; dv.setBigUint64(at + o + 8, BigInt(f.pos), true); dv.setUint16(at + o + 16, l, true); u8[at + o + 18] = d.t; u8.set(b, at + o + 19); o += l; }
    return o;
  },
  79: (at, n) => { if (P.cwd.length + 1 > n) throw new Fail("ERANGE"); put(at, n, P.cwd + "\0"); return P.cwd.length + 1; },
  81: (n) => { const f = fd(n); if (f.kind !== "dir") throw new Fail("ENOTDIR"); P.cwd = f.name; return 0; },
  80: (p) => { const w = vfs.walk(name(-100, p)); if (!w.node) throw new Fail("ENOENT"); if (!w.node.isDir) throw new Fail("ENOTDIR"); P.cwd = w.path; return 0; },
  82: (a, b) => calls[264](-100, a, -100, b), 264: (d, a, e, b) => { vfs.rename(name(d, a), name(e, b)); return 0; }, 316: (d, a, e, b, f) => { if (f) throw new Fail("EINVAL"); return calls[264](d, a, e, b); },
  83: (p, m) => calls[258](-100, p, m), 258: (d, p, m) => { vfs.mkdir(name(d, p), m & ~(P.umask ?? 0o22)); return 0; },
  84: (p) => calls[263](-100, p, 0x200), 87: (p) => calls[263](-100, p, 0), 263: (d, p, f) => { if (f & 0x200) vfs.rmdir(name(d, p)); else vfs.unlink(name(d, p)); return 0; },
  86: (a, b) => calls[265](-100, a, -100, b, 0), 265: (d, a, e, b) => { vfs.link(name(d, a), name(e, b)); return 0; },
  88: (a, b) => calls[266](a, -100, b), 266: (a, d, b) => { vfs.symlink(text(a), name(d, b)); return 0; },
  89: (p, at, n) => calls[267](-100, p, at, n), 267: (d, p, at, n) => { const s = text(p); if (s === "/proc/self/exe") return put(at, n, M.exe); if (/^\/(proc\/self|dev)\/fd\//.test(s)) return put(at, n, fd(+s.slice(s.lastIndexOf("/") + 1)).name ?? "pipe:[1]"); return put(at, n, vfs.readlink(full(d | 0, s))); },
  90: (p, m) => chmod(find(-100, p), m), 91: (n, m) => chmod(fd(n).node, m), 268: (d, p, m) => chmod(find(d, p), m), 452: () => { throw new Fail("ENOSYS"); },
  92: (p, u, g) => chown(find(-100, p), u, g), 93: (n, u, g) => chown(fd(n).node, u, g), 94: (p, u, g) => chown(find(-100, p, false), u, g), 260: (d, p, u, g, f) => chown(!text(p) && f & 0x1000 ? fd(d).node : find(d, p, !(f & 0x100)), u, g),
  97: (what, at) => calls[302](0, what, 0, at), 160: () => 0,
  302: (pid, what, set, old) => { if (old) { const { dv } = views(), v = what === 3 ? BigInt(STACK_SIZE) : what === 7 ? 4096n : -1n; dv.setBigInt64(old, v, true); dv.setBigInt64(old + 8, v, true); } return 0; },
  98: (who, at) => { const u = process.cpuUsage(), { dv, u8 } = views(); u8.fill(0, at, at + 144); dv.setBigInt64(at, BigInt(Math.floor(u.user / 1e6)), true); dv.setBigInt64(at + 8, BigInt(u.user % 1e6), true); dv.setBigInt64(at + 32, 200000n, true); return 0; },
  99: (at) => { const { dv, u8 } = views(); u8.fill(0, at, at + 112); dv.setBigInt64(at, 1000n, true); dv.setBigInt64(at + 32, 4294967296n, true); dv.setBigInt64(at + 40, 3221225472n, true); dv.setUint32(at + 104, 1, true); return 0; },
  125: (head, at) => { const { u32 } = views(), v = u32[head >>> 2], n = v === 0x19980330 ? 1 : 2; if (![0x19980330, 0x20071026, 0x20080522].includes(v)) { u32[head >>> 2] = 0x20080522; if (at) throw new Fail("EINVAL"); return 0; } if (at) { u32.fill(0, at >>> 2, (at >>> 2) + n * 3); if (!P.ids[1]) u32[at >>> 2] = u32[(at >>> 2) + 1] = 0xa80425fb; } return 0; }, 126: () => 0, 157: (what, a) => { const { u32, u8 } = views(); switch (what) { case 1: P.grave = a; return 0; case 2: u32[a >>> 2] = P.grave ?? 0; return 0; case 3: case 7: return what === 3 ? 1 : 0; case 4: case 8: case 15: case 24: case 28: case 35: case 36: case 38: case 47: case 59: return 0; case 16: u8.fill(0, a, a + 16); put(a, 15, (M.exe.split("/").pop() ?? "").slice(0, 15)); return 0; case 23: return a <= 40 ? 1 : (() => { throw new Fail("EINVAL"); })(); case 27: case 39: return 0; } throw new Fail("EINVAL"); }, 324: () => 0, 141: () => 0, 140: () => 20, 203: () => 0, 144: () => 0, 145: () => 0, 146: () => 0, 147: () => 0, 143: () => 0, 314: () => 0, 315: () => { throw new Fail("ENOSYS"); },
  158: (what, at, _3, _4, _5, _6, c) => { const { u32 } = views(); if (what === 0x1002) u32[(c.s + FS) >>> 2] = at; else if (what === 0x1001) u32[(c.s + GS) >>> 2] = at; else throw new Fail("EINVAL"); return 0; },
  204: (pid, n, at) => { views().u8.fill(0, at, at + Math.min(n, 128)); views().u8[at] = (1 << CPUS) - 1; return 8; },
  213: () => add(new Epoll()), 291: (f) => add(new Epoll(), 0, !!(f & 0x80000)),
  229: (id, at) => { if (at) { const { dv } = views(); dv.setBigInt64(at, 0n, true); dv.setBigInt64(at + 8, 1n, true); } return 0; },
  232: (n, at, most, ms, _5, _6, c) => { const out = fd(n).ready(most); if (!out.length) return until(c, ms | 0, 0); const { dv } = views(); out.forEach(([m, d], k) => { dv.setUint32(at + k * 12, m, true); dv.setBigUint64(at + k * 12 + 4, d, true); }); return out.length; },
  281: (n, at, most, ms, mask, _6, c) => masked(c, mask, () => calls[232](n, at, most, ms, 0, 0, c)),
  271: (at, n, time, mask, _5, _6, c) => { const { dv } = views(); return masked(c, mask, () => calls[7](at, n, time ? Math.ceil(Number(dv.getBigInt64(time, true)) * 1000 + Number(dv.getBigInt64(time + 8, true)) / 1e6) : -1, 0, 0, 0, c)); },
  233: (n, op, w, at) => { const p = fd(n), f = fd(w), { dv } = views(); if (op === 2) { if (!p.on.delete(w)) throw new Fail("ENOENT"); return 0; } if (f.kind === "file" || f.kind === "dir") throw new Fail("EPERM"); if (op === 1 && p.on.has(w) && p.on.get(w).f === f) throw new Fail("EEXIST"); p.on.set(w, { f, events: dv.getUint32(at, true), data: dv.getBigUint64(at + 4, true) }); changed = true; return 0; },
  257: open, 262: (d, p, at, flags) => stat(at, statAt(d, p, flags)), 332: (d, p, flags, mask, at) => statx(at, statAt(d, p, flags)),
  137: (p, at) => { const { u8, dv } = views(); u8.fill(0, at, at + 120); for (const [o, x] of [[0, 0xef53n], [8, 4096n], [16, 1n << 24n], [24, 1n << 23n], [32, 1n << 23n], [40, 1n << 20n], [48, 1n << 20n], [64, 255n]]) dv.setBigInt64(at + o, x, true); return 0; }, 138: (n, at) => calls[137](0, at),
  273: () => 0, 318: (at, n) => { random(span(at, n)); return n; },
  280: (d, p, at, flags) => {
    const { dv } = views(), n = p ? find(d, p, !(flags & 0x100)) : fd(d).node, t = Date.now(), set = (o, k) => { const ns = at ? dv.getUint32(at + o + 8, true) : 0x3fffffff; if (ns !== 0x3ffffffe) n[k] = ns === 0x3fffffff ? BigInt(t) * 1000000n : dv.getBigInt64(at + o, true) * 1000000000n + BigInt(ns); };
    set(0, "atimeNs"); set(16, "mtimeNs"); vfs.changed(); return 0;
  },
  283: (id, flags) => add(new Timer(flags), 0, !!(flags & 0x80000)), 286: (n, flags, at) => { const { dv } = views(), ms = (o) => Number(dv.getBigInt64(at + o, true)) * 1000 + Number(dv.getBigInt64(at + o + 8, true)) / 1e6, f = fd(n); f.every = ms(0); const t = ms(16); f.at = t ? (flags & 1 ? t - Number(process.hrtime.bigint()) / 1e6 : t) + performance.now() : Infinity; f.turns++; changed = true; return 0; },
  289: (n, at, _3, flags) => { const mask = views().dv.getBigUint64(at, true); if ((n | 0) === -1) return add(new Signals(mask, flags), 0, !!(flags & 0x80000)); fd(n).mask = mask; return n; }, 282: (n, at) => calls[289](n, at, 8, 0),
  37: (sec) => { const a = alarms.get(P), left = a ? Math.ceil((a.at - performance.now()) / 1000) : 0; if (sec) alarms.set(P, { at: performance.now() + sec * 1000, every: 0 }); else alarms.delete(P); return left; },
  222: (clock, at, out, _4, _5, _6, c) => {
    const { dv } = views(), how = at ? dv.getInt32(at + 12, true) : 0, id = P.timers = (P.timers ?? 0) + 1, t = how === 4 ? threads.find((t) => t?.tid === dv.getInt32(at + 16, true)) : null; if (how === 4 && !t) throw new Fail("EINVAL");
    alarms.set(`${P.pid}/${id}`, { p: P, id, t, sig: how === 1 ? 0 : at ? dv.getInt32(at + 8, true) : 14, value: at ? dv.getBigUint64(at, true) : BigInt(id), at: Infinity, every: 0, clock }); dv.setInt32(out, id, true); return 0;
  },
  223: (id, flags, at, old) => { const a = alarms.get(`${P.pid}/${id}`), { dv } = views(); if (!a) throw new Fail("EINVAL"); if (old) calls[224](id, old); const ms = (o) => Number(dv.getBigInt64(at + o, true)) * 1000 + Number(dv.getBigInt64(at + o + 8, true)) / 1e6, t = ms(16); a.every = ms(0); a.at = !t ? Infinity : flags & 1 ? performance.now() + t - (a.clock === 0 ? Date.now() : Number(process.hrtime.bigint()) / 1e6) : performance.now() + t; return 0; },
  224: (id, at) => { const a = alarms.get(`${P.pid}/${id}`), { dv } = views(); if (!a) throw new Fail("EINVAL"); const tell = (o, ms) => { dv.setBigInt64(at + o, BigInt(Math.floor(ms / 1000)), true); dv.setBigInt64(at + o + 8, BigInt(Math.round(ms % 1000 * 1e6)), true); }; tell(0, a.every); tell(16, a.at === Infinity ? 0 : Math.max(0.000001, a.at - performance.now())); return 0; },
  225: () => 0, 226: (id) => { if (!alarms.delete(`${P.pid}/${id}`)) throw new Fail("EINVAL"); return 0; },
  309: (cpu, node) => { const { u32 } = views(); if (cpu) u32[cpu >>> 2] = 0; if (node) u32[node >>> 2] = 0; return 0; },
  36: (what, at) => { if (what) throw new Fail("EINVAL"); const { dv } = views(), a = alarms.get(P), tell = (o, ms) => { const us = Math.max(0, Math.round(ms * 1000)); dv.setBigInt64(at + o, BigInt(Math.floor(us / 1e6)), true); dv.setBigInt64(at + o + 8, BigInt(us % 1e6), true); }; tell(0, a?.every ?? 0); tell(16, a ? a.at - performance.now() : 0); return 0; },
  38: (what, at, old) => { if (what) throw new Fail("EINVAL"); if (old) calls[36](what, old); const { dv } = views(), ms = (o) => Number(dv.getBigInt64(at + o, true)) * 1000 + Number(dv.getBigInt64(at + o + 8, true)) / 1000, t = ms(16); if (t) alarms.set(P, { at: performance.now() + t, every: ms(0) }); else alarms.delete(P); return 0; },
  284: (n) => add(new Event(n, 0)), 290: (n, flags) => add(new Event(n, flags), 0, !!(flags & 0x80000)),
  435: () => { throw new Fail("ENOSYS"); }, 425: () => { throw new Fail("ENOSYS"); }, 334: () => { throw new Fail("ENOSYS"); }, 330: () => { throw new Fail("ENOSYS"); }, 436: (a, b) => { for (let k = a; k <= Math.min(b, P.fds.length - 1); k++) if (P.fds[k]) close(k); return 0; },
  40: (to, from, at, len) => { const a = fd(from), b = fd(to), { dv } = views(); if (!a.node?.isFile) throw new Fail("EINVAL"); const pos = at ? Number(dv.getBigInt64(at, true)) : a.pos, x = new Uint8Array(Math.min(len, 65536)), n = a.read(x, pos); if (!n) return 0; const k = b.write(x.subarray(0, n)); if (k === WAIT) return block(b, WAIT); if (at) dv.setBigInt64(at, BigInt(pos + k), true); else a.pos = pos + k; return k; },
  ...Object.fromEntries(Array.from({ length: 12 }, (_, k) => [188 + k, () => { throw new Fail("EOPNOTSUPP"); }])),
};
const sockets = net({ WAIT, Fail, Pipe, stream, made, change: () => { changed = true; }, fd, add, views, span, vec, until: (...a) => until(...a), block, vfs, named: (p) => full(-100, Buffer.from([...p].map((c) => c.charCodeAt(0))).toString()), who: () => [P.pid, P.ids[1], P.umask ?? 0o22, P.ids[4]] });
Object.assign(calls, sockets.calls);
/** `f`, with other signals put off while it waits than else: those at `mask`, if it has any. */
function masked(c, mask, f) {
  const t = c.t; if (mask && t.was === null) { t.was = t.mask; t.mask = views().dv.getBigUint64(mask, true) & ~0x40100n; }
  let out; try { out = f(); } finally { if (mask && out !== WAIT && !due(t)) { t.mask = t.was; t.was = null; } }
  return out;
}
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
  const f = calls[c.nr], back = M.guard && lend(c.a);
  if (!f) { if (!strange.has(c.nr)) { strange.add(c.nr); console.error(`-- call ${c.nr} is not known`); } out = -E.ENOSYS; }
  else try { out = f(...c.a, c); } catch (e) { if (!e.code) { parentPort.postMessage({ say: `call ${c.nr}: ${e.stack}` }); parentPort.postMessage({ exit: 139 }); } out = -(E[e.code] ?? E.EINVAL); if (e.code === "EPIPE" && !c.quiet) { send(P, 13, t); if (P.status !== null) out = GONE; } }
  if (back) back();
  const sp = spent[c.nr] ??= [0, 0]; sp[0] += performance.now() - t0; sp[1]++;
  if (out === WAIT) { if (P.wanted && single()) { const own = guard(c); waiting.set(own.n, own); changed = true; return; } if (c.firm || !due(t)) { waiting.set(n, c); return; } out = -E.EINTR; }
  waiting.delete(n);
  if (trace) parentPort.postMessage({ say: `${t.tid}: ${c.nr}(${c.a.map((x) => x.toString(16)).join(", ")}) ${said} = ${out === GONE ? "" : out < 0 ? out : out.toString(16)}` });
  if (out === GONE) return;
  if (P.wanted && single() && c.nr !== 60) return void go(guard(c), out);
  if (c.fresh) return void go(c, out);
  if (c.nr !== 60) { r[g] = BigInt(out); if (due(t)) into(t, out === -E.EINTR ? c.nr : -1); }
  done(k);
}
/** What a call is pointed to may be in common, and the calls look into the process's own memory: there it is
 *  lent, and what they change of it goes back. (Of what is long, `span` knows itself.) */
function lend(a) {
  const list = a.filter((x) => x >= FROM && x < END_COMMON); if (!list.length) return null; const { u8 } = M.views();
  const was = list.map((x) => { const n = Math.min(1024, END_COMMON - x), b = inCommon(x, n).slice(); u8.set(b, x); M.used[x >>> 16] = M.used[(x + n - 1) >>> 16] = 1; return [x, b]; });
  return () => { for (const [x, b] of was) { const to = inCommon(x, b.length); for (let k = 0; k < b.length; k++) if (u8[x + k] !== b[k]) to[k] = u8[x + k]; } };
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
function send(p, sig, t = null, code = 0, timer = null) {
  if (!sig) return;
  if (sig === 18) resume(p);
  const what = about(p, sig), all = threads.filter((x) => x?.p === p);
  if (what === "none" && !(t ? [t] : all).every((x) => has(x.mask, sig))) return;
  const list = (t ?? p).pending; if (!list.some((x) => x.sig === sig)) list.push({ sig, code, timer, pid: P?.pid ?? 0 });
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
/** One it brought on itself, at `rip`: it cannot be put off. */
function force(t, sig, rip, at) { const h = about(t.p, sig); if (typeof h === "string" || has(t.mask, sig)) return end(t.p, sig); t.pending.unshift({ sig, code: at === undefined ? 128 : 1, pid: 0, timer: null, at }); into(t); }
const flagsOf = (t) => { const { u32 } = t.m.views(), F = (t.s + 384) >>> 2; return [0, 2, 6, 7, 11, 10].reduce((f, b, k) => f | (u32[F + k] & 1) << b, 0x202); };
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
  dv.setBigUint64(mc + 128, BigInt(ctl[k + RIP] >>> 0), true); dv.setUint32(mc + 136, flagsOf(t), true); dv.setUint16(mc + 144, 0x33, true); dv.setBigUint64(mc + 184, BigInt(fp >>> 0), true);
  dv.setBigUint64(uc + 296, t.was ?? t.mask, true); t.was = null;
  dv.setInt32(info, x.sig, true); dv.setInt32(info + 8, x.code, true); dv.setInt32(info + 16, x.pid, true); if (x.at !== undefined) { dv.setBigUint64(info + 16, BigInt(x.at), true); dv.setBigUint64(mc + 152, 4n, true); dv.setBigUint64(mc + 160, 14n, true); dv.setBigUint64(mc + 176, BigInt(x.at), true); } if (x.timer) { dv.setInt32(info + 16, x.timer.id, true); dv.setBigUint64(info + 24, x.timer.value, true); }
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
  { const f = dv.getUint32(mc + 136, true), { u32 } = views(), F = (t.s + 384) >>> 2; [0, 2, 6, 7, 11, 10].forEach((b, k) => { u32[F + k] = f >> b & 1; }); }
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
  u8.fill(0, s + POKE, s + X87); u8.fill(0, s + (c ? X87_END : X87), s + 1024 + 16384); m.at.add(i);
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
function copied(m, sp, guard = m.guard) {
  const x = new Space(m.exe, m.key, undefined, guard, m.nulls), from = m.views().u8, to = x.views().u8;
  const copy = (a, b) => { for (let k = a, e; k < b; k = e) { e = Math.min(b, (Math.floor(k / 65536) + 1) * 65536); const c = Buffer.from(from.buffer, k, e - k); if (c.compare(NONE, 0, e - k)) to.set(c, k); } };
  x.brk = m.brk; x.least = m.least; x.low = m.low; x.mapped = m.mapped.map((r) => r.slice()); x.used.set(m.used); for (const a of m.areas) { a.users++; x.areas.push(a); }
  copy(TABLES, 0x400000); copy(FILED, FILED + 65536 * 4); copy(0x400000, m.brk); copy(sp < TOP ? TOP : (sp - 256 & ~63) >>> 0, TOP + STACK_SIZE);
  for (const [a, b] of m.mapped) for (let k = a >>> 16; k < b / 65536; k++) if (m.used[k]) copy(Math.max(a, k * 65536), Math.min(b, (k + 1) * 65536));
  return x;
}
/** To the worker of thread `n`, in `m`: it is over. Wherever it waits, it is woken. */
function over1(n, m) {
  const k = chan(n), at = Atomics.load(ctl, k + FUTEX);
  Atomics.store(ctl, k + END, 1);
  for (const [a, w, v] of [[ctl, k + SYS, 0], [ctl, k + GO, -1], [ctl, k + ALARM, 1], [m.own, k + ASK, 0]]) { Atomics.store(a, w, v); Atomics.notify(a, w); }
  if (at) wake(m, at);
}
const wake = (m, at) => m.guard && at >= COMMON ? Atomics.notify(new Int32Array(common.buffer), at - COMMON >>> 2) : Atomics.notify(m.views().i32, at >>> 2);
/** The workers of these are over, whatever they were doing. */
function stop(list) {
  for (const t of list) { waiting.delete(t.n); pokes.delete(t); threads[t.n] = null; t.m.at.delete(t.i); bound[t.n] = null; over1(t.n, t.m); }
  parentPort.postMessage({ stop: list.map((t) => t.n) });
}
function leave(p) {
  const m = p.m; if (m.users === 1) { const was = M; M = m; for (const s of m.shared) keep(s); M = was; } p.m = null; stop(threads.filter((t) => t?.p === p));
  if (p.held) { p.held = null; changed = true; }
  if (m.users === 1) bound.forEach((b, n) => { if (b?.m === m) { bound[n] = null; over1(n, m); } });
  m.leave();
}
const untimed = (p) => { alarms.delete(p); for (const [k, a] of alarms) if (a.p === p) alarms.delete(k); };
function end(p, status) {
  if (p.status !== null) return;
  p.status = status; leave(p); untimed(p);
  p.fds.forEach((f) => { if (f) unlock(p, f.node); if (f && !--f.users) f.close(); }); p.fds = [];
  for (const c of p.children) { c.parent = null; if (c.status !== null) processes.delete(c.pid); } p.children.clear();
  changed = true;
  if (p.pid === first) { for (const x of [...processes.values()]) if (x.status === null) end(x, 9); cost(); saved(runs <= 1); ending = true; parentPort.postMessage({ exit: status & 127 ? 128 + (status & 127) : status >> 8 }); return; }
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
/** To Go's programs and to Java a signal for what is at address 0 is a part of how they work. */
const known = new Map(); // by what is in the file: some are begun often
function minds(n) { const t = n.tag; if (!known.has(t)) known.set(t, mindful(n)); return known.get(t); }
function mindful(n) { const b = Buffer.from(n.bytes.buffer, n.bytes.byteOffset, n.len), d = new DataView(b.buffer, b.byteOffset, b.length); return golang(b, d, (o) => Number(d.getBigUint64(o, true))) ? NULLS : n.len < 200000 && Buffer.from(b.slice()).toString().includes("libjli.so") ? MADE : 0; }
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
  if (!allowed(w.node, 1)) throw new Fail("EACCES");
  // Before anything of the old one is gone, so that it can still be told. One that is alone in its memory leaves
  // that one to be used again, if there is no other
  const p = P, alone = p.m?.users === 1; let got = null; try { got = Space.room(alone ? 0 : 40); } catch (e) { if (!alone) throw e; }
  if (p.m) leave(p); for (const [k, a] of alarms) if (a.p === p) alarms.delete(k); p.args = args; p.vars = vars;
  if (w.node.mode & 0o4000) p.ids[1] = w.node.uid; if (w.node.mode & 0o2000) p.ids[4] = w.node.gid; p.ids[2] = p.ids[1]; p.ids[5] = p.ids[4];
  for (const n of p.shut) if (p.fds[n]) close(n); p.shut.clear();
  for (const [sig, h] of p.handlers) if (h[0] !== 1 || new DataView(h.buffer).getUint32(0, true) !== 1) p.handlers.delete(sig);
  M = p.m = new Space(w.path, w.node.tag, got ?? Space.room(200), false, minds(w.node)); p.count = 1;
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
  words.push(...[[3, i.phdr], [4, 56], [5, i.n], [6, PAGE], [7, base], [8, 0], [9, i.entry], [11, p.ids[0]], [12, p.ids[1]], [13, p.ids[3]], [14, p.ids[4]], [15, platform], [16, 0x178bfbff], [17, 100], [23, 0], [25, rnd], [31, own], [0, 0]].flat());
  sp = Math.floor((sp - words.length * 8) / 16) * 16;
  words.forEach((w, k) => dv.setBigUint64(sp + k * 8, BigInt(w), true));
  if (ready) for (let n = 0; n < ready; n++) { ctl[chan(n) + USED] = 1; bound[n] = { m, i: n }; }
  ready = 0;
  const t = thread(p, m, null, 0, sp, p.pid), k = chan(t.n);
  dv.setUint32(t.s + MXCSR, 0x1f80, true); ctl[k + RIP] = from.entry;
  begin1(t, 0);
}
let ready = 0; // workers that wait in the memory about to be used
/** Who `user[:group]` is by the image's own lists, as Docker has it: {ids, groups, home}. */
function person(said) {
  const rows = (p) => { try { return Buffer.from(vfs.get(p).bytes).toString().split("\n").map((l) => l.split(":")); } catch { return []; } };
  const [u, g] = said.split(":"), all = rows("/etc/group"), who = rows("/etc/passwd").find((r) => r[0] === u) ?? rows("/etc/passwd").find((r) => r[2] === u), uid = who ? +who[2] : /^\d+$/.test(u) ? +u : null;
  if (uid === null) throw new Error(`the image has no user ${u}`);
  const group = g === undefined ? null : all.find((r) => r[0] === g || r[2] === g), gid = g === undefined ? +(who?.[3] ?? 0) : group ? +group[2] : /^\d+$/.test(g) ? +g : null; if (gid === null) throw new Error(`the image has no group ${g}`);
  return { ids: [uid, uid, uid, gid, gid, gid], groups: g === undefined && who ? all.filter((r) => r[3]?.split(",").includes(who[0])).map((r) => +r[2]).filter((x, k, l) => l.indexOf(x) === k) : [], home: who?.[5] || "/" };
}
// ---- what is kept for the next time (keep.mjs) ----

let store = null, kept = 0, since = 0, took = 0, rest = 0;
if (workerData.store) { store = new Keep(typeof workerData.store === "string" ? disk(fs, workerData.store) : workerData.store, workerData.its); vfs.restore(store); }
/** A second after something was changed, and seldom enough to be a twentieth of the time at most; of much,
 *  a part, and the programs' calls between. Gives when it wants to be asked again. */
function save(all) {
  if (!store || vfs.changes === kept) return Infinity;
  const t = performance.now(); since ||= t; const at = Math.max(since + 1000, rest); if (!all && t < at) return at;
  let more = false; const n = vfs.changes;
  try { more = !vfs.keep(all ? Infinity : 30); } catch (e) { since = 0; rest = performance.now() + 30000; parentPort.postMessage({ kept: { error: /quota|room|space/i.test(`${e.name} ${e.message}`) ? "there is no more room for it" : e.message } }); return rest; }
  const now = performance.now(); took += now - t; if (more) { rest = now + 5; return rest; }
  parentPort.postMessage({ kept: { ms: took } }); rest = now + took * 20; took = since = 0; kept = n; return vfs.changes === n ? Infinity : now + 1000;
}
/** All of it, now; and to the end of it, if that is what is asked. */
function saved(last) { save(true); if (last && store) { store.disk.close(); store = null; } }

/** The program, or the same again: as in a page where it ran before, its files' code is there in
 *  one module, and workers wait for its threads. The main thread sees to those. */
function start(warm) {
  P = null; const who = workerData.user === undefined ? null : person(workerData.user); P = new Process(null); let vars = begun;
  if (who) { P.ids = who.ids; P.groups = who.groups; if (!vars.some((x) => x.startsWith("HOME="))) vars = [...vars, `HOME=${who.home}`]; }
  first = P.pid; processes.clear(); alarms.clear(); sockets.clear(); processes.set(first, P); P.cwd = begin; pokes.clear();
  if (tty) { tty.group = P.group; tty.flush(); }
  for (const n of [0, 1, 2]) P.fds[n] = tty ? new Screen("/dev/pts/0", 2) : new Outer(n, ["/dev/stdin", "/dev/stdout", "/dev/stderr"][n], n ? 1 : 0);
  let name = argv[0];
  if (!name.includes("/")) name = begun.find((x) => x.startsWith("PATH=")).slice(5).split(":").map((d) => `${d}/${name}`).find((p) => { try { return vfs.get(p); } catch { return false; } }) ?? name;
  warming = !!warm;
  // What Docker itself puts in
  if (image?.layers) for (const [p, s] of [["/etc/hosts", `127.0.0.1\tlocalhost\n${ADDRESS.join(".")}\t${HOST}\n`], ["/etc/hostname", `${HOST}\n`], ["/etc/resolv.conf", "nameserver 127.0.0.11\noptions ndots:0\n"]]) try { const { node } = vfs.open(p, 0x241, 0o644); node.write(Buffer.from(s), 0); node.ours = true; } catch {}
  if (who) { try { vfs.get(begin); } catch { let d = ""; for (const x of begin.split("/").filter(Boolean)) { d += `/${x}`; try { vfs.mkdir(d, 0o755); } catch {} } } }
  kept = vfs.changes;
  exec(full(-100, name), name, argv, vars);
}
let warming = false;
try { start(); } catch (e) { parentPort.postMessage({ say: `${argv[0]}: ${e.message}` }); parentPort.postMessage({ exit: 127 }); }
for (;;) {
  if (ending) { ending = false; if (--runs < 1) break; Atomics.wait(ctl, AGAIN, 0); ctl[AGAIN] = 0; start(true); }
  const bell = Atomics.load(ctl, KERNEL);
  if (tty?.listen()) changed = true;
  if (ctl[SAVE]) { saved(ctl[SAVE] === 2); Atomics.store(ctl, SAVE, 0); }
  for (let n = 0; n < threads.length; n++) {
    const what = threads[n] ? Atomics.load(ctl, chan(n) + SYS) : 0;
    if (what && threads[n].p.stopped) continue;
    if (what === 1 && !waiting.has(n)) answer(n, true);
    if (what === 4) { const t = threads[n]; P = t.p; M = t.m; force(t, 11, 0, t.m.views().u32[(t.s + WHERE) >>> 2]); if (threads[n] === t) done(chan(n)); }
    // It has heard that there is a signal
    if (what === 3) { const t = threads[n], rip = ctl[chan(n) + RIP] >>> 0, b = t.m.views().u8; P = t.p; M = t.m; force(t, b[rip] === 0xf4 ? 11 : b[rip - 1] === 0xcc ? 5 : 4, rip); if (threads[n] === t) done(chan(n)); }
    if (what === 2) { const t = threads[n], k = chan(n); P = t.p; M = t.m; pokes.delete(t); if (P.wanted && single()) { const g = t.s / 8, { r } = views(); go(guard({ n, t, k, s: t.s, q: (i) => r[g + i] })); changed = true; continue; } ctl[k + ALARM] = 0; into(t); if (threads[n] === t) done(chan(n)); }
  }
  for (const [p, a] of alarms) if (a.at <= performance.now()) { if (a.every) a.at += Math.max(1, Math.ceil((performance.now() - a.at) / a.every)) * a.every; else if (a.p) a.at = Infinity; else alarms.delete(p); if (!a.p) send(p, 14, null, 128); else if (a.sig) send(a.p, a.sig, a.t && threads[a.t.n] === a.t ? a.t : null, -2, a); }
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
  for (const t of pokes) if (threads[t.n] !== t || !ctl[chan(t.n) + ALARM]) pokes.delete(t); else { const at = ctl[chan(t.n) + FUTEX]; if (at) wake(t.m, at); by = Math.min(by, performance.now() + 2); }
  if (changed || ending) continue;
  by = Math.min(by, save(false));
  let k = SPIN; while (k && Atomics.load(ctl, KERNEL) === bell) k--; if (k) continue;
  Atomics.wait(ctl, KERNEL, bell, by === Infinity ? Infinity : Math.max(0, by - performance.now()));
}
