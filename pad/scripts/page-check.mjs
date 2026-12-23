#!/usr/bin/env node
// What the pad's pages do to the person at them: whether they fit a phone,
// whether what they say is so, whether Cancel cancels, and where the keyboard
// is left. Written for the review of 23 December 2026, each item for
// something that review saw go wrong; against the pages before it, each that
// names a behaviour fails (docs/dev/testing.md).
//
// No program is run in the pad, so nothing here waits for the runtime.
//
//   npx vite build && cargo build -p ajar-relay && node scripts/page-check.mjs
//
// `PAD_DIST` and `RELAY_BIN` point it at another build.

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = process.env.PAD_DIST ? resolve(process.env.PAD_DIST) : fileURLToPath(new URL("../dist/", import.meta.url));
const RELAY_BIN = process.env.RELAY_BIN ?? fileURLToPath(new URL("../../target/debug/ajar-relay", import.meta.url));
const PORT = 5263;
const RELAY_PORT = 8894;
const PROVIDER_PORT = 8895;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const PROVIDER = `http://127.0.0.1:${PROVIDER_PORT}`;
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
/** What Monaco takes for a device whose keyboard needs a button to come up. */
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const results = [];
const yes = (v, m, detail) => results.push(v ? `ok   ${m}` : `FAIL ${m}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, every = 50) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  return last;
}
/** One part of the run: what goes wrong in it is said, and the next still runs. */
async function part(name, run) {
  try {
    await run();
  } catch (e) {
    results.push(`FAIL ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

// ------------------------------------------------- a stand-in for GitHub

const issued = new Map();
const provider = createServer(async (req, res) => {
  const url = new URL(req.url, PROVIDER);
  const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (url.pathname === "/authorize") {
    const code = `c${Math.random().toString(36).slice(2)}`;
    issued.set(code, url.searchParams.get("code_challenge"));
    const back = new URL(url.searchParams.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state"));
    return res.writeHead(302, { location: back.toString() }).end();
  }
  if (url.pathname === "/token") return json({ access_token: "t-mei" });
  if (url.pathname === "/user") return json({ id: 21, login: "mei", name: "Mei" });
  res.writeHead(404).end();
});
await new Promise((r) => provider.listen(PROVIDER_PORT, "127.0.0.1", r));

// ------------------------------------------------------ relay and page

const dir = await mkdtemp(join(tmpdir(), "ajar-page-check-"));
const relay = spawn(RELAY_BIN, ["--bind", `127.0.0.1:${RELAY_PORT}`, "--pad-dir", join(dir, "pads"), "--accounts-db", join(dir, "accounts.db")], {
  stdio: "ignore",
  env: {
    ...process.env,
    AJAR_PUBLIC_ORIGIN: ORIGIN,
    AJAR_GITHUB_CLIENT_ID: "id",
    AJAR_GITHUB_CLIENT_SECRET: "secret",
    AJAR_GITHUB_AUTHORIZE_URL: `${PROVIDER}/authorize`,
    AJAR_GITHUB_TOKEN_URL: `${PROVIDER}/token`,
    AJAR_GITHUB_USERINFO_URL: `${PROVIDER}/user`,
    // One name of one's own, as the free plan has: the smallest number there
    // is to say in words.
    AJAR_FREE_ACCOUNT_MAX_NAMED: "1",
    AJAR_PAID_ACCOUNT_MAX_NAMED: "10",
  },
});
process.on("exit", () => relay.kill("SIGKILL"));
if (!(await until(() => fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`).then((r) => r.ok, () => false), 30_000, 250))) throw new Error("the relay did not start");
if (relay.exitCode !== null) throw new Error("the relay exited at start: is something else on its port?");

const index = await readFile(join(ROOT, "index.html"), "utf8");
const map = createHash("sha256").update(/<script type="importmap">(.*?)<\/script>/s.exec(index)[1].replace(/\r\n?/g, "\n")).digest("base64");
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png" };
/** What a save is answered with in place of the relay's word, while it is set. */
let refused = null;
const server = createServer(async (req, res) => {
  const path = new URL(req.url, ORIGIN).pathname;
  if (refused && path.startsWith("/api/pad/") && req.method !== "GET") {
    req.resume();
    return req.on("end", () => res.writeHead(413, { "content-type": "text/plain" }).end(refused));
  }
  if (path.startsWith("/api/") || path.startsWith("/auth/")) {
    const up = httpRequest({ host: "127.0.0.1", port: RELAY_PORT, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    up.on("error", () => res.writeHead(502).end());
    return req.pipe(up);
  }
  // As the front sends them (deploy/nginx/code-headers.conf).
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self' 'unsafe-eval' blob: 'sha256-${map}'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws://127.0.0.1:${PORT} https:; frame-ancestors 'none'; base-uri 'none'`,
  );
  const file = path === "/privacy" || path === "/terms" ? `${path}.html` : path === "/" ? "/index.html" : path;
  try {
    const body = await readFile(join(ROOT, ...file.split("/").filter((p) => p && p !== "." && p !== "..")));
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(200, { "content-type": "text/html" }).end(index);
  }
});
server.on("upgrade", (req, socket) => {
  const up = httpRequest({ host: "127.0.0.1", port: RELAY_PORT, path: req.url, method: req.method, headers: req.headers });
  up.on("upgrade", (answer, upstream) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(answer.headers).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    upstream.pipe(socket).pipe(upstream);
  });
  up.on("error", () => socket.destroy());
  up.end();
});
await new Promise((r) => server.listen(PORT, "127.0.0.1", r));

const browser = await chromium.launch({ channel: process.env.PAD_BROWSER_CHANNEL || undefined });
const errors = [];
const open = async (options = {}) => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", (e) => errors.push(e.message));
  return page;
};
const editing = (page) => page.waitForFunction(() => window.monaco?.editor.getEditors()[0]?.getModel(), null, { timeout: 30_000 });
/** The whole of an element's text, or only as much of it as there is room for. */
const whole = (page, selector) => page.locator(selector).evaluate((e) => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().right <= innerWidth);

// ---- on a phone, every page fits it --------------------------------------------------

await part("the pages on a phone", async () => {
  const wide = [];
  for (const width of [320, 390]) {
    const page = await open({ ...PHONE, viewport: { width, height: 700 } });
    for (const path of ["/help", "/pricing", "/dashboard", "/privacy", "/terms", "/amber-falcon-river"]) {
      await page.goto(ORIGIN + path);
      await page.locator("main h1, .monaco-editor").first().waitFor();
      const over = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, ...[...document.querySelectorAll(".workspace-head > *")].map((e) => e.getBoundingClientRect().right)) - document.documentElement.clientWidth);
      if (over > 0) wide.push(`${path} by ${Math.round(over)} at ${width}`);
    }
    await page.context().close();
  }
  yes(wide.length === 0, "every page fits a phone 320 and 390 pixels wide, with nothing off its side", wide);
});

await part("a failure on a phone", async () => {
  const page = await open(PHONE);
  await page.goto(`${ORIGIN}/quiet-ember-lake`);
  await editing(page);
  // The save itself refused, as a full pad's is — by the server: refused in the
  // browser (page.route), a save got past it once on CI and was stored.
  refused = "the pad is full: 50 MB is the most it holds, and this would make it 51";
  await page.locator(".monaco-editor").first().click();
  await page.keyboard.type("x = 1\n");
  await until(() => page.evaluate(() => document.getElementById("status").dataset.status === "error"));
  const said = await page.locator("#status").textContent();
  yes(/the most it holds/.test(said) && (await whole(page, "#status")), "a save that fails says why on a phone, all of it", { said, whole: await whole(page, "#status") });
  // The guide, where somebody new to a pad can find it.
  await page.locator("#side-toggle").click();
  const links = page.locator('a[href="/help"]:visible');
  yes((await links.count()) === 1, "and Help is under the files there");
  // The word itself, not its beginning: "Esc" is not in "Escape" to somebody
  // who says "press Esc" to their computer.
  const names = await page.locator(".term-keys .term-key").evaluateAll((all) => all.map((b) => [b.textContent, b.getAttribute("aria-label") || b.title]));
  yes(names.length > 4 && names.every(([shown, name]) => !/\w/.test(shown) || name.split(/[^\w-]+/).includes(shown)), "each key of the row a phone's keyboard lacks is called what is written on it", names);
  await page.context().close();
  refused = null;
});

await part("an iPhone", async () => {
  const page = await open({ ...PHONE, userAgent: IPHONE });
  await page.goto(`${ORIGIN}/quiet-ember-moon`);
  await editing(page);
  const keyboard = page.locator(".iPadShowKeyboard");
  await keyboard.waitFor({ state: "attached" });
  await sleep(500);
  yes((await keyboard.getAttribute("aria-label")) === "Show the keyboard, to type in the editor", "the editor's button for an iPhone's keyboard has a name", await keyboard.getAttribute("aria-label"));
  await page.context().close();
});

// ---- the guide -------------------------------------------------------------------------

await part("the guide", async () => {
  const page = await open();
  await page.goto(`${ORIGIN}/help`);
  const last = page.locator("main h2, main h3").last();
  await last.waitFor();
  const id = await last.getAttribute("id");
  await page.goto("about:blank");
  await page.goto(`${ORIGIN}/help#${id}`);
  await last.waitFor();
  yes(await until(() => last.evaluate((h) => h.getBoundingClientRect().top < innerHeight), 3000), "a reload of the guide opens it at the section it was at", id);
  const before = errors.length;
  await page.goto("about:blank");
  await page.goto(`${ORIGIN}/help#100%`);
  await last.waitFor();
  yes(errors.length === before, "and an address with a stray % after the # is a guide all the same", errors.slice(before));
  await page.context().close();
});

// ---- an account ---------------------------------------------------------------------------

const mei = await open();
await part("signing in", async () => {
  await mei.goto(`${ORIGIN}/dashboard`);
  await mei.locator("a.provider-github").click();
  await mei.getByRole("heading", { name: "No pads yet" }).waitFor();
  await mei.goto(`${ORIGIN}/pricing`);
  await mei.locator(".account-button").click();
  yes((await mei.locator('#account-menu a[href="/dashboard"]').count()) === 1 && (await mei.locator('.page-foot a[href="/dashboard"]').count()) === 1, "every account page has a way back to Your pads");
});

const names = mei.locator(".name-dialog");
await part("a first pad", async () => {
  await mei.goto(`${ORIGIN}/dashboard`);
  const first = mei.getByRole("button", { name: "Make your first pad" });
  await first.click();
  const field = names.locator("input");
  await field.fill("notes");
  await mei.keyboard.press("Home");
  await mei.keyboard.type("My ");
  yes((await field.inputValue()) === "my-notes", "a name typed into at its start is typed there", await field.inputValue());
  // The question to the server lost: not a reason to make nothing.
  await mei.route("**/api/my/names/**", (route) => route.abort());
  await field.fill("notes-of-mine");
  await sleep(700);
  yes(await names.locator(".btn-primary").isEnabled(), "a name that could not be checked can still be asked for", await names.locator(".name-dialog-said").textContent());
  await mei.unroute("**/api/my/names/**");
  await mei.route("**/api/my/pads", async (route) => {
    if (route.request().method() === "POST") await sleep(1200);
    await route.continue();
  });
  await names.locator(".btn-primary").click({ timeout: 2000 }).catch(() => names.getByRole("button", { name: "Cancel" }).click());
  yes(await until(async () => (await first.getAttribute("aria-busy").catch(() => null)) === "true", 1000), "the button that makes the first pad says it is making it");
  await mei.waitForURL(/\/notes-of-mine$/, { timeout: 8000 });
  await mei.unroute("**/api/my/pads");
});

await part("names used up", async () => {
  await mei.goto(`${ORIGIN}/dashboard`);
  await mei.locator("#new-pad").click();
  const said = await names.locator(".name-dialog-places").textContent();
  yes(!/1 pads/.test(said) && /1 of 1/.test(said) && /delete/i.test(said), "with its one name used, an account is told so in words that hold for one, and what to do", said);
  await names.getByRole("button", { name: "Cancel" }).click();
});

await part("a copy called off", async () => {
  await fetch(`http://127.0.0.1:${RELAY_PORT}/api/pad/amber-copy-me/files/a.txt`, { method: "PUT", body: "alpha\n" });
  const pads = async () => (await (await mei.request.get(`${ORIGIN}/api/my/pads`)).json()).length;
  const before = await pads();
  await mei.route("**/api/pad/amber-copy-me**", async (route) => (await sleep(1200), route.continue()));
  await mei.goto(`${ORIGIN}/dashboard`);
  await mei.locator("#copy-pad").click();
  const dialog = mei.locator("dialog[open]");
  await dialog.locator("input").fill("amber-copy-me");
  await dialog.getByRole("button", { name: "Make a copy" }).click();
  await sleep(300);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await sleep(2500);
  yes((await mei.locator("dialog[open]").count()) === 0 && (await pads()) === before && mei.url().endsWith("/dashboard"), "a copy cancelled while it is being read is not made, and asks nothing more", await mei.locator("dialog[open]").allTextContents());
  if (await mei.locator("dialog[open]").count()) await mei.keyboard.press("Escape");
  await mei.unroute("**/api/pad/amber-copy-me**");
});

// ---- paying ------------------------------------------------------------------------------------

await part("a payment being confirmed", async () => {
  const now = () => Math.floor(Date.now() / 1000);
  let status = "created";
  await mei.route("**/api/billing", (route) => {
    const payment = { reference: "ajar-1", status, amount: 9900, days: 30, created: now() - 30, expires: now() + 1500, paid_at: status === "paid" ? now() : null, payment_id: status === "paid" ? "pay_1" : null, until: status === "paid" ? now() + 30 * 86_400 : null, url: null };
    return route.fulfill({ json: { available: true, test: false, price: { amount: 9900, currency: "INR", days: 30 }, signed_in: true, plan: status === "paid" ? "paid" : "free", listed: false, paid_until: payment.until, now: now(), refusal: null, payments: [payment] } });
  });
  await mei.goto(`${ORIGIN}/pricing?payment=ajar-1`);
  await mei.getByRole("heading", { name: /Confirming your payment/ }).waitFor();
  await mei.evaluate(() => {
    window.redrawn = 0;
    new MutationObserver((all) => (window.redrawn += all.length)).observe(document.querySelector(".pay-outcome"), { childList: true, subtree: true, characterData: true });
  });
  await sleep(7000);
  const redrawn = await mei.evaluate(() => window.redrawn);
  yes(redrawn === 0, "a payment being confirmed is said once, not read out again each time it is asked after", `${redrawn} times in seven seconds`);
  status = "paid";
  await mei.getByRole("heading", { name: /Payment received/ }).waitFor();
  yes(!mei.url().includes("payment="), "and once it is in, a reload does not thank them for it again", mei.url());
  await mei.unroute("**/api/billing");
});

// ---- a pad -----------------------------------------------------------------------------------------

await part("sharing with the clipboard refused", async () => {
  const page = await open();
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new DOMException("refused", "NotAllowedError")) } }));
  await page.goto(`${ORIGIN}/amber-copy-me`);
  await editing(page);
  yes((await page.locator('.workspace-actions a[href="/help"]:visible').count()) === 1, "a pad's page has Help in its header");
  await page.locator("#share").click();
  const about = await page.locator(".share-dialog").innerText();
  yes(!/copied already/.test(about) && (await page.locator(".share-url").inputValue()) === `${ORIGIN}/amber-copy-me`, "Share says the link is copied only when it is, and shows the whole of it", about.replace(/\s+/g, " ").slice(0, 160));
  // Text selected in the field and let go past the edge of the dialog: not a
  // click on what is behind it.
  const box = await page.locator(".share-url").boundingBox();
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(8, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await sleep(200);
  yes((await page.locator(".share-dialog").count()) === 1, "a drag that begins in a dialog and ends outside it does not close it");
  await page.context().close();
});

await part("a pad's files and keys", async () => {
  await fetch(`http://127.0.0.1:${RELAY_PORT}/api/pad/amber-two-files/files/README.md`, { method: "PUT", body: "# Notes\n" });
  await fetch(`http://127.0.0.1:${RELAY_PORT}/api/pad/amber-two-files/files/b.py`, { method: "PUT", body: "b = 1\n" });
  const page = await open();
  await page.goto(`${ORIGIN}/amber-two-files`);
  await editing(page);
  const file = (path) => page.locator("#files").getByRole("treeitem", { name: new RegExp(`^${path.replace(".", "\\.")}`) }).or(page.locator(`#files [data-path="${path}"]`)).first();
  await file("README.md").click();
  await page.locator("#markdown-view").waitFor({ state: "visible" });
  const formatted = () => page.locator(".md-view:visible").count();
  const was = await formatted();
  await page.locator("#terminal .xterm-helper-textarea").focus();
  await page.keyboard.press("Control+Shift+V");
  await sleep(500);
  yes((await formatted()) === was, "Ctrl-Shift-V in the terminal is paste, and leaves the Markdown file above it as it was");
  let native = 0;
  page.on("dialog", (d) => (native++, d.dismiss()));
  await page.getByRole("button", { name: /^Delete b\.py/ }).click({ force: true });
  const question = page.locator("dialog[open]");
  const asked = await question.waitFor({ timeout: 3000 }).then(() => true, () => false);
  yes(asked && native === 0, "deleting a file is asked about in the page's own words, not in the browser's box");
  if (asked) {
    await question.getByRole("button", { name: "Cancel" }).click();
    await sleep(300);
    yes((await file("b.py").count()) === 1, "Cancel keeps it");
    await page.getByRole("button", { name: /^Delete b\.py/ }).click({ force: true });
    await question.getByRole("button", { name: "Delete", exact: true }).click();
    yes(await until(async () => (await fetch(`http://127.0.0.1:${RELAY_PORT}/api/pad/amber-two-files/files/b.py`)).status === 404), "and Delete deletes it");
  }
  const strip = await page.locator('[role="tablist"]').evaluateAll((all) => all.map((list) => [...list.querySelectorAll("*")].filter((e) => !e.closest("[aria-hidden=true]") && (e.tabIndex >= 0 || e.tagName === "BUTTON") && e.getAttribute("role") !== "tab").length));
  yes(strip.length > 0 && strip.every((n) => n === 0), "a list of editor tabs holds nothing but tabs, to a screen reader", strip);
  await page.context().close();
});

yes(errors.length === 0, "nothing threw on any page", errors);

await browser.close();
relay.kill();
server.close();
provider.close();
server.closeAllConnections();
provider.closeAllConnections();
await rm(dir, { recursive: true, force: true });
console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL"));
console.log(failed.length ? `\n${failed.length} failed` : "\nthe pad's pages do as they say");
process.exit(failed.length ? 1 : 0);
