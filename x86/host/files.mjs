// The program's files, in memory, over an image that is read as it is asked for and never
// written: here a folder of this machine's (ROOT); in a page, an image's layers.
import own from "node:fs";
import { PIECE } from "./keep.mjs";

class Fail extends Error { constructor(code) { super(code); this.code = code; } }
const DIR = 0o040000, REG = 0o100000, LNK = 0o120000, CHR = 0o020000, FMT = 0o170000;
const now = () => BigInt(Date.now()) * 1000000n;
let last = 1n, fs = own;
/** Whose a new one is: the kernel says. */
let who = () => [0, 0];
/** Of the image's, by what it is there: two names may be of one file. */
const seen = new Map();
/** How often anything was changed; what is kept and not read yet; and which were in what was last kept. */
let changes = 0, keep = null, mine = new Set(); const far = new Set();

class Node {
  constructor(mode) { this.ino = ++last; this.mode = mode; this.nlink = 1; this.rdev = 0; this.atimeNs = this.mtimeNs = this.ctimeNs = this.birthtimeNs = now(); this.from = null; this.kids = null; this.data = null; this.len = 0; this.to = null; this.uid = who()[0]; this.gid = who()[1]; this.at = this.was = this.kept = null; this.wet = this.mixed = false; }
  get isDir() { return (this.mode & FMT) === DIR; }
  get isLink() { return (this.mode & FMT) === LNK; }
  get isFile() { return (this.mode & FMT) === REG; }
  get size() { return this.isLink ? this.to.length : this.isDir ? 4096 : this.len; }
  get dev() { return 1; }
  get blksize() { return 4096; }
  get blocks() { return Math.ceil(this.size / 512); }
  /** What is in a folder: name to node. */
  get list() {
    if (this.kids) return this.kids;
    this.kids = new Map();
    if (this.from !== null) for (const d of fs.readdirSync(this.from, { withFileTypes: true })) this.kids.set(d.name, d); // looked at when it is asked for
    return this.kids;
  }
  get(name) {
    const x = this.list.get(name);
    if (x === undefined || x instanceof Node) return x;
    const n = Node.of(`${this.from}/${name}`); this.kids.set(name, n); return n;
  }
  /** The image's own at `at`, as it is there. */
  static of(at) {
    const s = fs.lstatSync(at, { bigint: true }), had = s.one && seen.get(s.one); if (had) return had;
    const n = new Node(Number(s.mode)); if (s.one) { n.uid = s.uid; n.gid = s.gid; n.nlink = s.nlink; if (s.nlink > 1) seen.set(s.one, n); } else [n.uid, n.gid] = base;
    n.atimeNs = s.atimeNs; n.mtimeNs = s.mtimeNs; n.ctimeNs = s.ctimeNs; n.birthtimeNs = s.birthtimeNs;
    if (n.isLink) n.to = Buffer.from(fs.readlinkSync(at)); else { n.from = at; n.len = Number(s.size); if (n.isFile) n.named = `from:${s.hash ?? `${at}:${s.size}:${s.mtimeNs}`}`; }
    n.at = at; n.was = n.own;
    return n;
  }
  /** What is kept of it beside what is in it. */
  get own() { return `${this.mode} ${this.uid} ${this.gid} ${this.mtimeNs} ${this.nlink}`; }
  put(name, n) { changes++; this.mixed = true; this.list.set(name, n); this.mtimeNs = this.ctimeNs = now(); }
  take(name) { changes++; this.mixed = true; this.list.delete(name); this.mtimeNs = this.ctimeNs = now(); }
  get bytes() { if (!this.data && far.has(this)) this.fetch(); if (!this.data) this.data = this.from === null ? new Uint8Array(0) : new Uint8Array(fs.readFileSync(this.from)); return this.data; }
  read(b, pos) { const n = Math.min(b.length, this.len - pos); if (n <= 0) return 0; b.set(this.bytes.subarray(pos, pos + n)); return n; }
  room(len) { const d = this.bytes; if (len > d.length) { const x = new Uint8Array(Math.max(len, Math.min(d.length * 2, d.length + (16 << 20)))); x.set(d.subarray(0, this.len)); this.data = x; } }
  /** What is in it, as a name: the same for the same bytes, whatever it is called and whoever made it.
   *  The image's own files say theirs. What was translated of it is kept by this. */
  get tag() {
    if (this.named) return this.named;
    const b = this.bytes, n = this.len >>> 2, w = new Int32Array(b.buffer, b.byteOffset, n); let x = 0x811c9dc5, y = this.len | 0;
    for (let k = 0; k < n; k++) { x = Math.imul(x ^ w[k], 0x01000193); x ^= x >>> 15; y = Math.imul(y + w[k] | 0, 0x9e3779b1); y ^= y >>> 13; }
    for (let k = n * 4; k < this.len; k++) { x = Math.imul(x ^ b[k], 0x01000193); y = Math.imul(y + b[k] | 0, 0x9e3779b1); }
    return this.named = `made:${this.len}:${(x >>> 0).toString(16)}:${(y >>> 0).toString(16)}`;
  }
  /** What was kept of it, now that it is asked for. */
  fetch() { const b = new Uint8Array(this.len); this.kept.forEach((at, k) => keep.get(b.subarray(k * PIECE, (k + 1) * PIECE), at)); this.data = b; far.delete(this); if (!mine.has(this)) this.kept = null; }
  /** It is not what it was from `from` to `to`, nor is what is kept of those pieces. */
  soak(from, to) { changes++; this.wet = true; this.named = null; if (this.kept) for (let k = Math.floor(from / PIECE); k * PIECE < to; k++) this.kept[k] = undefined; }
  write(b, pos) { this.room(pos + b.length); this.soak(Math.min(pos, this.len), pos + b.length); this.data.set(b, pos); if (pos + b.length > this.len) this.len = pos + b.length; this.mtimeNs = now(); return b.length; }
  cut(len) { this.room(len); this.soak(Math.min(len, this.len), Math.max(len, this.len)); if (len < this.len) this.data.fill(0, len, this.len); this.len = len; this.mtimeNs = now(); }
}

let base = [0, 0];
/** One that is made up as it is asked for. A folder's `make` gives its names, each with what makes it;
 *  a file's what is in it, as it is when it is read from its beginning. */
export class Live extends Node {
  constructor(mode, make) { super(mode); this.make = make; }
  get list() { return this.make(); }
  get(name) { return this.make().get(name)?.(); }
  put() { throw new Fail("EACCES"); }
  take() { throw new Fail("EACCES"); }
  read(b, pos) { if (!pos || !this.is) this.is = Buffer.from(this.make()); const n = Math.min(b.length, this.is.length - pos); if (n <= 0) return 0; b.set(this.is.subarray(pos, pos + n)); return n; }
  write(b) { return b.length; }
  cut() {}
}
export const live = { dir: (make) => new Live(DIR | 0o555, make), file: (make) => new Live(REG | 0o444, make), link: (to) => { const n = new Node(LNK | 0o777); n.to = Buffer.from(to); return n; } };

/** `from`: what reads the image, if it is not a folder of this machine's. `owner`: whose a folder's
 *  files are. `asks()` is {ids, may(node, bits)}: who it is for, and whether they may. */
export function files(root, { from, owner = [0, 0], asks } = {}) {
  if (from) fs = from; base = owner; who = () => owner;
  const may = (n, bits) => { if (!asks().may(n, bits)) throw new Fail("EACCES"); return n; };
  const top = new Node(DIR | 0o755);
  top.at = top.from = root || "/";
  const special = (name, rdev) => { const n = new Node(CHR | 0o666); n.rdev = rdev; n.special = name; return n; };
  if (root) {
    top.put("dev", new Node(DIR | 0o755)); const dev = top.get("dev"); dev.ours = true;
    for (const [n, r] of [["null", 0x103], ["zero", 0x105], ["random", 0x108], ["urandom", 0x109], ["tty", 0x500]]) dev.put(n, special(n, r));
    for (const [n, to] of [["fd", "/proc/self/fd"], ["stdin", "/proc/self/fd/0"], ["stdout", "/proc/self/fd/1"], ["stderr", "/proc/self/fd/2"]]) dev.put(n, live.link(to));
    dev.put("shm", new Node(DIR | 0o1777)); dev.put("pts", new Node(DIR | 0o755)); dev.get("pts").put("0", special("tty", 0x8800));
  }
  who = () => asks().ids;
  /** Walks `p`, absolute, to {dir, name, node, path}; node is undefined if only it is missing. */
  function walk(p, follow = true, depth = 0) {
    if (depth > 40) throw new Fail("ELOOP");
    const parts = p.split("/"), trail = [];
    let at = top, name = "", last = parts.length;
    while (last && (parts[last - 1] === "" || parts[last - 1] === ".")) last--;
    for (let k = 0; k < last; k++) {
      const x = parts[k];
      if (!x || x === ".") continue;
      if (x === "..") { trail.pop(); at = trail.length ? trail[trail.length - 1][0].get(trail[trail.length - 1][1]) : top; continue; }
      if (!at.isDir) throw new Fail("ENOTDIR");
      may(at, 1);
      const n = at.get(x);
      if (n === undefined) { if (k < last - 1) throw new Fail("ENOENT"); return { dir: at, name: x, node: undefined, path: `/${trail.map((t) => t[1]).concat(x).join("/")}` }; }
      if (n.isLink && (follow || k < last - 1)) {
        const to = n.to.toString(), rest = parts.slice(k + 1, last).join("/");
        return walk(`${to.startsWith("/") ? "" : `/${trail.map((t) => t[1]).join("/")}/`}${to}${rest ? `/${rest}` : ""}`, follow, depth + 1);
      }
      trail.push([at, x]); at = n;
    }
    const t = trail[trail.length - 1];
    if (last < parts.length && parts.length > 1 && t && !at.isDir && p.endsWith("/")) throw new Fail("ENOTDIR");
    return { dir: t?.[0] ?? top, name: t?.[1] ?? "", node: at, path: `/${trail.map((x) => x[1]).join("/")}` };
  }
  const get = (p, follow) => { const w = walk(p, follow); if (!w.node) throw new Fail("ENOENT"); return w.node; };
  // ---- what is kept: what is otherwise than in the image, and for the rest where it is there ----

  /** As an entry of the list, or undefined: `at` is where the image has this, if it has. Pieces that are
   *  not kept yet are, while there is time; `s.more` if there was not enough. */
  function entry(n, at, s) {
    if (n.ours || n instanceof Live || n.special || (n.mode & FMT) === 0o140000) return undefined;
    let same = n.at !== null && n.at === at && n.own === n.was && !n.wet; if (same && !n.isDir) return undefined;
    if (s.ids.has(n)) return { r: s.ids.get(n) };
    const e = { m: n.mode, u: n.uid, g: n.gid, t: String(n.mtimeNs), n: n.nlink }; if (n.at !== null && !n.wet) e.f = n.at; if (n.ctimeNs !== n.mtimeNs) e.y = String(n.ctimeNs);
    if (n.isDir) {
      const c = []; // in this order, which an object would not keep: one that is named again has to come first
      if (n.kids) for (const [name, k] of n.kids) { if (!(k instanceof Node)) continue; const x = entry(k, n.from === null ? null : `${n.from}/${name}`, s); if (x) c.push([name, x]); }
      if (n.mixed && n.from !== null) { const x = fs.readdirSync(n.from, { withFileTypes: true }).map((d) => d.name).filter((d) => !n.kids.has(d)); if (x.length) { e.x = x; same = false; } }
      if (c.length) e.c = c; else if (same) return undefined;
    } else if (n.isLink) e.l = n.to.toString();
    else if (n.isFile && (n.wet || n.at === null)) {
      n.kept ??= []; e.s = n.len; n.kept.length = Math.ceil(n.len / PIECE); s.now.add(n);
      for (let k = 0; k < n.kept.length; k++) if (n.kept[k] === undefined) { if (performance.now() > s.by) { s.more = true; break; } n.kept[k] = keep.put(n.bytes.subarray(k * PIECE, Math.min(n.len, (k + 1) * PIECE))); s.made.push([n, k]); }
      e.d = n.kept.slice();
    }
    if (!n.isDir && n.nlink > 1) s.ids.set(n, e.i = s.ids.size);
    return e;
  }
  /** What an entry says, as it was. */
  function back(e, ids, n) {
    if (e.r !== undefined) return ids.get(e.r);
    n ??= e.f !== undefined ? Node.of(e.f) : new Node(e.m); if (e.i !== undefined) ids.set(e.i, n);
    for (const name of e.x ?? []) n.list.delete(name); for (const [name, x] of e.c ?? []) n.list.set(name, back(x, ids)); if (e.x || e.c) n.mixed = true;
    n.mode = e.m; n.uid = e.u; n.gid = e.g; n.nlink = e.n; n.mtimeNs = n.atimeNs = BigInt(e.t); n.ctimeNs = BigInt(e.y ?? e.t);
    if (e.l !== undefined) n.to = Buffer.from(e.l); if (e.d) { n.wet = true; n.len = e.s; n.kept = e.d; if (e.d.length) far.add(n); mine.add(n); }
    return n;
  }
  let made = [];
  return {
    get changes() { return changes; },
    /** One that the owner of the file changed by hand: its mode, its times. */
    changed() { changes++; },
    restore(k) { keep = k; if (k.list) back(k.list.top, new Map(), top); k.list = null; },
    /** For at most `ms`, and then it is asked again: whether all is kept. */
    keep(ms) {
      const unread = () => [...far].flatMap((n) => n.kept.map((at, k) => [at, Math.min(PIECE, n.len - k * PIECE)]));
      if (!keep.spans) { keep.begin(unread()); made = []; } const s = { ids: new Map(), now: new Set(), by: performance.now() + ms, more: false, made };
      try { const e = entry(top, null, s); delete e.f; if (s.more) { keep.pour(); return false; } keep.done(e); } catch (e) { for (const [n, k] of made) if (n.kept) n.kept[k] = undefined; keep.stop(); throw e; }
      for (const n of mine) if (!s.now.has(n) && !far.has(n)) n.kept = null; mine = s.now; return true;
    },
    walk, get,
    open(p, flags, mode) {
      const w = walk(p, !(flags & 0x20000) && (flags & 0xc0) !== 0xc0); let n = w.node;
      if (n && (flags & 0xc0) === 0xc0) throw new Fail("EEXIST");
      if (!n) { if (!(flags & 0x40)) throw new Fail("ENOENT"); may(w.dir, 2); n = new Node(REG | mode & 0o7777); w.dir.put(w.name, n); }
      if (n.isLink) throw new Fail("ELOOP");
      if (n.isDir && flags & 3) throw new Fail("EISDIR"); if (w.node) may(n, [4, 2, 6, 0][flags & 3] | (flags & 0x200 ? 2 : 0));
      if (!n.isDir && flags & 0x10000) throw new Fail("ENOTDIR");
      if (flags & 0x200 && n.isFile) n.cut(0);
      return { node: n, path: w.path };
    },
    mkdir(p, mode) { const w = walk(p); if (w.node) throw new Fail("EEXIST"); may(w.dir, 2).put(w.name, new Node(DIR | mode & 0o1777)); w.dir.nlink++; },
    rmdir(p) { const w = walk(p, false); if (!w.node) throw new Fail("ENOENT"); if (!w.node.isDir) throw new Fail("ENOTDIR"); if (w.node.list.size) throw new Fail("ENOTEMPTY"); may(w.dir, 2).take(w.name); w.dir.nlink--; },
    unlink(p) { const w = walk(p, false); if (!w.node) throw new Fail("ENOENT"); if (w.node.isDir) throw new Fail("EISDIR"); may(w.dir, 2).take(w.name); w.node.nlink--; },
    link(a, b) { const n = get(a, false), w = walk(b, false); if (w.node) throw new Fail("EEXIST"); may(w.dir, 2).put(w.name, n); n.nlink++; },
    symlink(to, p) { const w = walk(p, false); if (w.node) throw new Fail("EEXIST"); const n = new Node(LNK | 0o777); n.to = Buffer.from(to); may(w.dir, 2).put(w.name, n); },
    /** One that is neither a file nor a folder: a socket's name, or a pipe's. */
    make(p, mode) { const w = walk(p, false); if (w.node) throw new Fail("EEXIST"); const n = new Node(mode); may(w.dir, 2).put(w.name, n); return n; },
    readlink(p) { const n = get(p, false); if (!n.isLink) throw new Fail("EINVAL"); return n.to; },
    rename(a, b) {
      const x = walk(a, false), y = walk(b, false);
      if (!x.node) throw new Fail("ENOENT"); if (x.node === y.node) return; may(x.dir, 2); may(y.dir, 2);
      if (y.path.startsWith(`${x.path}/`)) throw new Fail("EINVAL");
      if (y.node) { if (y.node.isDir && !x.node.isDir) throw new Fail("EISDIR"); if (!y.node.isDir && x.node.isDir) throw new Fail("ENOTDIR"); if (y.node.isDir && y.node.list.size) throw new Fail("ENOTEMPTY"); y.node.nlink--; }
      x.dir.take(x.name); y.dir.put(y.name, x.node);
    },
  };
}
