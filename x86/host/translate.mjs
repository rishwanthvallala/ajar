// The worker that translates: asked for the function at an address, it says where it is in
// the table, and how many of the modules have to be there first.
import fs from "node:fs";
import { workerData } from "node:worker_threads";
import { chan, ASK, AT, SLOT, UPTO, THREADS, TRANSLATOR, MODULES, STATS, DIR, over } from "./shared.mjs";

const { memory, ctl, code, more, keep } = workerData;
const views = over(memory), store = new Uint8Array(code);
const tr = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(new URL("../target/wasm32-unknown-unknown/release/x86.wasm", import.meta.url))), {
  e: { fetch(at, to, len) { new Uint8Array(tr.memory.buffer).set(views().u8.subarray(at >>>= 0, at + len), to); return len; } },
}).exports;
let used = 0, spent = 0;
for (;;) {
  const bell = Atomics.load(ctl, TRANSLATOR);
  for (let n = 0; n < THREADS; n++) {
    const c = chan(n);
    if (Atomics.load(ctl, c + ASK) !== 1) continue;
    const at = ctl[c + AT];
    let p = tr.place(at);
    if (!(p & 1)) {
      const t = performance.now(), len = tr.translate(at, more), k = ctl[MODULES];
      store.set(new Uint8Array(tr.memory.buffer, tr.out(), len), used);
      if (keep) fs.writeFileSync(`${keep}/${k}-${(at >>> 0).toString(16)}.wasm`, store.slice(used, used + len));
      ctl[DIR + k * 2] = used; ctl[DIR + k * 2 + 1] = len; used += len;
      Atomics.store(ctl, MODULES, k + 1);
      p = tr.place(at);
      spent += performance.now() - t;
      ctl[STATS] = spent; ctl[STATS + 1] = tr.count(0); ctl[STATS + 2] = tr.count(1); ctl[STATS + 3] = used >> 10;
    }
    ctl[c + SLOT] = p >> 1; ctl[c + UPTO] = ctl[MODULES];
    Atomics.store(ctl, c + ASK, 0);
    Atomics.notify(ctl, c + ASK);
  }
  Atomics.wait(ctl, TRANSLATOR, bell);
}
