// Runs a program of an image in this page. `run` is what the page's own form does, and what
// check.mjs asks for.
import { host } from "../host/host.mjs";
import { kept } from "./kept.mjs";

const ENV = ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "LANG=C.UTF-8", "TERM=xterm-256color"];
const translator = WebAssembly.compileStreaming(fetch("x86.wasm"));
/** What was translated, of every program this page ran. */
const packs = new Map();
const images = new Map();
const image = (name) => { if (!images.has(name)) images.set(name, fetch(`${name}.json`).then((r) => r.json()).then((tree) => ({ tree, at: new URL("files/", location.href).href }))); return images.get(name); };

/** Begins a program: {done: a promise of {code, ms: one for each run, fetched: bytes of files},
 *  type, resize, end}. With `tty`, {rows, cols}, it has a terminal, and the last three are its keys. */
export async function begin(argv, { from = "image", env = [], cwd = "/root", write = () => {}, say = () => {}, ...rest } = {}) {
  const [tr, im] = await Promise.all([translator, image(from)]);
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
    }, { argv, env: [...ENV, ...env], cwd, root: "/", room: 600 << 10, translator: tr, image: im, packs, kept, ...rest });
  });
  return { done, type: h.type, resize: h.resize, end: h.end };
}
/** To its end. */
export const run = async (argv, given) => (await begin(argv, given)).done;
