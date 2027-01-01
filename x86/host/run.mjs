// Runs an x86-64 Linux program under Node, translated: node run.mjs [-v] [-t] <program> [arguments]
// ROOT: the folder that is / to it. GUEST: what is in its environment, NAME=value, a line each.
// UID_: whose it is, and every file with it; root's without.
// RUNS: how often, from the second on with what the runs before had translated.
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { AGAIN, USED, newCtl, chan, STATS, MODULES } from "./shared.mjs";

const argv = process.argv.slice(2);
let loud = false, trace = false;
for (; argv[0]?.startsWith("-"); argv.shift()) { if (argv[0] === "-v") loud = true; if (argv[0] === "-t") trace = true; }
const RUNS = +(process.env.RUNS ?? 1), POOL = 8, REST = +(process.env.REST ?? 0);
let start = performance.now(), cpu = process.cpuUsage(), run = 1;
const ctl = newCtl(), here = (f) => new URL(f, import.meta.url);
const translator = new WebAssembly.Module(fs.readFileSync(here("../target/wasm32-unknown-unknown/release/x86.wasm")));
const env = ["PATH=/opt/node/bin:/usr/bin:/bin", "HOME=/root", "LANG=C.UTF-8", ...(process.env.GUEST ?? "").split("\n").filter(Boolean)];
const failed = (e) => { console.error(e); process.exit(139); };
const go = (x) => { Atomics.store(ctl, AGAIN, x); Atomics.notify(ctl, AGAIN); };
/** By program: one module of all that runs so far asked for, and where its functions are. */
const packs = new Map(), asked = new Map(), spaces = new Map(), others = [];
let up = Infinity, ended = [];

function thread({ space, n, i }) {
  const s = spaces.get(space);
  others[n] = new Worker(here("thread.mjs"), { workerData: { ctl, trace, loud, n, i, run, memory: s.memory, own: s.own, code: s.code, known: s.pack?.known, pack: s.pack?.module }, resourceLimits: { stackSizeMb: 64 } }).on("error", failed).on("message", heard);
  others[n].space = space;
}
const stop = (n) => { const w = others[n]; if (!w) return; others[n] = null; ended.push(w.terminate().then(() => { Atomics.store(ctl, chan(n) + USED, 0); })); };
function heard(m) {
  if (m.say) console.error(m.say);
  if (m.space) {
    const s = m.space; spaces.set(s.id, s); s.pack = packs.get(s.exe);
    if (!asked.has(s.exe)) asked.set(s.exe, new Int32Array(new SharedArrayBuffer(1 << 20)));
    s.worker = new Worker(here("translate.mjs"), { workerData: { ...s, pack: undefined, worker: undefined, known: s.pack?.known, asked: asked.get(s.exe), learn: run < RUNS && (run < 3 || !s.pack), translator, more: +(process.env.MORE ?? 40), keep: process.env.KEEP } }).on("error", failed).on("message", heard);
  }
  if (m.thread) thread(m.thread);
  if (m.stop) m.stop.forEach(stop);
  if (m.end) {
    const s = spaces.get(m.end); spaces.delete(m.end); others.forEach((w, n) => { if (w?.space === m.end) stop(n); });
    if (loud) console.error(`-- ${s.exe}: ${s.own[MODULES]} modules, ${s.own[STATS + 2]} functions, ${s.own[STATS + 1]} instructions, ${s.own[STATS + 3]} KB, translating ${s.own[STATS]} ms`);
    ended.push(s.worker.terminate());
  }
  if (m.packed) { const { exe, bytes, known } = m.packed, t = performance.now(); packs.set(exe, { module: new WebAssembly.Module(bytes), known }); if (loud) console.error(`-- ${exe} in one module of ${(bytes.length / 1048576).toFixed(1)} MB, taken in in ${(performance.now() - t).toFixed(0)} ms`); }
  if (m.pool) { if (spaces.get(m.pool).pack) { up = 0; for (let i = 0; i < POOL; i++) ctl.fill(0, chan(i), chan(i) + 32), thread({ space: m.pool, n: i, i }); } else go(-1); }
  if (m.up !== undefined && ++up === POOL) { up = Infinity; go(POOL); }
  if (m.start) { start = performance.now(); cpu = process.cpuUsage(); }
  if (m.exit !== undefined) {
    if (loud) console.error(`-- ${(performance.now() - start).toFixed(0)} ms, ${JSON.stringify(process.cpuUsage(cpu))}`);
    if (run >= RUNS) process.exit(m.exit);
    // What was said before this is heard after it: the workers' own messages come when they come
    setTimeout(async () => { others.forEach((w, n) => stop(n)); await Promise.all(ended); ended = []; run++; go(1); }, 100 + REST);
  }
}
new Worker(here("kernel.mjs"), { workerData: { ctl, trace, argv, env, runs: RUNS, uid: +(process.env.UID_ ?? 0), root: process.env.ROOT ?? "", cwd: process.env.CWD ?? (process.env.ROOT ? "/root" : process.cwd()) } }).on("error", failed).on("message", heard);
