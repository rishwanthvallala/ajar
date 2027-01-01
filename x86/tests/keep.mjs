#!/usr/bin/env node
// What is kept is whole, whenever it is cut short: node x86/tests/keep.mjs [rounds] [seed]
// Files are changed at random and kept, on a disk that stops at some write and then has lost some of what
// it was not told to flush. What is there when it is opened again has to be what was kept last, or
// what was just being kept, to the byte; and then it goes on from there.
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keep, PIECE } from "../host/keep.mjs";

const rounds = +(process.argv[2] ?? 60), seed = +(process.argv[3] ?? Date.now() % 1e6); let x = seed;
const rnd = (n) => { x = Math.imul(x ^ x >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0; x ^= x >>> 13; return (x >>> 0) % n; };
const root = mkdtempSync(join(tmpdir(), "x86-keep-"));
for (const d of ["a", "a/b", "c", "c/d", "c/d/e"]) { mkdirSync(join(root, d)); for (let k = 0; k < 4; k++) writeFileSync(join(root, d, `f${k}`), `${d} ${k} `.repeat(k * 300)); } symlinkSync("../a/f1", join(root, "c/l"));

class Stopped extends Error {}
/** There is no room, this once: what is running goes on, and keeps it later. */
class Full extends Error {}
/** Writes are there for who reads them, and on the disk only after a flush, or by chance. */
function disk(bytes) {
  let now = bytes.slice(), since = [], left = Infinity, full = 0;
  const grow = (n) => { if (n > now.length) { const b = new Uint8Array(n); b.set(now); now = b; } };
  const tick = () => { if (left-- <= 0) throw new Stopped(); };
  return {
    read(b, { at }) { const s = now.subarray(at, at + b.length); b.set(s); return s.length; },
    write(b, { at }) { tick(); if (full && !--full) throw new Full(); grow(at + b.length); now.set(b, at); since.push([at, b.slice()]); return b.length; },
    flush() { tick(); bytes = now.slice(); since = []; }, getSize: () => now.length, close() {},
    stopAfter(n) { left = n; }, fullAt(n) { full = n; },
    /** What is found later: of each write all, nothing, or some sectors and not others. */
    after() {
      let d = bytes.slice(); const part = !rnd(3); for (const [at, b] of since) for (let all = rnd(2), k = 0; k < b.length;) { const n = Math.min(b.length - k, 512 - (at + k) % 512); if (part ? rnd(2) : all) { if (at + k + n > d.length) { const y = new Uint8Array(at + k + n); y.set(d); d = y; } d.set(b.subarray(k, k + n), at + k); } k += n; }
      return d;
    },
  };
}
let n = 0;
async function open(d) { const { files } = await import(`../host/files.mjs?${n++}`), v = files(root, { asks: () => ({ ids: [0, 0], may: () => true }) }), k = new Keep(d, "it"); v.restore(k); return { v, k }; }
/** What is in it. Not by asking for it: what is not read yet is to stay so, and not be written over. */
function inside(f, d) { if (f.data || !f.wet) return f.bytes.subarray(0, f.len); const b = new Uint8Array(f.len); /* none of an empty one */ f.kept?.forEach((at, k) => d.read(b.subarray(k * PIECE, (k + 1) * PIECE), { at })); return b; }
/** All there is, by name; who is the same file as another too. */
function look(v, disk) {
  const out = {}, ids = new Map();
  (function go(d, p) { for (const name of [...d.list.keys()].sort()) { const f = d.get(name), q = `${p}/${name}`; if (q === "/dev") continue; if (!ids.has(f)) ids.set(f, ids.size); out[q] = `${ids.get(f)} ${f.own} ${f.nlink} ${f.isLink ? f.to : f.isFile ? hash("md5", inside(f, disk)) : ""}`; if (f.isDir) go(f, q); } })(v.get("/"), "");
  return out;
}
function change(v) {
  const all = [], dirs = [""]; (function go(d, p) { for (const name of d.list.keys()) { const f = d.get(name), q = `${p}/${name}`; if (q === "/dev") continue; (f.isDir ? dirs : all).push(q); if (f.isDir) go(f, q); } })(v.get("/"), "");
  const any = (l) => l[rnd(l.length)], name = () => `${any(dirs)}/${["f0", "f1", "n", "m", "__proto__", "7"][rnd(6)]}`, big = () => Buffer.alloc(rnd(9) ? rnd(5000) : rnd(3 << 20), rnd(255));
  try {
    switch (all.length > 50 ? 5 : rnd(11)) {
      case 0: case 1: v.open(name(), 0x241, 0o644).node.write(big(), 0); break;
      case 2: case 3: { const f = v.get(any(all)); if (f.isFile) f.write(big(), rnd(f.len + 1)); break; }
      case 4: { const f = v.get(any(all)); if (f.isFile) f.cut(rnd(f.len + 3000)); break; }
      case 5: v.unlink(any(all)); break;
      case 6: v.rename(any(rnd(2) ? all : dirs.slice(1)), name()); break;
      case 7: v.link(any(all), name()); break;
      case 8: v.mkdir(name(), 0o755); break;
      case 9: v.symlink("../x", name()); break;
      case 10: { const f = v.get(any(all), false); f.mode = f.mode & ~0o777 | rnd(512); v.changed(); break; }
    }
  } catch (e) { if (!e.code) throw e; }
}
let full = 0;
function once(v) { for (;;) try { return v.keep(rnd(3) ? 1 : 0); } catch (e) { if (!(e instanceof Full)) throw e; full++; } }
const same = (a, b) => { const k = Object.keys(a); return k.length === Object.keys(b).length && k.every((p) => a[p] === b[p]); };
let bytes = new Uint8Array(0), good = null, cut = 0, kept = 0, most = 0, before = 0;
for (let r = 0; r < rounds; r++) {
  let d = disk(bytes), { v } = await open(d), now = look(v, d), next = null; good ??= now;
  if (!same(now, good)) { const p = Object.keys({ ...now, ...good }).find((p) => now[p] !== good[p]); console.log(`FAIL round ${r}, seed ${seed}: ${p} is ${now[p]?.slice(0, 80)}, was ${good[p]?.slice(0, 80)}`); process.exit(1); }
  // Some are held open by a program and have no name any more: they are still what they were
  const held = []; for (const p of Object.keys(now)) { if (rnd(12) || held.length > 2) continue; try { const f = v.get(p, false); if (f.isFile && f.nlink === 1 && f.wet) { v.unlink(p); held.push([p, f, hash("md5", inside(f, d))]); } } catch {} }
  const still = () => { for (const [p, f, h] of held) if (hash("md5", inside(f, d)) !== h) { console.log(`FAIL round ${r}, seed ${seed}: ${p}, which is open and has no name, is not what it was`); process.exit(1); } };
  d.stopAfter(rnd(4) ? rnd(40) : Infinity);
  try { for (let k = 1 + rnd(8); k; k--) { for (let j = 1 + rnd(6); j; j--) change(v); next = look(v, d); d.fullAt(rnd(4) ? 0 : 1 + rnd(4)); while (!once(v)) if (!rnd(3)) { change(v); next = look(v, d); } good = next; next = null; kept++; still(); } } catch (e) { if (!(e instanceof Stopped)) throw e; cut++; }
  bytes = d.after();
  if (next) { const e = disk(bytes), { v: w } = await open(e); if (same(look(w, e), next)) { good = next; before++; } }
  most = Math.max(most, bytes.length);
}
rmSync(root, { recursive: true, force: true });
console.log(`ok   ${rounds} times opened, ${kept} times kept, ${cut} times cut short (${before} just after all was there), ${full} times full; ${(most / 1048576).toFixed(1)} MB at most, seed ${seed}`);
