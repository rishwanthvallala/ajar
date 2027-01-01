// What the workers use of Node, in a page: put in its place by build.mjs, so that they are
// the same files in both.
export const workerData = self.given;
export const parentPort = { postMessage: (m, t) => self.postMessage(m, t), on(what, heard) { self.onmessage = (e) => heard(e.data); } };

const said = new TextEncoder(), read = new TextDecoder();
export class Buffer extends Uint8Array {
  static from(x, at, n) { return typeof x === "string" ? new Buffer(said.encode(x).buffer) : x instanceof Uint8Array || Array.isArray(x) ? super.from(x) : new Buffer(x, at, n); }
  static alloc(n) { return new Buffer(n); }
  /** A decoder takes nothing that is shared. */
  toString(how) { if (how === "hex") return [...this].map((b) => b.toString(16).padStart(2, "0")).join(""); return read.decode(this.buffer instanceof SharedArrayBuffer ? new Uint8Array(this) : this); }
  /** Only whether they are the same: nobody here asks for more. */
  compare(b, from, to) {
    const n = Math.min(this.length, to - from), w = n >>> 3;
    if (!((this.byteOffset | (b.byteOffset + from)) & 7)) { const x = new Float64Array(this.buffer, this.byteOffset, w), y = new Float64Array(b.buffer, b.byteOffset + from, w); for (let k = 0; k < w; k++) if (!Object.is(x[k], y[k])) return 1; }
    for (let k = (this.byteOffset | (b.byteOffset + from)) & 7 ? 0 : w * 8; k < n; k++) if (this[k] !== b[from + k]) return 1;
    return 0;
  }
}

export const process = {
  env: self.given?.vars ?? {},
  // Each worker's `performance.now` is from when it began, and the program's threads compare theirs
  hrtime: { bigint: () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6)) },
  cpuUsage: () => ({ user: Math.round(performance.now() * 1000), system: 0 }),
};

const crypto = {
  randomBytes: (n) => self.crypto.getRandomValues(new Uint8Array(n)),
  // A byte of it tells one file's code from another's (kernel.mjs, `filed`)
  createHash() { let h = 0x811c9dc5; return { update(s) { for (const b of said.encode(s)) h = Math.imul(h ^ b, 0x01000193); return this; }, digest: () => [(h ^ h >>> 8 ^ h >>> 16 ^ h >>> 24) & 255] }; },
};

/** The image: {at: where its files are, tree}. A folder is {m: mode, t: time, c: {name: node}},
 *  a file {m, t, s: size, h: what it is called there}, a link {m, t, l: to where}. */
const image = self.given?.image, no = () => { throw new Error("a page has no such thing"); };
const node = (p) => { let n = image.tree; for (const x of p.split("/")) if (x) n = n.c[x]; return n; };
const fs = {
  readdirSync: (p) => Object.keys(node(p).c ?? {}).map((name) => ({ name })),
  lstatSync(p) { const n = node(p), t = BigInt(n.t ?? 0) * 1000000000n; return { mode: n.m, size: n.s ?? 0, atimeNs: t, mtimeNs: t, ctimeNs: t, birthtimeNs: t }; },
  readlinkSync: (p) => node(p).l,
  /** Fetched whole when it is first read. This worker is Linux, and everybody waits for it anyway. */
  readFileSync(p) {
    const n = node(p); if (!n.s) return new Uint8Array(0);
    const x = new XMLHttpRequest(); x.open("GET", image.at + n.h, false); x.responseType = "arraybuffer"; x.send();
    if (x.status !== 200) throw new Error(`${p}: ${x.status}`);
    parentPort.postMessage({ fetched: n.s });
    return new Uint8Array(x.response);
  },
  // The program's own three: nothing comes in yet
  readSync: () => 0,
  writeSync(fd, b, from) { const out = new Uint8Array(b.subarray(from)); parentPort.postMessage({ fd, out }); return out.length; },
  fstatSync: () => ({ mode: 0o20620, size: 0, dev: 9n, ino: 9n, nlink: 1, rdev: 0x8800, blksize: 1024, blocks: 0 }),
  writeFileSync: no,
};
export { fs, crypto };
export const inspector = {};
