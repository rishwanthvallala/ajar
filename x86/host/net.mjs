// Sockets, between the programs of one image: TCP and UDP at its own addresses, and those with a
// name among its files. Nothing leaves it: every other address is unreachable, and IPv6 is not there.

const IN = 1, OUT = 4, ERR = 8, HUP = 16, MOST = 212992;
/** Its own, beside 127.0.0.0/8: what /etc/hosts calls it by. */
export const ADDRESS = [172, 17, 0, 2];

/** `k`: what a socket needs of the kernel (kernel.mjs, where it is made). Gives the calls. */
export function net({ WAIT, Fail, Pipe, stream, made, change, fd, add, views, span, vec, until, block, who, vfs, named }) {
  const bound = new Map(); // `tcp:80`, `udp:53`, `\0name`: who is there. A file's is in its node
  let port = 32768;

  class Socket extends Pipe {
    constructor(domain, type, flags) {
      super(null, null, flags | 2); Object.assign(this, { kind: "socket", domain, type, own: null, peer: null, queue: null, inbox: type === 1 ? null : [], to: null, by: null, set: new Map(), key: null, gone: false, fault: 0 });
    }
    get turns() { return this.gen + (this.r?.gen ?? 0); }
    stat() { return made(0o140777); }
    poll() {
      if (this.queue) return this.queue.length ? IN : 0;
      if (this.inbox) return (this.inbox.length || this.type === 5 && this.to?.gone ? IN : 0) | (this.type === 5 && this.to?.gone ? HUP : 0) | OUT;
      if (!this.r) return OUT | HUP;
      let m = (this.fault ? ERR : 0) | (this.w.readers && this.w.size >= 65536 ? 0 : OUT); // one that is written to after the end is told so
      if (this.r.size || !this.r.writers || this.deaf) m |= IN; if (!this.r.writers) { m |= 0x2000; if (this.dumb || !this.w.readers) m |= HUP; } return m;
    }
    read(b) { return this.receive(b, 0).n; }
    write(b) { return this.send(b, 0, null); }
    /** {n, from, fds}: `n` may be WAIT. */
    receive(b, flags) {
      if (this.inbox) {
        const x = this.inbox[0]; if (!x) return { n: this.type === 5 && this.to?.gone ? 0 : WAIT }; if (!(flags & 2)) { this.inbox.shift(); change(); }
        const n = Math.min(b.length, x.b.length); b.set(x.b.subarray(0, n)); return { n: flags & 0x20 ? x.b.length : n, from: x.from, fds: x.fds, cut: n < x.b.length };
      }
      if (!this.r) throw new Fail("ENOTCONN"); if (this.deaf) return { n: 0 };
      if (flags & 2) { if (!this.r.size) return { n: this.r.writers ? WAIT : 0 }; let n = 0; for (const p of this.r.parts) { const k = Math.min(p.length, b.length - n); b.set(p.subarray(0, k), n); n += k; if (n === b.length) break; } return { n }; }
      // What came with others' files is read by itself
      const fds = this.r.parts[0]?.fds; if (fds) this.r.parts[0].fds = null;
      if (fds && b.length > this.r.parts[0].length) b = b.subarray(0, this.r.parts[0].length); else if (!fds) { let n = 0; for (const p of this.r.parts) { if (p.fds) { b = b.subarray(0, n); break; } n += p.length; if (n >= b.length) break; } }
      return { n: super.read(b), fds };
    }
    send(b, flags, to, fds) {
      if (this.inbox) {
        const at = to ? find(this, to) : this.to; if (!at) { if (to) return b.length; throw new Fail(this.type === 5 ? "ENOTCONN" : "EDESTADDRREQ"); }
        if (at.gone) { if (this.type === 5) throw new Fail("EPIPE"); if (this.domain === 1) throw new Fail("ECONNREFUSED"); return b.length; }
        if (at.inbox.reduce((n, x) => n + x.b.length, 0) + b.length > MOST && at.inbox.length) { if (this.domain === 2) return b.length; return WAIT; }
        if (this.domain === 2 && !this.own) bind(this, { ip: [127, 0, 0, 1], port: 0 });
        at.inbox.push({ b: b.slice(), from: this.own, fds }); at.gen++; change(); return b.length;
      }
      if (!this.w) throw new Fail("ENOTCONN"); if (this.dumb) throw new Fail("EPIPE");
      const n = super.write(b); if (fds && n !== WAIT) this.w.parts[this.w.parts.length - 1].fds = fds; return n;
    }
    shut(how) { if (this.r) super.shut(how); else if (this.queue) { for (const s of this.queue) s.close(); this.queue = []; change(); } else if (!this.inbox && this.type === 1) throw new Fail("ENOTCONN"); }
    close() { if (this.gone) return; this.gone = true; if (this.key && bound.get(this.key) === this) bound.delete(this.key); if (this.r) super.shut(2); for (const s of this.queue ?? []) s.close(); for (const x of this.inbox ?? []) drop(x.fds); if (this.type === 5 && this.to) this.to.gen++; change(); }
  }
  const drop = (fds) => { for (const f of fds ?? []) if (!--f.users) f.close(); };
  const join = (a, b) => { const x = stream(), y = stream(); for (const [s, r, w] of [[a, x, y], [b, y, x]]) { s.r = r; s.w = w; r.readers++; w.writers++; } };

  // ---- addresses: {ip, port}, or {path} ----
  function address(at, len) {
    const { u8, dv } = views(); if (len < 2) throw new Fail("EINVAL"); const family = dv.getUint16(at, true);
    if (family === 1) { const b = u8.slice(at + 2, at + len); let e = 0; if (b[0]) { while (e < b.length && b[e]) e++; } else e = b.length; return { path: [...b.subarray(0, e)].map((c) => String.fromCharCode(c)).join("") }; }
    if (family === 2) return { ip: [...u8.subarray(at + 4, at + 8)], port: dv.getUint16(at + 2) };
    if (family === 0) return null; throw new Fail("EAFNOSUPPORT");
  }
  function give(at, size, s, a) {
    if (!at) return; const { dv } = views(), b = new Uint8Array(128), d = new DataView(b.buffer); let n = 2;
    d.setUint16(0, s.domain, true);
    if (s.domain === 2) { n = 16; d.setUint16(2, a?.port ?? 0); b.set(a?.ip ?? [0, 0, 0, 0], 4); } else if (a?.path) { [...a.path].forEach((c, k) => { b[2 + k] = c.charCodeAt(0); }); n = 2 + a.path.length + (a.path[0] === "\0" ? 0 : 1); }
    const room = dv.getUint32(size, true); span(at, Math.min(n, room)).set(b.subarray(0, Math.min(n, room))); dv.setUint32(size, n, true);
  }
  const mine = (ip) => ip[0] === 127 || ip.every((x) => !x) || ip.every((x, k) => x === ADDRESS[k]);
  const kind = (s) => s.type === 1 ? "tcp" : "udp";
  function bind(s, a) {
    if (s.domain === 2) {
      if (!a.ip) throw new Fail("EAFNOSUPPORT"); if (!mine(a.ip)) throw new Fail("EADDRNOTAVAIL"); if (a.port && a.port < 1024 && who()[1]) throw new Fail("EACCES");
      if (!a.port) do { port = port === 60999 ? 32768 : port + 1; a = { ...a, port }; } while (bound.has(`${kind(s)}:${port}`));
      const key = `${kind(s)}:${a.port}`, was = bound.get(key); if (was && !(was.set.get("1:15") && s.set.get("1:15"))) throw new Fail("EADDRINUSE");
      s.key = key; bound.set(key, s);
    } else if (a.path[0] === "\0" || !a.path) { if (!a.path) a = { path: `\0${(++port).toString(16)}` }; if (bound.has(a.path)) throw new Fail("EADDRINUSE"); s.key = a.path; bound.set(a.path, s); }
    else { let n; try { n = vfs.make(named(a.path), 0o140777 & ~who()[2]); } catch (e) { throw new Fail(e.code === "EEXIST" ? "EADDRINUSE" : e.code); } n.socket = s; }
    s.own = a;
  }
  /** Who is at an address, or why nobody. */
  function find(s, a) {
    if (s.domain === 2) { if (!a.ip) throw new Fail("EAFNOSUPPORT"); if (!mine(a.ip)) throw new Fail("ENETUNREACH"); return bound.get(`${kind(s)}:${a.port}`); }
    const x = a.path[0] === "\0" ? bound.get(a.path) : vfs.get(named(a.path)).socket; if (!x || x.gone) throw new Fail("ECONNREFUSED"); if (x.type !== s.type) throw new Fail("EPROTOTYPE"); return x;
  }
  const socket = (n) => { const s = fd(n); if (!(s instanceof Socket)) throw new Fail("ENOTSOCK"); return s; };
  const local = (s) => s.domain === 2 && s.own ? { ...s.own, ip: s.own.ip.every((x) => !x) ? [127, 0, 0, 1] : s.own.ip } : s.own;

  function connect(s, a) {
    if (!a) { s.to = null; s.peer = null; return 0; }
    if (s.inbox && s.type === 2) { s.to = find(s, a) ?? { gone: true, inbox: [] }; s.peer = a; if (s.domain === 2 && !s.own) bind(s, { ip: [127, 0, 0, 1], port: 0 }); return 0; }
    if (s.r || s.to) throw new Fail("EISCONN"); if (s.queue) throw new Fail("EINVAL");
    const l = find(s, a); if (!l?.queue) throw new Fail("ECONNREFUSED"); if (l.queue.length > l.most) return WAIT;
    if (s.domain === 2 && !s.own) bind(s, { ip: [127, 0, 0, 1], port: 0 });
    const o = new Socket(s.domain, s.type, 0); if (s.inbox) { s.to = o; o.to = s; } else join(s, o);
    s.peer = a; o.own = s.domain === 2 ? { ip: a.ip.every((x) => !x) ? [127, 0, 0, 1] : a.ip, port: a.port } : l.own; o.peer = local(s); o.by = who(); s.by = l.by; o.set = new Map(l.set);
    l.queue.push(o); l.gen++; change(); return 0;
  }
  /** How long a socket's own limit lets one wait. */
  const patient = (c, s, flags, n) => { if (n !== WAIT) return n; if (flags & 0x40) throw new Fail("EAGAIN"); const ms = s.set.get("1:20"); if (ms && until(c, ms, 0) !== WAIT) throw new Fail("EAGAIN"); return block(s, WAIT); };
  const gather = (v) => { if (v.length === 1) return span(...v[0]); const b = new Uint8Array(v.reduce((n, [, l]) => n + l, 0)); let o = 0; for (const [a, l] of v) { b.set(span(a, l), o); o += l; } return b; };

  const calls = {
    41: (domain, type) => { if (domain !== 1 && domain !== 2) throw new Fail("EAFNOSUPPORT"); const t = type & 15; if (t !== 1 && t !== 2 && !(t === 5 && domain === 1)) throw new Fail(t === 3 ? "EPERM" : "ESOCKTNOSUPPORT"); return add(new Socket(domain, t, type & 0x800), 0, !!(type & 0x80000)); },
    42: (n, at, len) => { const s = socket(n); return block(s, connect(s, address(at, len))); },
    288: (n, at, size, flags) => { const s = socket(n); if (!s.queue) throw new Fail("EINVAL"); const o = s.queue.shift(); if (!o) return block(s, WAIT); change(); o.flags |= flags & 0x800; give(at, size, o, o.peer); return add(o, 0, !!(flags & 0x80000)); },
    43: (n, at, size) => calls[288](n, at, size, 0),
    44: (n, at, len, flags, to, size, c) => { const s = socket(n); if (flags & 0x4000) c.quiet = true; const r = s.send(span(at, len), flags, to && s.type !== 1 ? address(to, size) : null); if (r === WAIT && flags & 0x40) throw new Fail("EAGAIN"); return block(s, r); },
    45: (n, at, len, flags, from, size, c) => { const s = socket(n), r = s.receive(span(at, len), flags); drop(r.fds); if (r.n !== WAIT) give(from, size, s, r.from ?? s.peer); return patient(c, s, flags, r.n); },
    46: (n, m, flags, _4, _5, _6, c) => {
      const s = socket(n), { dv } = views(), to = dv.getUint32(m, true), b = gather(vec(dv.getUint32(m + 16, true), dv.getUint32(m + 24, true))), extra = dv.getUint32(m + 32, true), size = dv.getUint32(m + 40, true); if (flags & 0x4000) c.quiet = true;
      let fds = null; for (let k = extra; extra && k + 16 <= extra + size;) { const l = dv.getUint32(k, true); if (l < 16) break; if (dv.getInt32(k + 8, true) === 1 && dv.getInt32(k + 12, true) === 1) fds = Array.from({ length: (l - 16) >> 2 }, (_, j) => fd(dv.getInt32(k + 16 + j * 4, true))); k += Math.ceil(l / 8) * 8; }
      const r = s.send(b, flags, to && s.type !== 1 ? address(to, dv.getUint32(m + 8, true)) : null, fds); if (r !== WAIT) for (const f of fds ?? []) f.users++; else if (flags & 0x40) throw new Fail("EAGAIN"); return block(s, r);
    },
    47: (n, m, flags, _4, _5, _6, c) => {
      const s = socket(n), { dv } = views(), v = vec(dv.getUint32(m + 16, true), dv.getUint32(m + 24, true)), b = v.length === 1 ? span(...v[0]) : new Uint8Array(v.reduce((k, [, l]) => k + l, 0)), r = s.receive(b, flags); if (r.n === WAIT) return patient(c, s, flags, WAIT);
      if (v.length > 1) { let o = 0; for (const [a, l] of v) { span(a, l).set(b.subarray(o, o + l)); o += l; } }
      const from = dv.getUint32(m, true); if (from) { if (s.type === 1) dv.setUint32(m + 8, 0, true); else give(from, m + 8, s, r.from ?? s.peer); }
      const extra = dv.getUint32(m + 32, true), room = dv.getUint32(m + 40, true); let used = 0, out = r.cut ? 0x20 : 0;
      if (r.fds && extra && room >= 16 + r.fds.length * 4) { dv.setBigUint64(extra, BigInt(16 + r.fds.length * 4), true); dv.setInt32(extra + 8, 1, true); dv.setInt32(extra + 12, 1, true); r.fds.forEach((f, k) => dv.setInt32(extra + 16 + k * 4, add(f, 0, !!(flags & 0x40000000)), true)); used = Math.min(room, Math.ceil((16 + r.fds.length * 4) / 8) * 8); } else if (r.fds) { drop(r.fds); out |= 8; }
      dv.setBigUint64(m + 40, BigInt(used), true); dv.setInt32(m + 48, out, true); return r.n;
    },
    299: (n, at, most, flags, time, _6, c) => { let k = 0; for (; k < most; k++) { let r; try { r = calls[47](n, at + k * 64, k ? flags | 0x40 : flags, 0, 0, 0, c); } catch (e) { if (!k) throw e; break; } if (r === WAIT) return WAIT; views().dv.setUint32(at + k * 64 + 56, r, true); } return k; },
    307: (n, at, most, flags, _5, _6, c) => { let k = 0; for (; k < most; k++) { let r; try { r = calls[46](n, at + k * 64, k ? flags | 0x40 : flags, 0, 0, 0, c); } catch (e) { if (!k) throw e; break; } if (r === WAIT) return k || WAIT; views().dv.setUint32(at + k * 64 + 56, r, true); } return k; },
    48: (n, how) => { socket(n).shut(how); return 0; },
    49: (n, at, len) => { const s = socket(n); if (s.own) throw new Fail("EINVAL"); bind(s, address(at, len)); return 0; },
    50: (n, most) => { const s = socket(n); if (s.type === 2) throw new Fail("EOPNOTSUPP"); if (!s.own) { if (s.domain === 1) throw new Fail("EINVAL"); bind(s, { ip: [0, 0, 0, 0], port: 0 }); } s.queue ??= []; s.most = Math.max(1, Math.min(most | 0, 4096)); s.by = who(); return 0; },
    51: (n, at, size) => { const s = socket(n); give(at, size, s, s.own); return 0; },
    52: (n, at, size) => { const s = socket(n); if (!s.peer && !s.r && !s.to) throw new Fail("ENOTCONN"); give(at, size, s, s.peer); return 0; },
    53: (domain, type, _3, at) => { if (domain !== 1) throw new Fail("EOPNOTSUPP"); const t = type & 15, a = new Socket(1, t, type & 0x800), b = new Socket(1, t, type & 0x800), { i32 } = views(), x = !!(type & 0x80000); a.by = b.by = who(); if (t === 1) join(a, b); else { a.to = b; b.to = a; } i32[at >>> 2] = add(a, 0, x); i32[(at >>> 2) + 1] = add(b, 0, x); return 0; },
    54: (n, level, what, at, len) => { const s = socket(n), { dv } = views(); if (level === 1 && what === 20) s.set.set("1:20", Number(dv.getBigInt64(at, true)) * 1000 + Number(dv.getBigInt64(at + 8, true)) / 1000); else s.set.set(`${level}:${what}`, len >= 4 ? dv.getInt32(at, true) : 1); return 0; },
    55: (n, level, what, at, size) => {
      const s = socket(n), { dv } = views(), room = dv.getUint32(size, true);
      if (level === 1 && what === 17) { const [pid, u, , g] = s.by ?? [0, -1, 0, -1]; [pid, u, g].forEach((x, k) => { if (room >= k * 4 + 4) dv.setInt32(at + k * 4, x, true); }); dv.setUint32(size, Math.min(room, 12), true); return 0; }
      const v = level !== 1 ? undefined : { 3: s.type, 4: 0, 30: s.queue ? 1 : 0, 38: s.domain === 2 ? s.type === 1 ? 6 : 17 : 0, 39: s.domain, 7: MOST, 8: MOST }[what];
      if (room >= 4) { span(at, Math.min(room, 16)).fill(0); dv.setInt32(at, v ?? s.set.get(`${level}:${what}`) ?? 0, true); dv.setUint32(size, 4, true); } return 0;
    },
  };
  return { calls, clear: () => bound.clear() };
}
