// Runs an x86-64 Linux program under Node, translated: node run.mjs [-v] [-t] <program> [arguments]
// ROOT: the folder that is / to it. GUEST: what is in its environment, NAME=value, a line each.
// IMAGE: instead of that, an image from a registry, and then the arguments are its command, if any.
// UID_: whose it is, and every file with it; root's without.
// KEPT: a file to keep what it writes in, for the next time.
// TTY=1: it has this terminal. RUNS: how often, from the second on with what the runs before had translated.
import fs from "node:fs";
import { Worker } from "node:worker_threads";
import { host } from "./host.mjs";
import { begins } from "./image.mjs";

const argv = process.argv.slice(2), { env } = process;
let loud = false, trace = false;
for (; argv[0]?.startsWith("-"); argv.shift()) { if (argv[0] === "-v") loud = true; if (argv[0] === "-t") trace = true; }
const here = (f) => new URL(f, import.meta.url), runs = +(env.RUNS ?? 1);
let cpu = process.cpuUsage();
const failed = (e) => { console.error(e); process.exit(139); };
const tty = !!env.TTY && { rows: process.stdout.rows, cols: process.stdout.columns };
const im = env.IMAGE ? await (await import("./registry.mjs")).image(env.IMAGE) : null, its = im && begins(im.config, argv);
const h = host({
  spawn(file, heard, failed, workerData) {
    const w = new Worker(here(`${file}.mjs`), { workerData, resourceLimits: { stackSizeMb: 64 } }).on("error", failed).on("message", heard);
    return { post: (m) => w.postMessage(m), end: () => w.terminate() };
  },
  compile: (bytes) => new WebAssembly.Module(bytes),
  write() {}, // the kernel's worker does, itself
  say: (s) => console.error(s),
  exit: (code, ms, run) => { if (run >= runs) process.exit(code); },
  failed,
  clock: () => { const was = cpu; cpu = process.cpuUsage(); return `, ${JSON.stringify(process.cpuUsage(was))}`; },
}, {
  argv, runs, tty, room: +(env.ROOM ?? 40 << 20), loud, trace, rest: +(env.REST ?? 0), more: +(env.MORE ?? 40), keep: env.KEEP, late: +(env.LATE ?? 100), uid: +(env.UID_ ?? 0), root: env.ROOT ?? "", cwd: env.CWD ?? (env.ROOT ? "/root" : process.cwd()),
  ...(im && { argv: its.argv, root: "/", cwd: env.CWD ?? its.cwd, user: env.USER_ ?? its.user, image: { tree: im.tree, layers: im.layers }, its: im.id }), store: env.KEPT, its: im?.id ?? env.ROOT, saved: ({ ms, error }) => { if (error) console.error(`-- not kept: ${error}`); else if (loud) console.error(`-- kept, in ${ms.toFixed(0)} ms`); },
  env: im ? [...its.env, "HOSTNAME=pad", ...(tty ? ["TERM=xterm-256color"] : []), ...(env.GUEST ?? "").split("\n").filter(Boolean)] : ["PATH=/opt/node/bin:/usr/bin:/bin", "HOME=/root", "LANG=C.UTF-8", ...(env.GUEST ?? "").split("\n").filter(Boolean)],
  translator: new WebAssembly.Module(fs.readFileSync(here("../target/wasm32-unknown-unknown/release/x86.wasm"))),
});
if (tty) {
  process.on("message", (m) => h.resize(m.rows, m.cols)); // tests/tty.mjs's
  process.stdin.setRawMode?.(true); process.stdin.on("data", (b) => h.type(b)); process.stdout.on("resize", () => h.resize(process.stdout.rows, process.stdout.columns));
}
