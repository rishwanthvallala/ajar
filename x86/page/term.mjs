// The page somebody opens: an image's name, and what it runs in a terminal. `?image=` and `&run=`
// say both at once. Of a folder that serve.mjs was given, its shell.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { forget, home } from "./homes.mjs";
import { begin, run } from "./main.mjs";

globalThis.run = run; // for check.mjs
const $ = (x) => document.querySelector(x), box = $("main"), note = $("footer"), form = $("form"), stop = $("#stop"), anew = $("#anew");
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
  let t = performance.now(), first = true, lost = null, gone = false; anew.hidden = true;
  const began = () => `${docker ?? "An amd64 Linux image"}, run by this tab. `, files = () => !docker ? "What it wrote is gone." : lost ? `What it wrote is not kept: ${lost}.` : "Its files are kept in this browser.";
  const over = (s) => { now = null; stop.hidden = true; form.inert = false; note.textContent = `${s} ${files()}`; offer(); };
  try {
    const h = await begin(argv, {
      docker, keep: true, tty: { rows: term.rows, cols: term.cols }, env: ["TERM=xterm-256color", ...(docker ? [] : ["PS1=\\[\\e[32m\\]\\w\\[\\e[0m\\] \\$ "])],
      got: ({ got, of }) => { if (of) note.textContent = got < of ? `Fetching ${docker}: ${mb(got)} of ${mb(of)} MB` : `Unpacking ${docker}…`; t = performance.now(); },
      write(_, b) { if (first) { first = false; note.textContent = `${began()}It said something after ${((performance.now() - t) / 1000).toFixed(1)} s. ${docker ? files() : ""}`; } term.write(b); },
      saved({ error, never }) { if (gone) return; gone = never; const was = lost; lost = error ?? null; if (lost !== was && !first) note.textContent = began() + files(); },
      say: (s) => console.log(s),
    });
    now = h; stop.hidden = false; h.resize(term.rows, term.cols); term.focus();
    let ended = false; stop.onclick = async () => { if (ended) return; ended = true; note.textContent = "Stopping…"; await h.save(true); h.end(); over("Stopped."); };
    const { code } = await h.done; if (!ended) over(`It ended${code ? `, with ${code}` : ""}.`);
  } catch (e) { now = null; form.inert = false; note.textContent = `It did not start: ${e.message}.`; offer(); }
}
/** To begin with the image as it is, if there is something else of it here. */
async function offer() { const of = form.image.value.trim(), x = of && !now ? await home(of).catch(() => null) : null; if (of === form.image.value.trim()) { anew.hidden = !x || !!now; anew.title = x ? `Deletes the ${mb(x.size)} MB kept of ${of}` : ""; } }
form.image.onchange = offer;
anew.onclick = async () => {
  const of = form.image.value.trim(); if (!confirm(`Delete everything that was written in ${of}, and begin with the image as it is now?`)) return;
  try { await forget(of); note.textContent = `What was written in ${of} is deleted.`; } catch (e) { note.textContent = `It could not be deleted: ${e.message}.`; } offer();
};
// Somebody goes elsewhere, and may not come back: what is there is kept now
document.addEventListener("visibilitychange", () => { if (document.hidden) now?.save(); });
form.onsubmit = (e) => {
  e.preventDefault(); const image = form.image.value.trim(), command = form.command.value.trim(); if (!image) return;
  history.replaceState(null, "", `?${new URLSearchParams({ image, ...(command && { run: command }) })}`); start(image, words(command));
};
const q = new URLSearchParams(location.search);
if (!q.has("quiet")) {
  if (q.has("image")) { form.image.value = q.get("image"); form.command.value = q.get("run") ?? ""; form.requestSubmit(); }
  else if (await (await fetch("image.json")).json()) start(undefined, ["/bin/bash", "-i"]);
  else { note.textContent = "Any public image made for amd64 Linux. It is fetched once, and runs in this tab alone: no network yet. What it writes is kept in this browser."; form.image.focus(); }
}
