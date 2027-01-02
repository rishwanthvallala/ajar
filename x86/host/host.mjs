// The main thread's part, under Node and in a page: the only one that is never asleep, so
// the one that makes the workers, ends them, and takes in what was translated as one module.
import { newKeys, typing } from "./tty.mjs";
import { AGAIN, SAVE, KERNEL, USED, LIVE, newCtl, chan, STATS, MODULES } from "./shared.mjs";

/** Threads' workers that wait for a program that was here before. */
const POOL = 8;

/**
 * Runs `argv`, `runs` times, from the second on with what the runs before had translated.
 * `spawn(file, heard, failed)` makes a worker of file.mjs: {post(message), end()}, where
 * `end` is done when it does nothing more. The kernel's is given all it needs at once, last;
 * `compile(bytes)` a module, `write(fd, bytes)` and `say(line)` are its output and what is
 * said about it, `exit(code, ms, run)` is told after each run.
 * `packs`: by what is in a program, one module of all that was asked for of it so far, and where
 * its functions are: for the next run, or the next of its processes. `kept`, if there is one,
 * has them for longer: {load(key), a promise of {module, known} or null, save(key, bytes, known)}.
 * `store`: where what it writes is kept (keep.mjs), and `its`, the image that lies on; `saved({ms} or {error})` is told of it.
 * `tty`, {rows, cols}: its three are a terminal, and what is given back has `type(text)` and
 * `resize(rows, cols)`.
 */
export function host({ spawn, compile, write, say, exit, failed, clock = () => "" }, { argv, env, cwd, root, uid = 0, user, runs = 1, rest = 0, loud = false, trace = false, more = 40, keep, translator, image, room, learn = true, packs = new Map(), kept = null, store, its, saved = () => {}, tty = null, late = 100 }) {
  const ctl = newCtl(), keys = tty && newKeys(tty.rows ?? 24, tty.cols ?? 80);
  const go = (x) => { Atomics.store(ctl, AGAIN, x); Atomics.notify(ctl, AGAIN); };
  const asked = new Map(), spaces = new Map(), others = [];
  let start = performance.now(), run = 1, up = Infinity, ended = [], over = false;
  clock();

  // ---- workers, used again ----
  const idle = [], jobs = new Set();
  /** A thread or a translator in the memory of `own`. */
  function start1(kind, data, space, used = 1) {
    let w = idle.pop();
    if (!w) { w = spawn("worker", (m) => { if (m.free) { const j = w.job; w.job = null; if (!w.ending) { if (idle.length < 24) idle.push(w); else w.end(); } j.done(); } else heard(m); }, failed); }
    const j = { w, space, own: data.own, n: data.n, used, kind }; j.over = new Promise((done) => { j.done = () => { jobs.delete(j); done(); }; });
    w.job = j; jobs.add(j); w.post({ kind, ...data });
    return j;
  }
  /** It should be over: it looks for itself wherever it waits, but it may be in a loop of the program's. */
  async function stop(j) {
    const then = setTimeout(async () => {
      const { w } = j; if (w.job !== j) return;
      // It may say that it is free just now: what it was given after that nobody would do
      w.ending = true; await w.end(); if (w.job !== j) return; w.job = null;
      // It may have said so itself, and the place be another's by now. Its memory is not used again
      if (j.kind === "thread") Atomics.compareExchange(ctl, chan(j.n) + USED, j.used, 0);
      j.done();
    }, late);
    await j.over; clearTimeout(then);
  }

  function thread({ space, n, i, used }, s) {
    others[n] = start1("thread", { room, ctl, trace, loud, n, i, run, memory: s.memory, common: s.common, own: s.own, code: s.code, known: s.pack?.known, pack: s.pack?.module }, space, used);
  }
  function heard(m) {
    if (over) return;
    if (m.say) say(m.say);
    if (m.kept) saved(m.kept);
    if (m.out) write(m.fd, m.out);
    if (m.space) {
      const s = m.space; spaces.set(s.id, s);
      if (!asked.has(s.key)) asked.set(s.key, new Int32Array(new SharedArrayBuffer(1 << 20)));
      const begin = () => {
        s.pack = packs.get(s.key); const threads = s.waits; s.waits = null;
        start1("translate", { ...s, pack: undefined, known: s.pack?.known, asked: asked.get(s.key), learn, translator, more, keep }, s.id);
        // Those of a memory that is over by now see that for themselves
        for (const t of threads ?? []) thread(t, s);
      };
      if (kept && !packs.has(s.key)) packs.set(s.key, kept.load(s.key).then((p) => { packs.set(s.key, p); }, () => { packs.set(s.key, null); }));
      const p = packs.get(s.key);
      if (p instanceof Promise) { s.waits = []; ended.push(p.then(() => { if (!over) begin(); })); } else begin();
    }
    if (m.thread) { const s = spaces.get(m.thread.space); if (s?.waits) s.waits.push(m.thread); else thread(m.thread, s); }
    if (m.stop) for (const n of m.stop) if (others[n]) { stop(others[n]); others[n] = null; }
    if (m.end) {
      const s = spaces.get(m.end); spaces.delete(m.end); others.forEach((j, n) => { if (j?.space === m.end) { stop(j); others[n] = null; } });
      if (loud) say(`-- ${s.exe}: ${s.own[MODULES]} modules, ${s.own[STATS + 2]} functions, ${s.own[STATS + 1]} instructions, ${s.own[STATS + 3]} KB, translating ${s.own[STATS]} ms`);
    }
    if (m.packed) {
      const { exe, key, bytes, known } = m.packed, t = performance.now();
      const took = (module) => { packs.set(key, { module, known }); kept?.save(key, bytes, known); if (loud) say(`-- ${exe} in one module of ${(bytes.length / 1048576).toFixed(1)} MB, taken in in ${(performance.now() - t).toFixed(0)} ms`); };
      const c = compile(bytes); if (c instanceof Promise) ended.push(c.then(took, failed)); else took(c);
    }
    if (m.pool) { if (spaces.get(m.pool).pack) { up = 0; for (let i = 0; i < POOL; i++) ctl.fill(0, chan(i), chan(i) + 32), Atomics.add(spaces.get(m.pool).own, LIVE, 1), thread({ space: m.pool, n: i, i }, spaces.get(m.pool)); } else go(-1); }
    if (m.up !== undefined && ++up === POOL) { up = Infinity; go(POOL); }
    if (m.start) { start = performance.now(); clock(); }
    if (m.exit !== undefined) {
      const ms = performance.now() - start;
      if (loud) say(`-- ${ms.toFixed(0)} ms${clock()}`);
      exit(m.exit, ms, run);
      // With somewhere to keep it, what was learnt is packed first: the program's end was told already
      if (run >= runs) { if (kept) told = settle().then(end); else end(); return; }
      // What was said before this is heard after it: the workers' own messages come when they come
      // and a translator may be making the one module of what it knows
      setTimeout(async () => { await settle(); run++; go(1); }, 100 + rest);
    }
  }
  const kernel = spawn("kernel", heard, failed, { ctl, keys, trace, argv, env, runs, uid, user, root, cwd, image, store, its });
  /** Its threads are over, and what was learnt is where it is kept. */
  async function settle() { for (let n = 0; n < ended.length; n++) await ended[n]; for (const j of jobs) await (j.kind === "thread" ? stop(j) : j.over); for (let n = 0; n < ended.length; n++) await ended[n]; ended = []; }
  let told = null;
  /** All its workers, whatever they are doing. */
  function end() { over = true; kernel.end(); for (const w of idle) w.end(); for (const j of jobs) j.w.end(); }
  const hands = keys && typing(keys, () => { Atomics.add(ctl, KERNEL, 1); Atomics.notify(ctl, KERNEL); });
  /** What it wrote is kept, and if it is the `last` time, nothing after it. */
  async function save(last) {
    if (over) return; Atomics.store(ctl, SAVE, last ? 2 : 1); Atomics.add(ctl, KERNEL, 1); Atomics.notify(ctl, KERNEL);
    for (const t = performance.now(); !over && Atomics.load(ctl, SAVE) && performance.now() - t < 10000;) await new Promise((r) => setTimeout(r, 5));
  }
  return { ...hands, save, end, settled: () => told };
}
