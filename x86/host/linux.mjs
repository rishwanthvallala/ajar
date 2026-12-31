// What a program asks of Linux, answered here.
import fs from "node:fs";
import crypto from "node:crypto";

export class Exit extends Error { constructor(code) { super(`exit ${code}`); this.code = code; } }
const E = { ENOENT: 2, EBADF: 9, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENOTTY: 25, ESPIPE: 29, EPIPE: 32, ERANGE: 34, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40 };
const PAGE = 4096, up = (n) => Math.ceil(n / PAGE) * PAGE;
const STACK = 0x3f000000, STACK_SIZE = 8 << 20, MMAP = 0x40000000;

export function linux({ memory, views, S }) {
  let brk = 0, least = 0, names = [];
  /** What is mapped above MMAP: [from, to), in order. */
  const mapped = [];
  const text = (at) => { const { u8 } = views(); let e = at; while (u8[e]) e++; return Buffer.from(u8.slice(at, e)).toString(); };
  const room = (len) => { let at = MMAP; for (const [a, b] of mapped) { if (a - at >= len) break; at = Math.max(at, b); } return at; };
  const take = (at, len) => { drop(at, len); mapped.push([at, at + len]); mapped.sort((x, y) => x[0] - y[0]); const need = at + len - memory.buffer.byteLength; if (need > 0) memory.grow(Math.ceil(need / 65536)); };
  const drop = (at, len) => { for (let k = mapped.length - 1; k >= 0; k--) { const [a, b] = mapped[k]; if (b <= at || a >= at + len) continue; const keep = []; if (a < at) keep.push([a, at]); if (b > at + len) keep.push([at + len, b]); mapped.splice(k, 1, ...keep); } };
  const stat = (at, s) => {
    const { dv, u8 } = views(); u8.fill(0, at, at + 144);
    const q = (o, x) => dv.setBigUint64(at + o, BigInt(Math.trunc(x)), true), d = (o, x) => dv.setUint32(at + o, x, true);
    q(0, s.dev); q(8, s.ino); q(16, s.nlink); d(24, s.mode); d(28, s.uid); d(32, s.gid); q(40, s.rdev); q(48, s.size); q(56, s.blksize); q(64, s.blocks);
    for (const [o, ms] of [[72, s.atimeMs], [88, s.mtimeMs], [104, s.ctimeMs]]) { q(o, ms / 1000); q(o + 8, (ms % 1000) * 1e6); }
    return 0;
  };
  const vec = (at, n) => { const { dv } = views(); return Array.from({ length: n }, (_, k) => [dv.getUint32(at + k * 16, true), dv.getUint32(at + k * 16 + 8, true)]); };
  const write = (fd, at, n, pos = null) => { let done = 0; while (done < n) { try { done += fs.writeSync(fd, views().u8.subarray(at + done, at + n), 0, n - done, pos === null ? null : pos + done); } catch (e) { if (e.code !== "EAGAIN") throw e; } } return n; };

  const calls = {
    0: (fd, at, n) => fs.readSync(fd, views().u8, at, n, null),
    1: (fd, at, n) => write(fd, at, n),
    2: (p, f, m) => calls[257](-100, p, f, m),
    3: (fd) => { if (fd > 2) fs.closeSync(fd); return 0; },
    5: (fd, at) => stat(at, fs.fstatSync(fd)),
    8: () => -E.ESPIPE,
    9: (at, len, prot, flags, fd, off) => {
      len = up(len);
      if (!(flags & 0x10)) at = room(len);
      take(at, len);
      const { u8 } = views();
      u8.fill(0, at, at + len);
      if (!(flags & 0x20)) fs.readSync(fd, u8, at, len, off);
      return at;
    },
    10: () => 0, 28: () => 0,
    11: (at, len) => { drop(at, up(len)); return 0; },
    12: (at) => { if (at >= least && at < STACK - STACK_SIZE) { if (at > brk) views().u8.fill(0, brk, at); brk = at; } return brk; },
    13: () => 0, 14: () => 0, 131: () => 0,
    16: () => -E.ENOTTY,
    17: (fd, at, n, off) => fs.readSync(fd, views().u8, at, n, off),
    18: (fd, at, n, off) => write(fd, at, n, off),
    20: (fd, at, n) => vec(at, n).reduce((s, [a, l]) => s + write(fd, a, l), 0),
    21: (p) => { fs.accessSync(text(p)); return 0; },
    25: (at, old, len) => { old = up(old); len = up(len); if (len <= old) { drop(at + len, old - len); return at; } const to = room(len); take(to, len); const { u8 } = views(); u8.fill(0, to + old, to + len); u8.copyWithin(to, at, at + old); drop(at, old); return to; },
    39: () => 1, 186: () => 1, 110: () => 0, 102: () => 0, 104: () => 0, 107: () => 0, 108: () => 0,
    60: (c) => { throw new Exit(c & 255); }, 231: (c) => { throw new Exit(c & 255); },
    63: (at) => { const { u8 } = views(); u8.fill(0, at, at + 390); ["Linux", "pad", "6.1.0", "#1 SMP", "x86_64"].forEach((s, k) => u8.set(Buffer.from(s), at + k * 65)); return 0; },
    79: (at, n) => { const b = Buffer.from(process.cwd() + "\0"); if (b.length > n) return -E.ERANGE; views().u8.set(b, at); return b.length; },
    89: (p, at, n) => calls[267](-100, p, at, n),
    96: (at) => { const t = Date.now(), { dv } = views(); dv.setBigInt64(at, BigInt(Math.floor(t / 1000)), true); dv.setBigInt64(at + 8, BigInt((t % 1000) * 1000), true); return 0; },
    158: (what, at) => { const { u32 } = views(); if (what === 0x1002) u32[(S + 416) >> 2] = at; else if (what === 0x1001) u32[(S + 424) >> 2] = at; else return -E.EINVAL; return 0; },
    202: () => 0,
    218: () => 1, 273: () => 0,
    228: (id, at) => { const t = id === 0 || id === 5 ? BigInt(Date.now()) * 1000000n : process.hrtime.bigint(), { dv } = views(); dv.setBigInt64(at, t / 1000000000n, true); dv.setBigInt64(at + 8, t % 1000000000n, true); return 0; },
    229: (id, at) => { if (at) { const { dv } = views(); dv.setBigInt64(at, 0n, true); dv.setBigInt64(at + 8, 1n, true); } return 0; },
    257: (dir, p, flags, mode) => {
      const C = fs.constants; let f = [C.O_RDONLY, C.O_WRONLY, C.O_RDWR][flags & 3];
      for (const [bit, name] of [[0x40, "O_CREAT"], [0x80, "O_EXCL"], [0x200, "O_TRUNC"], [0x400, "O_APPEND"], [0x800, "O_NONBLOCK"], [0x10000, "O_DIRECTORY"]]) if (flags & bit) f |= C[name];
      return fs.openSync(text(p), f, mode);
    },
    262: (dir, p, at, flags) => stat(at, flags & 0x1000 && !text(p) ? fs.fstatSync(dir) : flags & 0x100 ? fs.lstatSync(text(p)) : fs.statSync(text(p))),
    267: (dir, p, at, n) => { const f = text(p); const b = Buffer.from(f === "/proc/self/exe" ? names[0] : fs.readlinkSync(f)).subarray(0, n); views().u8.set(b, at); return b.length; },
    302: (pid, what, set, old) => { if (old) { const { dv } = views(), n = what === 3 ? BigInt(STACK_SIZE) : what === 7 ? 1024n : -1n; dv.setBigInt64(old, n, true); dv.setBigInt64(old + 8, n, true); } return 0; },
    318: (at, n) => { const b = crypto.randomBytes(n); views().u8.set(b, at); return n; },
  };

  function syscall(s) {
    const { r } = views(), g = s >>> 3, n = Number(r[g]), a = (k) => { const x = r[g + k]; return x >= -2147483648n && x < 0n ? Number(x) : Number(BigInt.asUintN(32, x)); };
    const f = calls[n];
    let out;
    if (!f) { if (process.env.TRACE) console.error(`-- syscall ${n} is not known`); out = -E.ENOSYS; } else {
      try { out = f(a(7), a(6), a(2), a(10), a(8), a(9)); } catch (e) { if (e instanceof Exit || !e.code) throw e; out = -(E[e.code] ?? E.EINVAL); }
      if (process.env.TRACE) console.error(`-- ${n}(${[7, 6, 2, 10, 8, 9].map((k) => a(k).toString(16)).join(", ")}) = ${out}`);
    }
    views().r[g] = BigInt(out);
    return 0;
  }

  /** The program at `file` put in memory with its arguments; where it begins. */
  function load(file, args, env) {
    const b = fs.readFileSync(file), d = new DataView(b.buffer, b.byteOffset, b.length), { u8, dv, r } = views();
    if (d.getUint32(0) !== 0x7f454c46 || d.getUint16(18, true) !== 62) throw new Error(`${file} is not an x86-64 program`);
    const base = d.getUint16(16, true) === 3 ? 0x400000 : 0, at = Number(d.getBigUint64(32, true)), n = d.getUint16(56, true);
    let phdr = 0, end = 0;
    for (let k = 0; k < n; k++) {
      const p = at + k * 56, type = d.getUint32(p, true), q = (o) => Number(d.getBigUint64(p + o, true));
      if (type === 3) throw new Error(`${file} wants ${b.subarray(q(8), q(8) + q(32) - 1)}`);
      if (type !== 1) continue;
      const [off, to, len, size] = [q(8), base + q(16), q(32), q(40)];
      u8.set(b.subarray(off, off + len), to);
      if (at >= off && at < off + len) phdr = to + at - off;
      end = Math.max(end, to + size);
    }
    brk = least = up(end);
    names = [fs.realpathSync(file)];
    let sp = STACK;
    const put = (s) => { const x = Buffer.from(s + "\0"); sp -= x.length; u8.set(x, sp); return sp; };
    const name = put(file), rnd = (sp -= 16, u8.set(crypto.randomBytes(16), sp), sp), platform = put("x86_64");
    const words = [args.length, ...args.map(put), 0, ...env.map(put), 0];
    const entry = base + Number(d.getBigUint64(24, true));
    words.push(...[[3, phdr], [4, 56], [5, n], [6, PAGE], [7, 0], [8, 0], [9, entry], [11, 0], [12, 0], [13, 0], [14, 0], [15, platform], [16, 0x178bfbff], [17, 100], [23, 0], [25, rnd], [31, name], [0, 0]].flat());
    sp = Math.floor((sp - words.length * 8) / 16) * 16;
    words.forEach((w, k) => dv.setBigUint64(sp + k * 8, BigInt(w), true));
    r[S / 8 + 4] = BigInt(sp);
    dv.setUint32(S + 432, 0x1f80, true);
    return entry;
  }
  return { syscall, load };
}
