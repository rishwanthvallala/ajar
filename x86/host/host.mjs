// The main thread's part, under Node and in a page: the only one that is never asleep, so
// the one that makes the workers, ends them, and takes in what was translated as one module.
import { AGAIN, USED, newCtl, chan, STATS, MODULES } from "./shared.mjs";

/** Threads' workers that wait for a program that was here before. */
const POOL = 8;

/**
 * Runs `argv`, `runs` times, from the second on with what the runs before had translated.
 * `spawn(kind, data, heard, failed)` makes a worker, kind.mjs's; its `terminate(quiet)` ends
 * it, and is done when it does nothing more, as `quiet` may know sooner;
 * `compile(bytes)` a module, `write(fd, bytes)` and `say(line)` are its output and what is
 * said about it, `exit(code, ms, run)` is told after each run.
 */
export function host({ spawn, compile, write, say, exit, failed, clock = () => "" }, { argv, env, cwd, root, uid = 0, runs = 1, rest = 0, loud = false, trace = false, more = 40, keep, translator, image, room }) {
  const ctl = newCtl();
  const go = (x) => { Atomics.store(ctl, AGAIN, x); Atomics.notify(ctl, AGAIN); };
  /** By program: one module of all that runs so far asked for, and where its functions are. */
  const packs = new Map(), asked = new Map(), spaces = new Map(), others = [];
  let start = performance.now(), run = 1, up = Infinity, ended = [], over = false;
  clock();

  function thread({ space, n, i }) {
    const s = spaces.get(space);
    others[n] = spawn("thread", { room, ctl, trace, loud, n, i, run, memory: s.memory, own: s.own, code: s.code, known: s.pack?.known, pack: s.pack?.module }, heard, failed);
    others[n].space = space;
  }
  const stop = (n) => { const w = others[n]; if (!w) return; others[n] = null; ended.push(w.terminate(() => !Atomics.load(ctl, chan(n) + USED)).then(() => { Atomics.store(ctl, chan(n) + USED, 0); })); };
  function heard(m) {
    if (over) return;
    if (m.say) say(m.say);
    if (m.out) write(m.fd, m.out);
    if (m.space) {
      const s = m.space; spaces.set(s.id, s); s.pack = packs.get(s.exe);
      if (!asked.has(s.exe)) asked.set(s.exe, new Int32Array(new SharedArrayBuffer(1 << 20)));
      s.worker = spawn("translate", { ...s, pack: undefined, worker: undefined, known: s.pack?.known, asked: asked.get(s.exe), learn: run < runs && (run < 3 || !s.pack), translator, more, keep }, heard, failed);
    }
    if (m.thread) thread(m.thread);
    if (m.stop) m.stop.forEach(stop);
    if (m.end) {
      const s = spaces.get(m.end); spaces.delete(m.end); others.forEach((w, n) => { if (w?.space === m.end) stop(n); });
      if (loud) say(`-- ${s.exe}: ${s.own[MODULES]} modules, ${s.own[STATS + 2]} functions, ${s.own[STATS + 1]} instructions, ${s.own[STATS + 3]} KB, translating ${s.own[STATS]} ms`);
      ended.push(s.worker.terminate());
    }
    if (m.packed) {
      const { exe, bytes, known } = m.packed, t = performance.now();
      const took = (module) => { packs.set(exe, { module, known }); if (loud) say(`-- ${exe} in one module of ${(bytes.length / 1048576).toFixed(1)} MB, taken in in ${(performance.now() - t).toFixed(0)} ms`); };
      const c = compile(bytes); if (c instanceof Promise) ended.push(c.then(took, failed)); else took(c);
    }
    if (m.pool) { if (spaces.get(m.pool).pack) { up = 0; for (let i = 0; i < POOL; i++) ctl.fill(0, chan(i), chan(i) + 32), thread({ space: m.pool, n: i, i }); } else go(-1); }
    if (m.up !== undefined && ++up === POOL) { up = Infinity; go(POOL); }
    if (m.start) { start = performance.now(); clock(); }
    if (m.exit !== undefined) {
      const ms = performance.now() - start;
      if (loud) say(`-- ${ms.toFixed(0)} ms${clock()}`);
      exit(m.exit, ms, run);
      if (run >= runs) return end();
      // What was said before this is heard after it: the workers' own messages come when they come
      setTimeout(async () => { others.forEach((w, n) => stop(n)); for (let n = 0; n < ended.length; n++) await ended[n]; ended = []; run++; go(1); }, 100 + rest);
    }
  }
  const kernel = spawn("kernel", { ctl, trace, argv, env, runs, uid, root, cwd, image }, heard, failed);
  /** All its workers, whatever they are doing. */
  function end() { over = true; kernel.terminate(); others.forEach((w) => w?.terminate()); for (const s of spaces.values()) s.worker.terminate(); }
  return { end };
}
