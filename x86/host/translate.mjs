// The worker that translates: asked for the function at an address, it says where it is in
// the table, and how many of the modules have to be there first.
import fs from "node:fs";
import { workerData } from "node:worker_threads";
import { DEAD, FOUND, stateOf, FILED, WRITTEN, chan, ASK, AT, SLOT, TID, UPTO, THREADS, TRANSLATOR, MODULES, STATS, DIR, KNOWN, home, over } from "./shared.mjs";

const { memory, ctl, code, known, more, keep } = workerData;
const views = over(memory), store = new Uint8Array(code);
const tr = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(new URL("../target/wasm32-unknown-unknown/release/x86.wasm", import.meta.url))), {
  e: { fetch(at, to, len) { new Uint8Array(tr.memory.buffer).set(views().u8.subarray(at >>>= 0, at + len), to); return len; }, mark(g, on) { views().u8[WRITTEN + g] = on; }, dead(at) { gone.push(at); }, known(at, slot) { let k = home(at); while (known[k * 2]) k = (k + 1) & (KNOWN - 1); known[k * 2] = at; known[k * 2 + 1] = slot; } },
}).exports;
if (process.env.PROF) tr.names();
let used = 0, spent = 0;
const gone = [];
let packs = 0;
function add(len, at, kind) {
  const k = ctl[MODULES];
  store.set(new Uint8Array(tr.memory.buffer, tr.out(), len), used);
  if (keep) fs.writeFileSync(`${keep}/${k}-${kind}${(at >>> 0).toString(16)}.wasm`, store.slice(used, used + len));
  ctl[DIR + k * 2] = used; ctl[DIR + k * 2 + 1] = len; used += len;
  Atomics.store(ctl, MODULES, k + 1);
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
function reply(c) { ctl[c + UPTO] = ctl[MODULES]; Atomics.store(ctl, c + ASK, 0); Atomics.notify(ctl, c + ASK); }
for (;;) {
  const bell = Atomics.load(ctl, TRANSLATOR);
  for (let n = 0; n < THREADS; n++) {
    const c = chan(n);
    const what = Atomics.load(ctl, c + ASK), at = ctl[c + AT];
    if (!what) continue;
    if (what === 4) {
      // What two runs have asked for is taken to be all: from then on it is the same module, and what is compiled of it stays
      ctl[MODULES] = ctl[DEAD] = 0; used = 0;
      if (packs++ < 2) { add(tr.pack(), 0, "pack"); known.fill(0); tr.list(); } else { tr.unpack(); used = ctl[DIR + 1]; ctl[MODULES] = 1; } gone.length = 0; spent = 0; reply(c); continue; }
    if (what === 3) { stale(at >>> 0); reply(c); continue; }
    if (what === 2) { if (check && what === 2) for (const k of seen.keys()) if (!tr.is(k)) seen.delete(k);
  const len = tr.wrote(at, ctl[c + SLOT]);
      if (len) {
        add(len, at, "w"); ctl[DEAD] = ctl[MODULES];
        // Other threads may be about to go there too: they find it no longer, and ask
        const { i32 } = views();
        for (const g of gone.splice(0)) for (let t = 0; t < THREADS; t++) if (ctl[chan(t) + TID]) { const k = (stateOf(t) + FOUND + ((g ^ (g >>> 11)) & 2047) * 8) >> 2; if (i32[k] === g) Atomics.store(i32, k, 0); }
      }
      reply(c); continue; }
    let p = tr.place(at);
    if (!(p & 1)) {
      const t = performance.now(), jit = views().u8[FILED + (at >>> 16)] ? 0 : 1;
      add(tr.translate(at, more, jit), at, jit ? "j" : "");
      if (check && jit) seen.set(at >>> 0, views().u8.slice(at >>> 0, (at >>> 0) + 4096));
      p = tr.place(at);
      spent += performance.now() - t;
      ctl[STATS] = spent; ctl[STATS + 1] = tr.count(0); ctl[STATS + 2] = tr.count(1); ctl[STATS + 3] = used >> 10;
    }
    ctl[c + SLOT] = p >> 1;
    reply(c);
  }
  Atomics.wait(ctl, TRANSLATOR, bell);
}
