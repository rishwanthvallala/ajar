// Runs an x86-64 Linux program under Node, translated: node run.mjs [-v] <program> [arguments]
import fs from "node:fs";
import { linux, Exit } from "./linux.mjs";
import { x87 } from "./x87.mjs";

const argv = process.argv.slice(2);
const loud = argv[0] === "-v" && argv.shift();
const PAGES = 0x60000000 / 65536;
const memory = new WebAssembly.Memory({ initial: PAGES, maximum: 65536, shared: true });
const v = { dv: null, u8: null, i32: null, u32: null, r: null };
export const views = () => { if (v.dv?.buffer !== memory.buffer) { const b = memory.buffer; v.dv = new DataView(b); v.u8 = new Uint8Array(b); v.i32 = new Int32Array(b); v.u32 = new Uint32Array(b); v.r = new BigInt64Array(b, 0, b.byteLength / 8); } return v; };
const S = 0x10000, FOUND = 1024;
const took = { translate: 0, compile: 0, modules: 0 };

const table = new WebAssembly.Table({ initial: 1024, element: "anyfunc" });
const tr = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(new URL("../target/wasm32-unknown-unknown/release/x86.wasm", import.meta.url))), {
  e: { fetch(at, to, len) { const { u8 } = views(); at >>>= 0; const n = Math.min(len, u8.length - at); if (n <= 0) return 0; new Uint8Array(tr.memory.buffer).set(u8.subarray(at, at + n), to); return n; } },
}).exports;

const MORE = +(process.env.MORE ?? 40);
function ensure(at) {
  let p = tr.place(at);
  if (!(p & 1)) {
    const t0 = performance.now();
    const n = tr.translate(at, MORE), from = tr.out();
    const bytes = new Uint8Array(tr.memory.buffer, from, n).slice();
    const t1 = performance.now();
    if (tr.size() > table.length) table.grow(Math.max(tr.size() - table.length, 1024));
    if (process.env.KEEP) fs.writeFileSync(`${process.env.KEEP}/${(at >>> 0).toString(16)}.wasm`, bytes);
    new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: env });
    took.translate += t1 - t0; took.compile += performance.now() - t1; took.modules++;
    p = tr.place(at);
  }
  return p >> 1;
}
const fpu = x87(views);
const os = linux({ memory, views, S });
const cpuid = (leaf, sub) => {
  const text = (s) => [0, 4, 8].map((k) => s.charCodeAt(k) | s.charCodeAt(k + 1) << 8 | s.charCodeAt(k + 2) << 16 | s.charCodeAt(k + 3) << 24);
  const [b, d, c] = text("AuthenticAMD");
  switch (leaf >>> 0) {
    case 0: return [7, b, c, d];
    case 1: return [0x00000f12, 1 << 16 | 8 << 8, 1 << 13, 1 << 0 | 1 << 4 | 1 << 8 | 1 << 15 | 1 << 23 | 1 << 24 | 1 << 25 | 1 << 26];
    case 7: return sub ? [0, 0, 0, 0] : [0, 1 << 9, 0, 0];
    case 0x80000000: return [0x80000008 | 0, b, c, d];
    case 0x80000001: return [0x00000f12, 0, 1, 1 << 11 | 1 << 20 | 1 << 29];
    case 0x80000005: return [0, 0, 32 << 24 | 8 << 16 | 1 << 8 | 64, 32 << 24 | 8 << 16 | 1 << 8 | 64];
    case 0x80000006: return [0, 0, 512 << 16 | 6 << 12 | 1 << 8 | 64, 16 << 18 | 9 << 12 | 1 << 8 | 64];
    case 0x80000008: return [48 << 8 | 48, 0, 0, 0];
  }
  return [0, 0, 0, 0];
};
const u64 = (x) => BigInt.asUintN(64, x), M = (1n << 64n) - 1n;
function help(s, what, ea, x) {
  const { r, dv, u8 } = views(), g = s >>> 3; ea >>>= 0;
  switch (what) {
    case 0: { const [a, b, c, d] = cpuid(Number(r[g] & 0xffffffffn), Number(r[g + 1] & 0xffffffffn)); r[g] = BigInt(a >>> 0); r[g + 3] = BigInt(b >>> 0); r[g + 1] = BigInt(c >>> 0); r[g + 2] = BigInt(d >>> 0); return 0; }
    case 1: { const t = process.hrtime.bigint(); r[g] = t & 0xffffffffn; r[g + 2] = t >> 32n; return 0; }
    case 2: { const n = u64(r[g + 2]) << 64n | u64(r[g]), d = u64(r[g + 55]); const q = n / d; if (q > M) throw new Error("divide error"); r[g] = q; r[g + 2] = n % d; return 0; }
    case 3: { const n = r[g + 2] << 64n | u64(r[g]), d = r[g + 55]; r[g] = n / d; r[g + 2] = n % d; return 0; }
    case 4: { const lo = dv.getBigInt64(ea, true), hi = dv.getBigInt64(ea + 8, true); if (lo === r[g] && hi === r[g + 2]) { dv.setBigInt64(ea, r[g + 3], true); dv.setBigInt64(ea + 8, r[g + 1], true); return 1; } r[g] = lo; r[g + 2] = hi; return 0; }
    case 5: return fpu.run(x, ea);
    case 6: r[g] = 3n; r[g + 2] = 0n; return 0;
    case 7: u8.fill(0, ea, ea + 160); dv.setUint16(ea, fpu.cw, true); dv.setUint32(ea + 24, dv.getUint32(s + 432, true), true); dv.setUint32(ea + 28, 0xffff, true); u8.copyWithin(ea + 160, s + 128, s + 384); return 0;
    case 8: fpu.cw = dv.getUint16(ea, true); dv.setUint32(s + 432, dv.getUint32(ea + 24, true), true); u8.copyWithin(s + 128, ea + 160, ea + 416); return 0;
  }
  throw new Error(`help ${what}`);
}
const env = {
  m: memory, t: table, miss: ensure, syscall: os.syscall, help,
  find(s, at) { const slot = ensure(at), { i32 } = views(), k = (s + FOUND + ((at ^ (at >>> 11)) & 2047) * 8) >> 2; i32[k] = at; i32[k + 1] = slot; return slot; },
  stop(s, at) { const { u8 } = views(); at >>>= 0; throw new Error(`stopped at ${at.toString(16)}: ${Buffer.from(u8.slice(at, at + 12)).toString("hex")}`); },
};

let code = 0, start = performance.now();
try {
  let rip = os.load(argv[0], argv, Object.entries({ PATH: "/usr/bin:/bin", HOME: "/root", LANG: "C.UTF-8", ...(process.env.GUEST_ENV ? JSON.parse(process.env.GUEST_ENV) : {}) }).map(([k, x]) => `${k}=${x}`));
  for (;;) rip = table.get(ensure(rip))(S);
} catch (e) {
  if (e instanceof Exit) code = e.code;
  else { console.error(e.stack); const { r } = views(); console.error(["rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15"].map((n, k) => `${n}=${u64(r[S / 8 + k]).toString(16)}`).join(" ")); code = 139; }
}
if (loud) console.error(`-- ${(performance.now() - start).toFixed(0)} ms: translating ${took.translate.toFixed(0)}, compiling ${took.compile.toFixed(0)}, ${took.modules} modules, ${tr.count(1)} functions, ${tr.count(0)} instructions, ${(tr.count(2) / 1024).toFixed(0)} KB`);
process.exitCode = code;
