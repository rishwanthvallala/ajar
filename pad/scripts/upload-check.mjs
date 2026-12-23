#!/usr/bin/env node
// Files from a person's own computer into a pad: picked with Upload files,
// and dragged from a folder on disk onto the page — of every kind, to where
// they were dropped, and afterwards the same bytes in the store, in a second
// browser on the pad and in the sandbox.
//
// Written on 3 December, when a pad came to take any file. Until then it
// took a zip and nothing else: the dialog greyed out every other file in
// Downloads, and a file dropped on the list was answered "drop a .zip here".
// Nothing had checked that, because the only drops any check made were of
// zips, built in the page.
//
// The drops here are real ones. A `DataTransfer` built in the page — which
// is what user-check.mjs drops — holds files the page made; it cannot hold a
// folder, and a folder is the awkward case: the browser hands over one
// "file" of a few bytes that cannot be read, and what is in it has to be
// asked for through `webkitGetAsEntry`. So these go through the browser's
// own drag (`Input.dispatchDragEvent`, with paths on this disk), as a drag
// out of Finder does.
//
//   npm run build:pad && cargo build -p ajar-relay && node pad/scripts/upload-check.mjs
//   node pad/scripts/upload-check.mjs limits     # one part alone: picked, dragged, folder, replace, zip, limits, large, others, agent
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = fileURLToPath(new URL("../dist/", import.meta.url));
const REPO = fileURLToPath(new URL("../../", import.meta.url));
const PORT = 5218;
const RELAY_PORT = 8884;
const ORIGIN = `http://127.0.0.1:${PORT}`;

const dir = await mkdtemp(join(tmpdir(), "pad-upload-check-"));
// With the limits production gives a pad nobody pays for (deploy/limits.env):
// the relay's own are roomier, and a check of what is refused has to be of
// what is refused there.
const relay = spawn(join(REPO, "target/debug/ajar-relay"), ["--bind", `127.0.0.1:${RELAY_PORT}`, "--pad-dir", join(dir, "pads"), "--accounts-db", join(dir, "a.db")], { stdio: "ignore", env: { ...process.env, AJAR_PUBLIC_ORIGIN: ORIGIN, AJAR_FREE_PAD_MAX_BYTES: String(50 * 1024 * 1024), AJAR_FREE_PAD_MAX_FILES: "500" } });
process.on("exit", () => relay.kill());
for (let i = 0; i < 60; i++) {
  if (await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`).then(() => true).catch(() => false)) break;
  await new Promise((r) => setTimeout(r, 250));
}
const TYPES = { ".html": "text/html", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".webc": "application/webc", ".js": "text/javascript", ".mjs": "text/javascript" };
const server = createServer(async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const urlPath = new URL(req.url, "http://x").pathname;
  if (urlPath.startsWith("/api/") || urlPath.startsWith("/auth/")) {
    const up = httpRequest({ host: "127.0.0.1", port: RELAY_PORT, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
    up.on("error", () => res.writeHead(502).end());
    return req.pipe(up);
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
await new Promise((r) => server.listen(PORT, r));

// ------------------------------------------------------ a Downloads folder
// What is in one: a spreadsheet's export, a PDF, a picture, an archive, a
// document, a file with no extension, one with nothing in it, one with a
// name a shell would trip on, a video's worth of bytes — and a project.
const dl = join(dir, "Downloads");
await mkdir(join(dl, "proj/src/deep"), { recursive: true });
await mkdir(join(dl, "proj/node_modules/dep"), { recursive: true });
await mkdir(join(dl, "proj/__pycache__"), { recursive: true });
await mkdir(join(dl, "proj/empty"), { recursive: true });
await mkdir(join(dl, "many"), { recursive: true });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const made = {
  "data.csv": Buffer.from("id,name,city\n1,Asha,Pune\n2,Ravi,Kochi\n"),
  "report.pdf": Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(3000), Buffer.from([0, 0, 255, 254]), Buffer.from("\n%%EOF\n")]),
  "photo.png": PNG,
  "archive.tar.gz": Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0]), randomBytes(700)]),
  "Q3 résumé (final).docx": Buffer.concat([Buffer.from("PK\u0003\u0004"), randomBytes(900), Buffer.from([0])]),
  LICENSE: Buffer.from("Permission is hereby granted, free of charge.\n"),
  "empty.dat": Buffer.alloc(0),
  "notes.txt": Buffer.from("dropped on a folder\n"),
  "beside.txt": Buffer.from("dropped on a file\n"),
  "anywhere.md": Buffer.from("# dropped on the editor\n"),
  // More than one request to the store takes (24 MB as JSON; base64 is a third
  // larger). Its name is eleven characters on purpose: where a part ends
  // depends on the room the path leaves in a request, and with a name of
  // eight or nine it happens to fall on the edge of a base64 group — the
  // "cut off between its parts" line below then passed with parts cut
  // anywhere, as they were until 3 December.
  "footage.bin": randomBytes(26 * 1024 * 1024),
  "proj/README.md": Buffer.from("# proj\n"),
  "proj/.gitignore": Buffer.from("node_modules\n"),
  "proj/src/a.py": Buffer.from("print('a')\n"),
  "proj/src/deep/b.txt": Buffer.from("deep\n"),
  "proj/src/logo.png": PNG,
  "proj/.DS_Store": Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]),
  "proj/node_modules/dep/index.js": Buffer.from("module.exports = 1;\n"),
  "proj/__pycache__/a.cpython-313.pyc": Buffer.from([0x0d, 0x0d, 0x0a, 0, 1, 2, 3]),
};
for (const [name, bytes] of Object.entries(made)) await writeFile(join(dl, name), bytes);
for (let i = 0; i < 520; i++) await writeFile(join(dl, "many", `f${String(i).padStart(3, "0")}.txt`), `${i}\n`);
await writeFile(join(dl, "huge.iso"), Buffer.alloc(60 * 1024 * 1024));
// Under the limit as it is on this disk, over it as the pad keeps it.
await writeFile(join(dl, "nearly.iso"), Buffer.alloc(40 * 1024 * 1024));
execFileSync("python3", ["-c", `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("kit/one.txt", "one\\n")
    z.writestr("kit/two/2.txt", "two\\n")
`, join(dl, "kit.zip")]);
const at = (name) => join(dl, name);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ------------------------------------------------------------- the page
const browser = await chromium.launch({ channel: process.env.PAD_BROWSER_CHANNEL || undefined });
const context = await browser.newContext();
const page = await context.newPage();
const results = [];
const expect = (what, ok, saw = "") => {
  results.push(`${ok ? "ok  " : "FAIL"} ${what}${ok || !saw ? "" : ` — ${saw}`}`);
  if (process.env.UPLOAD_PROGRESS) console.log(`  ${results.at(-1)}`);
};
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));
let left = false;
page.on("framenavigated", (f) => {
  if (f === page.mainFrame() && !f.url().startsWith(ORIGIN)) left = true;
});

await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
await page.waitForFunction(() => window.__pad && document.querySelector('#files .row.file[data-path="main.py"]'), null, { timeout: 60_000 });
await page.waitForSelector(".monaco-editor .view-lines", { timeout: 60_000 });
const name = new URL(page.url()).pathname.slice(1);
const wait = (ms) => page.waitForTimeout(ms);
const status = async () => (await page.locator("#status").textContent()) ?? "";
const said = (re, ms = 20_000) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector("#status")?.textContent ?? ""), re.source, { timeout: ms }).then(() => true, () => false);
const rows = (p = page) => p.evaluate(() => [...document.querySelectorAll("#files .row.file")].map((b) => b.dataset.path).sort());
const folders = () => page.evaluate(() => [...document.querySelectorAll("#files .row.dir")].map((b) => b.dataset.path).sort());
const isBinary = (path) => page.evaluate((p) => document.querySelector(`#files .row.file[data-path="${CSS.escape(p)}"]`)?.classList.contains("binary") ?? null, path);
const stored = async () => (await (await fetch(`${ORIGIN}/api/pad/${name}`)).json()).files;
const bytesOf = (file) => (file?.encoding === "base64" ? Buffer.from(file.content, "base64") : file ? Buffer.from(file.content) : null);
const same = async (path, want) => {
  const got = bytesOf((await stored())[path]);
  return got !== null && got.length === want.length && sha(got) === sha(want);
};
const puts = [];
page.on("request", (r) => {
  if (r.method() === "PUT" && r.url().includes(`/api/pad/${name}`)) puts.push(r.url());
});
const pick = async (files) => {
  const chooser = page.waitForEvent("filechooser");
  await page.locator('#files button[aria-label="Upload files"]').click();
  const c = await chooser;
  await c.setFiles(files);
  return c;
};
const cdp = await context.newCDPSession(page);
/** A drag of `files` — paths on this disk — to the middle of `selector`, and let go there. */
const drag = async (selector, files, during) => {
  // In sight first: the browser's drag goes to a point on the screen, and a
  // row scrolled out of a long list is not at the point its box says.
  await page.locator(selector).first().scrollIntoViewIfNeeded();
  const box = await page.locator(selector).first().boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, box.height - 4);
  const data = { items: [], files, dragOperationsMask: 1 };
  await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x, y, data });
  await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x, y, data });
  const seen = during ? await during() : null;
  await cdp.send("Input.dispatchDragEvent", { type: "drop", x, y, data });
  return seen;
};
const row = (path) => `#files .row[data-path="${path.replace(/"/g, '\\"')}"]`;
const ONLY = process.argv[2] ?? null;
/**
 * One part of the check, or none of it when another was asked for. What goes
 * wrong inside one is a failure like any other, with every result so far
 * still printed: a file that did not land where the next step looks for it
 * otherwise ends the run in a locator's timeout and says nothing else.
 */
const run = async (which, body) => {
  if (ONLY && ONLY !== which) return;
  try {
    await body();
  } catch (e) {
    expect(`${which}: it got through every step`, false, String(e?.message ?? e).split("\n")[0]);
  }
};
const toasts = () => page.evaluate(() => [...document.querySelectorAll(".toast")].map((t) => t.textContent).join(" | "));

// ---- the button: anything in the folder can be chosen, and more than one
await run("picked", async () => {
  const chooser = page.waitForEvent("filechooser");
  await page.locator('#files button[aria-label="Upload files"]').click();
  const c = await chooser;
  const accept = await c.element().evaluate((input) => input.getAttribute("accept"));
  expect("Upload files asks for any files, any number of them: the dialog greys nothing out", c.isMultiple() && !accept, `multiple ${c.isMultiple()}, accept ${JSON.stringify(accept)}`);
  const kinds = ["data.csv", "report.pdf", "photo.png", "archive.tar.gz", "Q3 résumé (final).docx", "LICENSE", "empty.dat"];
  await c.setFiles(kinds.map(at));
  const done = await said(/added 7 files to the top of the pad/);
  const tree = await rows();
  expect("seven files of seven kinds, picked at once, are all in the tree", done && kinds.every((k) => tree.includes(k)), `"${await status()}" ${JSON.stringify(tree)}`);
  const text = ["data.csv", "LICENSE", "empty.dat"];
  const kindsShown = Object.fromEntries(await Promise.all(kinds.map(async (k) => [k, await isBinary(k)])));
  expect("what is text is the editor's, and the rest is kept as it is", kinds.every((k) => kindsShown[k] === !text.includes(k)), JSON.stringify(kindsShown));
  const exact = Object.fromEntries(await Promise.all(kinds.map(async (k) => [k, await same(k, made[k])])));
  expect("each is stored byte for byte: the PDF, the picture, the archive, the document, the empty one", Object.values(exact).every(Boolean), JSON.stringify(exact));
  expect("the starter stays beside them, and is saved with them", tree.includes("main.py") && !!(await stored())["main.py"], JSON.stringify(Object.keys(await stored())));
  await page.locator(row("data.csv")).click();
  await wait(300);
  expect("a CSV opens in the editor, as typed there", (await page.evaluate(() => window.__pad.text("data.csv"))) === made["data.csv"].toString(), JSON.stringify(await page.evaluate(() => window.__pad.text("data.csv"))));
  await page.locator(row("photo.png")).click();
  const shown = await page.waitForSelector('#image-pane:not([hidden]) img[alt="photo.png"][src^="data:image/png"]', { timeout: 5000 }).then(() => true, () => false);
  expect("a picture opens to be seen", shown, await status());
  await page.locator(row("report.pdf")).click();
  expect("and a file that is neither says what it is, and how to get it back", await said(/report\.pdf is not text \(.* KB\)/, 5000), `"${await status()}"`);
  await page.locator(row("main.py")).click();
});

// ---- dragged from the folder on disk: onto a folder, onto a file, onto the page
await run("dragged", async () => {
  await page.locator('#files button[aria-label="New folder"]').click();
  await page.locator("#files .name-input").fill("/inbox");
  await page.keyboard.press("Enter");
  await page.waitForSelector(row("inbox"), { timeout: 10_000 });
  await said(/made inbox/, 10_000);
  const marked = await drag(row("inbox"), [at("notes.txt")], () => page.evaluate(() => ({ row: document.querySelector('#files .row.dir[data-path="inbox"]')?.classList.contains("drop-into") ?? false, list: document.querySelector("#files")?.classList.contains("dropping") ?? false })));
  const onFolder = await said(/added inbox\/notes\.txt/);
  expect("a file dragged from a folder on disk onto a folder goes into that folder", onFolder && (await rows()).includes("inbox/notes.txt") && (await same("inbox/notes.txt", made["notes.txt"])), `"${await status()}" ${JSON.stringify(await rows())}`);
  expect("and while it is over it, the folder shows it is where the file will go", marked.row && marked.list, JSON.stringify(marked));
  expect("and the list is no longer marked once it is let go", !(await page.evaluate(() => document.querySelector("#files")?.classList.contains("dropping") || !!document.querySelector("#files .drop-into"))), "");

  await drag(row("inbox/notes.txt"), [at("beside.txt")]);
  expect("onto a file, it goes beside that file", (await said(/added inbox\/beside\.txt/)) && (await rows()).includes("inbox/beside.txt"), `"${await status()}"`);

  await page.locator(row("main.py")).click();
  await wait(300);
  const editorBefore = await page.evaluate(() => window.__pad.text("main.py"));
  const url = page.url();
  await drag(".monaco-editor", [at("anywhere.md")]);
  const anywhere = await said(/added anywhere\.md/);
  expect("onto the editor — anywhere that is not the list — it is still an upload, to where New file would put one", anywhere && (await rows()).includes("anywhere.md"), `"${await status()}" ${JSON.stringify(await rows())}`);
  expect("and the page is still the pad: not gone to the file, and nothing typed into what was open", !left && page.url() === url && (await page.evaluate(() => window.__pad.text("main.py"))) === editorBefore, `left ${left}, ${page.url()}`);
  expect("one text file brought on its own is opened", (await page.evaluate(() => window.__pad.active())) === "anywhere.md", await page.evaluate(() => window.__pad.active()));
});

// ---- a folder, whole
await run("folder", async () => {
  // Onto a file at the top is beside it: the top. (The middle of the list is
  // whatever row happens to be there.)
  await drag(row("main.py"), [at("proj")]);
  const done = await said(/added 5 files to the top of the pad/, 30_000);
  const tree = await rows();
  const want = ["proj/.gitignore", "proj/README.md", "proj/src/a.py", "proj/src/deep/b.txt", "proj/src/logo.png"];
  expect("a folder dragged in comes in whole, under its own name, files in files' places", done && want.every((p) => tree.includes(p)), `"${await status()}" ${JSON.stringify(tree.filter((p) => p.startsWith("proj")))}`);
  expect("with a folder that had nothing in it", (await folders()).includes("proj/empty"), JSON.stringify(await folders()));
  expect("without what a system leaves in every folder, and without the folders a pad keeps out of every pad", !tree.some((p) => /DS_Store|node_modules|__pycache__/.test(p)) && !Object.keys(await stored()).some((p) => /DS_Store|node_modules|__pycache__/.test(p)), JSON.stringify(tree));
  expect("and it names the folders it left where they were, and why", /left out proj\/(node_modules|__pycache__)\/ and proj\/(node_modules|__pycache__)\/ \(not kept in a pad\)$/.test(await status()) && !/DS_Store/.test(await status()), `"${await status()}"`);
  expect("a picture inside it is the same bytes", await same("proj/src/logo.png", PNG), "");
});

// ---- what is already here is asked about
await run("replace", async () => {
  await writeFile(at("data.csv"), "id,name,city\n1,Asha,Pune\n2,Ravi,Kochi\n3,Meena,Madurai\n");
  await pick([at("data.csv")]);
  const asked = await page.waitForSelector("dialog.modal-confirm:not(.modal-choose)[open]", { timeout: 5000 }).then(() => true, () => false);
  const title = asked ? await page.locator("dialog.modal-confirm[open] h2").textContent() : "";
  if (asked) await page.locator("dialog.modal-confirm[open]").getByRole("button", { name: "Cancel" }).click();
  await wait(400);
  expect("a file of a name that is here asks before it replaces, and Cancel leaves what was here", asked && title === "Replace data.csv?" && (await same("data.csv", made["data.csv"])), `asked ${asked} "${title}"`);
  await pick([at("data.csv")]);
  await page.locator("dialog.modal-confirm[open]").getByRole("button", { name: "Replace" }).click();
  expect("Replace replaces it", (await said(/added data\.csv/)) && (await same("data.csv", await readFile(at("data.csv")))), `"${await status()}"`);
  await pick([at("data.csv")]);
  const again = await said(/added data\.csv/);
  expect("and the same file again asks nothing", again && !(await page.$("dialog[open]")), `"${await status()}"`);
});

// ---- a zip on its own: its files, or the zip
await run("zip", async () => {
  await drag(row("main.py"), [at("kit.zip")]);
  const asked = await page.waitForSelector("dialog.modal-choose[open]", { timeout: 5000 }).then(() => true, () => false);
  const title = asked ? await page.locator("dialog.modal-choose[open] h2").textContent() : "";
  if (asked) await page.locator("dialog.modal-choose[open]").getByRole("button", { name: "Cancel" }).click();
  await wait(400);
  expect("a zip brought on its own is asked about, and Cancel adds nothing", asked && title === "Unpack kit.zip?" && !(await rows()).some((p) => /kit|one\.txt/.test(p)), `asked ${asked} "${title}"`);
  await drag(row("main.py"), [at("kit.zip")]);
  await page.locator("dialog.modal-choose[open]").getByRole("button", { name: "Keep the zip" }).click();
  expect("Keep the zip: it is a file here like any other, byte for byte", (await said(/added kit\.zip/)) && (await isBinary("kit.zip")) === true && (await same("kit.zip", await readFile(at("kit.zip")))), `"${await status()}"`);
  await drag(row("main.py"), [at("kit.zip")]);
  await page.locator("dialog.modal-choose[open]").getByRole("button", { name: "Unpack" }).click();
  const unpacked = await said(/added 2 files from kit\.zip/);
  expect("Unpack: the files in it, where the zip has them", unpacked && (await rows()).includes("two/2.txt") && (await rows()).includes("one.txt"), `"${await status()}" ${JSON.stringify(await rows())}`);
});

// ---- the pad's limits, before anything is sent
await run("limits", async () => {
  const sent = puts.length;
  await pick([at("huge.iso")]);
  const tooBig = await said(/huge\.iso is 60 MB, which would make this pad \d+ MB; it holds at most 50 MB/, 10_000);
  expect("a file the pad has no room for is refused with the sizes, and nothing is sent", tooBig && puts.length === sent && !(await rows()).includes("huge.iso"), `"${await status()}", ${puts.length - sent} sent`);
  await pick([at("nearly.iso")]);
  const asKept = await said(/third more in a pad than on a disk; it holds at most 50 MB/, 20_000);
  expect("so is one that would fit but for the third more that what is not text takes there", asKept && puts.length === sent && !(await rows()).includes("nearly.iso"), `"${await status()}", ${puts.length - sent} sent`);
  await drag(row("main.py"), [at("many")]);
  const tooMany = await said(/that would make \d+ files here; a pad holds at most 500/, 20_000);
  expect("and a folder of more files than a pad holds, with the count", tooMany && puts.length === sent && !(await rows()).some((p) => p.startsWith("many/")), `"${await status()}", ${puts.length - sent} sent, toasts: ${await toasts()}`);
});

// ---- a file bigger than one request to the store, and one cut off between them
await run("large", async () => {
  // The rest of it refused — no room, once somebody else had filled the pad —
  // which adding it again would not finish.
  let tried = 0;
  const full = (route) => (route.request().method() === "PUT" && ++tried === 2 ? route.fulfill({ status: 507, body: "this pad is full" }) : route.continue());
  await page.route(`**/api/pad/${name}`, full);
  await pick([at("footage.bin")]);
  const refused = await said(/it stopped at part 2 of [23] .*footage\.bin was taken out again/, 120_000);
  await page.unroute(`**/api/pad/${name}`, full);
  expect("an upload the pad refuses the rest of leaves no part of it behind", refused && !("footage.bin" in (await stored())) && !(await rows()).includes("footage.bin"), `"${await status()}" ${JSON.stringify(Object.keys(await stored()))}`);
  // The second of its two requests lost, as a connection that drops part way
  // loses it. Its first part is in the pad by then (Store.write).
  let sent = 0;
  const cut = (route) => (route.request().method() === "PUT" && ++sent === 2 ? route.abort() : route.continue());
  await page.route(`**/api/pad/${name}`, cut);
  await pick([at("footage.bin")]);
  // Of 2, or of 3 when this part is run alone and the starter is saved with it.
  const stopped = await said(/it stopped at part 2 of [23] .*add it again to finish it/, 120_000);
  await page.unroute(`**/api/pad/${name}`, cut);
  const left = (await stored())["footage.bin"];
  const part = bytesOf(left);
  expect(
    "an upload cut off between its parts says so, and what it left in the pad is the file's first part: whole groups of base64, the file's own first bytes, and in the tree to be seen",
    stopped && !!part && left.content.length % 4 === 0 && part.length > 1024 * 1024 && part.length < made["footage.bin"].length && part.equals(made["footage.bin"].subarray(0, part.length)) && (await rows()).includes("footage.bin"),
    `"${await status()}" stored ${left?.content.length} characters (${left ? left.content.length % 4 : "-"} over a group), ${part?.length} bytes of ${made["footage.bin"].length}`,
  );
  await pick([at("footage.bin")]);
  const asked = await page.waitForSelector("dialog.modal-confirm:not(.modal-choose)[open]", { timeout: 30_000 }).then(() => true, () => false);
  if (asked) await page.locator("dialog.modal-confirm[open]").getByRole("button", { name: "Replace" }).click();
  const done = await said(/added footage\.bin \(26 MB\)/, 120_000);
  expect("added again, it is asked about as a file that is here, and is then all of it: 26 MB that is not text, more than one request takes, the same bytes", asked && done && (await same("footage.bin", made["footage.bin"])), `asked ${asked}, "${await status()}"`);
});

// ---- a second browser on the pad, and the sandbox
await run("others", async () => {
  const other = await context.newPage();
  await other.goto(`${ORIGIN}/${name}`, { waitUntil: "domcontentloaded" });
  await other.waitForFunction(() => window.__pad && document.querySelectorAll("#files .row.file").length > 5, null, { timeout: 60_000 });
  const theirs = await rows(other);
  expect("somebody else opening the pad has all of it", ["report.pdf", "inbox/notes.txt", "proj/src/a.py", "footage.bin", "kit.zip"].every((p) => theirs.includes(p)), JSON.stringify(theirs));
  await writeFile(at("late.bin"), Buffer.concat([Buffer.from([0, 1, 2, 3]), randomBytes(64)]));
  await pick([at("late.bin")]);
  await said(/added late\.bin/);
  const arrived = await other.waitForFunction(() => [...document.querySelectorAll("#files .row.file")].some((b) => b.dataset.path === "late.bin" && b.classList.contains("binary")), null, { timeout: 20_000 }).then(() => true, () => false);
  expect("and a file added while they are here appears in their tree", arrived, JSON.stringify(await rows(other)));
  await other.close();

  // The sandbox: what a program run here would read.
  const focus = () => page.locator("#terminal .xterm-helper-textarea").focus();
  const idle = (ms) => page.waitForFunction(() => window.__pad?.shellBusy() === false, null, { timeout: ms }).then(() => true, () => false);
  const typed = async (command, ms = 120_000) => {
    await focus();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await wait(300);
    return idle(ms);
  };
  const shows = (text, ms = 5000) => page.waitForFunction((t) => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").replace(/\n/g, "").includes(t), text, { timeout: ms }).then(() => true, () => false);
  await typed("wc -c report.pdf proj/src/logo.png inbox/notes.txt");
  const sizes = (await shows(`${made["report.pdf"].length} report.pdf`)) && (await shows(`${PNG.length} proj/src/logo.png`)) && (await shows(`${made["notes.txt"].length} inbox/notes.txt`));
  expect("the sandbox has them, each its own size, where a program would look", sizes, await page.evaluate(() => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").split("\n").filter(Boolean).slice(-6).join(" | ")));
  await typed(`python3 -c "import hashlib;print(hashlib.sha256(open('report.pdf','rb').read()).hexdigest())"`, 240_000);
  expect("and a program reads the PDF's own bytes", await shows(sha(made["report.pdf"]), 10_000), await page.evaluate(() => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").split("\n").filter(Boolean).slice(-3).join(" | ")));
});

// ---- a program writes to the pad while somebody has it open
// The relay's routes for programs (http_files.rs): a file at a time, as its
// bytes. A program has no page in the pad's room to say the pad changed, so
// the relay says it — and this page, which did nothing, has to show it.
await run("agent", async () => {
  const api = (path = "") => `${ORIGIN}/api/pad/${name}/files${path}`;
  const has = (path, ms = 15_000) => page.waitForFunction((p) => [...document.querySelectorAll("#files .row.file")].some((b) => b.dataset.path === p), path, { timeout: ms }).then(() => true, () => false);
  const lacks = (path, ms = 15_000) => page.waitForFunction((p) => ![...document.querySelectorAll("#files .row.file")].some((b) => b.dataset.path === p), path, { timeout: ms }).then(() => true, () => false);
  const pdf = made["report.pdf"];
  const put = await fetch(api("/from-agent/brief.pdf"), { method: "PUT", body: pdf });
  const wrote = put.ok ? await put.json() : {};
  expect("a program's PUT of a PDF's own bytes is taken, and said not to be text", put.ok && wrote.text === false && wrote.path === "from-agent/brief.pdf", `${put.status} ${JSON.stringify(wrote)}`);
  expect("and the page that has the pad open shows it, without anybody touching the page", (await has("from-agent/brief.pdf")) && (await isBinary("from-agent/brief.pdf")) === true, JSON.stringify(await rows()));
  const back = await fetch(api("/from-agent/brief.pdf"));
  expect("read back over the same route it is the same bytes, and not served as a page", sha(Buffer.from(await back.arrayBuffer())) === sha(pdf) && back.headers.get("content-type") === "application/octet-stream" && back.headers.get("x-content-type-options") === "nosniff", `${back.status} ${back.headers.get("content-type")}`);

  await fetch(api("/from-agent/notes.md"), { method: "PUT", body: "# first\n" });
  await has("from-agent/notes.md");
  await page.locator(row("from-agent/notes.md")).click();
  await page.waitForFunction(() => window.__pad.active() === "from-agent/notes.md", null, { timeout: 10_000 });
  await fetch(api("/from-agent/notes.md"), { method: "PUT", body: "# first\nsecond, from the program\n" });
  const live = await page.waitForFunction(() => window.__pad.text("from-agent/notes.md") === "# first\nsecond, from the program\n", null, { timeout: 15_000 }).then(() => true, () => false);
  expect("a text file somebody has open takes the program's change in their editor", live, JSON.stringify(await page.evaluate(() => window.__pad.text("from-agent/notes.md"))));

  const listing = await (await fetch(api())).json();
  const listed = listing.files?.map((f) => f.path) ?? [];
  const shown = await rows();
  expect("the listing names what the program put there, as the tree shows it, with hashes and no contents", listing.exists === true && shown.filter((p) => p.startsWith("from-agent/")).length === 2 && shown.filter((p) => p.startsWith("from-agent/")).every((p) => listed.includes(p)) && listing.files.every((f) => !("content" in f) && typeof f.hash === "string"), `${listed.length} listed, ${(await rows()).length} shown`);

  const batch = await fetch(`${ORIGIN}/api/pad/${name}`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-pad-notify": "1" },
    body: JSON.stringify({ writes: [{ path: "from-agent/a.txt", content: "a\n" }, { path: "from-agent/b.bin", content: Buffer.from([0, 1, 2]).toString("base64"), encoding: "base64" }, { path: "from-agent/brief.pdf", content: null }] }),
  });
  expect("many changes in one request, asked to be told of, arrive together: two files in and one out", batch.ok && (await has("from-agent/a.txt")) && (await has("from-agent/b.bin")) && (await lacks("from-agent/brief.pdf")), `${batch.status} ${JSON.stringify(await rows())}`);

  const gone = await fetch(api("/from-agent/a.txt"), { method: "DELETE" });
  expect("and a file the program removes leaves the tree", gone.ok && (await lacks("from-agent/a.txt")), `${gone.status}`);
  const guide = await fetch(`${ORIGIN}/api/`);
  expect("the API says how it works to whoever asks at its root", guide.ok && /text\/markdown/.test(guide.headers.get("content-type") ?? "") && /PUT/.test(await guide.text()), `${guide.status}`);
});

expect("no error in the page through any of it", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));

await browser.close();
server.close();
relay.kill();
await rm(dir, { recursive: true, force: true });
for (const line of results) console.log(`  ${line}`);
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(failed ? `\n  ${failed} failed\n` : "\n  a pad takes what is brought to it\n");
process.exit(failed ? 1 : 0);
