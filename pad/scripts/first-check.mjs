#!/usr/bin/env node
// A first Run that does not wait for the runtime (src/first/, docs/dev/first-result.md),
// in the pad and through its own relay: each case is a pad somebody has just opened, with
// the runtime's own files held back until the program has ended, or until it is wanted.
//
//   npx vite build && node scripts/first-check.mjs [part of a case's name]
//
// PAD_BROWSER=firefox or webkit for those, DEBUG=1 for what the pages say, PAD_DIST for
// another build, PAD_RELAY for a relay that is running. Its ports are whichever are free.

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";

const ROOT = process.env.PAD_DIST ?? fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = { ".html": "text/html", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".js": "text/javascript", ".mjs": "text/javascript" };
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));

// Its own relay; or, in a container that cannot run this one, `PAD_RELAY=host:port`.
const spare = createServer(), free = await listen(spare);
await new Promise((r) => spare.close(r));
const [HOST, PORT] = (process.env.PAD_RELAY ?? `127.0.0.1:${free}`).split(":"), RELAY = `http://${HOST}:${PORT}`;
const dir = await mkdtemp(join(tmpdir(), "ajar-first-"));
const relay = process.env.PAD_RELAY ? null : spawn(fileURLToPath(new URL(`../../target/debug/ajar-relay${process.platform === "win32" ? ".exe" : ""}`, import.meta.url)), ["--bind", `127.0.0.1:${PORT}`, "--pad-dir", dir], { stdio: "ignore" });
for (let i = 0; i < 80 && !(await fetch(`${RELAY}/healthz`).then(() => true, () => false)); i++) await new Promise((r) => setTimeout(r, 250));

/** The build, over the relay; with the runtime's files not sent before `release`. */
async function site() {
  let release;
  const held = new Promise((r) => (release = r)), asked = [];
  const pass = (req) => httpRequest({ host: HOST, port: PORT, path: req.url, method: req.method, headers: req.headers });
  const server = createServer(async (req, res) => {
    for (const [k, v] of [["Cross-Origin-Opener-Policy", "same-origin"], ["Cross-Origin-Embedder-Policy", "require-corp"], ["Cross-Origin-Resource-Policy", "cross-origin"]]) res.setHeader(k, v);
    const path = normalize(new URL(req.url, "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
    if (path.startsWith("/api/")) {
      const up = pass(req).on("response", (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); }).on("error", () => res.destroy());
      return void req.pipe(up);
    }
    if (path.startsWith("/vendor/first/")) asked.push(path.split("/").slice(4).join("/"));
    if (path.startsWith("/packages/") || path.startsWith("/vendor/wasmer/")) await held;
    const file = join(ROOT, path === "/" ? "index.html" : path);
    try {
      const body = await readFile(file);
      res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
      res.end(body);
    } catch {
      res.setHeader("Content-Type", "text/html");
      res.end(await readFile(join(ROOT, "index.html")));
    }
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    pass(req).on("upgrade", (r, up, first) => {
      up.on("error", () => up.destroy());
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
      if (first?.length) socket.write(first);
      up.pipe(socket).pipe(up);
    }).on("error", () => socket.destroy()).end(head);
  });
  return { origin: `http://127.0.0.1:${await listen(server)}`, release, asked, close: () => { server.close(); server.closeAllConnections(); } };
}

const browser = await playwright[process.env.PAD_BROWSER ?? "chromium"].launch();
let failures = 0;
const results = [];
let number = 0;

/** A pad of these files, opened; what a case does with it is `run`. */
async function open(files) {
  const at = await site(), name = `first-${Math.random().toString(36).slice(2, 10)}-${++number}`;
  const writes = Object.entries(files).map(([path, content]) => ({ path, content }));
  const put = await fetch(`${RELAY}/api/pad/${name}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ writes }) });
  if (!put.ok) throw new Error(`the pad was not made: ${put.status} ${await put.text()}`);
  const context = await browser.newContext({ viewport: { width: 1200, height: 760 } }), page = await context.newPage();
  if (process.env.DEBUG) page.on("console", (m) => console.log(`  ${name}: ${m.text()}`)).on("pageerror", (e) => console.log(`  ${name} threw: ${e.stack}`));
  await page.goto(`${at.origin}/${name}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction((n) => window.__pad?.known().length >= n && window.monaco, Object.keys(files).length, { timeout: 60_000 });
  const show = async (path) => {
    if ((await page.evaluate(() => window.__pad.active())) !== path) await page.click(`#files .row.file[data-path="${path}"]`);
    await page.waitForFunction((path) => window.__pad.active() === path && (!path.endsWith(".py") || !document.getElementById("run").disabled), path, { timeout: 30_000 });
  };
  await show("main.py");
  const pad = {
    page, name, show, ...at,
    screen: async () => (await page.evaluate(() => document.querySelector("#terminal .xterm-rows")?.innerText ?? "")).replaceAll("\u00a0", " ").split("\n").map((l) => l.trimEnd()).filter(Boolean).join("\n"),
    /** Waits for the terminal to show what `test` is of. */
    async see(test, ms = 20_000) {
      const until = Date.now() + ms;
      for (;;) {
        const now = await pad.screen();
        if (test.test(now)) return now;
        if (Date.now() > until) throw new Error(`no ${test} in:\n${now}`);
        await new Promise((r) => setTimeout(r, 30));
      }
    },
    type: async (text) => { await page.locator("#terminal .xterm-helper-textarea").focus(); await page.keyboard.type(text); },
    press: async (key) => { await page.locator("#terminal .xterm-helper-textarea").focus(); await page.keyboard.press(key); },
    first: () => page.evaluate(() => window.__pad.first()),
    ran: (n = 1, ms = 90_000) => page.waitForFunction((n) => window.__pad.ran() >= n, n, { timeout: ms }),
    stored: async () => (await fetch(`${RELAY}/api/pad/${name}`).then((r) => r.json())).files,
    async storedAs(path, want, ms = +(process.env.WAIT ?? 60_000)) {
      const until = Date.now() + ms;
      for (;;) {
        const found = (await pad.stored())[path], text = found?.content ?? found;
        if (text === want) return;
        if (Date.now() > until) throw new Error(`${path} is stored as ${JSON.stringify(text)}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    },
    close: async () => { await context.close(); at.close(); },
  };
  return pad;
}
const is = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`); };
const run = (pad) => pad.page.click("#run");
/** How often it is there. */
const times = (text, what) => text.split(what).length - 1;

const CASES = {
  "a program runs with none of the runtime here": async () => {
    const pad = await open({ "main.py": 'import json, helper\nprint("sum", helper.add(2, 3), json.dumps({"a": 1}))\n', "helper.py": "def add(a, b): return a + b\n" });
    await run(pad);
    const screen = await pad.see(/sum 5 \{"a": 1\}\n\$/);
    if (!/^\$ python 'main\.py'$/m.test(screen)) throw new Error(`the command is not shown:\n${screen}`);
    const { how, first } = await pad.first();
    is(how, "ended", "how it ran");
    is(await pad.page.textContent("#status"), "done", "the status");
    if (pad.asked.some((f) => f.startsWith("rest"))) throw new Error("it fetched the rest of Python");
    // Again, without waiting for the runtime either; and after that is up, by it.
    await run(pad);
    await pad.ran(2, 20_000);
    is((await pad.page.evaluate(() => window.__pad.runtime().ready)), false, "the runtime is up");
    pad.release();
    await pad.type("echo typed; ls\n");
    await pad.see(/^typed\nhelper\.py\s+main\.py/m, 90_000);
    return [pad, `first line ${first} ms`];
  },
  "what it writes is in the pad, and in the sandbox": async () => {
    const pad = await open({ "main.py": 'import os\nopen("out/made.txt", "w").write("made\\n") if os.path.isdir("out") else os.mkdir("out") or open("out/made.txt", "w").write("made\\n")\nopen("notes.txt", "a").write("two\\n")\nos.remove("old.txt")\nopen("/tmp/t", "w").write("kept\\n")\nprint("wrote")\n', "notes.txt": "one\n", "old.txt": "x" });
    await run(pad);
    await pad.see(/wrote\n\$/);
    pad.release();
    await pad.storedAs("out/made.txt", "made\n");
    await pad.storedAs("notes.txt", "one\ntwo\n");
    await pad.storedAs("old.txt", undefined);
    await pad.type("cat out/made.txt notes.txt /tmp/t; ls\n");
    await pad.see(/^made\none\ntwo\nkept\nmain\.py\s+notes\.txt\s+out$/m, 60_000);
    return [pad];
  },
  "typing in a file as it is changed keeps both": async () => {
    const pad = await open({ "main.py": 'text = open("notes.txt").read()\nopen("notes.txt", "w").write(text + "from the program\\n")\nprint("wrote")\n', "notes.txt": "one\n" });
    await run(pad);
    await pad.see(/wrote\n\$/);
    await pad.show("notes.txt");
    await pad.page.locator(".monaco-editor textarea, .monaco-editor .native-edit-context").first().focus();
    await pad.page.keyboard.press("ControlOrMeta+Home");
    await pad.page.keyboard.type("typed ");
    pad.release();
    await pad.storedAs("notes.txt", "typed one\nfrom the program\n");
    return [pad];
  },
  "input is typed to it, and corrected": async () => {
    const pad = await open({ "main.py": 'name = input("name? ")\nprint("hello", name)\nimport sys\nprint(len(sys.stdin.read()))\n' });
    await run(pad);
    await pad.see(/name\? $|name\?$/);
    await pad.type("Adx");
    await pad.press("Backspace");
    await pad.type("a\nab\n");
    await pad.see(/name\? Ada\nhello Ada\nab/);
    await pad.press("Control+d");
    await pad.see(/^3\n\$/m);
    return [pad];
  },
  "ctrl-c ends a loop, and Stop one that will not": async () => {
    const pad = await open({ "main.py": 'print("going", flush=True)\nwhile True: pass\n' });
    await run(pad);
    await pad.see(/going/);
    await pad.press("Control+c");
    const screen = await pad.see(/KeyboardInterrupt\n\$/);
    if (/exit \d/.test(screen)) throw new Error(`it says how it ended:\n${screen}`);
    is(await pad.page.textContent("#status"), "stopped", "the status");
    await pad.page.evaluate(() => window.monaco.editor.getEditors()[0].setValue('print("deaf", flush=True)\nwhile True:\n  try:\n    while True: pass\n  except KeyboardInterrupt: print("no", flush=True)\n'));
    await run(pad);
    await pad.see(/deaf/);
    await new Promise((r) => setTimeout(r, 600));
    await run(pad);
    await pad.ran(2, 10_000);
    await pad.see(/no\n\$/);
    return [pad];
  },
  "a traceback names the file, and the exit code is told": async () => {
    const pad = await open({ "main.py": 'print("before")\nraise SystemExit(3) if len(__file__) < 3 else ValueError("wrong")\n' });
    await run(pad);
    await pad.see(/before\nTraceback[^]*File "\/workspace\/main\.py", line 2[^]*ValueError: wrong\nexit 1\n\$/);
    is(await pad.page.textContent("#status"), "exited 1", "the status");
    return [pad];
  },
  "one that turns out to want the runtime is shown once": async () => {
    const pad = await open({ "main.py": 'print("begun", flush=True)\nthreading = __import__("threading")\nt = threading.Thread(target=print, args=("in a thread",))\nt.start(); t.join()\n' });
    await run(pad);
    await pad.see(/begun/);
    await pad.page.waitForFunction(() => window.__pad.first()?.how === "engine", null, { timeout: 20_000 });
    pad.release();
    await pad.ran(1);
    const screen = await pad.see(/in a thread\n\$/);
    is([times(screen, "begun"), times(screen, "python 'main.py'")], [1, 1], `how often it is all there:\n${screen}`);
    return [pad];
  },
  "and one that then says something else is shown whole": async () => {
    const pad = await open({ "main.py": 'import time\nprint("at", time.time_ns(), flush=True)\nthreading = __import__("threading")\nt = threading.Thread(target=print, args=("in a thread",))\nt.start(); t.join()\n' });
    await run(pad);
    await pad.see(/at \d+/);
    pad.release();
    await pad.ran(1);
    await pad.see(/at \d+\n\(this needs all of Python, and was begun again with it\)\nat \d+\nin a thread\n\$/);
    return [pad];
  },
  "one that imports what is not here is the runtime's": async () => {
    const pad = await open({ "main.py": "import helper\nprint('ran')\n", "helper.py": "import subprocess\nprint(subprocess.run(['echo', 'from a program'], capture_output=True, text=True).stdout)\n" });
    await run(pad);
    await new Promise((r) => setTimeout(r, 1000));
    is(await pad.first(), null, "it was begun here");
    pad.release();
    await pad.ran(1);
    await pad.see(/from a program\n+ran\n\$/);
    return [pad];
  },
  "it is told of its surroundings what the runtime tells it": async () => {
    const text = `import os, sys, locale, time, resource, json
def of(f):
    try: return repr(f())
    except BaseException as e: return type(e).__name__ + " " + str(e)
for name, f in {
    "tty": lambda: [os.isatty(n) for n in range(3)], "streams": lambda: [(s.isatty(), s.line_buffering, s.write_through, s.encoding, s.errors, s.name, s.mode, type(s.buffer).__name__) for s in (sys.stdin, sys.stdout, sys.stderr)],
    "size": lambda: os.get_terminal_size(), "argv": lambda: (sys.argv, sys.orig_argv, __file__, __name__, sys.executable), "path": lambda: sys.path, "cwd": lambda: (os.getcwd(), sorted(os.listdir("."))),
    "flags": lambda: (sys.flags, sys.version, sys.platform, os.name, sys.maxsize), "names": lambda: sorted(n for n in sys.modules if n not in OURS), "who": lambda: (os.getuid(), os.getgid(), os.umask(0o22), os.path.expanduser("~")),
    "locale": lambda: (locale.getlocale(), sys.getfilesystemencoding(), time.tzname, time.timezone), "limit": lambda: (sys.getrecursionlimit(), os.cpu_count()), "stat": lambda: [oct(os.stat(p).st_mode) for p in ("main.py", ".", "/tmp")],
    "sent": lambda: [oct(os.fstat(n).st_mode) for n in range(3)], "no": lambda: open("nowhere"), "folder": lambda: open("."), "env": lambda: {k: v for k, v in sorted(os.environ.items()) if k not in THEIRS},
}.items(): print(name, of(f))
`;
    // The shell's own, and what a program is given by bash for a line of its own.
    const theirs = 'THEIRS = {"_", "SHLVL", "OLDPWD", "COLUMNS", "LINES", "BASH_ENV", "PS1"}\nOURS = set()\n';
    const pad = await open({ "main.py": theirs + text });
    await run(pad);
    await pad.ran(1);
    is((await pad.first()).how, "ended", "how it ran");
    const here = await pad.page.evaluate(() => window.__pad.lastOutput());
    pad.release();
    await pad.type("true\n");
    await pad.ran(2);
    await run(pad);
    await pad.ran(3);
    const there = await pad.page.evaluate(() => window.__pad.lastOutput());
    const lines = (t) => t.replaceAll("\r", "").split("\n"), other = lines(there);
    const differ = lines(here).flatMap((l, i) => (l === other[i] ? [] : [`here    ${l}`, `runtime ${other[i]}`]));
    if (differ.length) throw new Error(differ.map((l) => l.slice(0, 1200)).join("\n"));
    return [pad];
  },
  // Nothing of it is saved yet, and nobody to type with: some networks have no WebSocket.
  "Run pressed as the pad opens runs what is in it": async () => {
    const at = await site(), context = await browser.newContext(), page = await context.newPage();
    if (process.env.DEBUG) page.on("console", (m) => console.log(`  ${m.text()}`));
    await page.route(/\/api\/pad\/[^/]+$/, async (route) => {
      if (route.request().method() === "GET") await new Promise((r) => setTimeout(r, 1500));
      await route.continue().catch(() => {});
    });
    await page.routeWebSocket(/./, (ws) => ws.close());
    await page.goto(at.origin, { waitUntil: "domcontentloaded" });
    await page.click("#run");
    const text = () => page.evaluate(() => document.querySelector("#terminal .xterm-rows")?.innerText ?? "");
    await page.waitForFunction(() => window.__pad?.first(), null, { timeout: 60_000 });
    await new Promise((r) => setTimeout(r, 1500));
    const seen = await text(), how = await page.evaluate(() => [window.__pad.first(), window.__pad.lastOutput()]);
    if (!/wrote 10 rows/.test(seen)) throw new Error(`${JSON.stringify(how)} and on the screen:\n${seen.trim()}`);
    return [{ close: async () => { at.release(); await context.close(); at.close(); } }];
  },
  "its last run is kept for who comes next": async () => {
    const pad = await open({ "main.py": "print('kept for later')\n" });
    await run(pad);
    await pad.see(/kept for later\n\$/);
    // With the runtime still on its way: the page may be closed before it has come.
    const until = Date.now() + 10_000;
    for (;;) {
      const kept = await fetch(`${RELAY}/api/pad/${pad.name}/run`).then((r) => r.text());
      if (/python 'main\.py'/.test(kept) && /kept for later\\n/.test(kept)) break;
      if (Date.now() > until) throw new Error("the relay has no last run");
      await new Promise((r) => setTimeout(r, 300));
    }
    is((await pad.page.evaluate(() => window.__pad.runtime().ready)), false, "the runtime is up");
    pad.release();
    return [pad];
  },
};

// Three at once: each is mostly waiting, and starts a runtime of its own.
const todo = Object.entries(CASES).filter(([name]) => name.includes(process.argv[2] ?? ""));
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let next; (next = todo.shift()); ) {
    const [name, test] = next, t = Date.now();
    try {
      const [pad, note] = await test();
      await pad.close();
      results.push(`ok   ${name}`);
      console.log(`  ok   ${name}${note ? ` (${note})` : ""}, ${((Date.now() - t) / 1000).toFixed(1)} s`);
    } catch (e) {
      failures++;
      console.log(`  FAIL ${name}\n         ${String(e.message).split("\n").slice(0, 40).join("\n         ")}`);
    }
  }
}));
await browser.close();
relay?.kill();
await rm(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : `\nall ${results.length} passed`);
process.exit(failures ? 1 : 0);
