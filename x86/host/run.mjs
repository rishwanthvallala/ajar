// Runs an x86-64 Linux program under Node, translated: node run.mjs [-v] [-t] <program> [arguments]
// ROOT: the folder that is / to it. GUEST: what is in its environment, NAME=value, a line each.
import { Worker } from "node:worker_threads";
import { AGAIN, DIR, make, chan, SYS, STATS, MODULES } from "./shared.mjs";

const argv = process.argv.slice(2);
let loud = false, trace = false;
for (; argv[0]?.startsWith("-"); argv.shift()) { if (argv[0] === "-v") loud = true; if (argv[0] === "-t") trace = true; }
let start = performance.now(), runs = +(process.env.RUNS ?? 1), cpu = process.cpuUsage();
const memory = new WebAssembly.Memory({ initial: 65536, maximum: 65536, shared: true });
const { ctl, code, known } = make();
const common = { memory, ctl, code, known, trace, loud };
const env = ["PATH=/opt/node/bin:/usr/bin:/bin", "HOME=/root", "LANG=C.UTF-8", ...(process.env.GUEST ?? "").split("\n").filter(Boolean)];
const here = (f) => new URL(f, import.meta.url);
const over = (e) => { console.error(e); process.exit(139); };
const others = [];
let pack = null, run = 1, up = 0;
const go = (x) => { Atomics.store(ctl, AGAIN, x); Atomics.notify(ctl, AGAIN); }, POOL = 8;
const thread = (n) => others[n] = new Worker(here("thread.mjs"), { workerData: { ...common, n, pack, run }, resourceLimits: { stackSizeMb: 64 } }).on("error", over).on("message", heard);
function heard(m) {
  if (m.say) console.error(m.say);
  if (m.thread !== undefined) thread(m.thread);
  if (m.packed) {
    const bytes = new Uint8Array(code, ctl[DIR], ctl[DIR + 1]).slice(), t = performance.now();
    if (run < 3) pack = new WebAssembly.Module(bytes); run++; up = 0;
    if (loud && run === 2) console.error(`-- one module of ${(bytes.length / 1048576).toFixed(1)} MB, taken in in ${(performance.now() - t).toFixed(0)} ms`);
    for (let n = 0; n < POOL; n++) thread(n);
  }
  if (m.up !== undefined && ++up === POOL) go(POOL);
  if (m.start) { start = performance.now(); cpu = process.cpuUsage(); }
  if (m.exit !== undefined) {
    if (loud) console.error(`-- cpu ${JSON.stringify(process.cpuUsage(cpu))}`);
    if (loud) console.error(`-- ${(performance.now() - start).toFixed(0)} ms: ${ctl[MODULES]} modules, ${ctl[STATS + 2]} functions, ${ctl[STATS + 1]} instructions, ${ctl[STATS + 3]} KB, translating ${ctl[STATS]} ms`);
    if (--runs < 1) process.exit(m.exit);
    Promise.all(others.splice(0).map((w) => w.terminate())).then(() => setTimeout(() => go(1), +(process.env.REST ?? 0)));
  }
}
const threads = +(process.env.THREADS ?? 1);
new Worker(here("translate.mjs"), { workerData: { ...common, more: +(process.env.MORE ?? 40), keep: process.env.KEEP } }).on("error", over);
for (let n = 0; n < threads; n++) thread(n);
new Worker(here("kernel.mjs"), { workerData: { ...common, argv, env, threads, runs, root: process.env.ROOT ?? "", cwd: process.env.CWD ?? (process.env.ROOT ? "/root" : process.cwd()) } }).on("error", over).on("message", heard);
