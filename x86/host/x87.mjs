// The x87's stack, in doubles: 53 bits of the 80-bit format's 64. A whole number
// of 64 bits that goes in and comes out again is kept as it was.
const two = [1, Math.log2(10), Math.LOG2E, Math.PI, Math.log10(2), Math.LN2, 0];
export function x87(views) {
  const st = new Float64Array(8), whole = new Array(8).fill(null);
  let top = 0, cw = 0x37f, sw = 0;
  /** As it is now, to be had again: a signal's handler has it meanwhile. */
  const hold = () => { const a = st.slice(), b = whole.slice(), c = [top, cw, sw]; return () => { st.set(a); b.forEach((x, k) => { whole[k] = x; }); [top, cw, sw] = c; }; };
  /** Written to `k`, where the one who goes on in another worker finds it; 0 there is one that begins. */
  let used = false;
  const store = (k) => {
    if (!used) return;
    const { dv } = views(); let all = 1; for (let j = 0; j < 8; j++) { dv.setFloat64(k + 16 + j * 8, st[j], true); if (whole[j] !== null) { all |= 2 << j; dv.setBigInt64(k + 80 + j * 8, whole[j], true); } }
    [all, top, cw, sw].forEach((x, j) => dv.setInt32(k + j * 4, x, true));
  };
  const load = (k) => {
    const { dv } = views(), all = dv.getInt32(k, true); if (!all) { st.fill(0); whole.fill(null); [top, cw, sw] = [0, 0x37f, 0]; return; }
    for (let j = 0; j < 8; j++) { st[j] = dv.getFloat64(k + 16 + j * 8, true); whole[j] = all & 2 << j ? dv.getBigInt64(k + 80 + j * 8, true) : null; }
    [top, cw, sw] = [4, 8, 12].map((j) => dv.getInt32(k + j, true));
  };
  const get = (n) => st[(top + n) & 7];
  const set = (n, v, w = null) => { st[(top + n) & 7] = v; whole[(top + n) & 7] = w; };
  const push = (v, w) => { top = (top - 1) & 7; set(0, v, w); };
  const pop = () => { top = (top + 1) & 7; };
  const round = (v) => { switch (cw >> 10 & 3) { case 1: return Math.floor(v); case 2: return Math.ceil(v); case 3: return Math.trunc(v); } const r = Math.round(v); return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r; };
  const op = (n, a, b) => [a + b, a * b, 0, 0, a - b, b - a, a / b, b / a][n];
  // C0 below, C3 same, all three when either is no number; as CF, ZF, PF
  const compare = (a, b) => { const r = a !== a || b !== b ? 7 : a < b ? 1 : a === b ? 4 : 0; sw = sw & ~0x4500 | (r & 1) << 8 | (r & 2) << 9 | (r & 4) << 12; return r; };
  const load80 = (dv, a) => {
    const m = dv.getBigUint64(a, true), e = dv.getUint16(a + 8, true), s = e >> 15 ? -1 : 1, x = e & 0x7fff;
    if (x === 0x7fff) return push(m << 1n & 0xffffffffffffffffn ? NaN : s * Infinity);
    const v = Number(m) * 2 ** -63, k = x - 16383; // in two steps, lest it be too small for one
    push(m === 0n ? s * 0 : k > 1024 ? s * Infinity : s * v * 2 ** Math.max(k - 1, -1000) * 2 ** (1 + Math.min(k + 999, 0)));
  };
  const store80 = (dv, a, v) => {
    const b = new DataView(new ArrayBuffer(8)); b.setFloat64(0, v);
    const n = b.getBigUint64(0), s = Number(n >> 63n) << 15; let e = Number(n >> 52n & 0x7ffn), m = n & 0xfffffffffffffn;
    if (e === 0x7ff) { m = 1n << 63n | m << 11n; e = 0x7fff; }
    else if (e === 0 && m === 0n) ;
    else { if (e === 0) { e = 1; } else m |= 1n << 52n; while (!(m >> 52n)) { m <<= 1n; e--; } m <<= 11n; e += 15360; }
    dv.setBigUint64(a, m, true); dv.setUint16(a + 8, s | e, true);
  };
  const save = (dv, a, all) => {
    let tags = 0; if (all) dv.setInt32(a, cw | 0xffff0000, true);
    dv.setUint32(a, cw, true); dv.setUint32(a + 4, sw & ~0x3800 | top << 11, true); dv.setUint32(a + 8, tags, true); for (let k = 12; k < 28; k += 4) dv.setUint32(a + k, 0, true);
  };
  function run(x, a, where) {
    used = true;
    const dv = (where ?? views()).dv, o = x >> 8 & 7, b = x & 0xff, n = b >> 3 & 7;
    if (b < 0xc0) {
      const arith = (v) => { if (n === 2 || n === 3) { compare(get(0), v); if (n === 3) pop(); } else set(0, op(n, get(0), v)); };
      switch (o) {
        case 0: arith(dv.getFloat32(a, true)); return 0;
        case 2: arith(dv.getInt32(a, true)); return 0;
        case 4: arith(dv.getFloat64(a, true)); return 0;
        case 6: arith(dv.getInt16(a, true)); return 0;
        case 1: switch (n) {
          case 0: push(dv.getFloat32(a, true)); return 0;
          case 2: case 3: dv.setFloat32(a, get(0), true); if (n === 3) pop(); return 0;
          case 4: cw = dv.getUint16(a, true); sw = dv.getUint16(a + 4, true); top = sw >> 11 & 7; return 0;
          case 5: cw = dv.getUint16(a, true); return 0;
          case 6: save(dv, a); return 0;
          case 7: dv.setUint16(a, cw, true); return 0;
        } break;
        case 5: switch (n) {
          case 0: push(dv.getFloat64(a, true)); return 0;
          case 2: case 3: dv.setFloat64(a, get(0), true); if (n === 3) pop(); return 0;
          case 7: dv.setUint16(a, sw & ~0x3800 | top << 11, true); return 0;
        } break;
        case 3: case 7: {
          if (o === 3 && n === 5) { load80(dv, a); return 0; }
          if (o === 3 && n === 7) { store80(dv, a, get(0)); pop(); return 0; }
          if (o === 7 && n === 5) { const w = dv.getBigInt64(a, true); push(Number(w), w); return 0; }
          if (o === 7 && n === 7) { const w = whole[top], v = round(get(0)); dv.setBigInt64(a, w ?? (Math.abs(v) < 2 ** 63 ? BigInt(v) : -(1n << 63n)), true); pop(); return 0; }
          const four = o === 3, v = n === 1 ? Math.trunc(get(0)) : round(get(0));
          if (n === 0) { push(four ? dv.getInt32(a, true) : dv.getInt16(a, true)); return 0; }
          if (n < 4) { if (four) dv.setInt32(a, Math.abs(v) < 2 ** 31 ? v : -(2 ** 31), true); else dv.setInt16(a, Math.abs(v) < 32768 ? v : -32768, true); if (n !== 2) pop(); return 0; }
        }
      }
    } else {
      const i = b & 7;
      switch (o) {
        case 0: if (n === 2 || n === 3) { compare(get(0), get(i)); if (n === 3) pop(); } else set(0, op(n, get(0), get(i))); return 0;
        case 4: case 6: if (n === 2 || n === 3) { compare(get(0), get(i)); pop(); pop(); return 0; } set(i, op(n ^ (n > 3 ? 1 : 0), get(i), get(0))); if (o === 6) pop(); return 0;
        case 1:
          if (n === 0) { const k = (top + i) & 7; push(st[k], whole[k]); return 0; }
          if (n === 1) { const v = get(0), w = whole[top], k = (top + i) & 7; set(0, st[k], whole[k]); st[k] = v; whole[k] = w; return 0; }
          if (b >= 0xe8 && b < 0xef) { push(two[b - 0xe8]); return 0; }
          switch (b) {
            case 0xe0: set(0, -get(0)); return 0; case 0xe1: set(0, Math.abs(get(0))); return 0;
            case 0xe4: compare(get(0), 0); return 0;
            case 0xe5: { const v = get(0); sw = sw & ~0x4700 | (v !== v ? 0x100 : v === 0 ? 0x4000 : Math.abs(v) === Infinity ? 0x500 : 0x400) | (v < 0 || Object.is(v, -0) ? 0x200 : 0); return 0; }
            case 0xf0: set(0, 2 ** get(0) - 1); return 0;
            case 0xf1: set(1, get(1) * Math.log2(get(0))); pop(); return 0;
            case 0xf2: set(0, Math.tan(get(0))); push(1); return 0;
            case 0xf3: set(1, Math.atan2(get(1), get(0))); pop(); return 0;
            case 0xf5: case 0xf8: {
              // The remainder is exact, as here; what went in, only its last three bits are asked for
              const x = get(0), y = Math.abs(get(1)); let m = Math.abs(x) % y, k = Math.round((Math.abs(x) - m) / y) % 8;
              if (b === 0xf5 && (m > y - m || (m === y - m && k & 1))) { m -= y; k++; }
              set(0, x < 0 || Object.is(x, -0) ? -m : m); sw = sw & ~0x4700 | (k & 1) << 9 | (k & 2) << 13 | (k & 4) << 6; return 0;
            }
            case 0xf9: set(1, get(1) * Math.log1p(get(0)) * Math.LOG2E); pop(); return 0;
            case 0xfa: set(0, Math.sqrt(get(0))); return 0; case 0xfc: set(0, round(get(0))); return 0;
            case 0xfd: set(0, get(0) * 2 ** Math.trunc(get(1))); return 0; case 0xfe: set(0, Math.sin(get(0))); return 0; case 0xff: set(0, Math.cos(get(0))); return 0;
          } break;
        case 2: if (b === 0xe9) { compare(get(0), get(1)); pop(); pop(); return 0; } break;
        case 3: if (b === 0xe2) { sw = 0; return 0; } if (b === 0xe3) { cw = 0x37f; sw = 0; top = 0; return 0; } if (n === 5 || n === 6) return compare(get(0), get(i)); break;
        case 5: if (n === 0) return 0; if (n === 2 || n === 3) { const v = get(0), w = whole[top]; set(i, v, w); if (n === 3) pop(); return 0; } if (n === 4 || n === 5) { compare(get(0), get(i)); if (n === 5) pop(); return 0; } break;
        case 7: if (b === 0xe0) return sw & ~0x3800 | top << 11; if (n === 5 || n === 6) { const r = compare(get(0), get(i)); pop(); return r; } break;
      }
    }
    throw new Error(`x87: ${x.toString(16)} is not known`);
  }
  return { hold, store, load, run, get cw() { return cw; }, set cw(v) { cw = v; used = true; } };
}
