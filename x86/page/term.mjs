// The page somebody opens: an image's name, and what it runs in a terminal. `?image=` and `&run=`
// say both at once. Of a folder that serve.mjs was given, its shell.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { begin, run } from "./main.mjs";

globalThis.run = run; // for check.mjs
const $ = (x) => document.querySelector(x), box = $("main"), note = $("footer"), form = $("form"), stop = $("#stop");
const term = new Terminal({ fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: 14, scrollback: 10000, cursorBlink: true, theme: { background: "#101418", foreground: "#d8dee6" } });
const fit = new FitAddon(); term.loadAddon(fit); term.open(box); fit.fit();
globalThis.term = term;

let now = null;
term.onData((x) => { if (now) now.type(x); });
term.onBinary((x) => now?.type(Uint8Array.from(x, (c) => c.charCodeAt(0))));
term.onResize(({ rows, cols }) => now?.resize(rows, cols));
new ResizeObserver(() => fit.fit()).observe(box);

/** As a shell takes a line apart, without what a shell does to it. */
const words = (s) => [...s.matchAll(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g)].map((m) => m[0].replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, a, b) => b ?? a.replace(/\\(["\\$`])/g, "$1")));
const mb = (n) => (n / 1e6).toFixed(n < 1e7 ? 1 : 0);

async function start(docker, argv) {
  form.inert = true; term.reset(); note.textContent = docker ? `Looking for ${docker}…` : "Starting…";
  let t = performance.now(), first = true;
  try {
    const h = await begin(argv, {
      docker, tty: { rows: term.rows, cols: term.cols }, env: ["TERM=xterm-256color", ...(docker ? [] : ["PS1=\\[\\e[32m\\]\\w\\[\\e[0m\\] \\$ "])],
      got: ({ got, of }) => { if (of) note.textContent = got < of ? `Fetching ${docker}: ${mb(got)} of ${mb(of)} MB` : `Unpacking ${docker}…`; t = performance.now(); },
      write(_, b) { if (first) { first = false; note.textContent = `${docker ?? "An amd64 Linux image"}, run by this tab. It said something after ${((performance.now() - t) / 1000).toFixed(1)} s.`; } term.write(b); },
      say: (s) => console.log(s),
    });
    now = h; stop.hidden = false; h.resize(term.rows, term.cols); term.focus();
    let ended = false; stop.onclick = () => { ended = true; h.end(); over(0); };
    const over = (code) => { now = null; stop.hidden = true; form.inert = false; note.textContent = ended ? "Stopped. What it wrote is gone." : `It ended${code ? `, with ${code}` : ""}. What it wrote is gone.`; };
    const { code } = await h.done; if (!ended) over(code);
  } catch (e) { now = null; form.inert = false; note.textContent = `It did not start: ${e.message}.`; }
}
form.onsubmit = (e) => {
  e.preventDefault(); const image = form.image.value.trim(), command = form.command.value.trim(); if (!image) return;
  history.replaceState(null, "", `?${new URLSearchParams({ image, ...(command && { run: command }) })}`); start(image, words(command));
};
const q = new URLSearchParams(location.search);
if (!q.has("quiet")) {
  if (q.has("image")) { form.image.value = q.get("image"); form.command.value = q.get("run") ?? ""; form.requestSubmit(); }
  else if (await (await fetch("image.json")).json()) start(undefined, ["/bin/bash", "-i"]);
  else { note.textContent = "Any public image made for amd64 Linux. It is fetched once, and runs in this tab alone: no network yet, and nothing it writes is kept."; form.image.focus(); }
}
