// What translates, one to a memory: asked for the function at an address, it says
// where it is in the table, and by OWNER in which module.
import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { DEAD, OVER, FOUND, stateOf, FILED, WRITTEN, chan, ASK, AT, SLOT, SLOTS, THREADS, TRANSLATOR, MODULES, STATS, DIR, OWNER, MOST_PLACES, KNOWN, home, newKnown, over } from "./shared.mjs";

export function translate(workerData) {
  const { memory, own, code, exe, key, known, asked, learn, translator, more, keep, guard } = workerData;
  const views = over(memory), store = new Uint8Array(code), gone = [], marked = new Set();
  const T0 = performance.now();
  let list = null;
  const tr = new WebAssembly.Instance(translator, { e: {
    fetch(at, to, len) { new Uint8Array(tr.memory.buffer).set(views().u8.subarray(at >>>= 0, at + len), to); return len; },
    mark(g, on) { views().u8[WRITTEN + g] = on; marked.add(g >>> 16); },
    dead(at) { gone.push(at); },
    known(at, slot, made) { if (asked && made) { const n = Atomics.add(asked, 0, 1); if (n + 1 < asked.length) asked[n + 1] = at; } if (list) { let k = home(at); while (list[k * 2]) k = (k + 1) & (KNOWN - 1); list[k * 2] = at; list[k * 2 + 1] = slot * 2 + made; } },
  } }).exports;
  if (guard) tr.guard(guard);
  if (process.env.PROF) tr.names();
  let used = 0, spent = 0, had = 0;
  if (known) { own[MODULES] = 1; for (let k = 0; k < KNOWN; k++) if (known[k * 2]) { had += known[k * 2 + 1] & 1; tr.learn(known[k * 2], known[k * 2 + 1] >> 1, known[k * 2 + 1] & 1); } }
  const was = known && new Int32Array(known.buffer, KNOWN * 8, 65536), filed = (at) => views().i32[(FILED >>> 2) + (at >>> 16)], other = new Set();
  /** What is in some 64 KB is not what the one module was made of: its functions there are not these. */
  function look() { for (let k = 0; k < 65536; k++) if (was[k] !== filed(k * 65536) && was[k] && !other.has(k)) { other.add(k); tr.forget(k); } }
  function add(len, at, kind) {
    const k = own[MODULES], size = len; len += tr.places() * 4 + 16; // and the list after it
    if (used + len > store.length && used + len <= code.maxByteLength) code.grow(Math.min(code.maxByteLength, Math.max(used + len, code.byteLength * 2)));
    if (!(used + len <= store.length)) throw new Error(`${exe}: ${used} + ${len} of ${store.length}, for ${(at >>> 0).toString(16)} ${kind}`);
    store.set(new Uint8Array(tr.memory.buffer, (tr.out() >>> 0), size), used);
    if (keep) fs.writeFileSync(`${keep}/${k}-${kind}${(at >>> 0).toString(16)}.wasm`, store.slice(used, used + size));
    own[DIR + k * 3] = used; own[DIR + k * 3 + 1] = size; used = (used + size + 3) & ~3;
    // What it puts where: a thread loads those it goes to, in any order, and has to know whose each place is
    const list = new Int32Array(tr.memory.buffer, tr.placed() >>> 0, tr.places()), n = list[0];
    if (tr.size() > MOST_PLACES) throw new Error(`${exe}: too many functions`);
    new Int32Array(code, used, list.length + 1).set(list, 1); new Int32Array(code, used, 1)[0] = list.length; own[DIR + k * 3 + 2] = used; used += (list.length + 1) * 4;
    for (let j = 0; j < n; j++) own[OWNER + list[2 + j]] = k + 1;
    own[STATS + 4] = tr.size(); Atomics.store(own, MODULES, k + 1);
    if (list[1]) own[DEAD] = k + 1;
  }
  /** All that this run and those before it asked for, as one module. */
  function pack() {
    // Those that another process of this program asked for, if it is all the same here
    for (let n = 1; n <= Math.min(asked[0], asked.length - 1); n++) if (filed(asked[n])) tr.want(asked[n]);
    const len = tr.pack(), bytes = new Uint8Array(tr.memory.buffer, (tr.out() >>> 0), len).slice();
    list = newKnown(); asked[0] = 0; tr.list();
    new Int32Array(list.buffer, KNOWN * 8).set(views().i32.subarray(FILED >>> 2, (FILED >>> 2) + 65536));
    parentPort.postMessage({ packed: { exe, key, bytes, known: list } });
  }
  // CHECK=1, when it stops: is what was translated still what is there?
  const check = !!process.env.CHECK, seen = new Map();
  function stale(at) {
    let n = 0;
    for (const [k, was] of seen) {
      if (!tr.is(k)) continue;
      const { u8 } = views(), diff = [];
      for (let i = 0; i < was.length; i++) if (was[i] !== u8[k + i] && tr.covers(k, k + i)) diff.push(i);
      if (diff.length && n++ < 12) fs.writeSync(2, `stale ${k.toString(16)}: ${diff.length} bytes from +${diff[0].toString(16)}: was ${Buffer.from(was.subarray(diff[0] - 3, diff[0] + 9)).toString("hex")} is ${Buffer.from(u8.slice(k + diff[0] - 3, k + diff[0] + 9)).toString("hex")}\n`);
    }
    fs.writeSync(2, `${seen.size} kept, ${n} stale\n`);
  }
  function reply(c) { Atomics.store(own, c + ASK, 0); Atomics.notify(own, c + ASK); }
  for (;;) {
    const bell = Atomics.load(own, TRANSLATOR);
    for (let n = 0; n <= SLOTS; n++) {
      const c = chan(n);
      const what = Atomics.load(own, c + ASK), at = own[c + AT];
      if (!what) continue;
      if (what === 3) { stale(at >>> 0); reply(c); continue; }
      if (what === 2) {
        const len = tr.wrote(at, own[c + SLOT]);
        if (check) for (const k of seen.keys()) if (!tr.is(k)) seen.delete(k);
        if (len) {
          add(len, at, "w");
          // Other threads may be about to go there too: they find it no longer, and ask
          const { i32 } = views();
          for (const g of gone.splice(0)) for (let t = 0; t < THREADS; t++) { const k = (stateOf(t) + FOUND + ((g ^ (g >>> 11)) & 2047) * 8) >> 2; if (i32[k] === g) Atomics.store(i32, k, 0); }
        }
        reply(c); continue;
      }
      if (known && was[at >>> 16] !== filed(at) && !other.has(at >>> 16)) look();
      let p = tr.place(at);
      if (!(p & 1)) {
        const t = performance.now(), jit = filed(at) ? 0 : 1;
        add(tr.translate(at, more, jit), at, jit ? "j" : "");
        if (check && jit) seen.set(at >>> 0, views().u8.slice(at >>> 0, (at >>> 0) + 4096));
        p = tr.place(at);
        spent += performance.now() - t;
        own[STATS] = spent; own[STATS + 1] = tr.count(0); own[STATS + 2] = tr.count(1); own[STATS + 3] = used >> 10;
      }
      own[c + SLOT] = p >> 1;
      reply(c);
    }
    // A new module is optimised from the beginning: of a large one that costs more than what it lacks
    if (own[OVER]) { if (learn && tr.count(1) >= Math.max(8, had / (had > 2000 ? 2 : 8))) pack(); for (const k of marked) views().u8.fill(0, WRITTEN + k * 65536, WRITTEN + (k + 1) * 65536); return; }
    Atomics.wait(own, TRANSLATOR, bell);
  }
}
