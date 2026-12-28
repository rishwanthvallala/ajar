#!/usr/bin/env node
// The pad's terminal, used the way a person uses a terminal: real key presses
// into xterm, judged by what is on the screen afterwards.
//
// The pad's bash prints no prompt and echoes nothing, so the line editor in
// src/console.ts is the page's own — which is why this exists. Every key here
// was a promise the terminal broke on 25 September: Home typed `[H`, Tab did
// nothing, a two-line paste answered "a command is already running".
//
//   npx vite build && node scripts/terminal-check.mjs
//   PAD_ORIGIN=https://code.rishwanth.dev node scripts/terminal-check.mjs
//
// Locally it serves the build with a stub store — the terminal needs no relay.
// Against a deployment it is one first visit, unless PROFILE names a warm one.

import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))("playwright");
import { marked } from "./check-mark.mjs";
const ROOT = fileURLToPath(new URL("../dist/", import.meta.url));
const PORT = 5207;
const LIVE = process.env.PAD_ORIGIN ?? null;
const TYPES = {
  ".html": "text/html", ".css": "text/css", ".json": "application/json", ".map": "application/json",
  ".wasm": "application/wasm", ".webc": "application/webc", ".js": "text/javascript", ".mjs": "text/javascript",
};

// The runtime held back, to look at a page whose runtime is on its way for as
// long as it takes to look. Not against a deployment.
let release = () => {}, held = null;
const hold = () => { held = new Promise((r) => { release = () => { held = null; r(); }; }); };

// And two more pads, elsewhere. One's first download of bash stops half way
// without the connection ending, as a laptop's does between networks. The other's
// comes, each time, only after twenty seconds, as one does on a slow line that has
// others before it: taken for the first kind on 27 December, it was given up and asked
// for again until there was no terminal.
const others = new Map();

const answer = async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
  if (path.startsWith("/api/pad/")) {
    res.setHeader("Content-Type", "application/json");
    return res.end(req.method === "PUT" ? JSON.stringify({ seq: 1 }) : JSON.stringify({ exists: false, seq: 0, files: {} }));
  }
  if (held && path.startsWith("/vendor/wasmer/")) await held;
  if (path === "/sw.js") res.setHeader("Service-Worker-Allowed", "/");
  try {
    const file = join(ROOT, path);
    const body = await readFile(file);
    res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
    const other = path.startsWith("/packages/ajar-bash-") ? others.get(req.socket.localPort) : undefined;
    if (other) other.asked++;
    if (other?.how === "late") await new Promise((r) => setTimeout(r, 20_000));
    if (other?.how === "cut" && other.asked === 1) {
      res.setHeader("Content-Length", body.length);
      return void res.write(body.subarray(0, body.length >> 1));
    }
    res.end(body);
  } catch {
    res.setHeader("Content-Type", "text/html");
    res.end(await readFile(join(ROOT, "index.html")));
  }
};
const server = createServer(answer);
if (!LIVE) await new Promise((r) => server.listen(PORT, r));
const ORIGIN = LIVE ?? `http://127.0.0.1:${PORT}`;

const profile = process.env.PROFILE ?? (await mkdtemp(join(tmpdir(), "pad-terminal-")));
// Marked as a check's, so that on the live site none of this is counted as
// use (check-mark.mjs).
const context = await marked(await chromium.launchPersistentContext(profile, { channel: process.env.PAD_BROWSER_CHANNEL || undefined, headless: true, viewport: { width: 1280, height: 800 } }), ORIGIN);
const page = context.pages()[0] ?? (await context.newPage());

/** What such a pad's terminal comes to, looked at beside the rest: the waits are most of it. */
async function elsewhere(how) {
  const at = { how, asked: 0 };
  const other = createServer(answer);
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  others.set(other.address().port, at);
  const dir = await mkdtemp(join(tmpdir(), "pad-terminal-cut-"));
  const c = await chromium.launchPersistentContext(dir, { channel: process.env.PAD_BROWSER_CHANNEL || undefined, headless: true });
  try {
    const p = c.pages()[0] ?? (await c.newPage());
    await p.goto(`http://127.0.0.1:${other.address().port}/`, { waitUntil: "domcontentloaded" });
    await p.waitForFunction(() => window.__pad && window.monaco, null, { timeout: 60_000 });
    await p.click("#terminal");
    await p.keyboard.type("echo here | tr a-z A-Z", { delay: 15 });
    await p.keyboard.press("Enter");
    const said = () => p.evaluate(() => document.querySelector("#terminal .xterm-rows")?.innerText ?? "");
    const came = await p.waitForFunction(() => /^HERE\s*$/m.test((document.querySelector("#terminal .xterm-rows")?.innerText ?? "").replace(/\u00a0/g, " ")), null, { timeout: 90_000 }).then(() => true, () => false);
    return { came, asked: at.asked, said: `${at.asked} asked for: ${(await said()).split("\n").filter((l) => l.trim()).slice(-3).join(" | ")}` };
  } catch (e) {
    return { came: false, asked: at.asked, said: String(e.message).split("\n")[0] };
  } finally {
    await c.close();
    await rm(dir, { recursive: true, force: true });
    other.close();
    other.closeAllConnections();
  }
}
const resumed = LIVE ? null : Promise.all([elsewhere("cut"), elsewhere("late")]);

let failures = 0;
const ok = (m) => console.log(`  ok   ${m}`);
const fail = (m, detail) => { failures++; console.log(`  FAIL ${m}${detail ? `\n         ${detail}` : ""}`); };
const expect = (m, pass, detail) => (pass ? ok(m) : fail(m, detail));

const rows = async () => (await page.evaluate(() => document.querySelector("#terminal .xterm-rows")?.innerText ?? ""))
  .split("\n").map((l) => l.replace(/ /g, " ").replace(/\s+$/, ""));
/** The line the prompt is on, as drawn: the last row starting with "$". */
const promptLine = async () => (await rows()).filter((l) => l.startsWith("$")).at(-1) ?? "";
const printed = async (text) => (await rows()).some((l) => l.trim() === text);
/**
 * Printed, or printed within a few seconds. The command being over is not the
 * output being drawn: the terminal paints on its next frame, and a macOS CI
 * runner once looked in between and found `165` not there yet.
 */
const shown = (text, ms = 5000) => page.waitForFunction(
  (t) => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").split("\n").some((l) => l.replace(/ /g, " ").trim() === t),
  text, { timeout: ms },
).then(() => true, () => false);
const idle = () => page.waitForFunction(() => window.__pad?.shellBusy() === false, null, { timeout: 60_000 });
const settle = (ms = 250) => page.waitForTimeout(ms);
const type = (text) => page.keyboard.type(text, { delay: 15 });
const press = (key) => page.keyboard.press(key);
async function run(command) {
  await type(command);
  await press("Enter");
  await settle(150);
  await idle();
  await settle(100);
}
async function paste(text) {
  await page.evaluate((t) => {
    const area = document.querySelector("#terminal .xterm-helper-textarea");
    const data = new DataTransfer();
    data.setData("text/plain", t);
    area.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}
/** Type `setup`, press `keys` (or `text:…` to type), compare the prompt line. */
async function keys(name, setup, sequence, want) {
  await type(setup);
  for (const k of sequence) await (k.startsWith("text:") ? type(k.slice(5)) : press(k));
  await settle();
  const got = await promptLine();
  expect(name, got === want, `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
  await press("Control+c");
  await settle();
}

const known = (path) => page.evaluate((p) => window.__pad.known().includes(p), path);
const button = () => page.evaluate(() => document.querySelector("#run span").textContent);
const status = () => page.evaluate(() => document.getElementById("status").textContent);
/** A page whose runtime does not come until `release`. */
async function early() {
  hold();
  await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__pad, null, { timeout: 60_000 });
  await page.waitForFunction(() => window.monaco?.editor.getEditors()[0]?.getValue(), null, { timeout: 60_000 });
  await page.click("#terminal");
}

try {
  // ---- before there is a shell ----
  // Ctrl-C and Stop reached only what the shell already had. During the
  // seconds a first visit waits they printed `^C`, and the line ran anyway.
  if (!LIVE) {
    await early();
    await type("echo x > stopped-line.txt"); await press("Enter"); await settle();
    expect("a line waits for the runtime", await page.evaluate(() => window.__pad.shellBusy()));
    await press("Control+c");
    expect("ctrl-c while it does gives the prompt back", await page.waitForFunction(() => !window.__pad.shellBusy(), null, { timeout: 3000 }).then(() => true, () => false));
    await type(`python -c "print('got', input())"`); await press("Enter"); await settle();
    await type("typed-early"); await press("Enter");
    release();
    expect("what is typed before the runtime is there reaches the program", await shown("got typed-early", 60_000), (await rows()).filter(Boolean).slice(-3).join(" | "));
    await idle();
    await run("ls stopped-line.txt");
    expect("…and the line that was stopped never ran", !(await known("stopped-line.txt")) && (await rows()).some((l) => l.includes("No such file")), (await rows()).filter(Boolean).slice(-2).join(" | "));

    // A line typed as the terminal passes from bash to a program and back: letters of
    // its middle came at the end of the next one, in six of thirteen (28 December).
    await early();
    await type("echo warm"); await press("Enter");
    release();
    for (const n of [560, 561, 562]) {
      await page.keyboard.type(`echo ${"0123456789".repeat(57).slice(0, n)} | wc -c`, { delay: 1 }); await press("Enter");
      expect(`a line typed while the one before it runs is whole (${n})`, await shown(String(n + 1), 30_000), (await rows()).filter(Boolean).slice(-3).join(" | ").slice(0, 300));
      await idle();
      await type("true"); await press("Enter");
    }

    await early();
    // Of threads, or it would be over before it is stopped (first-check.mjs).
    await page.evaluate(() => window.monaco.editor.getEditors()[0].setValue("import threading\nopen('run-was-stopped.txt', 'w').close()\n"));
    await page.click("#run"); await settle(700);
    expect("Run is Stop from the moment it is pressed", (await button()) === "Stop", await button());
    await page.click("#run"); await settle();
    expect("…and stops there", (await button()) === "Run" && (await status()) === "stopped", `${await button()}, ${await status()}`);
    // Closed while its shell is still to come.
    await page.click("#new-terminal"); await settle();
    await type("echo x > closed-terminal.txt"); await press("Enter"); await settle();
    await page.click("[aria-label=\"Close terminal 2\"]"); await settle();
    release();
    await page.click("#terminal"); await run("sleep 1; ls run-was-stopped.txt closed-terminal.txt");
    expect("…so the program does not run, nor a closed terminal's line", (await rows()).filter((l) => l.includes("No such file")).length === 2, (await rows()).filter(Boolean).slice(-3).join(" | "));
  }

  await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__pad, null, { timeout: 60_000 });
  await page.click("#terminal");
  // The runtime starts at load; the first command waits for it.
  await page.waitForFunction(() => window.__pad?.shellBusy() === false, null, { timeout: 240_000 });
  await run("echo ready");
  expect("a typed command runs", await shown("ready"));

  // ---- history ----
  await run("echo first");
  await run("echo second");
  await press("ArrowUp"); await settle();
  expect("↑ recalls the last command", (await promptLine()) === "$ echo second", await promptLine());
  await press("ArrowUp"); await settle();
  expect("↑↑ the one before", (await promptLine()) === "$ echo first", await promptLine());
  await press("ArrowDown"); await settle();
  expect("↓ forward again", (await promptLine()) === "$ echo second", await promptLine());
  await press("ArrowDown"); await settle();
  expect("↓ past the newest is an empty line again", (await promptLine()) === "$", await promptLine());
  await type("half-typed");
  await press("ArrowUp"); await press("ArrowDown"); await settle();
  expect("…and gives back what was being typed", (await promptLine()) === "$ half-typed", await promptLine());
  await press("Control+c"); await settle();
  await press("ArrowUp"); await settle();
  expect("ctrl-c starts history over from the newest", (await promptLine()) === "$ echo second", await promptLine());
  await press("ArrowLeft"); await press("ArrowLeft"); await type("X");
  await press("Enter"); await settle(150); await idle();
  expect("a recalled line edits and runs", await shown("secoXnd"), (await rows()).filter(Boolean).slice(-2).join(" | "));

  // ---- editing keys ----
  await keys("Home", "echo abc", ["Home", "text:X"], "$ Xecho abc");
  await keys("End", "echo abc", ["ArrowLeft", "ArrowLeft", "End", "text:Z"], "$ echo abcZ");
  await keys("Delete", "echo abc", ["ArrowLeft", "ArrowLeft", "Delete"], "$ echo ac");
  await keys("ctrl-a", "echo abc", ["Control+a", "text:X"], "$ Xecho abc");
  await keys("ctrl-e", "echo abc", ["Home", "Control+e", "text:Z"], "$ echo abcZ");
  await keys("ctrl-u", "echo abc", ["Control+u"], "$");
  await keys("ctrl-k", "echo abc", ["ArrowLeft", "ArrowLeft", "ArrowLeft", "Control+k"], "$ echo");
  await keys("ctrl-w", "echo abc def", ["Control+w"], "$ echo abc");
  await keys("ctrl-y puts back what was cut", "echo abc def", ["Control+w", "Control+a", "Control+y"], "$ defecho abc");
  await keys("ctrl-←", "echo abc def", ["Control+ArrowLeft", "text:X"], "$ echo abc Xdef");
  await keys("ctrl-→", "echo abc def", ["Home", "Control+ArrowRight", "text:X"], "$ echoX abc def");
  // Option is not Meta in a Mac browser, so Option-B types nothing bash can
  // use — and making it Meta would take `@` away from keyboards that type it
  // with Option. What a Mac hand presses is Option-←, which xterm sends as
  // ESC b there and as ctrl-← elsewhere; both are a word back.
  if (process.platform === "darwin") console.log("  note  alt-b is not pressed on macOS, where Option is not Meta");
  else await keys("alt-b", "echo abc def", ["Alt+b", "text:X"], "$ echo abc Xdef");
  await keys("alt-← (option-← on a Mac)", "echo abc def", ["Alt+ArrowLeft", "text:X"], "$ echo abc Xdef");
  await keys("alt-→ (option-→ on a Mac)", "echo abc def", ["Home", "Alt+ArrowRight", "text:X"], "$ echoX abc def");
  await keys("backspace mid-line", "echo abcd", ["ArrowLeft", "Backspace"], "$ echo abd");
  await keys("ctrl-d deletes forward", "echo abc", ["Home", "Control+d"], "$ cho abc");
  await keys("an unknown key types nothing", "echo abc", ["F5", "PageUp", "Insert"], "$ echo abc");

  // ---- completion ----
  await run("mkdir -p sub/deeper && touch completion-target.txt sub/inner-file.txt");
  await keys("Tab completes a file", "cat completion-t", ["Tab"], "$ cat completion-target.txt");
  await keys("Tab completes a directory with a slash", "ls su", ["Tab"], "$ ls sub/");
  await keys("Tab completes inside one", "cat sub/inn", ["Tab"], "$ cat sub/inner-file.txt");
  await keys("Tab completes a command", "pytho", ["Tab"], "$ python");
  await type("python");
  await press("Tab"); await settle(300); await press("Tab"); await settle(500);
  const listed = (await rows()).join("\n");
  expect("a second Tab lists the choices", /python3/.test(listed) && /python3\.\d+/.test(listed), (await rows()).filter(Boolean).slice(-3).join(" | "));
  expect("…and leaves the line as it was", (await promptLine()) === "$ python", await promptLine());
  await press("Control+c"); await settle();
  await run("cd sub");
  await keys("completion follows cd", "cat inn", ["Tab"], "$ cat inner-file.txt");
  await run("cd ..");
  await run("touch 'my file.txt'");
  await keys("Tab completes a name with a space, escaped", "cat my\\ f", ["Tab"], "$ cat my\\ file.txt");
  await keys("…and quoted", "cat 'my f", ["Tab"], "$ cat my\\ file.txt");
  await run("mkdir ~/in-the-home-folder");
  await keys("…and a folder in the home one, with a slash", "ls ~/in-the-h", ["Tab"], "$ ls ~/in-the-home-folder/");
  await run("rmdir ~/in-the-home-folder");
  // Pressed before bash had answered, Enter ran the half-typed word, or was
  // refused by a shell that was still being asked about it.
  await page.keyboard.type("echo completion-t"); await press("Tab"); await press("Enter");
  expect("Enter straight after Tab waits for the name", await shown("completion-target.txt"), (await rows()).filter(Boolean).slice(-3).join(" | "));
  await idle(); await settle();

  // ---- characters wider than one ----
  await keys("Backspace takes a whole emoji", "echo a🙂b", ["ArrowLeft", "Backspace"], "$ echo ab");
  await keys("…and an arrow goes past one", "echo 👩‍💻b", ["ArrowLeft", "ArrowLeft", "text:x"], "$ echo x👩‍💻b");
  await run("clear");
  await type(`echo ${"日".repeat(100)}`);
  for (let i = 0; i < 5; i++) await press("Backspace");
  await settle();
  expect("a line of wide characters that wraps leaves no copies of itself", (await rows()).filter((l) => l.startsWith("$ echo")).length === 1, `${(await rows()).filter((l) => l.startsWith("$ echo")).length} copies`);
  await press("Control+c"); await settle();

  // ---- search ----
  await run("echo needle-in-history");
  await run("echo something-else");
  await press("Control+r"); await type("needle"); await settle();
  const searching = (await rows()).filter(Boolean).at(-1) ?? "";
  expect("ctrl-r finds a past command", /reverse-i-search\)`needle': echo needle-in-history/.test(searching), searching);
  await press("Enter");
  // Waited for, not looked at once: a macOS runner looked between the line
  // being echoed and its output being drawn, and found only the echo.
  const ranAgain = await page.waitForFunction(
    () => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").split("\n").filter((l) => l.replace(/ /g, " ").trim() === "needle-in-history").length >= 2,
    null,
    { timeout: 8000 },
  ).then(() => true, () => false);
  await idle();
  expect("…and Enter runs it", ranAgain, (await rows()).filter(Boolean).slice(-2).join(" | "));
  await press("Control+r"); await type("needle"); await press("Control+g"); await settle();
  expect("ctrl-g leaves the line as it was", (await promptLine()) === "$", await promptLine());

  // ---- clearing ----
  await run("echo before-clear");
  await press("Control+l"); await settle(300);
  expect("ctrl-l clears the screen", !(await printed("before-clear")), (await rows()).filter(Boolean).slice(0, 2).join(" | "));
  await run("echo before-clear-again");
  await run("clear"); await settle(300);
  expect("`clear` clears the screen", !(await printed("before-clear-again")), (await rows()).filter(Boolean).slice(0, 2).join(" | "));

  // ---- paste ----
  await paste("echo paste-one\necho paste-two\n");
  await page.waitForFunction(() => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").includes("paste-two\n"), null, { timeout: 20_000 }).catch(() => {});
  await idle(); await settle(300);
  expect("a two-line paste runs both, in order", (await shown("paste-one")) && (await shown("paste-two")), (await rows()).filter(Boolean).slice(-5).join(" | "));
  expect("…without \"already running\"", !(await rows()).some((l) => l.includes("already running")));
  await paste("echo no-newline");
  await settle();
  expect("a paste without a newline waits for Enter", (await promptLine()) === "$ echo no-newline", await promptLine());
  await press("Control+c"); await settle();

  // ---- long lines ----
  await run("clear");
  await type(`printf %s ${"w".repeat(170)}`);
  await press("Home"); await press("End");
  for (let i = 0; i < 5; i++) await press("Backspace");
  await type(" | wc -c");
  await press("Enter"); await settle(150); await idle();
  expect("a line longer than the terminal edits and runs", await shown("165"), (await rows()).filter(Boolean).slice(-2).join(" | "));
  expect("…and leaves no copies of itself up the screen", (await rows()).filter((l) => l.startsWith("$ printf")).length === 1, `${(await rows()).filter((l) => l.startsWith("$ printf")).length} copies`);

  // ---- ctrl-c ----
  await type("sleep 30"); await press("Enter"); await settle(1200);
  await press("Control+c");
  expect("ctrl-c stops a running command", await idle().then(() => true, () => false));
  await run("echo after-interrupt");
  expect("…and the shell carries on", await shown("after-interrupt"));

  // ---- typed while something runs ----
  // Without Enter, and read by nothing: it stayed in the shell's input. The
  // next command, at once, went after it there and ran nothing; a moment
  // later it went first, and what was typed under it came out as `lsecho`.
  await type("sleep 1"); await press("Enter"); await settle(300);
  await type("ls"); await idle(); await settle(50);
  expect("what is typed ahead without Enter is on the next prompt", (await promptLine()) === "$ ls", await promptLine());
  await settle(1500); await press("Control+u");
  await type("sleep 1"); await press("Enter"); await settle(300);
  await type("echo typed-under"); await press("Enter");
  expect("…and in front of nothing typed later", await shown("typed-under"), (await rows()).filter(Boolean).slice(-2).join(" | "));
  await idle();
  await type("sleep 1"); await press("Enter"); await settle(300); await type("ls");
  await page.waitForFunction(() => !window.__pad.shellBusy(), null, { polling: 5 });
  await paste("\x15echo after-leftover\n");
  expect("…and does not swallow a command that comes at once", await shown("after-leftover"), (await rows()).filter(Boolean).slice(-2).join(" | "));
  await idle();
  await paste("sleep 1\necho pasted-after\n"); await settle(400);
  await type("ls"); await shown("pasted-after"); await idle(); await settle();
  expect("…nor a paste's next line", (await shown("pasted-after")) && (await promptLine()) === "$ ls", (await rows()).filter(Boolean).slice(-3).join(" | "));
  await press("Control+c"); await settle();
  // With Enter, the shell runs it next. What it made was not saved until
  // some later command was run.
  await type("sleep 1"); await press("Enter"); await settle(300);
  await type("echo x > typed-ahead.txt"); await press("Enter");
  expect("what a line typed ahead makes is saved, with no other command", await page.waitForFunction(() => window.__pad.known().includes("typed-ahead.txt"), null, { timeout: 8000 }).then(() => true, () => false));
  await idle();
  await type("sleep 1"); await press("Enter"); await settle(300);
  await type("cat"); await press("Enter"); await settle(1500);
  await type("for-cat"); await press("Enter"); await settle();
  expect("a program typed ahead is given what is typed to it", (await rows()).filter((l) => l === "for-cat").length === 2 && !(await rows()).some((l) => l.includes("__pad") || l.includes("^U")), (await rows()).filter(Boolean).slice(-3).join(" | "));
  await press("Control+c"); await idle(); await settle();

  // ---- more than can be drawn as it comes ----
  // At 50 MB undrawn xterm throws, and the reading of the shell ended there.
  await run("clear");
  await type(`yes ${"0123456789".repeat(9)} | head -c 70000000; echo; echo after-a-burst`); await press("Enter");
  expect("70 MB of output ends in a prompt", await shown("after-a-burst", 90_000), (await rows()).filter(Boolean).slice(-2).join(" | "));
  await idle(); await run("echo and-the-next");
  expect("…and the shell carries on", await shown("and-the-next"));

  // ---- errors ----
  // What a program writes to stderr is on the screen, in order with what it
  // writes to stdout. Until 27 September none of it was: the SDK's terminal
  // keeps the two as separate pipes, only stdout was read, and a traceback
  // arrived as a bare "exit 1" with nothing to say what had gone wrong.
  await run("clear");
  await run("ls /no/such/dir");
  expect("an error message reaches the screen", (await rows()).some((l) => l.includes("No such file or directory")), (await rows()).filter(Boolean).slice(-2).join(" | "));
  await run("echo one; echo two >&2; echo three");
  const lines = (await rows()).filter(Boolean);
  const one = lines.lastIndexOf("one");
  expect("…in order with the rest of the output", one !== -1 && lines[one + 1] === "two" && lines[one + 2] === "three", lines.slice(-4).join(" | "));
  await run("ls /silenced-dir 2>/dev/null");
  expect("…and `2>/dev/null` still silences one", !(await rows()).some((l) => l.includes("silenced-dir':")), (await rows()).filter(Boolean).slice(-2).join(" | "));
  await run("ls /redirected-dir > listing.txt");
  expect("…while `>file` leaves it on screen", (await rows()).some((l) => l.includes("redirected-dir") && l.includes("No such file")), (await rows()).filter(Boolean).slice(-2).join(" | "));
  await run(`python -c "1/0"`);
  expect("a python traceback reaches the screen", await shown("ZeroDivisionError: division by zero"), (await rows()).filter(Boolean).slice(-2).join(" | "));

  // ---- Run joins history ----
  // Waits for the command Run announces, not for its output: locally the
  // stub store has no relay behind it, and the starter file is not what is
  // being checked here.
  await page.click("#run");
  await page.waitForFunction(() => /\$ python3? ['"]?main\.py['"]?/.test(document.getElementById("terminal")?.textContent ?? ""), null, { timeout: 60_000 });
  await idle(); await page.click("#terminal"); await settle();
  await press("ArrowUp"); await settle();
  expect("↑ after Run recalls what Run ran", /^\$ python3? ['"]?main\.py['"]?$/.test(await promptLine()), await promptLine());
  await press("Control+c");

  // ---- Run says why a program failed ----
  // The case that was reported: `def encode(in):` ran as "exit 1" and nothing
  // else, which reads as the pad being unable to run code at all.
  await run("clear");
  await page.evaluate(() => window.monaco.editor.getEditors()[0].setValue("def encode(in):\n    pass\n"));
  await page.click("#run");
  await page.waitForFunction(() => /exit 1/.test(document.querySelector("#terminal .xterm-rows")?.innerText ?? ""), null, { timeout: 60_000 }).catch(() => {});
  await idle();
  expect("Run shows a syntax error's message", (await rows()).some((l) => l.includes("SyntaxError")), (await rows()).filter(Boolean).slice(-3).join(" | "));

  // ---- Run, as a command ends ----
  // With text left over, which would have been in front of what Run writes.
  await run("clear");
  await page.evaluate(() => window.monaco.editor.getEditors()[0].setValue("print('from-' + 'run')\n"));
  await page.click("#terminal");
  await type("sleep 1"); await press("Enter"); await settle(300); await type("ls");
  await page.waitForFunction(() => document.querySelector("#run span").textContent === "Run" && (document.querySelector("#run").click(), true), null, { polling: 5 });
  expect("Run pressed as a command ends runs, whatever was typed under it", await shown("from-run", 30_000), (await rows()).filter(Boolean).slice(-3).join(" | "));
  await idle(); await settle();
  expect("…which is still at the prompt after", (await promptLine()) === "$ ls", await promptLine());
  await press("Control+c");

  // ---- keys as a program prints ----
  // Both write to the terminal, and the page may not wait for its turn at the lock:
  // the shell was dead from then on, about once in twenty of these.
  await run("clear");
  await type("for i in $(seq 1 3000); do echo $i; done; echo all-printed"); await press("Enter");
  await page.evaluate(async () => {
    const area = document.querySelector("#terminal .xterm-helper-textarea");
    for (const till = Date.now() + 2500; Date.now() < till; await new Promise((r) => setTimeout(r, 1))) {
      for (let i = 0; i < 20; i++) {
        const data = new DataTransfer();
        data.setData("text/plain", " ");
        area.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      }
    }
  });
  await idle(); await press("Control+c"); await settle();
  await run("clear"); await run("echo still-here");
  expect("keys pressed as fast as a program prints leave the shell alive", await shown("still-here"), (await rows()).filter(Boolean).slice(-3).join(" | "));

  // ---- a tab with no room for another program ----
  // Chrome gives a tab some 124 shared memories, one a program, and counts those of
  // programs that are over until each worker has collected its garbage. The first
  // refused was the end of the shell: after some hundreds of commands, or a few pads.
  // Some that are over just now, for there to be any to collect: on 29 December CI's
  // had all been collected already, and there was truly no room for the pipe.
  await run("for i in 1 2 3 4 5 6 7 8; do cat /dev/null; done; clear");
  const taken = await page.evaluate(() => {
    const kept = (window.__kept = []);
    try { while (kept.length < 2000) kept.push(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })); } catch { /* full */ }
    return kept.length;
  });
  // Each of the three may ask for its memory for half a minute.
  await run("echo one two | cat | tr a-z A-Z").catch(() => {});
  expect(`a pipe runs in a tab whose room is all taken (${taken} held)`, await shown("ONE TWO"), (await rows()).filter(Boolean).slice(-3).join(" | "));
  await page.evaluate(() => {
    window.__grab = setInterval(() => { try { for (;;) window.__kept.push(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })); } catch { /* full */ } }, 3);
  });
  await settle(500);
  // The page asks bash whether a line with a quote in it is whole, which takes a
  // program. Past its patience, some thirty seconds of trying again, bash gives up
  // the whole line, and what tells the page that it is over with it.
  await type('echo "run anyway"'); await press("Enter");
  expect("…and with none to be had at all, what needs none still runs", await shown("run anyway", 90_000), (await rows()).filter(Boolean).slice(-3).join(" | "));
  await page.evaluate(() => { clearInterval(window.__grab); window.__kept.length = 0; });
  await idle();
  await run("clear"); await run("echo three | tr a-z A-Z");
  expect("…and goes on when there is room again", await shown("THREE", 20_000), (await rows()).filter(Boolean).slice(-3).join(" | "));
  if (resumed) {
    const [cut, late] = await resumed;
    expect("a download that stops half way is asked for again, and the terminal starts", cut.came && cut.asked > 1, cut.said);
    expect("and one that is only late is waited for", late.came, late.said);
  }
} catch (e) {
  fail("the run completed", String(e.message).split("\n")[0]);
} finally {
  await context.close();
  if (!process.env.PROFILE) await rm(profile, { recursive: true, force: true });
  server.close();
}

console.log(failures ? `\n  ${failures} failed` : "\n  the terminal behaves like one");
process.exit(failures ? 1 : 0);
