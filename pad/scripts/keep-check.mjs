#!/usr/bin/env node
// What is typed or made in a pad is kept, and nothing else goes with it: the
// page's part of that, through the ways it can go wrong around it — somebody
// else's change arriving, a relay that is away or refuses, a tab closed on a
// save, a file that turns into a folder.
//
// Written on 23 December, after a review of the page's data path. Each part
// is one of its findings, and failed on the page as it was then.
//
//   npm run build:pad && cargo build -p ajar-relay && node pad/scripts/keep-check.mjs
//   node pad/scripts/keep-check.mjs undo,history     # some parts alone: `parts`, at the end, has them all
//
// PAD_DIST=<a build's dist>/ checks another build with the same suite.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = process.env.PAD_DIST ?? fileURLToPath(new URL("../dist/", import.meta.url));
const REPO = fileURLToPath(new URL("../../", import.meta.url));
const PORT = 5219;
const RELAY_PORT = 8885;
const ORIGIN = `http://127.0.0.1:${PORT}`;

const dir = await mkdtemp(join(tmpdir(), "pad-keep-check-"));
// Small pads, so that one file can be too big for one without being big.
const relay = spawn(join(REPO, "target/debug/ajar-relay"), ["--bind", `127.0.0.1:${RELAY_PORT}`, "--pad-dir", join(dir, "pads"), "--accounts-db", join(dir, "a.db")], { stdio: "ignore", env: { ...process.env, AJAR_PUBLIC_ORIGIN: ORIGIN, AJAR_FREE_PAD_MAX_BYTES: String(200_000) } });
process.on("exit", () => relay.kill());
for (let i = 0; i < 60; i++) {
  if (await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`).then(() => true).catch(() => false)) break;
  await new Promise((r) => setTimeout(r, 250));
}
/**
 * What a part puts between the page and the relay: asked of each request to
 * the API, it may take its time, or give back a status to answer with in
 * place of the relay's answer, or "drop", for no answer at all.
 */
let between = null;
/** Every write that reached here. */
const writes = [];
const TYPES = { ".html": "text/html", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".webc": "application/webc", ".js": "text/javascript", ".mjs": "text/javascript" };
const server = createServer(async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const urlPath = new URL(req.url, "http://x").pathname;
  if (urlPath.startsWith("/api/") || urlPath.startsWith("/auth/")) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const mine = req.headers["x-check"] === undefined;
    if (mine && req.method === "PUT") writes.push(Buffer.concat(chunks).toString("utf8"));
    const say = mine && between ? await between(req) : null;
    if (say === "drop") return req.socket.destroy();
    if (typeof say === "number") return res.writeHead(say, { "content-type": "text/plain" }).end("made to fail");
    // A connection each: one kept from the last request may be closing as this one is sent on it.
    const up = httpRequest({ agent: false, host: "127.0.0.1", port: RELAY_PORT, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on("error", (e) => (res.headersSent ? res.destroy() : res.writeHead(502, { "x-why": `, ${e.code ?? e.message}` }).end()));
    return up.end(Buffer.concat(chunks));
  }
  const rel = urlPath.split("/").filter((p) => p && p !== "." && p !== "..").join("/");
  const file = join(ROOT, rel || "index.html");
  try { const body = await readFile(file); res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream"); if (rel.endsWith("sw.js")) res.setHeader("Service-Worker-Allowed", "/"); res.end(body); }
  catch { res.setHeader("Content-Type", "text/html"); res.end(await readFile(join(ROOT, "index.html"))); }
});
server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => socket.destroy());
  const up = httpRequest({ host: "127.0.0.1", port: RELAY_PORT, path: req.url, method: req.method, headers: req.headers });
  up.on("upgrade", (res, upSocket, upHead) => {
    upSocket.on("error", () => upSocket.destroy());
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(res.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
    if (upHead?.length) socket.write(upHead);
    upSocket.pipe(socket).pipe(upSocket);
  });
  up.on("error", () => socket.destroy());
  if (head?.length) up.write(head);
  up.end();
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

const browser = await chromium.launch({ channel: process.env.PAD_BROWSER_CHANNEL || undefined });
const results = [];
const expect = (what, ok, saw = "") => {
  results.push(`${ok ? "ok  " : "FAIL"} ${what}${ok || !saw ? "" : ` — ${saw}`}`);
  if (process.env.KEEP_PROGRESS) console.log(`  ${results.at(-1)}`);
};
const pageErrors = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Until `ask` says yes, or a while has passed: whether it did. */
const until = async (ask, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(150)) if (await ask()) return true;
  return false;
};

let made = 0;
/** A pad with these files in it, and its name. */
async function pad(files) {
  const name = `keep-${Date.now().toString(36)}-${++made}`;
  if (files) await put(name, Object.entries(files).map(([path, content]) => ({ path, content })));
  return name;
}
/** Somebody else's write, or a program's: past what a part has put between. */
const put = (name, changes) => fetch(`${ORIGIN}/api/pad/${name}`, { method: "PUT", headers: { "content-type": "application/json", "x-check": "1", "x-pad-notify": "1" }, body: JSON.stringify({ writes: changes }) }).then((r) => { if (!r.ok) throw new Error(`the relay answered ${r.status} to the check's own write`); });
const stored = async (name) => {
  const r = await fetch(`${ORIGIN}/api/pad/${name}`, { headers: { "x-check": "1" } });
  const body = await r.text();
  if (!r.ok || !body) throw new Error(`the pad could not be read: ${r.status}, ${JSON.stringify(body.slice(0, 80))}${r.headers.get("x-why") ?? ""}`);
  return Object.fromEntries(Object.entries(JSON.parse(body).files).map(([path, f]) => [path, f.content]));
};

async function open(name, context) {
  const page = await (context ?? (await browser.newContext())).newPage();
  page.on("pageerror", (e) => { if (!/Canceled/.test(e.message)) pageErrors.push(e.message.slice(0, 200)); });
  await page.goto(`${ORIGIN}/${name}`);
  await page.waitForFunction(() => window.__pad && window.monaco?.editor.getEditors()[0]?.getModel(), null, { timeout: 60_000 });
  await wait(800);
  return page;
}
const status = (page) => page.evaluate(() => document.querySelector("#status")?.textContent ?? "");
const text = (page, path) => page.evaluate((p) => window.__pad.text(p), path);
const tree = (page) => page.evaluate(() => [...document.querySelectorAll("#files .row.file")].map((r) => r.dataset.path).sort());
/** The cursor to the end of the file on screen, as a click there would put it. */
const toEnd = (page) => page.evaluate(() => {
  const editor = window.monaco.editor.getEditors()[0];
  const model = editor.getModel();
  editor.focus();
  editor.setPosition(model.getPositionAt(model.getValueLength()));
});
const undoKey = process.platform === "darwin" ? "Meta+Z" : "Control+Z";
let ran = 0;
/** A line in the terminal, to its end and the save after it. */
async function run(page, line) {
  const mark = `END-${++ran}`;
  await page.locator("#terminal .xterm-helper-textarea").first().focus();
  // The mark is worked out by the shell, so the line as typed is not it.
  await page.keyboard.insertText(`${line}; echo END-$((${ran - 1}+1))`);
  await page.keyboard.press("Enter");
  await page.waitForFunction((m) => window.__pad.shellBusy() === false && [...document.querySelectorAll("#terminal .xterm-rows")].some((r) => r.innerText.split("\n").some((l) => l.trim() === m)), mark, { timeout: 240_000 });
  await wait(1200);
}
async function newFile(page, path) {
  await page.locator('#files button[aria-label="New file"]').click();
  await page.locator("#files input.name-input").fill(path);
  await page.locator("#files input.name-input").press("Enter");
}
/** The button, whatever is over it: a row shows its own only under the pointer. */
const press = (page, label) => page.locator(`#files button[aria-label="${label}"]`).first().dispatchEvent("click");
const answer = (page, label) => page.locator("dialog[open]").last().getByRole("button", { name: label, exact: true }).click({ timeout: 5000 });
const leaving = (page) => page.evaluate(() => { const e = new Event("beforeunload", { cancelable: true }); dispatchEvent(e); return e.defaultPrevented; });
const close = async (...pages) => { for (const page of pages) await page.context().close(); };
const keepVersion = (name) => fetch(`${ORIGIN}/api/pad/${name}/history`, { method: "POST", headers: { "x-check": "1" } });

const parts = {
  // ---- undo, with somebody else in the file, and after a command
  async undo() {
    const name = await pad({ "main.py": "alpha = 1\nbeta = 2\ngamma = 3\n" });
    const a = await open(name);
    const b = await open(name);
    await toEnd(a);
    await a.keyboard.type("hello");
    await until(async () => (await text(b, "main.py"))?.endsWith("hello"));
    await b.evaluate(() => { const e = window.monaco.editor.getEditors()[0]; e.focus(); e.setPosition({ lineNumber: 1, column: 1 }); });
    await b.keyboard.type("import os  # B");
    await b.keyboard.press("Enter");
    const met = await until(async () => (await text(a, "main.py")) === "import os  # B\nalpha = 1\nbeta = 2\ngamma = 3\nhello");
    await a.keyboard.press(undoKey);
    const want = "import os  # B\nalpha = 1\nbeta = 2\ngamma = 3\n";
    const both = await until(async () => (await text(a, "main.py")) === want && (await text(b, "main.py")) === want, 5000);
    expect("an undo takes out what its own person typed, wherever somebody else's lines have moved it, and nothing of theirs", met && both, JSON.stringify([await text(a, "main.py"), await text(b, "main.py")]));
    await toEnd(a);
    await a.keyboard.type("mine");
    await wait(1200);
    await run(a, "sed -i '1i import sys' main.py");
    const changed = await until(async () => (await text(a, "main.py")) === `import sys\n${want}mine`);
    await toEnd(a);
    await a.keyboard.press(undoKey);
    const after = await until(async () => (await text(a, "main.py")) === `import sys\n${want}` && (await stored(name))["main.py"] === `import sys\n${want}`, 6000);
    expect("and after a command has changed the file, the typing before it goes and the command's change stays", changed && after, JSON.stringify([changed, await text(a, "main.py"), (await stored(name))["main.py"]]));
    await close(a, b);
  },

  // ---- a file that is a folder now, and the other way
  async folder() {
    const name = await pad({ "main.py": "one\n", data: "a file\n" });
    const a = await open(name);
    const b = await open(name);
    await run(a, "true");
    await run(b, "rm data; mkdir data; echo hi > data/x.txt");
    const followed = await until(async () => (await tree(a)).join() === "data/x.txt,main.py");
    await put(name, [{ path: "later.txt", content: "later\n" }]);
    const later = await until(async () => (await tree(a)).includes("later.txt"));
    await run(a, "cat data/x.txt later.txt > both.txt");
    expect("a file somebody makes a folder of is one everywhere, and what they do next still arrives, in the sandbox too", followed && later && (await stored(name))["both.txt"] === "hi\nlater\n", JSON.stringify([await tree(a), await stored(name), await status(a)]));
    // Held open here by what no pad keeps.
    await run(a, "mkdir -p data/__pycache__; echo x > data/__pycache__/x.pyc");
    await run(b, "rm -r data; echo flat > data");
    const back = await until(async () => (await tree(a)).includes("data"));
    await wait(500);
    await run(a, "cp data copy.txt");
    const files = await stored(name);
    expect("and a folder made a file, though something no pad keeps was in it here", back && files["copy.txt"] === "flat\n" && files.data === "flat\n", JSON.stringify([await tree(a), files]));
    await close(a, b);
  },

  // ---- Run, while a command in another terminal keeps a file
  async log() {
    const name = await pad({ "main.py": "print(len(open('log.txt').readlines()))\n", "log.txt": "start\n" });
    const a = await open(name);
    await run(a, "true");
    await a.locator('#files .row.file[data-path="main.py"]').click();
    await a.click("#split");
    await wait(1500);
    await a.locator(".xterm-helper-textarea").last().focus();
    await a.keyboard.insertText("for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14; do echo line$i >> log.txt; sleep 1; done");
    await a.keyboard.press("Enter");
    await wait(5500);
    await a.locator(".xterm-screen").first().click();
    await a.click("#run");
    const whole = `start\n${Array.from({ length: 14 }, (_, i) => `line${i + 1}\n`).join("")}`;
    const kept = await until(async () => (await stored(name))["log.txt"] === whole, 20_000);
    expect("Run leaves a file another terminal's command is writing as that command has it", kept, JSON.stringify((await stored(name))["log.txt"]));
    await close(a);
  },

  // ---- a command's files, made while the relay is away
  async owed() {
    const name = await pad({ "main.py": "one\n" });
    const a = await open(name);
    await run(a, "true");
    let failed = 0;
    between = (req) => (req.method === "PUT" ? (failed++, 502) : null);
    await run(a, "echo result > made.txt; mkdir sub; echo two > sub/two.txt");
    const said = await status(a);
    const asks = await leaving(a);
    between = null;
    const kept = await until(async () => { const f = await stored(name); return f["made.txt"] === "result\n" && f["sub/two.txt"] === "two\n"; }, 20_000);
    const shown = await until(async () => (await tree(a)).includes("made.txt"));
    expect("what a command made while the relay was away is saved once it is back, with nothing more done", failed > 0 && kept && shown, JSON.stringify([failed, await stored(name), await tree(a)]));
    expect("meanwhile the page says it is trying again, and asks before it is left", /trying again/.test(said) && asks && !(await leaving(a)), JSON.stringify([said, asks]));
    // A move is not tried again, and does not say so.
    between = (req) => (req.method === "PUT" ? 502 : null);
    await a.locator('#files .row.file[data-path="made.txt"]').focus();
    await a.keyboard.press("F2");
    await a.locator("#files input.name-input").fill("moved.txt");
    await a.locator("#files input.name-input").press("Enter");
    await until(async () => /can't reach/.test(await status(a)), 5000);
    expect("and what is not tried again does not say that it is", /can't reach/.test(await status(a)) && !/trying again/.test(await status(a)), JSON.stringify(await status(a)));
    between = null;
    await close(a);
  },

  // ---- typed while a save was on its way, and the tab closed
  async leaving() {
    const name = await pad({ "main.py": "one\n" });
    const context = await browser.newContext();
    const a = await open(name, context);
    between = async (req) => { if (req.method === "PUT") await wait(1500); return null; };
    await toEnd(a);
    await a.keyboard.type("two ");
    await until(() => writes.some((w) => w.includes("two ")), 5000);
    await a.keyboard.type("three");
    await wait(100);
    await a.close({ runBeforeUnload: true });
    await wait(3000);
    between = null;
    const before = (await stored(name))["main.py"];
    await put(name, [{ path: "main.py", content: `# a teammate's\n${before}` }]);
    const again = await open(name, context);
    const kept = await until(async () => (await stored(name))["main.py"] === "# a teammate's\none\ntwo three");
    expect("what was typed while a save was on its way is there at the next visit, onto what the pad has by then", kept, JSON.stringify([before, (await stored(name))["main.py"]]));
    await wait(1000);
    const entries = await again.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("pad.unsaved")));
    expect("and nothing of it is left behind to come back a second time", entries.length === 0, JSON.stringify(entries));
    await context.close();
  },

  // ---- a file made while the relay was away, of a name somebody else took
  async clash() {
    const name = await pad({ "main.py": "one\n" });
    const context = await browser.newContext();
    const a = await open(name, context);
    between = (req) => (req.method === "PUT" ? "drop" : null);
    await newFile(a, "notes.md");
    await wait(400);
    await a.keyboard.type("mine");
    await newFile(a, "logo.svgz");
    await wait(400);
    await a.keyboard.type("not a picture");
    await wait(2000);
    await a.goto("about:blank");
    between = null;
    await put(name, [{ path: "notes.md", content: "# The team's\nline\n" }, { path: "logo.svgz", content: "AAEC", encoding: "base64" }]);
    const again = await open(name, context);
    await until(async () => /mine/.test((await stored(name))["notes.md"]));
    const files = await stored(name);
    expect("a file made while the relay was away joins the one somebody else has made of that name", files["notes.md"].includes("# The team's\nline\n") && files["notes.md"].includes("mine"), JSON.stringify(files["notes.md"]));
    expect("and beside one that is not text it is kept here, under a name of its own", files["logo.svgz"] === "AAEC" && Object.keys(files).length === 3 && (await text(again, "logo (kept).svgz")) === "not a picture", JSON.stringify([files, await tree(again)]));
    await context.close();
  },

  // ---- a file kept here after somebody removed it, and then not wanted
  async kept() {
    const name = await pad({ "main.py": "one\n", "notes.txt": "one\n" });
    const context = await browser.newContext();
    const a = await open(name, context);
    await a.locator('#files .row.file[data-path="notes.txt"]').click();
    await a.waitForFunction(() => window.__pad.active() === "notes.txt");
    await wait(500);
    between = (req) => (req.method === "PUT" ? "drop" : null);
    await toEnd(a);
    await a.keyboard.type("mine");
    await wait(1200);
    await put(name, [{ path: "notes.txt", content: null }]);
    const here = await until(async () => (await a.evaluate(() => window.__pad.local())).includes("notes.txt"));
    between = null;
    await press(a, "Delete notes.txt");
    await a.locator("dialog[open]").waitFor({ timeout: 5000 });
    const asked = await a.locator("dialog[open]").innerText();
    await answer(a, "Delete");
    await wait(500);
    const gone = !(await tree(a)).includes("notes.txt") && !(await leaving(a));
    await a.reload();
    await a.waitForFunction(() => window.__pad && window.monaco, null, { timeout: 60_000 });
    await wait(2500);
    expect("a file kept here after somebody removed it can be deleted, and is not back at the next visit", here && /only copy/.test(asked) && gone && !(await tree(a)).includes("notes.txt"), JSON.stringify([here, asked, gone, await tree(a)]));
    await context.close();
  },

  // ---- one file the pad refuses, among others
  async refused() {
    const name = await pad({ "main.py": "one\n", "big.txt": "x\n" });
    const a = await open(name);
    await a.locator('#files .row.file[data-path="big.txt"]').click();
    await a.waitForFunction(() => window.__pad.active() === "big.txt");
    await wait(500);
    await a.evaluate(() => window.monaco.editor.getEditors()[0].setValue("0123456789\n".repeat(30_000)));
    // Named at once, not only when the next save has been refused with it
    const said = await until(async () => /not being saved/.test(await status(a)), 8000) && /big\.txt/.test(await status(a));
    await a.locator('#files .row.file[data-path="main.py"]').click();
    await a.waitForFunction(() => window.__pad.active() === "main.py");
    await wait(300);
    await toEnd(a);
    await a.keyboard.type("two");
    const saved = await until(async () => (await stored(name))["main.py"] === "one\ntwo", 8000);
    expect("a file the pad has no room for does not keep the others from being saved, and is named", said && saved && /big\.txt/.test(await status(a)), JSON.stringify([said, saved, await status(a)]));
    await press(a, "Delete big.txt");
    await answer(a, "Delete").catch(() => {});
    await until(async () => !("big.txt" in (await stored(name))));
    await a.reload();
    await a.waitForFunction(() => window.__pad && window.monaco, null, { timeout: 60_000 });
    await wait(2500);
    expect("deleted, it stays deleted: what was kept of it here goes too", !(await tree(a)).includes("big.txt") && !("big.txt" in (await stored(name))), JSON.stringify(await tree(a)));
    // And with the page left before it has heard that the file is gone.
    const other = await pad({ "main.py": "one\n", "big.txt": "x\n" });
    const b = await open(other);
    await b.locator('#files .row.file[data-path="big.txt"]').click();
    await b.waitForFunction(() => window.__pad.active() === "big.txt");
    await wait(500);
    await b.evaluate(() => window.monaco.editor.getEditors()[0].setValue("0123456789\n".repeat(30_000)));
    const full = await until(async () => /not being saved/.test(await status(b)), 8000);
    between = async (req) => { if (req.method === "PUT") await wait(1500); return null; };
    await press(b, "Delete big.txt");
    await answer(b, "Delete");
    await wait(300);
    await b.goto("about:blank");
    const went = await until(async () => !("big.txt" in (await stored(other))));
    between = null;
    await b.goto(`${ORIGIN}/${other}`);
    await b.waitForFunction(() => window.__pad && window.monaco, null, { timeout: 60_000 });
    await wait(2500);
    expect("…and with the page left before the pad had answered", full && went && !(await tree(b)).includes("big.txt"), JSON.stringify([full, went, await tree(b)]));
    // One that could not be deleted keeps what was typed in it.
    await put(other, [{ path: "big.txt", content: "x\n" }]);
    await until(async () => (await tree(b)).includes("big.txt"));
    await b.locator('#files .row.file[data-path="big.txt"]').click();
    await b.waitForFunction(() => window.__pad.active() === "big.txt");
    await wait(500);
    await b.evaluate(() => window.monaco.editor.getEditors()[0].setValue("0123456789\n".repeat(30_000)));
    await until(async () => /not being saved/.test(await status(b)), 8000);
    between = (req) => (req.method === "PUT" ? 503 : null);
    await press(b, "Delete big.txt");
    await answer(b, "Delete");
    await wait(3000);
    const kept = await b.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("pad.unsaved")).map((k) => JSON.parse(localStorage.getItem(k))["big.txt"]?.text.length));
    between = null;
    expect("one whose deletion the pad refused keeps what was typed in it", kept.some((n) => n === 330_000) && (await tree(b)).includes("big.txt"), JSON.stringify([kept, await tree(b), await status(b)]));
    await close(b);
    // A name the pad would not keep, refused where it is typed.
    await newFile(a, ".git/config");
    const why = await a.evaluate(() => document.querySelector("#name-problem")?.textContent ?? "");
    expect("a name the pad leaves out is refused as it is typed, with why", /would not be kept/.test(why) && !(await tree(a)).includes(".git/config"), JSON.stringify(why));
    await a.keyboard.press("Escape");
    // One put there by a program is not deleted by whoever runs the next command.
    await put(name, [{ path: "node_modules/dep/index.js", content: "module.exports = 1;\n" }]);
    await wait(500);
    await run(a, "true");
    expect("and a program's file at such a name is still there after somebody's command", "node_modules/dep/index.js" in (await stored(name)), JSON.stringify(Object.keys(await stored(name))));
    await close(a);
  },

  // ---- deleting: without the runtime, and only what was asked about
  async deleting() {
    const name = await pad({ "main.py": "one\n", "b.txt": "b\n", "dir/a.txt": "a\n" });
    await put(name, [{ path: "pic.bin", content: "AAEC", encoding: "base64" }]);
    const context = await browser.newContext();
    // The runtime never comes, as on a line too slow for it.
    await context.route(/\/packages\/|wasmer/, () => new Promise(() => {}));
    const a = await open(name, context);
    const native = [];
    a.on("dialog", (d) => { native.push(d.message()); void d.dismiss(); });
    for (const path of ["b.txt", "pic.bin"]) {
      await press(a, `Delete ${path}`);
      await answer(a, "Delete").catch(() => {});
      const gone = await until(async () => !(path in (await stored(name))) && !(await tree(a)).includes(path), 6000);
      expect(`${path} is deleted at once, asked about in the page's own dialog, with the runtime still on its way`, gone && native.length === 0 && (await status(a)) === `deleted ${path}`, JSON.stringify([native, await status(a), await tree(a)]));
    }
    await context.close();

    const c = await open(name);
    await run(c, "true");
    await press(c, "Delete dir");
    await c.locator("dialog[open]").waitFor();
    const asked = await c.locator("dialog[open]").innerText();
    await put(name, [{ path: "dir/new.txt", content: "a teammate's\n" }]);
    await until(async () => (await tree(c)).includes("dir/new.txt"));
    await answer(c, "Delete");
    await until(async () => !("dir/a.txt" in (await stored(name))));
    await run(c, "true");
    expect("a file put in a folder while its deletion is being asked about is not deleted with it, then or by the next command", (await stored(name))["dir/new.txt"] === "a teammate's\n" && !("dir/a.txt" in (await stored(name))) && (await tree(c)).includes("dir/new.txt"), JSON.stringify([await stored(name), await tree(c)]));
    expect("one file in a folder goes; it does not go in the plural", /The file in it goes too/.test(asked), JSON.stringify(asked));
    // The last file the editor could show.
    await press(c, "Delete dir/new.txt");
    await answer(c, "Delete");
    await until(async () => (await tree(c)).join() === "main.py");
    await press(c, "Delete main.py");
    await wait(500);
    expect("the last one is not deleted, and why is said", /at least one file the editor can open/.test(await status(c)) && (await tree(c)).join() === "main.py", JSON.stringify(await status(c)));
    await close(c);
  },

  // ---- history
  async history() {
    const name = await pad({ "main.py": "VERSION ONE\n", "data/x.txt": "x\n", "z.txt": "old\n" });
    await keepVersion(name);
    await wait(30);
    await put(name, [{ path: "main.py", content: "VERSION TWO\n" }, { path: "data/x.txt", content: null }]);
    await put(name, [{ path: "data", content: "a file now\n" }]);
    await keepVersion(name);
    await wait(30);
    await put(name, [{ path: "main.py", content: "NOW\n" }]);
    const versions = await (await fetch(`${ORIGIN}/api/pad/${name}/history`, { headers: { "x-check": "1" } })).json();
    const a = await open(name);
    // The newer version, asked for first, answers last.
    between = async (req) => { if (req.url.endsWith(`/history/${versions[0].id}`)) await wait(2000); return null; };
    await a.locator('#files button[aria-label^="History"]').click();
    await a.locator(".history-row").nth(1).click();
    await wait(3000);
    between = null;
    const shown = await a.evaluate(() => ({ row: [...document.querySelectorAll(".history-row")].findIndex((r) => r.getAttribute("aria-selected") === "true"), text: [...document.querySelectorAll(".history-file")].map((f) => f.innerText.replace(/\s+/g, " ")).join("; ") }));
    await a.locator("dialog.history-dialog").getByRole("button", { name: "Restore this version" }).click();
    await answer(a, "Restore it");
    const back = await until(async () => (await stored(name))["main.py"] !== "NOW\n", 60_000);
    await wait(1000);
    const files = await stored(name);
    expect("the version restored is the one picked, however late another's answer comes", back && shown.row === 1 && files["main.py"] === "VERSION ONE\n", JSON.stringify([shown, files, await status(a)]));
    expect("and one with a folder where the pad has a file now comes back", files["data/x.txt"] === "x\n" && !("data" in files), JSON.stringify([files, await status(a)]));
    await close(a);
  },

  // ---- a command that changes a file's line endings, while it is open
  async endings() {
    const name = await pad({ "run.sh": "echo one\r\necho two\r\n" });
    const a = await open(name);
    const b = await open(name);
    await run(a, "sed -i 's/\\r$//' run.sh");
    const lf = "echo one\necho two\n";
    const taken = await until(async () => (await stored(name))["run.sh"] === lf && (await text(a, "run.sh")) === lf && (await text(b, "run.sh")) === lf, 8000);
    await toEnd(b);
    await b.keyboard.type("echo three");
    await b.keyboard.press("Enter");
    const now = `${lf}echo three\n`;
    const typed = await until(async () => (await text(a, "run.sh")) === now && (await stored(name))["run.sh"] === now, 8000);
    const shown = await b.evaluate(() => window.monaco.editor.getEditors()[0].getModel().getValue());
    expect("a command that takes the carriage returns out of an open file takes them out for everyone, and typing after it lands", taken && typed && shown === now, JSON.stringify([await stored(name), await text(a, "run.sh"), shown]));
    await wait(500);
    await run(a, "sed -i 's/$/\\r/' run.sh");
    const crlf = now.replaceAll("\n", "\r\n");
    const put = await until(async () => (await stored(name))["run.sh"] === crlf && (await text(b, "run.sh")) === crlf, 8000);
    expect("and one that puts them in, puts them in", put, JSON.stringify([await stored(name), await text(b, "run.sh")]));
    await close(a, b);
  },

  // ---- a save that fails, and how often it is tried
  async tries() {
    const name = await pad({ "main.py": "one\n" });
    const a = await open(name);
    between = (req) => (req.method === "PUT" ? 429 : null);
    const from = writes.length;
    await toEnd(a);
    await a.keyboard.type("two");
    await wait(9000);
    const sent = writes.length - from;
    between = null;
    const saved = await until(async () => (await stored(name))["main.py"] === "one\ntwo", 20_000);
    expect("a save the relay asks to wait with is not sent twice a second, and goes in when it can", sent >= 1 && sent <= 4 && saved, `${sent} in nine seconds, saved ${saved}`);
    await close(a);
  },

  // ---- access gone while a save is on its way
  async access() {
    const name = await pad({ "main.py": "one\n" });
    const a = await open(name);
    let refuse = false;
    between = async (req) => {
      if (req.method === "PUT") { await wait(2500); return 403; }
      return refuse && req.method === "GET" && req.url.startsWith(`/api/pad/${name}`) ? 403 : null;
    };
    await toEnd(a);
    await a.keyboard.type("only here");
    const from = writes.length;
    await until(() => writes.length > from || writes.some((w) => w.includes("only here")), 5000);
    refuse = true;
    await put(name, [{ path: "other.txt", content: "x\n" }]);
    await wait(3500);
    const kept = await a.evaluate(() => window.__pad?.text("main.py") ?? null).catch(() => null);
    expect("typing on its way to a pad that has just been made private stays on the page", kept === "one\nonly here" && (await a.locator(".viewing").count()) === 1, JSON.stringify([kept, await a.evaluate(() => document.body.innerText.slice(0, 200))]));
    between = null;
    await close(a);
  },

  // ---- the editor's code not arriving
  async editor() {
    const name = await pad({ "main.py": "one\n" });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 200)));
    await page.route(/\/assets\/editor\.api[^/]*\.js/, (route) => route.abort());
    await page.goto(`${ORIGIN}/${name}`);
    const said = await until(async () => /the editor did not load/.test(await status(page)), 20_000);
    const offered = await page.getByRole("button", { name: "Reload" }).count();
    await page.unroute(/\/assets\/editor\.api[^/]*\.js/);
    if (offered) await page.getByRole("button", { name: "Reload" }).click();
    const opened = offered > 0 && (await page.waitForFunction(() => window.__pad?.text("main.py") === "one\n", null, { timeout: 30_000 }).then(() => true, () => false));
    expect("an editor that did not load says so, and Reload brings it", said && opened, JSON.stringify([await status(page), offered]));
    await context.close();
  },

  // ---- a pad opened while the relay is being restarted
  async opening() {
    const name = await pad({ "main.py": "one\n" });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 200)));
    // Cut off, then the front answering for a relay that is not there yet.
    let asked = 0;
    let back = false;
    between = (req) => (req.method === "GET" && new URL(req.url, "http://x").pathname === `/api/pad/${name}` && !back ? (++asked === 1 ? "drop" : 502) : null);
    await page.goto(`${ORIGIN}/${name}`);
    const said = await until(async () => /can't reach the server.*trying again/.test(await status(page)), 20_000);
    const again = await until(() => asked >= 2, 10_000);
    back = true;
    const opened = await page.waitForFunction(() => window.__pad?.text("main.py") === "one\n", null, { timeout: 15_000 }).then(() => true, () => false);
    const quiet = await until(async () => !/reach|trying|opening/.test(await status(page)));
    expect("a pad whose opening was cut off says so, tries again, and opens", said && again && opened && quiet, JSON.stringify([said, asked, opened, await status(page)]));
    await context.close();
    // One refused is not asked for again: nothing would change.
    asked = 0;
    between = (req) => (req.method === "GET" && new URL(req.url, "http://x").pathname === `/api/pad/${name}` ? (asked++, 403) : null);
    const other = await browser.newContext();
    const turned = await other.newPage();
    await turned.goto(`${ORIGIN}/${name}`);
    await until(() => asked > 0);
    await wait(3000);
    expect("and one it may not open is asked for once", asked === 1, `asked ${asked} times`);
    await other.close();
  },

  // ---- what the header says
  async header() {
    const a = await open(await pad());
    const name = new URL(a.url()).pathname.slice(1);
    const first = await status(a);
    await run(a, "echo hi > made.txt");
    await until(async () => "made.txt" in (await stored(name)));
    await wait(300);
    expect("nothing saved yet is no longer said once a command's file is", /nothing saved yet/.test(first) && !/nothing saved yet/.test(await status(a)), JSON.stringify([first, await status(a)]));
    await a.locator("#terminal .xterm-helper-textarea").first().focus();
    await a.keyboard.insertText("sleep 4");
    await a.keyboard.press("Enter");
    await a.waitForFunction(() => window.__pad.shellBusy());
    await press(a, "Delete made.txt");
    await wait(200);
    const busy = await status(a);
    await a.waitForFunction(() => window.__pad.shellBusy() === false, null, { timeout: 20_000 });
    await wait(500);
    expect("a wait for what is running is over when nothing is", /wait for what is running/.test(busy) && !/wait for what is running/.test(await status(a)), JSON.stringify([busy, await status(a)]));
    // A question on screen has the keys: the page behind it does not act on them.
    const count = await a.evaluate(() => window.__pad.ran());
    await press(a, "Delete made.txt");
    await a.locator("dialog[open]").waitFor();
    await a.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter").catch(() => {});
    await wait(1200);
    const after = await a.evaluate(() => window.__pad.ran());
    await a.keyboard.press("Escape");
    expect("the key for Run does nothing behind a question", after === count && !(await a.evaluate(() => window.__pad.shellBusy())), `${count} then ${after}`);
    for (let i = 0; i < 5 && (await a.locator(".editor-tab").count()); i++) {
      await a.locator(".editor-tab button[aria-label^='Close']").first().click({ timeout: 2000 }).catch(() => {});
      await wait(200);
    }
    const closed = await a.evaluate(() => ({ tabs: document.querySelectorAll(".editor-tab").length, title: document.querySelector("#viewer-title")?.textContent, active: window.__pad.active() }));
    expect("with the last tab closed, no file is named as the one on screen", closed.tabs === 0 && closed.title === "No file selected" && closed.active === "", JSON.stringify(closed));
    await close(a);
  },
};

const only = process.argv[2]?.split(",") ?? null;
for (const name of only ?? []) if (!(name in parts)) throw new Error(`no part called ${name}: ${Object.keys(parts).join(", ")}`);
for (const [name, part] of Object.entries(parts)) {
  if (only && !only.includes(name)) continue;
  try {
    await part();
  } catch (e) {
    expect(`${name}: it got through every step`, false, String(e?.message ?? e).split("\n")[0]);
  }
  between = null;
  for (const context of browser.contexts()) await context.close();
}
expect("no error in any page through all of it", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));

await browser.close();
server.close();
server.closeAllConnections?.();
relay.kill();
await rm(dir, { recursive: true, force: true });
for (const line of results) console.log(`  ${line}`);
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(failed ? `\n  ${failed} failed\n` : "\n  what is typed and made is kept\n");
process.exit(failed ? 1 : 0);
