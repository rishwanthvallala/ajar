#!/usr/bin/env node
// Types at programs, as somebody would: ROOT=<folder> node x86/tests/tty.mjs [part of a name]; SECS: for each answer, on a busy machine
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const run = fileURLToPath(new URL("../host/run.mjs", import.meta.url)), only = process.argv[2] ?? "";
let bad = 0;
/** Each step: how many ms to let pass, or [what to type, what is to be on the screen after it, within so many seconds]. */
async function check(name, argv, steps) {
  if (!name.includes(only)) return;
  const p = spawn(process.execPath, [run, ...argv], { env: { ...process.env, TTY: "1", CWD: "/root", GUEST: "TERM=xterm-256color\nPS1=$ " }, stdio: ["pipe", "pipe", "pipe", "ipc"] });
  let text = "", at = 0, code = null, wake = () => {};
  for (const s of [p.stdout, p.stderr]) s.on("data", (b) => { text = (text + b).replace(/\x1b\[\?2004[hl]\r?/g, ""); wake(); }); // bash's, about pasting
  p.on("exit", (c) => { code = c; wake(); });
  let fault = null;
  for (const step of steps) {
    if (typeof step === "number") { await new Promise((r) => setTimeout(r, step)); continue; }
    const [type, want, secs = +(process.env.SECS ?? 20)] = step;
    at = text.length; if (type?.rows) p.send(type); else if (type !== null) p.stdin.write(type);
    const end = Date.now() + secs * 1000, ok = () => want === undefined || (typeof want === "number" ? code === want : want instanceof RegExp ? want.test(text.slice(at)) : text.slice(at).includes(want));
    while (!ok() && Date.now() < end && code === null) await new Promise((r) => { const t = setTimeout(r, 100); wake = () => { clearTimeout(t); r(); }; });
    if (!ok()) { fault = `after ${JSON.stringify(type)}, no ${want}: ${JSON.stringify(text.slice(at).slice(-400))}`; break; }
  }
  if (code === null) p.kill("SIGKILL");
  if (fault) bad++; console.log(fault ? `FAIL ${name} — ${fault}` : `ok   ${name}`);
}
// What is typed at a program waits until that says it is there: before, the key is for nobody, as on any Linux
const bash = ["/bin/bash", "--norc", "--noprofile", "-i"];
await Promise.all([
  check("cat has a line at a time, and what is rubbed out is gone", ["/bin/cat"], [["helo\x7flo\n", "\nhello\r\n"], ["abc def\x17xyz\n", "abc xyz\r\n"], ["\x04", 0]]),
  check("ctrl-c ends a program that waits", ["/bin/cat"], [["x", "x"], ["\x03", 130]]),
  check("bash: a command, its answer, and the prompt again", bash, [[null, "$ "], ["echo $((6*7)) $(tty) $(stty size)\n", /\n42 \/dev\/pts\/0 24 80\r\n.*\$ /], ["exit 3\n", 3]]),
  check("bash: no complaint of its terminal", bash, [[null, /^(?![^]*(no job control|ioctl))[^]*\$ /], ["exit\n", 0]]),
  check("bash: the line is edited, and one from before comes back", bash, [[null, "$ "], ["echo ac\x1b[Db\n", "\nabc\r\n"], ["\x1b[A\x1b[Dx\n", "\nabxc\r\n"], ["exit\n", 0]]),
  check("ctrl-c ends what runs, not the shell", bash, [[null, "$ "], ["sh -c 'echo u''p; exec sleep 100'\n", "\nup\r\n"], ["\x03", /\^C[^]*\$ /], ["echo st$((1+1))ll $?\n", "st2ll 130"], ["exit\n", 0]]),
  check("ctrl-c ends a program that only computes", bash, [[null, "$ "], ["python3 -c 'print(6*7)\nwhile True: pass'\n", "\n42"], 500, ["\x03", /KeyboardInterrupt[^]*\$ /], ["exit 0\n", 0]]),
  check("ctrl-z stops it, jobs says so, fg goes on", bash, [[null, "$ "], ["sh -c 'echo u''p; exec sleep 3'\n", "\nup\r\n"], ["\x1a", /Stopped[^]*\$ /], ["jobs\n", /\[1\]\+ +Stopped +sh -c/], ["fg\n", /sleep 3'\r\n[^]*\$ /], ["echo $?\n", /\n0\r/], ["exit\n", 0]]),
  check("bg, and wait", bash, [[null, "$ "], ["sh -c 'echo u''p; exec sleep 2'\n", "\nup\r\n"], ["\x1a", "Stopped"], ["bg; wait; echo al$((0))l\n", "al0l"], ["exit\n", 0]]),
  check("python: its own prompt", ["/usr/bin/python3", "-q"], [[null, ">>> "], ["x = 6\n", ">>> "], ["x * 7\n", /42[^]*>>> /], 300, ["\x04", 0]]),
  check("python: ctrl-c at the prompt, and in a loop", ["/usr/bin/python3", "-q"], [[null, ">>> "], ["\x03", "KeyboardInterrupt"], ["n = 0\n", ">>> "], ["while True: n += 1\n\n", "..."], 1000, ["\x03", "KeyboardInterrupt", 5], ["n > 1000\n", "True"], ["exit()\n", 0]]),
  check("sqlite3 at its prompt", ["/usr/bin/sqlite3"], [[null, "sqlite> "], ["select 6*7;\n", /\n42[^]*sqlite> /], 300, ["\x04", 0]]),
  // A moment before the other size: curses looks for that, draws, and only then reads, here as anywhere
  check("the whole screen: keys, arrows, and another size", ["/usr/bin/python3", "full.py"], [[null, "size 24x80 key"], ["a", /a$/], ["\x1bOA", /KEY_UP/], 300, [{ rows: 30, cols: 100 }, /30.*100|KEY_RESIZE/], ["q", "left"], [null, 0]]),
]);
process.exit(bad ? 1 : 0);
