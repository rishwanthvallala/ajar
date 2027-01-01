// What translates, one to a memory: asked for the function at an address, it says
// where it is in the table, and how many of the modules have to be there first.
import fs from "node:fs";
import { parentPort } from "node:worker_threads";
import { DEAD, OVER, FOUND, stateOf, FILED, WRITTEN, chan, ASK, AT, SLOT, UPTO, SLOTS, THREADS, TRANSLATOR, MODULES, STATS, DIR, KNOWN, home, newKnown, over } from "./shared.mjs";

export function translate(workerData) {
  const { memory, own, code, exe, known, asked, learn, translator, more, keep } = workerData;
  const views = over(memory), store = new Uint8Array(code), gone = [], marked = new Set();
  const T0 = performance.now();
  let list = null;
  const tr = new WebAssembly.Instance(translator, { e: {
    fetch(at, to, len) { new Uint8Array(tr.memory.buffer).set(views().u8.subarray(at >>>= 0, at + len), to); return len; },
    mark(g, on) { views().u8[WRITTEN + g] = on; marked.add(g >>> 16); },
    dead(at) { gone.push(at); },
    known(at, slot, made) { if (asked && made) { const n = Atomics.add(asked, 0, 1); if (n + 1 < asked.length) asked[n + 1] = at; } if (list) { let k = home(at); while (list[k * 2]) k = (k + 1) & (KNOWN - 1); list[k * 2] = at; list[k * 2 + 1] = slot * 2 + made; } },
  } }).exports;
  if (process.env.PROF) tr.names();
  let used = 0, spent = 0, had = 0;
  if (known) { own[MODULES] = 1; for (let k = 0; k < KNOWN; k++) if (known[k * 2]) { had += known[k * 2 + 1] & 1; tr.learn(known[k * 2], known[k * 2 + 1] >> 1, known[k * 2 + 1] & 1); } }
  const was = known && new Uint8Array(known.buffer, KNOWN * 8, 65536), other = new Set();
  /** What is in some 64 KB is not what the one module was made of: its functions there are not these. */
  function look() { const { u8 } = views(); for (let k = 0; k < 65536; k++) if (was[k] !== u8[FILED + k] && was[k] && !other.has(k)) { other.add(k); tr.forget(k); } }
  function add(len, at, kind) {
    const k = own[MODULES];
    if (used + len > store.length && used + len <= code.maxByteLength) code.grow(Math.min(code.maxByteLength, Math.max(used + len, code.byteLength * 2)));
    if (!(used + len <= store.length)) throw new Error(`${exe}: ${used} + ${len} of ${store.length}, for ${(at >>> 0).toString(16)} ${kind}`);
    store.set(new Uint8Array(tr.memory.buffer, (tr.out() >>> 0), len), used);
    if (keep) fs.writeFileSync(`${keep}/${k}-${kind}${(at >>> 0).toString(16)}.wasm`, store.slice(used, used + len));
    own[DIR + k * 2] = used; own[DIR + k * 2 + 1] = len; used += len;
    Atomics.store(own, MODULES, k + 1);
  }
  /** All that this run and those before it asked for, as one module. */
  function pack() {
    // Those that another process of this program asked for, if it is all the same here
    for (let n = 1; n <= Math.min(asked[0], asked.length - 1); n++) if (views().u8[FILED + (asked[n] >>> 16)]) tr.want(asked[n]);
    const len = tr.pack(), bytes = new Uint8Array(tr.memory.buffer, (tr.out() >>> 0), len).slice();
    list = newKnown(); asked[0] = 0; tr.list();
    new Uint8Array(list.buffer, KNOWN * 8).set(views().u8.subarray(FILED, FILED + 65536));
    parentPort.postMessage({ packed: { exe, bytes, known: list } });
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
  function reply(c) { own[c + UPTO] = own[MODULES]; Atomics.store(own, c + ASK, 0); Atomics.notify(own, c + ASK); }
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
          add(len, at, "w"); own[DEAD] = own[MODULES];
          // Other threads may be about to go there too: they find it no longer, and ask
          const { i32 } = views();
          for (const g of gone.splice(0)) for (let t = 0; t < THREADS; t++) { const k = (stateOf(t) + FOUND + ((g ^ (g >>> 11)) & 2047) * 8) >> 2; if (i32[k] === g) Atomics.store(i32, k, 0); }
        }
        reply(c); continue;
      }
      if (known && was[at >>> 16] !== views().u8[FILED + (at >>> 16)] && !other.has(at >>> 16)) look();
      let p = tr.place(at);
      if (!(p & 1)) {
        const t = performance.now(), jit = views().u8[FILED + (at >>> 16)] ? 0 : 1;
        add(tr.translate(at, more, jit), at, jit ? "j" : "");
        if (check && jit) seen.set(at >>> 0, views().u8.slice(at >>> 0, (at >>> 0) + 4096));
        p = tr.place(at);
        spent += performance.now() - t;
        own[STATS] = spent; own[STATS + 1] = tr.count(0); own[STATS + 2] = tr.count(1); own[STATS + 3] = used >> 10;
      }
      own[c + SLOT] = p >> 1;
      reply(c);
    }
    if (own[OVER]) { if (learn && tr.count(1) >= Math.max(8, had / 8)) pack(); for (const k of marked) views().u8.fill(0, WRITTEN + k * 65536, WRITTEN + (k + 1) * 65536); return; }
    Atomics.wait(own, TRANSLATOR, bell);
  }
}
