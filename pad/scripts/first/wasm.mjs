// A wasm module taken apart as far as the pieces of a first Run need: sections,
// types, imports, names, and each function's calls, addresses and globals.
export const leb = (n) => { const o = []; do { let x = n & 127; n = Math.floor(n / 128); o.push(n ? x | 128 : x); } while (n); return Buffer.from(o); };
export const sleb = (n) => { const o = []; for (;;) { const x = n & 127; n >>= 7; if ((n === 0 && !(x & 64)) || (n === -1 && x & 64)) { o.push(x); break; } o.push(x | 128); } return Buffer.from(o); };
export class Reader {
  constructor(b, p = 0) { this.b = b; this.p = p; }
  u() { let r = 0, s = 0, x; do { x = this.b[this.p++]; r += (x & 127) * 2 ** s; s += 7; } while (x & 128); return r; }
  s() { let r = 0n, s = 0n, x; do { x = this.b[this.p++]; r |= BigInt(x & 127) << s; s += 7n; } while (x & 128); if (x & 64) r |= -1n << s; return r; }
  str() { const l = this.u(); const s = this.b.toString('utf8', this.p, this.p + l); this.p += l; return s; }
  skip() { while (this.b[this.p++] & 128); }
  limits() { const f = this.u(); this.u(); if (f & 1) this.u(); }
}
export function parse(b) {
  const r = new Reader(b, 8), m = { b, sections: [], types: [], imports: [], funcType: [], globals: [], exports: [], bodies: [], names: {}, elems: [], nf: 0, ng: 0, nt: 0 };
  while (r.p < b.length) {
    const at = r.p, id = b[r.p++], n = r.u(), st = r.p, end = st + n;
    const sec = { id, at, st, end }; m.sections.push(sec);
    if (id === 0) { sec.name = r.str(); if (sec.name === 'name') while (r.p < end) { const k = b[r.p++], z = r.u(), q = r.p + z; if (k === 1) for (let c = r.u(); c--;) { const i = r.u(); m.names[i] = r.str(); } r.p = q; } }
    if (id === 1) for (let c = r.u(); c--;) { const f = b[r.p++]; if (f !== 0x60) throw Error('type ' + f); const ps = []; for (let k = r.u(); k--;) ps.push(b[r.p++]); const rs = []; for (let k = r.u(); k--;) rs.push(b[r.p++]); m.types.push([ps, rs]); }
    if (id === 2) for (let c = r.u(); c--;) { const i = { mod: r.str(), name: r.str(), kind: b[r.p++] }; if (i.kind === 0) { i.type = r.u(); m.funcType.push(i.type); m.nf++; } else if (i.kind === 1) { r.p++; r.limits(); } else if (i.kind === 2) r.limits(); else if (i.kind === 3) { i.type = b[r.p++]; i.mut = b[r.p++]; m.globals.push({ import: i.mod + '.' + i.name, mut: i.mut }); m.ng++; } else { r.p++; i.type = r.u(); m.nt++; } m.imports.push(i); }
    if (id === 3) for (let c = r.u(); c--;) m.funcType.push(r.u());
    if (id === 6) for (let c = r.u(); c--;) { const g = { type: b[r.p++], mut: b[r.p++] }; const s = r.p; if (b[r.p] === 0x41) { r.p++; g.value = Number(r.s()); r.p++; } else { while (b[r.p] !== 0x0b) { const op = b[r.p++]; if (op === 0x41) g.at = Number(r.s()); else if (op === 0x23) g.base = r.u(); else if (op === 0xd2 || op === 0xd0) r.skip(); else if (op !== 0x6a) throw Error('init ' + op); } r.p++; } g.init = b.subarray(s, r.p); m.globals.push(g); }
    if (id === 7) for (let c = r.u(); c--;) m.exports.push({ name: r.str(), kind: b[r.p++], index: r.u() });
    if (id === 9) { const c = r.u(); for (let k = 0; k < c; k++) { const f = r.u(); if (f !== 0) throw Error('elem ' + f); const s = r.p; while (b[r.p] !== 0x0b) { r.p++; r.skip(); } r.p++; m.elemOffset = b.subarray(s, r.p); for (let n = r.u(); n--;) m.elems.push(r.u()); } }
    if (id === 10) for (let c = r.u(); c--;) { const l = r.u(); m.bodies.push([r.p, r.p + l]); r.p += l; }
    if (id === 11) { m.data = []; for (let c = r.u(); c--;) { const f = r.u(); if (f !== 1) throw Error('data ' + f); const l = r.u(); m.data.push([r.p, r.p + l]); r.p += l; } }
    r.p = end;
  }
  return m;
}
// Every instruction of a body: visit(op, a, b, at)
export function walk(b, [st, end], visit) {
  const r = new Reader(b, st);
  for (let k = r.u(); k--;) { r.u(); r.p++; }
  while (r.p < end) {
    const at = r.p, op = b[r.p++]; let x, y;
    if (op === 0x02 || op === 0x03 || op === 0x04) r.s();                       // block, loop, if
    else if (op === 0x1f) { r.s(); for (let c = r.u(); c--;) { const k = b[r.p++]; if (k < 2) r.u(); r.u(); } } // try_table
    else if (op === 0x08 || op === 0x0c || op === 0x0d || (op >= 0x20 && op <= 0x26) || op === 0x10 || op === 0x12 || op === 0xd2 || op === 0x3f || op === 0x40 || op === 0xd5 || op === 0xd6) x = r.u();
    else if (op === 0x0e) { for (let c = r.u() + 1; c--;) r.u(); }
    else if (op === 0x11 || op === 0x13) { x = r.u(); y = r.u(); }
    else if (op === 0x1c) { for (let c = r.u(); c--;) r.p++; }
    else if (op >= 0x28 && op <= 0x3e) { const al = r.u(); if (al & 64) r.u(); x = r.u(); }
    else if (op === 0x41 || op === 0x42) x = r.s();
    else if (op === 0x43) r.p += 4; else if (op === 0x44) r.p += 8;
    else if (op === 0xd0) r.s();
    else if (op === 0xfc) { y = r.u(); if (y >= 8) { if (y === 8 || y === 10 || y === 12 || y === 14) { x = r.u(); r.u(); } else x = r.u(); } }
    else if (op === 0xfd) { y = r.u(); if (y <= 11 || y === 92 || y === 93) { const al = r.u(); if (al & 64) r.u(); x = r.u(); } else if (y === 12 || y === 13) r.p += 16; else if (y >= 21 && y <= 34) r.p++; else if (y >= 84 && y <= 91) { const al = r.u(); if (al & 64) r.u(); x = r.u(); r.p++; } }
    else if (op === 0xfe) { y = r.u(); if (y === 3) r.p++; else { const al = r.u(); if (al & 64) r.u(); x = r.u(); } }
    else if (op === 0x06 || op === 0x07 || op === 0x09 || op === 0x18 || op === 0x19) throw Error('legacy eh at ' + at);
    visit(op, x, y, at, r.p);
  }
  if (r.p !== end) throw Error('body ends at ' + r.p + ' not ' + end);
}

const vec = (items) => Buffer.concat([leb(items.length), ...items]);
const section = (id, body) => Buffer.concat([Buffer.from([id]), leb(body.length), body]);
const str = (s) => { const b = Buffer.from(s); return Buffer.concat([leb(b.length), b]); };
/**
 * The module again with some of it changed: `bodies` gives a function's body in
 * place of its own, `exports` is all that is exported, `imports` comes after its
 * own, `elements` replaces how its table is filled, `data: false` leaves its data out.
 */
export function rewrite(m, { bodies, exports, imports = [], elements, data = true, start = true }) {
  const out = [m.b.subarray(0, 8)];
  for (const s of m.sections) {
    const whole = m.b.subarray(s.at, s.end);
    if (s.id === 0) { if (s.name === 'dylink.0') continue; if (s.name !== 'target_features') continue; out.push(whole); }
    else if (s.id === 2 && imports.length) { const r = new Reader(m.b, s.st); const n = r.u(); out.push(section(2, Buffer.concat([leb(n + imports.length), m.b.subarray(r.p, s.end), ...imports]))); }
    else if (s.id === 7) out.push(section(7, vec(exports.map((e) => Buffer.concat([str(e.name), Buffer.from([e.kind]), leb(e.index)])))));
    else if (s.id === 8) { if (start) out.push(whole); }
    else if (s.id === 9) out.push(elements ?? whole);
    else if (s.id === 10 && bodies) out.push(section(10, vec(m.bodies.map(([a, z], i) => { const b = bodies(i) ?? m.b.subarray(a, z); return Buffer.concat([leb(b.length), b]); }))));
    else if (s.id === 11 && !data) out.push(section(11, vec(m.data.map(() => Buffer.from([1, 0])))));
    else out.push(whole);
  }
  return Buffer.concat(out);
}
export { vec, section, str };
