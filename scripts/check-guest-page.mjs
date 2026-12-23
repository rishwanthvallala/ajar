#!/usr/bin/env node
// What the guest's page does to the person at it: what it takes out of their
// hands, what it leaves unsaid, and what somebody else in the session can do
// to it. Written for the review of 23 December 2026, each item for something
// that review saw go wrong; against the page before it, every one that names
// a behaviour fails (docs/dev/testing.md).
//
// The page is opened from the relay itself, with no front before it, since the
// policy a self-hosted relay sends with its page is one of the things checked.
//
// Needs `npm run build:ajar` and `cargo build` first. `WEB_DIST` and
// `RELAY_BIN` point it at another build.
//
//   node scripts/check-guest-page.mjs

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

import { fail, finish, Guest, linkOf, ok, Procs, sleep, startAgentInPanel, waitForHealth } from "./lib/wire.mjs";

const { chromium } = createRequire(new URL("../web/package.json", import.meta.url))("playwright");

const PORT = 8861;
const RELAY = `http://127.0.0.1:${PORT}`;
const WEB = process.env.WEB_DIST ?? "web/dist";
const RELAY_BIN = process.env.RELAY_BIN ?? "target/debug/ajar-relay";
const SAVE = process.platform === "darwin" ? "Meta+s" : "Control+s";

const procs = new Procs();
let workdir;

async function until(fn, timeoutMs = 10_000, every = 50) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  return last;
}

function check(cond, msg, detail = "") {
  if (cond) ok(msg);
  else fail(`${msg}${detail ? ` — ${detail}` : ""}`);
  return cond;
}

/** One part of the run: what goes wrong in it is said, and the next still runs. */
async function part(name, run) {
  try {
    await run();
  } catch (e) {
    fail(`${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

const row = (page, path) => page.locator(`.tree-row[data-path="${path}"]`);
const toasts = (page) => page.locator(".toast").allTextContents();
const said = (page, pattern, timeoutMs = 8000) => until(async () => (await toasts(page)).find((t) => pattern.test(t)) ?? null, timeoutMs);
/** What has the keyboard, in a few words. */
const focus = (page) =>
  page.evaluate(() => {
    const at = document.activeElement;
    const near = at?.closest?.("[data-path]")?.dataset.path;
    return near ? `row ${near}` : at?.closest?.(".tab-wrap") ? `tab ${at.closest(".tab-wrap").textContent.replace(/×$/, "").trim()}` : at?.closest?.(".term") ? "terminal" : `${at?.tagName}.${at?.className ?? ""}`;
  });
const tabNames = (page) => page.locator("#tabs .tab").evaluateAll((all) => all.map((t) => t.textContent.trim() + (t.classList.contains("active") ? "*" : "")));

async function guestPage(browser, link, name, { before, ...options } = {}) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...options });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  page.on("console", (m) => /Content Security Policy/i.test(m.text()) && page.errors.push(m.text().slice(0, 200)));
  if (before) await page.addInitScript(before);
  await page.goto(`${RELAY}/j/${link.session}#k=${link.key}`);
  await page.fill("#name", name);
  await page.click("#join button[type=submit]");
  await page.locator(".term.shown .xterm").first().waitFor({ timeout: 20_000 });
  return page;
}

async function main() {
  if (!existsSync(join(WEB, "index.html"))) throw new Error(`${WEB} is missing — run \`npm run build:ajar\` first`);
  const base = await mkdtemp(join(tmpdir(), "ajar-guest-page-"));
  workdir = join(base, "project");
  await mkdir(workdir, { recursive: true });
  const wide = `| | ${Array.from({ length: 24 }, (_, i) => `column ${i}`).join(" | ")} |\n|${"---|".repeat(25)}\n| a | ${"cell | ".repeat(24)}\n`;
  const files = {
    "a.txt": "alpha\n",
    "b.txt": "beta\n",
    "c.txt": "gamma\n",
    "one.py": "alpha = 1\n",
    "two.py": "alpha = 2\n",
    "README.md": `# Notes\n\n<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="200" height="200" usemap="#m" alt="a picture"><map name="m"><area shape="rect" coords="0,0,200,200" href="https://evil.example/login"></map>\n\n${wide}\n\`\`\`\n${"long ".repeat(200)}\n\`\`\`\n`,
  };
  for (const [path, text] of Object.entries(files)) await writeFile(join(workdir, path), text);
  await writeFile(join(workdir, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));

  const relay = procs.start(RELAY_BIN, ["--bind", `127.0.0.1:${PORT}`, "--web", WEB, "--pad-dir", join(base, "pads"), "--accounts-db", join(base, "accounts.db")], "relay");
  await waitForHealth(RELAY);
  await sleep(200);
  if (relay.exitCode !== null) throw new Error(`the relay exited at start:\n${relay.output}`);
  const agent = startAgentInPanel(procs, [workdir, "--relay", RELAY, "--name", "hosty"]);
  const link = await linkOf(agent, 20_000);
  const browser = await chromium.launch({ channel: process.env.AJAR_BROWSER_CHANNEL || process.env.PAD_BROWSER_CHANNEL || undefined, headless: true });

  // ---- a relay with no front ------------------------------------------------------
  const policy = (await fetch(RELAY)).headers.get("content-security-policy") ?? "";
  check(/script-src 'self' 'wasm-unsafe-eval'/.test(policy) && /connect-src 'self' ws: wss:/.test(policy), "the relay sends a policy with its page: its own scripts, and a socket to itself", JSON.stringify(policy));

  // ---- a browser that keeps nothing ------------------------------------------------
  await part("no storage", async () => {
    const page = await guestPage(browser, link, "nia", {
      before: () => Object.defineProperty(window, "localStorage", { get: () => { throw new DOMException("denied", "SecurityError"); } }),
    }).catch((e) => (fail(`a browser that refuses the page its storage can still join — ${e.message.split("\n")[0]}`), null));
    if (!page) return;
    ok("a browser that refuses the page its storage can still join");
    await page.context().close();
  });

  const ana = await guestPage(browser, link, "ana");
  check((await ana.title()) === "project · ajar", "the browser's tab says which session it is", JSON.stringify(await ana.title()));

  check((await ana.locator('.workspace-actions a[href="/help"]:visible').count()) === 1, "the guide is a link in the header: somebody sent straight here has seen no other page");

  // ---- the people here ---------------------------------------------------------------
  await part("names", async () => {
    // What a guest is called is whatever they say. A quote in it ended the
    // attribute the page put it in.
    const names = ['"hidden="', '"onmouseover="window.pwn=1', "bo\u202eb\nsmith"];
    const others = names.map((name) => new Guest(`ws://127.0.0.1:${PORT}/ws`, link.session, name, link.key));
    for (const g of others) await g.connect();
    await until(async () => (await ana.locator("#people [role=listitem]").count()) >= 5);
    await sleep(300);
    const chips = await ana.locator("#people [role=listitem]").evaluateAll((all) =>
      all.map((c) => ({ title: c.title, shown: c.checkVisibility(), odd: c.getAttributeNames().filter((a) => !["class", "role", "title", "data-id"].includes(a)) })));
    check(
      chips.every((c) => c.shown && c.odd.length === 0) && chips.some((c) => c.title === '"hidden="') && chips.some((c) => c.title === '"onmouseover="window.pwn=1'),
      "a name with quotes in it is a name, and cannot hide its owner or carry a script",
      JSON.stringify(chips),
    );
    check(chips.some((c) => /^bo b smith$/.test(c.title)), "and one with a line break and a text direction in it is one line", JSON.stringify(chips.map((c) => c.title)));
    for (const g of others) g.close();
  });

  // ---- the terminals -------------------------------------------------------------------
  await part("split", async () => {
    await until(async () => (await tabNames(ana)).length === 1);
    await ana.click("#split");
    const two = await until(async () => (await ana.locator(".term.shown").count()) === 2, 8000);
    const names = await tabNames(ana);
    check(two && names.length === 2, "Split with one terminal opens a second beside it, not an empty half", `${await ana.locator(".term.shown").count()} shown, tabs ${JSON.stringify(names)}`);
    await ana.click("#split");
    check(await until(async () => (await ana.locator(".term.shown").count()) === 1), "and Split again shows one");
  });

  const bo = new Guest(`ws://127.0.0.1:${PORT}/ws`, link.session, "bo", link.key);
  await bo.connect();
  await part("somebody else's terminal", async () => {
    await ana.locator(".term.shown .xterm").first().click();
    const mine = (await tabNames(ana)).find((t) => t.endsWith("*"));
    const before = (await tabNames(ana)).length;
    await sleep(800);
    await ana.keyboard.type("touch typed-");
    bo.openPty();
    await until(async () => (await tabNames(ana)).length === before + 1);
    await sleep(300);
    await ana.keyboard.type("whole.txt\r");
    const whole = await until(() => existsSync(join(workdir, "typed-whole.txt")), 6000);
    const now = await tabNames(ana);
    check(now.includes(mine) && whole, "a terminal somebody else opens takes neither the screen nor the keyboard: a command half typed is typed out where it was begun", `tabs ${JSON.stringify(now)}, the command ${whole ? "ran" : "did not run whole"}`);
    const fresh = ana.locator("#tabs .tab", { hasText: "new" });
    check((await fresh.count()) === 1, "its tab is marked new");
    await fresh.first().click({ timeout: 2000 }).catch(() => {});
    check((await ana.locator("#tabs .tab", { hasText: "new" }).count()) === 0 && (await focus(ana)) === "terminal", "until it is looked at");
  });

  await part("the keyboard on a tab", async () => {
    const theirs = [...bo.ptys.keys()];
    await ana.locator("#tabs .tab").first().focus();
    const was = await focus(ana);
    bo.reportPresence(theirs[0]);
    await until(async () => (await ana.locator("#tabs .watchers", { hasText: "bo" }).count()) > 0);
    bo.reportPresence(theirs.at(-1));
    await sleep(500);
    const is = await focus(ana);
    check(/^tab /.test(was) && /^tab /.test(is) && is.split(",")[0].replace("also here", "").trim().startsWith(was.split(",")[0].trim().slice(0, 14)), "the keyboard stays on a terminal's tab while other people change terminals", `${was} → ${is}`);
  });

  // ---- a key that is a terminal's, and one that is the browser's -----------------------
  await part("keys", async () => {
    await row(ana, "README.md").click();
    await ana.locator("#markdown-view").waitFor({ state: "visible" });
    const formatted = () => ana.locator(".md-view:visible").count();
    const was = await formatted();
    await ana.locator(".term.shown .xterm").first().click();
    await ana.keyboard.press("Control+Shift+V");
    await sleep(500);
    check((await formatted()) === was, "Ctrl-Shift-V in a terminal is paste, and leaves the Markdown file open above it as it was");
    await row(ana, "a.txt").click();
    await ana.locator("#viewer .view-line", { hasText: "alpha" }).first().waitFor({ timeout: 15_000 });
    await ana.locator("#viewer .view-line").first().click();
    // The page may answer the key only by keeping it from the browser, whose
    // own Save is of a web page.
    const kept = await ana.evaluate((mac) => {
      const e = new KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true });
      document.activeElement.dispatchEvent(e);
      return e.defaultPrevented;
    }, SAVE.startsWith("Meta"));
    check(kept && (await said(ana, /saved/i, 2000)), "the key for Save says what is saved, and does not save a web page", `${kept ? "kept from the browser" : "left to the browser"}, said ${JSON.stringify(await toasts(ana))}`);
  });

  // ---- a Markdown file ---------------------------------------------------------------------
  await part("Markdown", async () => {
    await row(ana, "README.md").click();
    if (!(await ana.locator(".md-view:visible").count())) await ana.locator("#markdown-view").click();
    const pane = ana.locator(".md-view:visible");
    await pane.locator("table").waitFor();
    await sleep(500);
    const found = await pane.evaluate((el) => ({
      areas: el.querySelectorAll("map, area, [usemap]").length,
      stops: [...el.querySelectorAll("pre, .md-table")].filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.tabIndex),
      empty: [...el.querySelectorAll("th")].filter((th) => !th.textContent.trim()).length,
    }));
    check(found.areas === 0, "a picture in it cannot be a link that nothing marks as one", `${found.areas} map elements`);
    check(found.stops.length === 2 && found.stops.every((t) => t === 0), "code and a table wider than the page can be scrolled from the keyboard", JSON.stringify(found.stops));
    check(found.empty === 0, "and an empty corner of a table is not a heading");
  });

  // ---- what cannot be opened -----------------------------------------------------------------
  await part("a binary file", async () => {
    await row(ana, "blob.bin").click();
    const button = ana.locator("#viewer").getByRole("button", { name: /download/i });
    const there = await button.first().waitFor({ timeout: 4000 }).then(() => true, () => false);
    check(there && /binary|not text/i.test(await ana.locator("#viewer").innerText()), "a file the editor cannot open says so in its place, and can be downloaded from there", JSON.stringify((await ana.locator("#viewer").innerText()).slice(0, 160)));
  });

  // ---- the files, by keyboard ------------------------------------------------------------------
  await part("the files", async () => {
    await row(ana, "b.txt").focus();
    await ana.keyboard.press("Shift+F10");
    await ana.getByRole("menuitem", { name: /^Download/ }).first().click();
    await sleep(300);
    check((await focus(ana)) === "row b.txt", "after something chosen from a row's menu, the keyboard is back on the row", await focus(ana));

    await row(ana, "b.txt").focus();
    await ana.keyboard.press("Delete");
    const question = ana.locator("dialog[open]");
    await question.waitFor();
    await question.getByRole("button", { name: "Delete", exact: true }).click();
    await until(() => !existsSync(join(workdir, "b.txt")));
    await until(async () => (await row(ana, "b.txt").count()) === 0);
    await sleep(200);
    check((await focus(ana)) === "row blob.bin", "a file deleted by keyboard leaves the keyboard on the next one", await focus(ana));

    await ana.keyboard.press("F2");
    await ana.locator(".name-input").fill("c.txt");
    const invalid = await until(() => ana.locator(".name-input").getAttribute("aria-invalid"), 2000);
    check(invalid === "true", "a name that is taken is marked wrong for a screen reader too", JSON.stringify(invalid));
    await ana.keyboard.press("Escape");
  });

  // ---- a search, while the folder changes ----------------------------------------------------------
  await part("search", async () => {
    await ana.locator("#sidebar .search-toggle").click();
    await ana.getByRole("searchbox", { name: "Search query" }).fill("alpha");
    await until(async () => (await ana.locator(".search-hit").count()) >= 3);
    await ana.locator(".search-hit").nth(1).focus();
    const at = await ana.evaluate(() => document.activeElement.textContent);
    await ana.evaluate(() => {
      window.fewest = Infinity;
      const count = () => (window.fewest = Math.min(window.fewest, document.querySelectorAll(".search-hit").length));
      new MutationObserver(count).observe(document.getElementById("project-search"), { childList: true, subtree: true });
    });
    await writeFile(join(workdir, "zeta.py"), "alpha = 26\n");
    const more = await until(async () => (await ana.locator(".search-hit").count()) >= 4, 8000);
    const { fewest, on } = await ana.evaluate(() => ({ fewest: window.fewest, on: document.activeElement.textContent }));
    check(more && fewest >= 3, "what a search found stays on screen while the folder changes, and what is new joins it", `${await ana.locator(".search-hit").count()} at the end, ${fewest} at the fewest`);
    check(on === at, "and the keyboard stays on the result it was on", `${JSON.stringify(at)} → ${JSON.stringify(on?.slice(0, 60))}`);
    await ana.getByRole("button", { name: "Back to files" }).click();
  });

  // ---- sending files --------------------------------------------------------------------------------------
  await part("an upload", async () => {
    // The last is made on the host while the one before is on its way: never
    // asked about, so never replaced.
    const [chooser] = await Promise.all([ana.waitForEvent("filechooser"), ana.getByRole("button", { name: "Upload files", exact: true }).click()]);
    await chooser.setFiles([
      { name: "small.txt", mimeType: "text/plain", buffer: Buffer.from("small\n") },
      { name: "large.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(30_000_000, 1) },
      { name: "made-later.txt", mimeType: "text/plain", buffer: Buffer.from("from the guest\n") },
    ]);
    // To be seen, not only heard: from the second file on it was only read out.
    const saidSo = await until(async () => (await ana.locator(".toast:not(.vh)", { hasText: "Uploading large.bin (2 of 3)" }).count()) === 1, 4000);
    await writeFile(join(workdir, "made-later.txt"), "made on the host\n");
    await until(() => existsSync(join(workdir, "large.bin")), 30_000);
    const refused = await said(ana, /made-later\.txt/, 10_000);
    await sleep(500);
    check((await readFile(join(workdir, "made-later.txt"), "utf8")) === "made on the host\n", "a file made on the host while an upload is on its way is not written over", `said ${JSON.stringify(refused)}`);
    check(saidSo, "and an upload says, on screen, which file it is at", JSON.stringify(await toasts(ana)));
  });

  // ---- a phone -------------------------------------------------------------------------------------------------
  await part("a phone", async () => {
    const phone = await guestPage(browser, link, "pam", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    // The word itself, not its beginning: "Esc" is not in "Escape" to somebody
    // who says "press Esc" to their computer.
    const names = await phone.locator(".term-keys .term-key").evaluateAll((all) => all.map((b) => [b.textContent, b.getAttribute("aria-label") || b.title]));
    check(names.length > 4 && names.every(([shown, name]) => !/\w/.test(shown) || name.split(/[^\w-]+/).includes(shown)), "each key of a phone's row is called what is written on it", JSON.stringify(names));
    // The name and the status share the width between the buttons, one over
    // the other, and nothing is pushed off the side.
    const head = await phone.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const name = document.getElementById("workspace");
      return { cut: name.scrollWidth > name.clientWidth, under: box(".connection-status").top >= box("#workspace").bottom - 4, over: Math.max(...[...document.querySelectorAll(".workspace-head > *")].map((e) => e.getBoundingClientRect().right)) - innerWidth };
    });
    check(!head.cut && head.under && head.over <= 0, "a phone's header has room for the folder's name, over the status", JSON.stringify(head));
    await phone.locator("#side-toggle").click();
    check((await phone.locator('a[href="/help"]:visible').count()) === 1, "and the guide is under the files there");
    await phone.context().close();
  });

  // ---- the guide -------------------------------------------------------------------------------------------------------
  await part("the guide", async () => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${RELAY}/help`);
    const id = await page.locator(".md-body h2").last().getAttribute("id");
    await page.goto("about:blank");
    // As a link followed in it leaves the address, and then a reload.
    await page.goto(`${RELAY}/help#${id}`);
    await page.locator(".md-body h2").last().waitFor();
    const shown = await until(() => page.locator(".md-body h2").last().evaluate((h) => h.getBoundingClientRect().top < innerHeight), 3000);
    check(shown, "a reload of the guide opens it at the section it was at", id);
    await page.goto("about:blank");
    await page.goto(`${RELAY}/help#100%`);
    await page.locator(".md-body h2").first().waitFor({ timeout: 5000 }).catch(() => {});
    check(errors.length === 0 && (await page.locator(".md-body h2").count()) > 0, "and an address with a stray % after the # is a guide all the same", JSON.stringify(errors));
    await context.close();
  });

  check(ana.errors.length === 0, "nothing threw, and the relay's policy refused nothing, on the page that did all this", JSON.stringify(ana.errors));

  // ---- the end --------------------------------------------------------------------------------------------------------------
  await part("the host gone", async () => {
    // Asked for, and the host stopped before it could answer.
    process.kill(Number(await hostPid(agent)), "SIGSTOP");
    await row(ana, "c.txt").hover();
    await row(ana, "c.txt").getByRole("button", { name: /^Download/ }).click();
    await sleep(300);
    process.kill(Number(await hostPid(agent)), "SIGKILL");
    const lost = await said(ana, /not downloaded.*c\.txt/i, 20_000);
    check(lost, "a download the host left in the middle of is said to be lost", JSON.stringify(await toasts(ana)));
  });

  await part("the end of a session", async () => {
    const other = join(base, "other");
    await mkdir(other);
    await writeFile(join(other, "a.txt"), "alpha\n");
    const host = startAgentInPanel(procs, [other, "--relay", RELAY, "--name", "hosty"], "a second host");
    const eve = await guestPage(browser, await linkOf(host, 20_000), "eve");
    await row(eve, "a.txt").hover();
    await row(eve, "a.txt").getByRole("button", { name: /^Download/ }).click();
    const last = await said(eve, /./);
    host.press("\x03");
    await eve.locator(".gate, .joinbox, h1", { hasText: /ended/i }).first().waitFor({ timeout: 10_000 });
    const left = await toasts(eve);
    check(last && left.length === 0, "nothing the session said is left on the page that says it has ended", JSON.stringify({ last, left }));
  });

  bo.close();
  await browser.close();
  await rm(base, { recursive: true, force: true });
}

/** The agent itself: what `startAgentInPanel` starts is the terminal around it. */
async function hostPid(agent) {
  const { execFileSync } = await import("node:child_process");
  return execFileSync("pgrep", ["-P", String(agent.pid)]).toString().trim().split("\n")[0];
}

main()
  .catch((e) => fail(String(e?.stack ?? e)))
  .then(() => finish(procs, "the guest's page keeps its hands off the guest"));
