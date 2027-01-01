// What a program wrote, kept for the next time: in one file, beside an image that is never changed.
// A page's is the browser's own for this origin (start.js opens it), Node's a file of this machine's.
//
//   0, 4096   a head of 48 bytes each, [MAGIC, its turn, where its list is, how long, a number for
//          that, a number for the head]: the one of the later turn counts, if all of it is there
//   8192      pieces of files, and the list: what is otherwise than in the image, as JSON
//
// Nothing that the head in force speaks of is written over. So whatever is cut short, by a tab that
// is closed or a machine that stops, what was kept before is still there, whole.

const MAGIC = 0x78383601, FIRST = 8192, text = new TextEncoder(), read = new TextDecoder();
/** A file is kept in pieces of this much: of a large one only what was written again is. */
export const PIECE = 1 << 20;
/** Everything lies at a multiple of 16. */
const up = (n) => Math.ceil(n / 16) * 16;
const sum = (b) => { let x = 0x811c9dc5, y = b.length; for (let k = 0; k < b.length; k++) { x = Math.imul(x ^ b[k], 0x01000193); y = (Math.imul(y, 31) + b[k]) | 0; } return ((x ^ y) >>> 0) || 1; };

/** `disk`: {read(bytes, {at}), write(bytes, {at}), getSize(), flush(), close()}, as a browser's is. `image`: what it lies on. */
export class Keep {
  constructor(disk, image) {
    this.disk = disk; this.image = image; this.turn = 0; this.list = null; this.held = []; this.spans = null; this.out = []; this.bytes = 0;
    for (const at of [0, 4096]) {
      const h = new Float64Array(6), b = new Uint8Array(h.buffer); if (disk.getSize() < FIRST || disk.read(b, { at }) !== 48) continue;
      if (h[0] !== MAGIC || h[5] !== sum(b.subarray(0, 40)) || h[1] <= this.turn) continue;
      const l = new Uint8Array(h[3]); if (disk.read(l, { at: h[2] }) !== l.length || sum(l) !== h[4]) continue;
      this.turn = h[1]; this.list = JSON.parse(read.decode(l)); this.held = [[h[2], l.length]];
    }
    if (this.list && this.list.image !== image) throw new Error("what is kept here is of another image");
    if (this.list) this.held.push(...pieces(this.list.top));
  }
  /** What is free: neither in force, nor still to be read (`unread`), nor of this turn. */
  begin(unread) {
    const all = [...this.held, ...unread].sort((a, b) => a[0] - b[0]); let end = FIRST; this.spans = [];
    for (const [at, n] of all) { if (at > end) this.spans.push([end, at - end]); end = Math.max(end, up(at + n)); }
    this.spans.push([end, Infinity]); this.bytes = 0;
  }
  /** Room for `n`, where there is some first. */
  room(n) { const need = up(n), s = this.spans.find((s) => s[1] >= need), at = s[0]; s[0] += need; s[1] -= need; if (!s[1]) this.spans.splice(this.spans.indexOf(s), 1); return at; }
  put(b) {
    const at = this.room(b.length), l = this.out.at(-1); this.bytes += b.length;
    // What lies side by side is written at once: to ask is most of what a small one costs
    if (l && l.at + l.n === at && l.n + b.length < 4 << 20) { l.all.push(b); l.n += up(b.length); } else { this.pour(); this.out.push({ at, n: up(b.length), all: [b] }); }
    return at;
  }
  pour() { for (const { at, n, all } of this.out.splice(0)) { const b = all.length === 1 ? all[0] : new Uint8Array(n); if (all.length > 1) { let k = 0; for (const x of all) { b.set(x, k); k += up(x.length); } } this.sure(b, at); } }
  sure(b, at) { if (this.disk.write(b, { at }) !== b.length) throw new Error("there is no more room"); }
  get(b, at) { if (this.disk.read(b, { at }) !== b.length) throw new Error("what was kept is not all there"); return b; }
  /** All of it is there: from now on this is what counts. */
  done(top) {
    const l = text.encode(JSON.stringify({ image: this.image, top })), at = this.put(l); this.pour(); this.disk.flush();
    const h = new Float64Array(6), b = new Uint8Array(h.buffer); h.set([MAGIC, this.turn + 1, at, l.length, sum(l)]); h[5] = sum(b.subarray(0, 40));
    this.sure(b, (this.turn + 1) % 2 * 4096); this.disk.flush();
    this.turn++; this.held = [[at, l.length], ...pieces(top)]; this.spans = null;
  }
  /** It went wrong: what was there before is what there is. */
  stop() { this.out = []; this.spans = null; }
}
/** Where the pieces of files are that a list speaks of. */
function pieces(e, out = []) { e.d?.forEach((at, k) => out.push([at, Math.min(PIECE, e.s - k * PIECE)])); for (const [, x] of e.c ?? []) pieces(x, out); return out; }

/** A file of this machine's, as a browser's. */
export function disk(fs, path) {
  const h = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
  return { read: (b, { at }) => { let n = 0; for (let k; n < b.length && (k = fs.readSync(h, b, n, b.length - n, at + n)); n += k) ; return n; }, write: (b, { at }) => { let n = 0; while (n < b.length) n += fs.writeSync(h, b, n, b.length - n, at + n); return n; }, getSize: () => fs.fstatSync(h).size, flush: () => fs.fsyncSync(h), close: () => fs.closeSync(h) };
}
