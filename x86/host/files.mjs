// The program's files, in memory, over an image that is read as it is asked for and never
// written: here a folder of this machine's (ROOT); in a page, an image's layers.
import fs from "node:fs";
import { mark } from "./shared.mjs";

class Fail extends Error { constructor(code) { super(code); this.code = code; } }
const DIR = 0o040000, REG = 0o100000, LNK = 0o120000, CHR = 0o020000, FMT = 0o170000;
const now = () => BigInt(Date.now()) * 1000000n;
let last = 1n;

class Node {
  constructor(mode) { this.ino = ++last; this.mode = mode; this.nlink = 1; this.rdev = 0; this.atimeNs = this.mtimeNs = this.ctimeNs = this.birthtimeNs = now(); this.from = null; this.kids = null; this.data = null; this.len = 0; this.to = null; }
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
    const at = `${this.from}/${name}`, s = fs.lstatSync(at, { bigint: true }), n = new Node(Number(s.mode));
    n.atimeNs = s.atimeNs; n.mtimeNs = s.mtimeNs; n.ctimeNs = s.ctimeNs; n.birthtimeNs = s.birthtimeNs;
    if (n.isLink) n.to = Buffer.from(fs.readlinkSync(at)); else { n.from = at; n.len = Number(s.size); if (n.isFile) n.named = `from:${s.hash ?? `${at}:${s.size}:${s.mtimeNs}`}`; }
    this.kids.set(name, n);
    return n;
  }
  put(name, n) { this.list.set(name, n); this.mtimeNs = this.ctimeNs = now(); }
  take(name) { this.list.delete(name); this.mtimeNs = this.ctimeNs = now(); }
  get bytes() { if (!this.data) this.data = this.from === null ? new Uint8Array(0) : new Uint8Array(fs.readFileSync(this.from)); return this.data; }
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
  write(b, pos) { this.named = null; this.room(pos + b.length); this.data.set(b, pos); if (pos + b.length > this.len) this.len = pos + b.length; this.mtimeNs = now(); return b.length; }
  cut(len) { this.named = null; this.room(len); if (len < this.len) this.data.fill(0, len, this.len); this.len = len; this.mtimeNs = now(); }
}

export function files(root) {
  const top = new Node(DIR | 0o755);
  top.from = root || "/";
  const special = (name, rdev) => { const n = new Node(CHR | 0o666); n.rdev = rdev; n.special = name; return n; };
  if (root) {
    top.put("dev", new Node(DIR | 0o755)); const dev = top.get("dev");
    for (const [n, r] of [["null", 0x103], ["zero", 0x105], ["random", 0x108], ["urandom", 0x109], ["tty", 0x500]]) dev.put(n, special(n, r));
    dev.put("shm", new Node(DIR | 0o1777)); dev.put("pts", new Node(DIR | 0o755)); dev.get("pts").put("0", special("tty", 0x8800));
  }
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
  return {
    walk, get,
    open(p, flags, mode) {
      const w = walk(p, !(flags & 0x20000) && (flags & 0xc0) !== 0xc0); let n = w.node;
      if (n && (flags & 0xc0) === 0xc0) throw new Fail("EEXIST");
      if (!n) { if (!(flags & 0x40)) throw new Fail("ENOENT"); n = new Node(REG | mode & 0o777); w.dir.put(w.name, n); }
      if (n.isLink) throw new Fail("ELOOP");
      if (n.isDir && flags & 3) throw new Fail("EISDIR");
      if (!n.isDir && flags & 0x10000) throw new Fail("ENOTDIR");
      if (flags & 0x200 && n.isFile) n.cut(0);
      return { node: n, path: w.path };
    },
    mkdir(p, mode) { const w = walk(p); if (w.node) throw new Fail("EEXIST"); w.dir.put(w.name, new Node(DIR | mode & 0o1777)); w.dir.nlink++; },
    rmdir(p) { const w = walk(p, false); if (!w.node) throw new Fail("ENOENT"); if (!w.node.isDir) throw new Fail("ENOTDIR"); if (w.node.list.size) throw new Fail("ENOTEMPTY"); w.dir.take(w.name); w.dir.nlink--; },
    unlink(p) { const w = walk(p, false); if (!w.node) throw new Fail("ENOENT"); if (w.node.isDir) throw new Fail("EISDIR"); w.dir.take(w.name); w.node.nlink--; },
    link(a, b) { const n = get(a, false), w = walk(b, false); if (w.node) throw new Fail("EEXIST"); w.dir.put(w.name, n); n.nlink++; },
    symlink(to, p) { const w = walk(p, false); if (w.node) throw new Fail("EEXIST"); const n = new Node(LNK | 0o777); n.to = Buffer.from(to); w.dir.put(w.name, n); },
    readlink(p) { const n = get(p, false); if (!n.isLink) throw new Fail("EINVAL"); return n.to; },
    rename(a, b) {
      const x = walk(a, false), y = walk(b, false);
      if (!x.node) throw new Fail("ENOENT"); if (x.node === y.node) return;
      if (y.path.startsWith(`${x.path}/`)) throw new Fail("EINVAL");
      if (y.node) { if (y.node.isDir && !x.node.isDir) throw new Fail("EISDIR"); if (!y.node.isDir && x.node.isDir) throw new Fail("ENOTDIR"); if (y.node.isDir && y.node.list.size) throw new Fail("ENOTEMPTY"); y.node.nlink--; }
      x.dir.take(x.name); y.dir.put(y.name, x.node);
    },
  };
}
