// The page somebody opens: a shell of the image's, in a terminal.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { begin, run } from "./main.mjs";

globalThis.run = run; // for check.mjs
const box = document.querySelector("main"), note = document.querySelector("footer");
const term = new Terminal({ fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: 14, scrollback: 10000, cursorBlink: true, theme: { background: "#101418", foreground: "#d8dee6" } });
const fit = new FitAddon(); term.loadAddon(fit); term.open(box); fit.fit();
globalThis.term = term;

let now = null;
term.onData((x) => { if (now) now.type(x); });
term.onBinary((x) => now?.type(Uint8Array.from(x, (c) => c.charCodeAt(0))));
term.onResize(({ rows, cols }) => now?.resize(rows, cols));
new ResizeObserver(() => fit.fit()).observe(box);

async function shell() {
  note.textContent = "Starting…";
  const t = performance.now(); let first = true;
  const h = await begin(["/bin/bash", "-i"], {
    tty: { rows: term.rows, cols: term.cols }, env: ["PS1=\\[\\e[32m\\]\\w\\[\\e[0m\\] \\$ "],
    write(_, b) { if (first) { first = false; note.textContent = `An amd64 Linux image, run by this tab. The shell was there after ${((performance.now() - t) / 1000).toFixed(1)} s.`; } term.write(b); },
    say: (s) => console.log(s),
  });
  now = h; h.resize(term.rows, term.cols); term.focus();
  const { code } = await h.done; now = null;
  note.textContent = `The shell ended${code ? `, with ${code}` : ""}. Press a key for another; what it wrote is gone.`;
  await new Promise((r) => { const x = term.onKey(() => { x.dispose(); r(); }); });
  term.reset(); return shell();
}
if (!new URLSearchParams(location.search).has("quiet")) shell().catch((e) => { note.textContent = `It did not start: ${e.message}`; });
