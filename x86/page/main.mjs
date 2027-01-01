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

/** To its end: {code, ms: one for each run, fetched: bytes of files}. */
export async function run(argv, { from = "image", env = [], cwd = "/root", write = () => {}, say = () => {}, ...rest } = {}) {
  const [tr, im] = await Promise.all([translator, image(from)]);
  return new Promise((done) => {
    const ms = []; let fetched = 0;
    const failed = (e) => { say(`-- ${e?.message ?? e}`); h.end(); done({ code: 139, ms, fetched }); };
    const h = host({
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
}
globalThis.run = run;

const form = document.querySelector("form"), out = document.querySelector("pre"), line = form.querySelector("input"), button = form.querySelector("button");
form.onsubmit = async (e) => {
  e.preventDefault(); button.disabled = true;
  const dec = new TextDecoder(), put = (s, c) => { const x = document.createElement("span"); x.className = c; x.textContent = s; out.append(x); scrollTo(0, document.body.scrollHeight); };
  put(`$ ${line.value}\n`, "ask");
  const r = await run(["/bin/sh", "-c", line.value], { write: (fd, b) => put(dec.decode(b, { stream: true }), fd === 2 ? "err" : ""), say: (s) => put(`${s}\n`, "say") });
  put(`-- ${r.code ? `exit ${r.code}, ` : ""}${r.ms.join(", ")} ms, ${(r.fetched / 1048576).toFixed(1)} MB fetched\n`, "say");
  button.disabled = false; line.select();
};
button.disabled = false;
