// One of the program's threads at a time, for as long as its memory is there.
import { parentPort } from "node:worker_threads";
import { DEAD, FILED, over, ask, chan, stateOf, SYS, ASK, AT, SLOT, GO, RIP, CTID, TID, SIGNAL, ALARM, FUTEX, USED, END, KERNEL, TRANSLATOR, DIR, OWNER, FOUND, POKE, POKED, FAULT, COMMON, X87, WRITTEN, KNOWN, home } from "./shared.mjs";
import inspector from "node:inspector";
import fs from "node:fs";
import { x87 } from "./x87.mjs";

class Halt { constructor(at) { this.at = at; } }
export function thread(workerData) {
  const { memory, common, ctl, own, code, known, n: me, i: place, trace, loud } = workerData;
  // Of this worker's stack, what the program's calls may have: with none left they start again from
  // here (func.rs). A handler has a quarter of it more, on top of them.
  const ROOM = workerData.room;
  const C = chan(me), S = stateOf(place), G = S / 8, views = over(memory), shared = common && over(common);
  /** The memory that `at` is in, and where there. */
  const of = (at) => shared && at >>> 0 >= COMMON ? [shared(), (at >>> 0) - COMMON] : [views(), at >>> 0];
  /** Which memory has the word at `at`, and where there. */
  const word = (at) => { const [v, a] = of(at); return [v.i32, a >>> 2]; };
  const table = new WebAssembly.Table({ initial: 4096, element: "anyfunc" });
  class Over extends Error {}
  class Gone extends Error {}
  /** Was this thread ended, by another or with its process? Then it does nothing more. */
  const look = () => { if (Atomics.load(ctl, C + END)) throw new Gone(); };
  const wonder = (c, bell, at, what) => { ask(c, bell, at, what, look); look(); };
  const say = (s) => { parentPort.postMessage({ say: s }); };

  const T = { ask: 0, make: 0, put: 0, sys: 0, wrote: 0, wrotes: 0, misses: 0, finds: 0, calls: 0 }, tick = () => performance.now();
  const loaded = new Set(); let heard = 0;
  /** Module `k`, with what it puts in the table. Only those this thread goes to, for a browser may let all
   *  of a program's threads have so much code and no more: so they come in any order. Of a place that is
   *  another's by now, what was there stays: a function that is newer, or a stand-in where the code is no more. */
  function load(k) {
    if (loaded.has(k)) return; loaded.add(k);
    const t = tick(), one = k === 0 && workerData.pack, at = one ? 0 : own[DIR + k * 3], m = one || new WebAssembly.Module(new Uint8Array(code, at, own[DIR + k * 3 + 1]).slice());
    const t1 = tick(); T.make += t1 - t;
    const where = own[DIR + k * 3 + 2], list = one ? [] : new Int32Array(code, where + 4, new Int32Array(code, where, 1)[0]), others = [];
    for (let j = 2; j < list.length; j++) { const s = list[j], made = j - 2 < list[0], o = own[OWNER + s]; if (made && o === k + 1) continue; const was = s < table.length ? table.get(s) : null; if (was || made && o) others.push([s, o, was]); }
    for (;;) try { new WebAssembly.Instance(m, { e: env }); break; } catch (e) { if (!(e instanceof RangeError || e instanceof WebAssembly.RuntimeError) || table.length > 1e7) throw e; table.grow(table.length); }
    T.put += tick() - t1;
    for (const [s, o, was] of others) if (was) table.set(s, was); else load(o - 1);
  }
  const slots = new Map(), was = known && new Int32Array(known.buffer, KNOWN * 8, 65536);
  /** The function at `at`, made if it is not there; its place in the table, which stays its own. */
  function miss(at) {
    const t = tick(); T.misses++;
    own[C + AT] = at;
    wonder(own, TRANSLATOR, C + ASK);
    T.ask += tick() - t;
    const slot = own[C + SLOT], o = own[OWNER + slot];
    hear(); if (o) load(o - 1);
    slots.set(at, slot);
    return slot;
  }
  /** Has another thread written over code? */
  const hear = () => { const to = own[DEAD]; for (; heard < to; heard++) { const at = own[DIR + heard * 3 + 2]; if (at && new Int32Array(code, at, 3)[2]) load(heard); } };
  function ensure(at) {
    const s = slots.get(at); if (s !== undefined) return s;
    // Of the one module, if what is there is still what it was made of
    if (known && was[at >>> 16] === views().i32[(FILED >>> 2) + (at >>> 16)]) for (let k = home(at); known[k * 2]; k = (k + 1) & (KNOWN - 1)) if (known[k * 2] === (at | 0)) { const slot = known[k * 2 + 1] >> 1; slots.set(at, slot); return slot; }
    return miss(at);
  }
  /** The program wrote over code it had written before, or so much at once that it may have. */
  function wrote(at, len) {
    at >>>= 0; len >>>= 0;
    if (!len) return;
    if (len > 16) { const { u8 } = views(), a = WRITTEN + (at >>> 6), b = WRITTEN + ((at + len - 1) >>> 6) + 1; let k = a; while (k < b && !u8[k]) k++; if (k === b) return; }
    else {
      // Is it one of the eights that has code?
      const { u8 } = views(), end = at + len - 1; let hit = 0;
      for (let k = at >>> 3; k <= end >>> 3; k++) hit |= u8[WRITTEN + (k >>> 3)] >> (k & 7) & 1;
      if (!hit) return;
    }
    own[C + AT] = at; own[C + SLOT] = len;
    const t = tick(); T.wrotes++;
    wonder(own, TRANSLATOR, C + ASK, 2);
    T.wrote += tick() - t;
    hear();
  }
  const fpu = x87(views), u64 = (x) => BigInt.asUintN(64, x), M = (1n << 64n) - 1n;
  const text = (s) => [0, 4, 8].map((k) => s.charCodeAt(k) | s.charCodeAt(k + 1) << 8 | s.charCodeAt(k + 2) << 16 | s.charCodeAt(k + 3) << 24);
  const [vb, vd, vc] = text("AuthenticAMD");
  function cpuid(leaf, sub) {
    switch (leaf >>> 0) {
      case 0: return [7, vb, vc, vd];
      case 1: return [0x00000f12, 1 << 16 | 8 << 8, 1 << 13, 1 << 0 | 1 << 4 | 1 << 8 | 1 << 15 | 1 << 19 | 1 << 23 | 1 << 24 | 1 << 25 | 1 << 26];
      case 7: return sub ? [0, 0, 0, 0] : [0, 1 << 9, 0, 0];
      case 0x80000000: return [0x80000008, vb, vc, vd];
      case 0x80000001: return [0x00000f12, 0, 1, 1 << 11 | 1 << 20 | 1 << 29];
      case 0x80000005: return [0, 0, 32 << 24 | 8 << 16 | 1 << 8 | 64, 32 << 24 | 8 << 16 | 1 << 8 | 64];
      case 0x80000006: return [0, 0, 512 << 16 | 6 << 12 | 1 << 8 | 64, 16 << 18 | 9 << 12 | 1 << 8 | 64];
      case 0x80000008: return [48 << 8 | 48, 0, 0, 0];
    }
    return [0, 0, 0, 0];
  }
  function help(s, what, ea, x) {
    const { r } = views(), g = G; let v; [v, ea] = of(ea); const { dv, u8 } = v;
    switch (what) {
      case 0: { const [a, b, c, d] = cpuid(Number(r[g] & 0xffffffffn), Number(r[g + 1] & 0xffffffffn)); r[g] = BigInt(a >>> 0); r[g + 3] = BigInt(b >>> 0); r[g + 1] = BigInt(c >>> 0); r[g + 2] = BigInt(d >>> 0); return 0; }
      case 1: { const t = process.hrtime.bigint(); r[g] = t & 0xffffffffn; r[g + 2] = t >> 32n; return 0; }
      case 2: { const n = u64(r[g + 2]) << 64n | u64(r[g]), d = u64(r[g + 55]); const q = n / d; if (q > M) throw new Error("divide error"); r[g] = q; r[g + 2] = n % d; return 0; }
      case 3: { const n = r[g + 2] << 64n | u64(r[g]), d = r[g + 55]; r[g] = n / d; r[g + 2] = n % d; return 0; }
      case 4: {
        // Two words at once is more than there is here: one thread at a time, by a lock of our own
        const { i32 } = v, L = v === views() ? 0x8000 >> 2 : 0; while (Atomics.compareExchange(i32, L, 0, 1)) Atomics.wait(i32, L, 1, 1);
        try { const lo = dv.getBigInt64(ea, true), hi = dv.getBigInt64(ea + 8, true); if (lo === r[g] && hi === r[g + 2]) { dv.setBigInt64(ea, r[g + 3], true); dv.setBigInt64(ea + 8, r[g + 1], true); return 1; } r[g] = lo; r[g + 2] = hi; return 0; }
        finally { Atomics.store(i32, L, 0); Atomics.notify(i32, L, 1); }
      }
      case 5: return fpu.run(x, ea, v);
      case 6: r[g] = 3n; r[g + 2] = 0n; return 0;
      case 7: u8.fill(0, ea, ea + 160); dv.setUint16(ea, fpu.cw, true); dv.setUint32(ea + 24, views().u32[(S + 432) >>> 2], true); dv.setUint32(ea + 28, 0xffff, true); u8.set(views().u8.subarray(S + 128, S + 384), ea + 160); return 0;
      case 8: fpu.cw = dv.getUint16(ea, true); views().u32[(S + 432) >>> 2] = dv.getUint32(ea + 24, true); views().u8.set(u8.subarray(ea + 160, ea + 416), S + 128); return 0;
    }
    throw new Error(`help ${what}`);
  }

  let ctid = 0;
  /** Asleep, unless a signal comes. */
  const nap = (ms, rest) => { if (Atomics.wait(ctl, C + ALARM, 0, ms) === "timed-out") return 0; if (rest) { const [{ dv }, r] = of(rest); rest = r; dv.setBigInt64(rest, 0n, true); dv.setBigInt64(rest + 8, 0n, true); } return -4; };
  const time = (p) => { const [{ dv }, at] = of(p); return p ? Number(dv.getBigInt64(at, true)) * 1000 + Number(dv.getBigInt64(at + 8, true)) / 1e6 : Infinity; };
  const now = (id) => id === 0 || id === 5 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint();
  /** What needs nobody else. */
  const here = {
    228: (id, p) => { const t = now(id), [{ dv }, at] = of(p); dv.setBigInt64(at, t / 1000000000n, true); dv.setBigInt64(at + 8, t % 1000000000n, true); return 0; },
    96: (p) => { const t = Date.now(), [{ dv }, at] = of(p); if (p) { dv.setBigInt64(at, BigInt(Math.floor(t / 1000)), true); dv.setBigInt64(at + 8, BigInt((t % 1000) * 1000), true); } return 0; },
    201: () => Math.floor(Date.now() / 1000),
    186: () => ctl[C + TID], 24: () => 0,
    218: (at) => { ctid = at; return ctl[C + TID]; },
    35: (at, rest) => nap(time(at), rest),
    230: (id, flags, at, rest) => nap(Math.max(0, time(at) - (flags & 1 ? Number(now(id)) / 1e6 : 0)), flags & 1 ? 0 : rest),
    202: (at, op, val, t, at2, val3) => {
      const [i32, w] = word(at), k = op & 127;
      switch (k) {
        case 0: case 9: {
          let ms = time(t);
          if (k === 9 && t) ms = Math.max(0, ms - Number(now(op & 256 ? 0 : 1)) / 1e6);
          Atomics.store(ctl, C + FUTEX, at);
          const r = Atomics.load(ctl, C + ALARM) ? "ok" : Atomics.wait(i32, w, val | 0, ms);
          Atomics.store(ctl, C + FUTEX, 0);
          if (Atomics.load(ctl, C + ALARM)) return r === "timed-out" ? -110 : -4;
          return r === "ok" ? 0 : r === "timed-out" ? -110 : -11;
        }
        case 1: case 10: return Atomics.notify(i32, w, val);
        case 4: if (Atomics.load(i32, w) !== (val3 | 0)) return -11; // falls through
        case 3: return Atomics.notify(i32, w); // all of them, who will look again
        case 5: {
          const o = val3 >> 28 & 7, cmp = val3 >> 24 & 15, x = val3 << 8 >> 20, y = val3 << 20 >> 20, [m2, a] = word(at2);
          const was = [Atomics.exchange, Atomics.add, Atomics.or, (m, j, z) => Atomics.and(m, j, ~z), Atomics.xor][o](m2, a, val3 < 0 ? 1 << x : x);
          let woken = Atomics.notify(i32, w, val);
          if ([was === y, was !== y, was < y, was <= y, was > y, was >= y][cmp]) woken += Atomics.notify(m2, a, t);
          return woken;
        }
      }
      return -38;
    },
    60: () => { throw new Over(); },
  };
  function syscall(s, next) { const r = call(s, next); hear(); return r; }
  /** A handler, run to its end from here; then on where the program was, or where the handler says. */
  let back = false, deep = 0;
  function handler(next) {
    // One that jumps out of it never ends here. So not ever deeper: from some depth on it is gone
    // to like anything else, and everybody here returns
    if (deep === 3) return ctl[C + RIP];
    deep++;
    try { for (let rip = ctl[C + RIP]; !back;) rip = poked(table.get(ensure(rip))(S, ROOM >> 2)); } finally { deep--; }
    back = false; const rip = ctl[C + RIP];
    return rip === next ? 0 : rip;
  }
  /** At `rip`, with everything in memory: is there a signal? It may be in the middle of anything, so
   *  what a system call leaves to the program is kept for it: flags, MMX, x87. */
  function poked(rip) {
    const { i32, u8 } = views(); i32[(S + POKE) >>> 2] = 0;
    // It asked for what is nowhere: the signal for that, and if that is seen to, on where the handler says
    if (i32[(S + FAULT) >>> 2]) { i32[(S + FAULT) >>> 2] = 0; ctl[C + RIP] = rip; return kernel(rip, 4) || ctl[C + RIP]; }
    if (!Atomics.load(ctl, C + ALARM)) return rip;
    const kept = u8.slice(S + 384, S + 408), mm = u8.slice(S + 448, S + 512), fp = fpu.hold();
    ctl[C + RIP] = rip;
    const to = kernel(rip, 2); if (to) return to;
    u8.set(kept, S + 384); u8.set(mm, S + 448); fp();
    return rip;
  }
  /** The kernel answered; and it may have put the thread into a handler, or taken it from one. */
  function kernel(next, what) {
    const t = tick(); T.calls++; fpu.store(S + X87); // it may go on in another worker
    wonder(ctl, KERNEL, C + SYS, what);
    T.sys += tick() - t;
    const did = ctl[C + SIGNAL]; if (!did) return 0;
    ctl[C + SIGNAL] = 0;
    if (did === 2) return handler(next);
    if (did === 1) back = true;
    return ctl[C + RIP];
  }
  function call(s, next) {
    const { r } = views(), nr = Number(r[G]), f = here[nr];
    ctl[C + RIP] = next;
    if (f) {
      const a = (k) => Number(BigInt.asUintN(32, r[G + k]));
      r[G] = BigInt(f(a(7), a(6), a(2), a(10), a(8), a(9))); look();
      if (trace && nr !== 228) say(`${ctl[C + TID]}: ${nr}(${[7, 6, 2, 10, 8, 9].map((k) => a(k).toString(16)).join(", ")}) = ${r[G]}`);
      return Atomics.load(ctl, C + ALARM) ? kernel(next, 2) : 0;
    }
    if (nr === 231 && loud) say(`-- thread ${ctl[C + TID]}: ${JSON.stringify(T, (k, v) => typeof v === "number" ? Math.round(v) : v)}`);
    if (nr === 231 && session) session.post("Profiler.stop", (e, { profile }) => fs.writeFileSync(process.env.PROF, JSON.stringify(profile)));
    return kernel(next, 1);
  }
  const env = {
    m: memory, n: common, t: table, miss, syscall, help, wrote,
    find(s, at) { T.finds++; hear(); if (Atomics.load(ctl, C + ALARM)) { views().i32[(S + POKED) >>> 2] = at; return 0; } const slot = ensure(at), { i32 } = views(), k = (S + FOUND + ((at ^ (at >>> 11)) & 2047) * 8) >> 2; i32[k + 1] = slot; i32[k] = at; return slot; },
    stop(s, at) { const { u8 } = views(); at >>>= 0; if (u8[at] !== 0xf4 && u8[at] !== 0xcc && !(u8[at] === 15 && u8[at + 1] === 11)) say(`-- what is at ${at.toString(16)} is not known: ${Buffer.from(u8.slice(at, at + 12)).toString("hex")}`); throw new Halt(at); },
  };
  // PROF=<file>: what the first thread did, from its second run on
  if (workerData.pack) load(0);
  // In place 0: it goes back to the host with the address it was asked for
  table.set(0, new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 2, 11, 1, 1, 101, 1, 109, 2, 3, 0, 128, 128, 4, 3, 2, 1, 0, 7, 5, 1, 1, 98, 0, 0, 10, 10, 1, 8, 0, 32, 0, 40, 2, 140, 4, 11)), { e: { m: memory } }).exports.b);
  parentPort.postMessage({ up: me });
  let run = workerData.run, session = null;
  function profile() {
    if (!process.env.PROF || me) return;
    if (run === +(process.env.AT ?? 4)) { session = new inspector.Session(); session.connect(); session.post("Profiler.enable"); session.post("Profiler.setSamplingInterval", { interval: 500 }); session.post("Profiler.start"); }
  }
  try { for (;;) {
    Atomics.wait(ctl, C + GO, 0); look(); profile();
    ctid = ctl[C + CTID]; back = false; fpu.load(S + X87);
    let left = 0n;
    try {
      let rip = ctl[C + RIP];
      for (;;) try { rip = poked(table.get(ensure(rip))(S, ROOM)); back = false; } catch (e) {
        // It ends itself this way, or is where nothing can be run: a signal, which it may be waiting for
        if (!(e instanceof Halt)) throw e;
        ctl[C + RIP] = e.at + (views().u8[e.at] === 0xcc ? 1 : 0); rip = kernel(ctl[C + RIP], 3) || ctl[C + RIP]; back = false;
      }
    } catch (e) {
      const { r } = views();
      if (e instanceof Gone) throw e;
      if (e instanceof Over) left = r[G + 7];
      else {
        say(`thread ${ctl[C + TID]}: ${e.stack?.includes(e.message) ? "" : `${e}\n`}${e.stack}\n${["rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15"].map((x, k) => `${x}=${u64(r[G + k]).toString(16)}`).join(" ")}`);
        if (process.env.CHECK) ask(own, TRANSLATOR, C + ASK, 3);
        r[G] = 231n; r[G + 7] = 139n;
        wonder(ctl, KERNEL, C + SYS);
      }
    }
    if (ctid) { const [i32, w] = word(ctid); Atomics.store(i32, w, 0); Atomics.notify(i32, w); }
    Atomics.store(ctl, C + GO, 0);
    // It is free again
    const { r } = views(); r[G] = 60n; r[G + 7] = left;
    wonder(ctl, KERNEL, C + SYS);
  } } catch (e) { if (!(e instanceof Gone)) throw e; }
  Atomics.store(ctl, C + USED, 0);
}
