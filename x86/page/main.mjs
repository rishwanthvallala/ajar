// Runs a program of an image in this page. `run` is what the page's own form does, and what
// check.mjs asks for.
import { host } from "../host/host.mjs";
import { begins, named, pull } from "../host/image.mjs";
import { home, mine, place } from "./homes.mjs";
import { kept } from "./kept.mjs";
import { layers } from "./layers.mjs";

/** For a folder: an image says its own. */
const ENV = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "LANG=C.UTF-8", "TERM=xterm-256color"];
const translator = WebAssembly.compileStreaming(fetch("x86.wasm"));
/** What was translated, of every program this page ran. */
const packs = new Map();
const images = new Map();
const folder = (name) => { if (!images.has(name)) images.set(name, fetch(`${name}.json`).then((r) => r.json()).then((tree) => ({ tree, at: new URL("files/", location.href).href }))); return images.get(name); };

/** An image by its name: fetched once, and then the browser's; `digest`, the very one that is meant. */
export const fetched = (name, say, digest) => {
  const id = `${name} ${digest ?? ""}`;
  if (!images.has(id)) { const { host, repo } = named(name), p = pull(digest ? `${host}/${repo}@${digest}` : name, { get: (path) => fetch(`registry/${path}`), store: layers, say }); images.set(id, p); p.catch(() => images.delete(id)); }
  return images.get(id);
};

/** Begins a program, of a folder (`from`), or of an image (`docker`), and then `argv` is its command, if any: {done: a promise of {code, ms: one for each run, fetched: bytes of files},
 *  type, resize, save, end}. What it writes is kept for the next time with `keep`. With `tty`, {rows, cols}, it has a terminal, and `type` and `resize` are its keys. */
export async function begin(argv, { from = "image", docker, got, env = [], cwd, keep = false, write = () => {}, say = () => {}, ...rest } = {}) {
  const own = docker && keep ? await mine(docker) : null, was = docker && keep ? await home(docker).catch(() => null) : null, [tr, im] = await Promise.all([translator, docker ? fetched(docker, got, was?.digest) : folder(from)]), its = docker && begins(im.config, argv);
  if (docker && keep && !own) rest.saved?.({ error: "it is open in another tab", never: true });
  let h; const done = new Promise((done) => {
    const ms = []; let fetched = 0;
    const failed = (e) => { say(`-- ${e?.message ?? e}`); h.end(); done({ code: 139, ms, fetched }); };
    h = host({
      spawn(file, heard, failed, data) {
        const w = new Worker(`${file}.js`, { name: file });
        w.onerror = (e) => failed(`${file}: ${e.message}`);
        w.onmessage = ({ data: m }) => { if (m.fetched) fetched += m.fetched; else heard(m); };
        if (data) w.postMessage(data);
        // A busy one goes on for two seconds after this in Chrome, and nobody is told when it stops
        return { post: (m) => w.postMessage(m), end: () => { w.terminate(); return new Promise((r) => setTimeout(r, 2200)); } };
      },
      compile: (bytes) => WebAssembly.compile(bytes),
      write, say, failed,
      exit(code, t, n) { ms.push(Math.round(t)); if (n >= (rest.runs ?? 1)) setTimeout(() => done({ code, ms, fetched, settled: async () => { await h.settled(); await kept.settled(); } })); },
    }, { argv: its ? its.argv : argv, env: its ? [...its.env, "HOSTNAME=pad", ...env] : [...ENV, ...env], cwd: cwd ?? its?.cwd ?? "/root", user: its?.user, root: "/", room: 600 << 10, translator: tr, image: docker ? { tree: im.tree, layers: im.layers } : im, packs, kept, store: own ? place(docker, im.id) : undefined, its: im.id, ...rest });
  });
  done.then(() => own?.done());
  return { done, type: h.type, resize: h.resize, save: h.save, end() { h.end(); own?.done(); } };
}
/** To its end. */
export const run = async (argv, given) => (await begin(argv, given)).done;
