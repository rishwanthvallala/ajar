// Runs an x86-64 Linux program under Node, translated: node run.mjs [-v] [-t] <program> [arguments]
// ROOT: the folder that is / to it. GUEST: what is in its environment, NAME=value, a line each.
import { Worker } from "node:worker_threads";
import { make, chan, SYS, STATS, MODULES } from "./shared.mjs";

const argv = process.argv.slice(2);
let loud = false, trace = false;
for (; argv[0]?.startsWith("-"); argv.shift()) { if (argv[0] === "-v") loud = true; if (argv[0] === "-t") trace = true; }
const start = performance.now();
const memory = new WebAssembly.Memory({ initial: 65536, maximum: 65536, shared: true });
const { ctl, code } = make();
const common = { memory, ctl, code, trace };
const env = ["PATH=/opt/node/bin:/usr/bin:/bin", "HOME=/root", "LANG=C.UTF-8", ...(process.env.GUEST ?? "").split("\n").filter(Boolean)];
const here = (f) => new URL(f, import.meta.url);
const over = (e) => { console.error(e); process.exit(139); };
const thread = (n) => new Worker(here("thread.mjs"), { workerData: { ...common, n }, resourceLimits: { stackSizeMb: 64 } }).on("error", over).on("message", heard);
function heard(m) {
  if (m.say) console.error(m.say);
  if (m.thread !== undefined) thread(m.thread);
  if (m.exit !== undefined) {
    if (loud) console.error(`-- ${(performance.now() - start).toFixed(0)} ms: ${ctl[MODULES]} modules, ${ctl[STATS + 2]} functions, ${ctl[STATS + 1]} instructions, ${ctl[STATS + 3]} KB, translating ${ctl[STATS]} ms`);
    process.exit(m.exit);
  }
}
const threads = +(process.env.THREADS ?? 1);
new Worker(here("translate.mjs"), { workerData: { ...common, more: +(process.env.MORE ?? 40), keep: process.env.KEEP } }).on("error", over);
for (let n = 0; n < threads; n++) thread(n);
new Worker(here("kernel.mjs"), { workerData: { ...common, argv, env, threads, root: process.env.ROOT ?? "", cwd: process.env.CWD ?? (process.env.ROOT ? "/root" : process.cwd()) } }).on("error", over).on("message", heard);
