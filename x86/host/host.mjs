// The main thread's part, under Node and in a page: the only one that is never asleep, so
// the one that makes the workers, ends them, and takes in what was translated as one module.
import { AGAIN, USED, LIVE, newCtl, chan, STATS, MODULES } from "./shared.mjs";

/** Threads' workers that wait for a program that was here before. */
const POOL = 8;

/**
 * Runs `argv`, `runs` times, from the second on with what the runs before had translated.
 * `spawn(file, heard, failed)` makes a worker of file.mjs: {post(message), end()}, where
 * `end` is done when it does nothing more. The kernel's is given all it needs at once, last;
 * `compile(bytes)` a module, `write(fd, bytes)` and `say(line)` are its output and what is
 * said about it, `exit(code, ms, run)` is told after each run.
 */
export function host({ spawn, compile, write, say, exit, failed, clock = () => "" }, { argv, env, cwd, root, uid = 0, runs = 1, rest = 0, loud = false, trace = false, more = 40, keep, translator, image, room, learn = true }) {
  const ctl = newCtl();
  const go = (x) => { Atomics.store(ctl, AGAIN, x); Atomics.notify(ctl, AGAIN); };
  /** By program: one module of all that runs so far asked for, and where its functions are. */
  const packs = new Map(), asked = new Map(), spaces = new Map(), others = [];
  let start = performance.now(), run = 1, up = Infinity, ended = [], over = false;
  clock();

  // ---- workers, used again ----
  const idle = [], jobs = new Set();
  /** A thread or a translator in the memory of `own`. */
  function start1(kind, data, space, used = 1) {
    let w = idle.pop();
    if (!w) { w = spawn("worker", (m) => { if (m.free) { const j = w.job; w.job = null; if (idle.length < 24) idle.push(w); else w.end(); j.done(); } else heard(m); }, failed); }
    const j = { w, space, own: data.own, n: data.n, used, kind }; j.over = new Promise((done) => { j.done = () => { jobs.delete(j); done(); }; });
    w.job = j; jobs.add(j); w.post({ kind, ...data });
    return j;
  }
  /** It should be over: it looks for itself wherever it waits, but it may be in a loop of the program's. */
  async function stop(j) {
    const late = setTimeout(async () => {
      const { w } = j; if (w.job !== j) return;
      await w.end(); if (w.job !== j) return; w.job = null;
      // It may have said so itself, and the place be another's by now. Its memory is not used again
      if (j.kind === "thread") Atomics.compareExchange(ctl, chan(j.n) + USED, j.used, 0);
      j.done();
    }, 100);
    await j.over; clearTimeout(late);
  }

  function thread({ space, n, i, used }) {
    const s = spaces.get(space);
    others[n] = start1("thread", { room, ctl, trace, loud, n, i, run, memory: s.memory, own: s.own, code: s.code, known: s.pack?.known, pack: s.pack?.module }, space, used);
  }
  function heard(m) {
    if (over) return;
    if (m.say) say(m.say);
    if (m.out) write(m.fd, m.out);
    if (m.space) {
      const s = m.space; spaces.set(s.id, s); s.pack = packs.get(s.exe);
      if (!asked.has(s.exe)) asked.set(s.exe, new Int32Array(new SharedArrayBuffer(1 << 20)));
      start1("translate", { ...s, pack: undefined, known: s.pack?.known, asked: asked.get(s.exe), learn, translator, more, keep }, s.id);
    }
    if (m.thread) thread(m.thread);
    if (m.stop) for (const n of m.stop) if (others[n]) { stop(others[n]); others[n] = null; }
    if (m.end) {
      const s = spaces.get(m.end); spaces.delete(m.end); others.forEach((j, n) => { if (j?.space === m.end) { stop(j); others[n] = null; } });
      if (loud) say(`-- ${s.exe}: ${s.own[MODULES]} modules, ${s.own[STATS + 2]} functions, ${s.own[STATS + 1]} instructions, ${s.own[STATS + 3]} KB, translating ${s.own[STATS]} ms`);
    }
    if (m.packed) {
      const { exe, bytes, known } = m.packed, t = performance.now();
      const took = (module) => { packs.set(exe, { module, known }); if (loud) say(`-- ${exe} in one module of ${(bytes.length / 1048576).toFixed(1)} MB, taken in in ${(performance.now() - t).toFixed(0)} ms`); };
      const c = compile(bytes); if (c instanceof Promise) ended.push(c.then(took, failed)); else took(c);
    }
    if (m.pool) { if (spaces.get(m.pool).pack) { up = 0; for (let i = 0; i < POOL; i++) ctl.fill(0, chan(i), chan(i) + 32), Atomics.add(spaces.get(m.pool).own, LIVE, 1), thread({ space: m.pool, n: i, i }); } else go(-1); }
    if (m.up !== undefined && ++up === POOL) { up = Infinity; go(POOL); }
    if (m.start) { start = performance.now(); clock(); }
    if (m.exit !== undefined) {
      const ms = performance.now() - start;
      if (loud) say(`-- ${ms.toFixed(0)} ms${clock()}`);
      exit(m.exit, ms, run);
      if (run >= runs) return end();
      // What was said before this is heard after it: the workers' own messages come when they come
      // and a translator may be making the one module of what it knows
      setTimeout(async () => { for (const j of jobs) await (j.kind === "thread" ? stop(j) : j.over); for (let n = 0; n < ended.length; n++) await ended[n]; ended = []; run++; go(1); }, 100 + rest);
    }
  }
  const kernel = spawn("kernel", heard, failed, { ctl, trace, argv, env, runs, uid, root, cwd, image });
  /** All its workers, whatever they are doing. */
  function end() { over = true; kernel.end(); for (const w of idle) w.end(); for (const j of jobs) j.w.end(); }
  return { end };
}
