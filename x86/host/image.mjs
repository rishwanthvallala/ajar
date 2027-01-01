// A Docker image, from its registry to one tree of files: what `docker pull` does and how the
// layers lie over each other. The same in a page and under Node; where the bytes come from and
// where unpacked layers are kept is given.

const DIR = 0o040000, REG = 0o100000, LNK = 0o120000;
const ACCEPT = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
export const TYPES = ACCEPT.join(", ");

/** `debian`, `debian:13-slim`, `ghcr.io/a/b@sha256:…`: {host, repo, ref}. */
export function named(name) {
  const m = /^(?:([a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?)\/)?([a-z0-9]+(?:[._/-]+[a-z0-9]+)*)(?::([\w][\w.-]{0,127}))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(name.trim());
  if (!m) throw new Error(`${name} is not an image's name`);
  const host = !m[1] || m[1] === "index.docker.io" ? "docker.io" : m[1];
  return { host, repo: host === "docker.io" && !m[2].includes("/") ? `library/${m[2]}` : m[2], ref: m[4] ?? m[3] ?? "latest" };
}

const text = new TextDecoder();
/** Reads a tar as it goes by: `list` has {p: path, k: kind, m, u, g, t, s: size, o: where in the tar, l: link's target}. */
export class Tar {
  constructor() { this.list = []; this.at = 0; this.head = new Uint8Array(512); this.have = 0; this.skip = 0; this.long = null; this.next = {}; }
  push(b) {
    for (let k = 0; k < b.length;) {
      if (this.skip) {
        const n = Math.min(this.skip, b.length - k);
        if (this.long && this.long.have < this.long.data.length) { const x = b.subarray(k, k + Math.min(n, this.long.data.length - this.long.have)); this.long.data.set(x, this.long.have); this.long.have += x.length; }
        this.skip -= n; k += n; this.at += n;
        if (!this.skip && this.long) this.said();
        continue;
      }
      const n = Math.min(512 - this.have, b.length - k); this.head.set(b.subarray(k, k + n), this.have); this.have += n; k += n; this.at += n;
      if (this.have === 512) { this.have = 0; this.header(); }
    }
  }
  /** What was in front of an entry, about it. */
  said() {
    const { kind, data } = this.long; this.long = null;
    if (kind === "L" || kind === "K") { this.next[kind === "L" ? "path" : "linkpath"] = text.decode(data).replace(/\0.*$/s, ""); return; }
    if (kind !== "x") return;
    for (let k = 0; k < data.length;) {
      let e = k; while (data[e] !== 32) { if (++e >= data.length) throw new Error("a layer with a broken header"); }
      const len = +text.decode(data.subarray(k, e)), line = text.decode(data.subarray(e + 1, k + len - 1)), q = line.indexOf("="); if (!(len > 0)) throw new Error("a layer with a broken header");
      this.next[line.slice(0, q)] = line.slice(q + 1); k += len;
    }
  }
  header() {
    const h = this.head; let sum = 0; for (let k = 0; k < 512; k++) sum += k >= 148 && k < 156 ? 32 : h[k];
    if (sum === 256) return; // the zeros after the last
    const str = (a, n) => { let e = a; while (e < a + n && h[e]) e++; return text.decode(h.subarray(a, e)); };
    const num = (a, n) => { if (h[a] & 0x80) { let v = h[a] & 0x7f; for (let k = a + 1; k < a + n; k++) v = v * 256 + h[k]; return v; } return parseInt(str(a, n).trim() || "0", 8); };
    if (num(148, 8) !== sum) throw new Error("a layer that is not a tar");
    const kind = h[156] ? String.fromCharCode(h[156]) : "0", size = num(124, 12);
    if ("LKxg".includes(kind)) { this.long = { kind, data: new Uint8Array(size), have: 0 }; this.skip = Math.ceil(size / 512) * 512; if (!size) this.long = null; return; }
    const x = this.next; this.next = {};
    if (kind === "S" || x["GNU.sparse.major"] || x["GNU.sparse.size"]) throw new Error("a layer with a sparse file, which is not read yet");
    const s = x.size ? +x.size : size, ustar = str(257, 5) === "ustar" && h[262] === 0, before = ustar ? str(345, 155) : "";
    const e = { p: x.path ?? (before ? `${before}/` : "") + str(0, 100), k: kind, m: num(100, 8) & 0o7777, u: +(x.uid ?? num(108, 8)), g: +(x.gid ?? num(116, 8)), t: Math.floor(+(x.mtime ?? num(136, 12))) };
    if (kind === "1" || kind === "2") e.l = x.linkpath ?? str(157, 100);
    // Only a file has anything after it
    if (kind === "0" || kind === "7") { e.s = s; e.o = this.at; this.skip = Math.ceil(s / 512) * 512; }
    this.list.push(e);
  }
}

/** The layers, one over the other: a folder is {m, t, u, g, c: Map}, a file {m, t, u, g, s, b: [layer,
 *  where in it], h: the same for the same bytes}, a link {…, l}. Two names of one file are one object. */
export function merge(layers) {
  const top = { m: DIR | 0o755, t: 0, u: 0, g: 0, c: new Map() };
  const parts = (p) => { const out = []; for (const x of p.split("/")) { if (!x || x === ".") continue; if (x === "..") out.pop(); else out.push(x); } return out; };
  /** The folder a path is in; links on the way are followed, never out of the image. */
  function folder(path, make, depth = 0) {
    if (depth > 40) return null;
    let at = top; const trail = [];
    for (let k = 0; k < path.length; k++) {
      const x = path[k]; if (x === "..") { trail.pop(); at = trail.at(-1)?.[1] ?? top; continue; }
      let n = at.c.get(x);
      if (n?.l !== undefined) return folder([...(n.l.startsWith("/") ? [] : trail.map((t) => t[0])), ...n.l.split("/").filter((y) => y && y !== "."), ...path.slice(k + 1)], make, depth + 1);
      if (!n?.c) { if (!make) return null; n = { m: DIR | 0o755, t: 0, u: 0, g: 0, c: new Map() }; at.c.set(x, n); }
      trail.push([x, n]); at = n;
    }
    return at;
  }
  layers.forEach(({ id, list }, k) => {
    // What it takes away is of those below it, never its own: so first
    for (const e of list) {
      const p = parts(e.p), name = p.pop(); if (!name?.startsWith(".wh.")) continue;
      const d = folder(p, false); if (!d) continue;
      if (name === ".wh..wh..opq") d.c.clear(); else if (!name.startsWith(".wh..wh.")) d.c.delete(name.slice(4));
    }
    for (const e of list) {
      const p = parts(e.p), name = p.pop(), own = { m: e.m, t: e.t, u: e.u, g: e.g };
      if (name === undefined) { if (e.k === "5") Object.assign(top, own, { m: DIR | e.m }); continue; }
      if (name.startsWith(".wh.")) continue;
      const d = folder(p, true), was = d?.c.get(name); if (!d) throw new Error(`${e.p} is in no folder`);
      if (e.k === "5") { if (was?.c) Object.assign(was, own, { m: DIR | e.m }); else d.c.set(name, { ...own, m: DIR | e.m, c: new Map() }); }
      else if (e.k === "2") d.c.set(name, { ...own, m: LNK | 0o777, l: e.l });
      else if (e.k === "1") { const q = parts(e.l), x = q.pop(), n = folder(q, false)?.c.get(x); if (!n || n.c) throw new Error(`${e.p} is another name of ${e.l}, which is not there`); d.c.set(name, n); n.n = (n.n ?? 1) + 1; }
      else if (e.k === "0" || e.k === "7") d.c.set(name, { ...own, m: REG | e.m, s: e.s, b: [k, e.o], h: `${id}:${e.o}` });
      // Devices and named pipes: what is in /dev is the host's
    }
  });
  return top;
}

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
/**
 * {id, config, tree, layers}; `id` is its digest, by which it is the same image another time. `get(path)` is a response for `<host>/<repo>/manifests/<ref>` or
 * `…/blobs/<digest>`; `store` has {get(id): null or {list, body}, put(id, stream, list: once it
 * is through), and doc(digest), keep(digest, bytes) for what is small}, unpacked layers, where a `body` is whatever the kernel's `part` takes.
 * `say({got, of})`, bytes as they come.
 */
export async function pull(name, { get, store, say = () => {} }) {
  const { host, repo, ref } = named(name), at = `${host}/${repo}`;
  const ask = async (what) => { const r = await get(`${at}/${what}`); if (!r.ok) throw new Error(r.status === 404 || r.status === 401 || r.status === 403 ? `there is no ${name}, or it is not for everybody` : r.status === 429 ? `${host} has given this address all it gives for now` : `${host} says ${r.status}`); return r; };
  /** Nothing is taken that is not what its name says. */
  const sure = async (bytes, digest) => { if (`sha256:${hex(await crypto.subtle.digest("SHA-256", bytes))}` !== digest) throw new Error(`${digest.slice(0, 19)} did not come as it should`); return bytes; };
  /** With its name, it is the same for ever: then it may be here. */
  const json = async (what, digest) => {
    const had = digest && await store.doc?.(digest), b = had || await (await ask(what)).arrayBuffer(); if (digest && !had) { await sure(b, digest); await store.keep?.(digest, b); }
    return [JSON.parse(text.decode(b)), digest ?? `sha256:${hex(await crypto.subtle.digest("SHA-256", b))}`];
  };
  let [m, id] = await json(`manifests/${ref}`, ref.startsWith("sha256:") ? ref : null);
  if (m.manifests) {
    const x = m.manifests.find((x) => x.platform?.os === "linux" && x.platform.architecture === "amd64"); if (!x) throw new Error(`${name} is not made for amd64`);
    [m, id] = await json(`manifests/${x.digest}`, x.digest);
  }
  if (!m.layers) throw new Error(`${name} is of a kind from before 2017`);
  const [config] = await json(`blobs/${m.config.digest}`, m.config.digest); if (config.architecture !== "amd64") throw new Error(`${name} is for ${config.architecture}`);
  const have = await Promise.all(m.layers.map((l) => store.get(l.digest))), of = m.layers.reduce((s, l, k) => s + (have[k] ? 0 : l.size), 0); let got = 0; say({ got, of });
  async function layer(l) {
    const r = await ask(`blobs/${l.digest}`), b = new Uint8Array(l.size); let n = 0;
    for (const from = r.body.getReader(); ;) { const { done, value } = await from.read(); if (done) break; if (n + value.length > l.size) throw new Error(`${l.digest.slice(0, 19)} is longer than it should be`); b.set(value, n); n += value.length; got += value.length; say({ got, of }); }
    await sure(b, l.digest);
    const plain = !/[+.]gzip$/.test(l.mediaType); if (plain && !/tar$/.test(l.mediaType)) throw new Error(`${name} has a layer packed as ${l.mediaType.replace(/.*[+.]/, "")}, which is not read yet`);
    const tar = new Tar(), look = new TransformStream({ transform(c, to) { tar.push(c); to.enqueue(c); } }), body = new Blob([b]).stream();
    return store.put(l.digest, (plain ? body : body.pipeThrough(new DecompressionStream("gzip"))).pipeThrough(look), () => tar.list);
  }
  const jobs = new Map(), todo = m.layers.filter((l, k) => !have[k] && !jobs.has(l.digest) && jobs.set(l.digest, null)).sort((a, b) => b.size - a.size);
  await Promise.all([0, 1, 2].map(async () => { for (let l; (l = todo.shift());) jobs.set(l.digest, await layer(l)); }));
  const all = m.layers.map((l, k) => ({ id: l.digest.slice(7, 23), ...(have[k] ?? jobs.get(l.digest)) }));
  return { id, config: config.config ?? {}, tree: merge(all), layers: all.map((l) => l.body) };
}

/** What `docker run <image> [args]` would: {argv, env, cwd, user}. */
export function begins(config, args = []) {
  const argv = [...(config.Entrypoint ?? []), ...(args.length ? args : config.Cmd ?? [])]; if (!argv.length) throw new Error("the image says nothing of what to run: give a command");
  return { argv, env: config.Env?.length ? config.Env : ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"], cwd: config.WorkingDir || "/", user: config.User || "0" };
}

/** What files.mjs asks of a folder of this machine's, of a tree. `read(node)` gives a file's bytes. */
export function reader(tree, read) {
  const node = (p) => { let n = tree; for (const x of p.split("/")) if (x) n = n.c instanceof Map ? n.c.get(x) : n.c[x]; return n; };
  return {
    readdirSync: (p) => { const { c } = node(p); return (c instanceof Map ? [...c.keys()] : Object.keys(c)).map((name) => ({ name })); },
    lstatSync(p) { const n = node(p), t = BigInt(n.t ?? 0) * 1000000000n; return { mode: n.m, size: n.s ?? 0, hash: n.h ?? "", uid: n.u, gid: n.g, nlink: n.n ?? 1, one: n, atimeNs: t, mtimeNs: t, ctimeNs: t, birthtimeNs: t }; },
    readlinkSync: (p) => node(p).l,
    readFileSync(p) { const n = node(p); return n.s ? read(n, p) : new Uint8Array(0); },
  };
}
