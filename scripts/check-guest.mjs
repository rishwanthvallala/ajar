#!/usr/bin/env node
// The session client, in a real browser, through the things that go wrong
// around it: a blip on the guest's own connection, Back out of the
// back/forward cache, the relay restarting, the host away and away too long,
// a connection that goes quiet, other guests arriving and leaving, files the editor cannot safely edit, and a terminal
// the host refuses.
//
// Each of these was found broken by putting a browser through it, in the
// review of 7 October; the wire-level suites passed throughout. So this drives
// web/dist, served by a real relay, with a real agent.
//
// Needs `npm run build:ajar` and `cargo build` first.
//
//   node scripts/check-guest.mjs

import { connect, createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

import { fail, finish, Guest, linkOf, ok, Procs, sleep, startAgentInPanel, waitForHealth } from "./lib/wire.mjs";

const { chromium } = createRequire(new URL("../web/package.json", import.meta.url))("playwright");

const PORT = 8841;
const GUEST_PORT = 8842;
const AGENT_PORT = 8843;
const LAG_PORT = 8844;
const QUIET_PORT = 8845;
const RELAY = `http://127.0.0.1:${PORT}`;
/** Guests load the page through their own hop, so their socket can be cut. */
const GUEST = `http://127.0.0.1:${GUEST_PORT}`;
const START = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";

const procs = new Procs();
let workdir;
const browsers = [];

/**
 * A hop that can be cut — every connection through it dropped, new ones
 * refused — or stalled: one way's bytes dropped while both ends still think
 * the connection is up, as on a network that has gone without telling either
 * of them. "up" is toward the target, "down" back from it.
 */
function cuttableProxy(listenPort, targetPort) {
  const live = new Set();
  let cut = false;
  const stalled = { up: false, down: false };
  const server = createServer((down) => {
    if (cut) return void down.destroy();
    const up = connect(targetPort, "127.0.0.1");
    const pair = { down, up };
    live.add(pair);
    const end = () => {
      down.destroy();
      up.destroy();
      live.delete(pair);
    };
    down.on("error", end).on("close", end);
    up.on("error", end).on("close", end);
    down.on("data", (bytes) => stalled.up || up.write(bytes));
    up.on("data", (bytes) => stalled.down || down.write(bytes));
  });
  return {
    listen: () => new Promise((r) => server.listen(listenPort, "127.0.0.1", r)),
    cut() {
      cut = true;
      for (const { down, up } of live) {
        down.destroy();
        up.destroy();
      }
      live.clear();
    },
    stall(way) {
      stalled[way] = true;
    },
    restore() {
      cut = false;
      stalled.up = stalled.down = false;
    },
    close: () => server.close(),
  };
}

/**
 * A hop that delays everything by `ms` each way, in order — a guest far away.
 *
 * In order by one queue and one timer. It was a timer per chunk, its delay
 * `at - Date.now()` read a moment after `at` was: across a millisecond's turn
 * that was 249 where the chunk before had 250, Node keeps timers of different
 * lengths in different lists, and two due in the same millisecond could go
 * out the wrong way round. A module's bytes reordered parse as nonsense —
 * "the editor did not load: SyntaxError: Unexpected token ':'", then '{' on
 * the Mac — opening ro.txt through here on CI: 11 October twice, 17 October
 * on both at once.
 */
function laggyProxy(listenPort, targetPort, ms) {
  const server = createServer((down) => {
    const up = connect(targetPort, "127.0.0.1");
    const lag = (from, to) => {
      const queue = [];
      let timer = null;
      const pump = () => {
        timer = null;
        const now = Date.now();
        while (queue.length && queue[0].at <= now) {
          const { chunk } = queue.shift();
          if (to.writable) to.write(chunk);
        }
        if (queue.length) timer = setTimeout(pump, queue[0].at - now);
      };
      from.on("data", (chunk) => {
        queue.push({ at: Date.now() + ms, chunk });
        timer ??= setTimeout(pump, ms);
      });
    };
    lag(down, up);
    lag(up, down);
    const end = () => {
      down.destroy();
      up.destroy();
    };
    down.on("error", end).on("close", end);
    up.on("error", end).on("close", end);
  });
  return {
    listen: () => new Promise((r) => server.listen(listenPort, "127.0.0.1", r)),
    close: () => server.close(),
  };
}

/** What the editor shows, for a file short enough to be all on screen. */
function editorText(page) {
  return page.evaluate(() => {
    const lines = [...document.querySelectorAll("#viewer .view-lines .view-line")];
    lines.sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top));
    return lines.map((l) => l.textContent.replace(/\u00a0/g, " ")).join("\n");
  });
}

async function until(fn, timeoutMs = 10_000, every = 100) {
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

async function startRelay() {
  const relay = procs.start("target/debug/ajar-relay", ["--bind", `127.0.0.1:${PORT}`, "--web", "web/dist"], "relay");
  await waitForHealth(RELAY);
  // Something else already on the port would have answered that health
  // check, and every result below would be about a different binary.
  await sleep(200);
  if (relay.exitCode !== null) throw new Error(`the relay exited at start:\n${relay.output}`);
  return relay;
}

async function guestPage(browser, link, name, viewport = { width: 1400, height: 800 }) {
  const page = await browser.newPage({ viewport });
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  await page.addInitScript(() => {
    window.__restored = 0;
    addEventListener("pageshow", (e) => {
      if (e.persisted) window.__restored += 1;
    });
  });
  await page.goto(`${GUEST}/j/${link.session}#k=${link.key}`);
  await page.fill("#name", name);
  await page.click("#join button[type=submit]");
  await page.locator(".term.shown .xterm").first().waitFor({ timeout: 20_000 });
  return page;
}

/** Open a file and wait until it is bound for editing, or shown if it cannot be. */
async function open(page, path, { editable = true } = {}) {
  await page.locator(`.tree-row[data-path="${path}"]`).click();
  if (editable) {
    await page.waitForFunction((p) => document.getElementById("viewer")?.dataset.editing === p, path, { timeout: 15_000 }).catch(async (e) => {
      // What the page was showing instead, so a failure here says why.
      const seen = await page.evaluate(() => ({
        status: document.getElementById("status")?.textContent,
        title: document.getElementById("viewer-title")?.textContent,
        active: document.querySelector(".tree-row.active")?.dataset.path,
      }));
      throw new Error(`${path} was not opened for editing: ${JSON.stringify({ ...seen, errors: page.errors })}\n${e.message}`);
    });
  } else {
    // What the title then says is for the caller to check.
    await page.waitForFunction((p) => document.getElementById("viewer-title")?.textContent?.startsWith(`${p} ·`), path, { timeout: 8000 }).catch(() => {});
  }
}

/** The first line on screen and the cursor's line, read off the editor. */
async function where(page) {
  await focusEditor(page);
  await sleep(100);
  return page.evaluate(() => {
    const ed = document.querySelector("#viewer .monaco-editor");
    if (!ed) return null;
    const box = ed.getBoundingClientRect();
    const shown = [...ed.querySelectorAll(".line-numbers")]
      .map((n) => ({ n: Number(n.textContent), r: n.getBoundingClientRect() }))
      .filter((x) => x.n > 0 && x.r.bottom > box.top + 2 && x.r.top < box.bottom)
      .sort((a, b) => a.r.top - b.r.top);
    const active = ed.querySelector(".line-numbers.active-line-number");
    return { top: shown[0]?.n ?? null, cursor: active ? Number(active.textContent) : null };
  });
}

/** Focus the editor without moving its cursor. Monaco 0.56 takes keys through an edit context where the browser has one. */
async function focusEditor(page) {
  await page.evaluate(() => {
    const ed = document.querySelector("#viewer .monaco-editor");
    (ed?.querySelector(".native-edit-context") ?? ed?.querySelector("textarea"))?.focus();
  });
}

/** The cursor `n` characters into a one-line file, by keyboard. */
async function cursorAt(page, n) {
  await page.locator("#viewer .view-line").first().click();
  await page.keyboard.press(START);
  for (let i = 0; i < n; i++) await page.keyboard.press("ArrowRight");
}

/** Page well down a long file: the view and the cursor both end up there. */
async function settleMidway(page) {
  await page.locator("#viewer .view-line").first().click();
  for (let i = 0; i < 30; i++) await page.keyboard.press("PageDown");
  // Until it stops moving. On CI's Mac the editor was still working through
  // the presses after they had all been sent, and the place read here was
  // some 300 lines short of where the page came to rest (9 October).
  let last = null;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    const now = await where(page);
    if (last && now?.top === last.top && now?.cursor === last.cursor) return;
    last = now;
  }
}

async function screen(page, nth = 0) {
  return page.evaluate((n) => {
    const t = document.querySelectorAll(".term.shown")[n];
    return t ? [...t.querySelectorAll(".xterm-rows > div")].map((d) => d.textContent).join("\n") : "";
  }, nth);
}

/** Ask the shell in the first terminal how big it is: [rows, cols]. */
async function ttySize(page, tag) {
  await page.locator(".term.shown .xterm").first().click();
  await page.keyboard.type(`clear; echo ${tag}=$(stty size | tr ' ' x)\r`);
  const found = await until(async () => (await screen(page)).match(new RegExp(`${tag}=(\\d+)x(\\d+)`)), 8000);
  return found ? [Number(found[1]), Number(found[2])] : null;
}

async function onDisk(file, test, timeoutMs = 8000) {
  let text = "";
  await until(async () => {
    text = await readFile(file, "utf8");
    return test(text);
  }, timeoutMs);
  return text;
}

async function main() {
  if (!existsSync("web/dist/index.html")) throw new Error("web/dist is missing — run `npm run build:ajar` first");
  workdir = await mkdtemp(join(tmpdir(), "ajar-guest-ui-"));
  const long = join(workdir, "long.txt");
  await writeFile(long, Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  await writeFile(join(workdir, "note.txt"), "one two three\n");
  await writeFile(join(workdir, "pic.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0xff, 0xfe, 0, 1, 2, 3]));
  const mixed = join(workdir, "mixed.txt");
  await writeFile(mixed, "one\r\ntwo\nthree\n");
  const lf = join(workdir, "lf.txt");
  await writeFile(lf, "one\ntwo\n");
  const bom = join(workdir, "bom.txt");
  await writeFile(bom, "﻿hello\nworld\n");
  // For downloads: something the ignore rules hide, and something big enough
  // to need more than one window of the transfer.
  await writeFile(join(workdir, ".gitignore"), "secret.txt\n");
  await writeFile(join(workdir, "secret.txt"), "not for guests\n");
  await writeFile(join(workdir, "big.bin"), randomBytes(3 * 1024 * 1024));
  await mkdir(join(workdir, "nothing-here"));

  let relay = await startRelay();
  const guestHop = cuttableProxy(GUEST_PORT, PORT);
  await guestHop.listen();
  const agentHop = cuttableProxy(AGENT_PORT, PORT);
  await agentHop.listen();
  const agent = procs.start(
    "target/debug/ajar",
    [workdir, "--relay", `http://127.0.0.1:${AGENT_PORT}`, "--name", "hosty", "--max-terminals", "2"],
    "agent",
  );
  const link = await linkOf(agent);

  const browser = await chromium.launch({ channel: process.env.AJAR_BROWSER_CHANNEL || process.env.PAD_BROWSER_CHANNEL || undefined, headless: true });
  browsers.push(browser);
  const ana = await guestPage(browser, link, "ana");

  // ---- links that cannot work ------------------------------------------------
  // A key cut short — as an 80-column panel used to cut it — or missing, or
  // whole but not this session's: the page joined anyway and sat on
  // "Loading…" for good.
  for (const [hash, title] of [
    [`#k=${link.key.slice(0, 32)}`, "This link is incomplete"],
    ["", "This link is incomplete"],
    [`#k=${"A".repeat(43)}`, "This link's key doesn't fit"],
  ]) {
    const page = await browser.newPage();
    await page.goto(`${GUEST}/j/${link.session}${hash}`);
    if (await page.locator("#name").count()) {
      await page.fill("#name", "keyless");
      await page.click("#join button[type=submit]");
    }
    const shown = await page.locator(".gate h1", { hasText: title }).waitFor({ timeout: 15_000 }).then(() => true, () => false);
    check(shown, `a link ${hash ? (hash.length < 40 ? "with its key cut short" : "with someone else's key") : "with no key"} says "${title}"`);
    await page.close();
  }
  // An address a browser gives no encryption on, which is any http:// one that
  // is not this machine's own.
  const plain = await browser.newPage();
  await plain.addInitScript(() => {
    Object.defineProperty(Crypto.prototype, "subtle", { get: () => undefined });
    Object.defineProperty(window, "isSecureContext", { get: () => false });
  });
  await plain.goto(`${GUEST}/j/${link.session}#k=${link.key}`);
  await plain.fill("#name", "plain");
  await plain.click("#join button[type=submit]");
  const told = await plain.locator(".gate", { hasText: "https://" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
  check(told, "a page that may not encrypt says it needs https://, rather than nothing");
  await plain.close();
  const dots = await ana.locator("#people .person-dot").count();
  check(dots === (await ana.locator("#people [role=listitem]").count()) && dots >= 2, "each person has a dot in their cursor's colour", String(dots));
  check(
    await ana.locator('.tree-row.empty-folder[data-path="nothing-here/"]').waitFor({ timeout: 5000 }).then(() => true, () => false),
    "an open folder with nothing in it says so",
  );
  const listed = await ana.locator("#people [role=listitem]").allTextContents();
  check(listed.some((t) => /ana \(you\)/.test(t)) && listed.some((t) => /hosty \(host\)/.test(t)), "the people here are a list, with you and the host marked in words", JSON.stringify(listed));

  // ---- by keyboard -------------------------------------------------------------
  // The tree is one stop, moved through with the arrows; every row used to be
  // a stop of its own, and a repaint dropped the focus once Tab got past the
  // first screenful.
  await ana.locator('#tree [role="tree"] [tabindex="0"]').focus();
  const focused = () => ana.evaluate(() => document.activeElement?.dataset?.path ?? document.activeElement?.id ?? null);
  await ana.keyboard.press("End");
  const lastRow = await focused();
  await ana.keyboard.press("Home");
  const firstRow = await focused();
  await ana.keyboard.press("ArrowDown");
  const secondRow = await focused();
  check(lastRow && firstRow && secondRow && firstRow !== lastRow && secondRow !== firstRow, "the file tree moves with Home, End and the arrows", JSON.stringify({ firstRow, secondRow, lastRow }));
  const level = await ana.locator(`.tree-row[data-path="${firstRow}"]`).getAttribute("aria-level");
  check(level === "1", "and says how deep each row is", String(level));
  for (let i = 0; i < 12 && (await focused()) !== "note.txt"; i++) await ana.keyboard.press("ArrowDown");
  await ana.keyboard.press("Enter");
  check(
    await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "note.txt", null, { timeout: 10_000 }).then(() => true, () => false),
    "and Enter opens a file",
  );
  // A terminal takes every key, so focus that went in could not come out.
  // F6 goes round the parts of the page, as in the pad: from the terminal to
  // the header, the files, the editor and back; Shift+F6 the other way.
  const part = () =>
    ana.evaluate(() => {
      const at = document.activeElement;
      for (const [name, selector] of [["header", ".workspace-head"], ["files", "#sidebar"], ["editor", "#viewer-pane"], ["terminal", ".terminals"]]) {
        if (at?.closest(selector)) return name;
      }
      return at?.tagName ?? null;
    });
  await ana.locator(".term.shown .xterm").first().click();
  const round = [await part()];
  for (let i = 0; i < 4; i++) {
    await ana.keyboard.press("F6");
    round.push(await part());
  }
  check(round.join(" ") === "terminal header files editor terminal", "F6 leaves the terminal, and goes round the parts of the page", round.join(" "));
  await ana.keyboard.press("Shift+F6");
  const stepBack = await part();
  check(stepBack === "editor", "and Shift+F6 goes back the other way", String(stepBack));

  // ---- by mouse ----------------------------------------------------------------
  // A click is a press and a release on the same row. Every change in the
  // folder repaints the tree, and a repaint used to replace every row, so a
  // file arriving between the two swallowed the click. It sorts below the
  // row pressed, so that row stays under the pointer.
  await ana.locator(".editor-group.focused .editor-tab.active .editor-tab-close").click();
  await sleep(300);
  const row = await ana.locator('.tree-row[data-path="note.txt"]').boundingBox();
  await ana.mouse.move(row.x + row.width / 2, row.y + row.height / 2);
  await ana.mouse.down();
  await writeFile(join(workdir, "zz-arrived.txt"), "mid-click\n");
  const repainted = await ana.locator('.tree-row[data-path="zz-arrived.txt"]').waitFor({ timeout: 10_000 }).then(() => true, () => false);
  await ana.mouse.up();
  check(
    repainted && (await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "note.txt", null, { timeout: 10_000 }).then(() => true, () => false)),
    "a click on a file survives the tree changing between press and release",
    JSON.stringify({ repainted, editing: await ana.evaluate(() => document.getElementById("viewer")?.dataset.editing ?? null) }),
  );

  // ---- downloads --------------------------------------------------------------
  // On a fresh page, before anything in the tree has been chosen, Download all
  // is everything — the tree's stop falls back to its first row, a folder
  // here, and that folder alone was what came down.
  {
    const fresh = await guestPage(browser, link, "fresh");
    const button = fresh.locator(".tree-bar button.download");
    const label = await button.getAttribute("title");
    const [first] = await Promise.all([fresh.waitForEvent("download", { timeout: 30_000 }), button.click()]);
    check(
      label === "Download the whole workspace as a zip" && first.suggestedFilename() !== "nothing-here.zip",
      "Download all on a fresh page downloads everything, not the first folder",
      `${label} → ${first.suggestedFilename()}`,
    );
    await fresh.close();
  }
  // Everything, as a zip the host makes from the tree's own list; and one
  // file as itself. The zip is over a megabyte, so it only arrives whole if
  // each window is acknowledged and the next one sent.
  await ana.locator('.tree-row[data-path="note.txt"]').click();
  const allButton = ana.locator(".tree-bar button.download");
  await until(async () => (await allButton.getAttribute("title")) === "Download the whole workspace as a zip", 5000);
  const [zipDownload] = await Promise.all([ana.waitForEvent("download", { timeout: 30_000 }), allButton.click()]);
  const zipPath = join(workdir, "..", `${zipDownload.suggestedFilename()}`);
  await zipDownload.saveAs(zipPath);
  let listing = "";
  try {
    execFileSync("unzip", ["-tq", zipPath]);
    listing = execFileSync("unzip", ["-Z1", zipPath]).toString();
  } catch (e) {
    listing = `unzip failed: ${e.message}`;
  }
  const top = zipDownload.suggestedFilename().replace(/\.zip$/, "");
  check(
    listing.includes(`${top}/long.txt`) && listing.includes(`${top}/big.bin`) && !listing.includes("secret.txt"),
    "Download all is a zip of the folder, intact, without what the ignore rules hide",
    listing.split("\n").slice(0, 12).join(", "),
  );
  await rm(zipPath, { force: true });
  await open(ana, "note.txt");
  // Each row has its own arrow, as a pad's has: a file as itself.
  await ana.locator('.tree-row[data-path="note.txt"]').hover();
  const [fileDownload] = await Promise.all([ana.waitForEvent("download", { timeout: 15_000 }), ana.locator('.tree-row[data-path="note.txt"] .row-actions .get').click()]);
  const filePath = join(workdir, "..", `downloaded-${fileDownload.suggestedFilename()}`);
  await fileDownload.saveAs(filePath);
  check(
    fileDownload.suggestedFilename() === "note.txt" && (await readFile(filePath, "utf8")) === (await readFile(join(workdir, "note.txt"), "utf8")),
    "and a file's own arrow downloads it as itself",
  );
  await rm(filePath, { force: true });

  // ---- files the editor must not edit ---------------------------------------
  await open(ana, "pic.bin", { editable: false });
  const binTitle = await ana.locator("#viewer-title").textContent();
  check(/binary/.test(binTitle), "a binary file says so in its title", JSON.stringify(binTitle));

  for (const [name, file, before] of [["mixed.txt", mixed, "one\r\ntwo\nthree\n"], ["bom.txt", bom, "﻿hello\nworld\n"]]) {
    await open(ana, name, { editable: false });
    // The host's refusal titles it first, then the read-only copy it falls
    // back to; a slow runner looked in between (CI run 139).
    const title = await until(async () => {
      const t = await ana.locator("#viewer-title").textContent();
      return /read-only/.test(t) ? t : null;
    }, 8000);
    check(title, `${name} opens read-only, saying why`, JSON.stringify(await ana.locator("#viewer-title").textContent()));
    await ana.locator("#viewer .view-line").nth(1).click();
    await ana.keyboard.type("Y");
    await sleep(1200);
    const after = await readFile(file, "utf8");
    check(after === before, `and typing at it changes nothing on disk`, JSON.stringify(after));
  }

  // A tool on the host writing CRLF lines into a file a guest is editing. The
  // guest's editor holds one line ending and would convert the new ones, and
  // from then on every edit would land a character off, on the host's disk.
  // The host ends the document, saying why; the page has its own guard too,
  // for a change that reaches it first.
  await open(ana, "lf.txt");
  await writeFile(lf, "one\ntwo\nthree\r\nfour\r\n");
  const drifted = await until(async () => {
    const t = await ana.locator("#viewer-title").textContent();
    return /line endings/.test(t) && /read-only/.test(t) ? t : null;
  }, 10_000);
  check(drifted, "a file the host gives other line endings while it is open stops being edited, saying why", JSON.stringify(await ana.locator("#viewer-title").textContent()));

  // ---- where you were in a file ---------------------------------------------
  await open(ana, "long.txt");
  await settleMidway(ana);
  const mid = await where(ana);
  check(mid?.top > 100 && mid?.cursor > mid.top, "settled well down long.txt", JSON.stringify(mid));
  await open(ana, "note.txt");
  await open(ana, "long.txt");
  await sleep(300);
  const back = await where(ana);
  check(back?.top === mid.top && back?.cursor === mid.cursor, "another file and back: the same place in long.txt", `${JSON.stringify(mid)} → ${JSON.stringify(back)}`);

  // ---- a blip on the guest's own connection ---------------------------------
  // Somewhere other than where the file was left, so that what comes back
  // after the blip cannot be that saved place by coincidence.
  await focusEditor(ana);
  for (let i = 0; i < 7; i++) await ana.keyboard.press("ArrowDown");
  await ana.keyboard.press("PageDown");
  await sleep(200);
  const moved = await where(ana);
  check(moved?.cursor !== mid.cursor, "moved on in long.txt", `${JSON.stringify(mid)} → ${JSON.stringify(moved)}`);
  mid.top = moved.top;
  mid.cursor = moved.cursor;
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  await sleep(1500);
  guestHop.restore();
  await ana.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 });
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "long.txt", null, { timeout: 15_000 });
  await sleep(500);
  const afterBlip = await where(ana);
  check(afterBlip?.top === mid.top && afterBlip?.cursor === mid.cursor, "a dropped connection leaves the reader where they were", `${JSON.stringify(mid)} → ${JSON.stringify(afterBlip)}`);
  await focusEditor(ana);
  await ana.keyboard.type("BLIP ");
  const blipped = await onDisk(long, (t) => t.includes("BLIP "));
  const blipLine = blipped.split("\n").findIndex((l) => l.includes("BLIP ")) + 1;
  check(blipLine === mid.cursor, "and the next keystroke lands where the cursor was, not at line 1", `landed on line ${blipLine}, cursor was ${mid.cursor}`);

  // ---- other guests: cursors and terminal sizes -----------------------------
  const before = await ttySize(ana, "BIG");
  const ben = await guestPage(browser, link, "ben", { width: 800, height: 540 });
  await open(ben, "long.txt");
  await ben.locator("#viewer .view-line").first().click();
  await ben.keyboard.type("ben-was-here ");
  const anaSeesBen = await until(() => ana.locator(".remote-caret").count(), 8000);
  // Ben is at the top of the file, ana well down it: scroll ana up to see.
  if (!anaSeesBen) {
    await ana.locator("#viewer").click();
    await ana.keyboard.press(START);
  }
  check(await until(() => ana.locator(".remote-caret").count(), 15_000), "another guest's cursor shows");
  await ana.locator(".term.shown .xterm").first().click();
  const small = await ttySize(ana, "SMALL");
  check(small && before && small[1] < before[1], "a smaller guest narrows the terminal for everyone", `${before} → ${small}`);
  await ben.close();
  const cursorGone = await until(async () => (await ana.locator(".remote-caret").count()) === 0, 8000);
  check(cursorGone, "a guest who leaves takes their cursor with them");
  const after = await until(async () => {
    const s = await ttySize(ana, "AFTER");
    return s && s[1] === before[1] ? s : null;
  }, 12_000, 1000);
  check(after, "and once they leave, the terminal is the size of who is left", `${before} → ${small} → ${await ttySize(ana, "LAST")}`);

  // ---- the terminal limit ---------------------------------------------------
  await ana.click("#new-terminal");
  await until(async () => (await ana.locator(".term").count()) === 2, 8000);
  await ana.click("#new-terminal");
  const refusal = await until(async () => (await ana.locator(".term-notice").textContent()) || null, 8000);
  check(/limit/.test(refusal ?? ""), "a terminal the host refuses says why", JSON.stringify(refusal));

  // ---- a terminal that ends while a guest cannot hear -----------------------
  // Another guest, on a connection of their own, exits the second terminal
  // while ana's is down. Nobody can tell ana; the host's list on her return
  // is all she has to go on.
  const eve = await browser.newPage();
  await eve.goto(`${RELAY}/j/${link.session}#k=${link.key}`);
  await eve.fill("#name", "eve");
  await eve.click("#join button[type=submit]");
  await until(async () => (await eve.locator(".term").count()) === 2, 15_000);
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  await eve.locator(".term.shown .xterm").first().click();
  await eve.keyboard.type("exit\r");
  await until(async () => (await eve.locator(".term").count()) === 1, 10_000);
  guestHop.restore();
  await ana.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 });
  const anaTerms = await until(async () => ((await ana.locator(".term").count()) === 1 ? 1 : null), 10_000);
  check(anaTerms === 1, "a terminal that ended while a guest was disconnected is gone from their tabs too", `${await ana.locator(".term").count()} terminals`);
  await eve.close();
  // "connected" is the socket; the file ana has open is asked for again after
  // it, and the host leaving before it is back is a different story — told
  // further down, in its own section — from the one told below. On CI's Mac
  // it once was.
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "long.txt", null, { timeout: 15_000 });

  // ---- the host away --------------------------------------------------------
  agentHop.cut();
  await ana.locator("#away:not([hidden])").waitFor({ timeout: 10_000 });
  const leaving = () => ana.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  check(!(await leaving()), "with nothing typed, leaving the page asks nothing");
  await focusEditor(ana);
  await ana.keyboard.type("AWAY ");
  check(await leaving(), "typing that has nowhere to go yet makes leaving the page ask first");
  check(/host away/.test(await ana.locator("#status").textContent()), "with the host away the status says so, not \"connected\"");
  const first = await ana.locator("#away").textContent();
  await sleep(2100);
  const second = await ana.locator("#away").textContent();
  check(first !== second && /Holding this session for/.test(second), "and the countdown counts", `${first} / ${second}`);
  const cara = await browser.newPage();
  await cara.goto(`${GUEST}/j/${link.session}#k=${link.key}`);
  await cara.fill("#name", "cara");
  await cara.click("#join button[type=submit]");
  check(
    await cara.locator("#away:not([hidden])").waitFor({ timeout: 10_000 }).then(() => true, () => false),
    "someone joining while the host is away is told, rather than shown an empty session",
  );
  await cara.close();
  await ana.locator('.tree-row[data-path="note.txt"]').click();
  const awayTitle = await until(async () => {
    const t = await ana.locator("#viewer-title").textContent();
    return t.startsWith("note.txt ·") ? t : null;
  }, 8000);
  check(awayTitle, "a file opened while the host is away says where it came from, or why it cannot open", JSON.stringify(awayTitle));
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });
  check(
    await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "note.txt", null, { timeout: 15_000 }).then(() => true, () => false),
    "and when the host is back, the file is the live, editable one again",
  );
  check((await onDisk(long, (t) => t.includes("AWAY "))).includes("AWAY "), "what was typed while the host was away reached the file, though another was open by then");
  check(!(await leaving()), "and once it has, leaving asks nothing");

  // ---- back to that file before the host is ---------------------------------
  // Typed into while the host is away, left, and gone back to before they
  // return. On their return the page handed that typing back and closed the
  // document — while the same file, on screen from the saved copy, was being
  // opened again, and the host answers that with the same document. The close
  // dropped the guest as a reader of the file they were by then editing, and
  // what they typed next went nowhere (found 11 October, fixed 12).
  await open(ana, "long.txt");
  agentHop.cut();
  await ana.locator("#away:not([hidden])").waitFor({ timeout: 10_000 });
  await focusEditor(ana);
  await ana.keyboard.type("PARKED ");
  await ana.locator('.tree-row[data-path="note.txt"]').click();
  await until(async () => ((await ana.locator("#viewer-title").textContent()).startsWith("note.txt") ? true : null), 8000);
  await ana.locator('.tree-row[data-path="long.txt"]').click();
  await until(async () => ((await ana.locator("#viewer-title").textContent()).startsWith("long.txt") ? true : null), 8000);
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });
  check(
    await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "long.txt", null, { timeout: 15_000 }).then(() => true, () => false),
    "back on a file whose typing waited for the host, it is the live one again when they return",
  );
  await sleep(500);
  await focusEditor(ana);
  await ana.keyboard.press(START);
  await ana.keyboard.type("AFTER ");
  const reached = await onDisk(long, (t) => t.includes("PARKED ") && t.includes("AFTER "), 10_000);
  check(
    reached.includes("PARKED ") && reached.includes("AFTER "),
    "and both what waited and what is typed after reach the file",
    `PARKED ${reached.includes("PARKED ")}, AFTER ${reached.includes("AFTER ")}`,
  );
  check(!(await leaving()), "and once they have, leaving asks nothing");

  // ---- typing in flight when the guest's connection dies ----------------------
  // Keystrokes handed to a socket whose network has already gone go down with
  // it, and the page cannot tell them from ones that arrived. It replayed what
  // was typed after it noticed, measured from the text as it was then — which
  // held the lost keystrokes already, so they were never sent again, and the
  // host's copy, put back on screen, took them away (found by reading, 9
  // October).
  const flight = join(workdir, "flight.txt");
  await writeFile(flight, "alpha omega\n");
  await until(async () => (await ana.locator('.tree-row[data-path="flight.txt"]').count()) > 0, 10_000);
  await open(ana, "flight.txt");
  await cursorAt(ana, 6);
  await ana.keyboard.type("sent ");
  await onDisk(flight, (t) => t.includes("sent "));
  guestHop.stall("up");
  await ana.keyboard.type("lost ");
  await sleep(500);
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  guestHop.restore();
  await ana.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 });
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "flight.txt", null, { timeout: 15_000 });
  const flown = await onDisk(flight, (t) => t === "alpha sent lost omega\n");
  check(flown === "alpha sent lost omega\n", "typing handed to a connection already dead reaches the file once the page is back", `disk ${JSON.stringify(flown)}, page ${JSON.stringify(await editorText(ana))}`);
  // The other way round: typing that reached the host, with only the host's
  // echo of it lost, is not put in twice — and what is typed while the page
  // is away still goes in after it.
  guestHop.stall("down");
  await ana.keyboard.type("echoless ");
  await onDisk(flight, (t) => t.includes("echoless "));
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  await ana.keyboard.type("offline ");
  guestHop.restore();
  await ana.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 });
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "flight.txt", null, { timeout: 15_000 });
  // Counted on its own, so that the line above failing does not fail this.
  const once = (t) => t.split("echoless ").length === 2 && t.split("offline ").length === 2 && t.includes("echoless offline omega\n");
  const echoed = await onDisk(flight, once);
  check(once(echoed), "and typing that reached the host, with its echo lost, is not put in twice", `disk ${JSON.stringify(echoed)}, page ${JSON.stringify(await editorText(ana))}`);
  // Again with someone else in the file, typing at its start meanwhile. The
  // host's document outlives ana's connection then, and the text it holds is
  // nothing ana ever had, so it is the document's record of her updates that
  // says which arrived.
  const bea = await browser.newPage();
  await bea.goto(`${RELAY}/j/${link.session}#k=${link.key}`);
  await bea.fill("#name", "bea");
  await bea.click("#join button[type=submit]");
  await bea.locator(".term.shown .xterm").first().waitFor({ timeout: 20_000 });
  await open(bea, "flight.txt");
  guestHop.stall("down");
  await focusEditor(ana);
  await ana.keyboard.type("shared ");
  await onDisk(flight, (t) => t.includes("shared "));
  await cursorAt(bea, 0);
  await bea.keyboard.type("B: ");
  await onDisk(flight, (t) => t.startsWith("B: "));
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  await ana.keyboard.type("later ");
  guestHop.restore();
  await ana.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 });
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "flight.txt", null, { timeout: 15_000 });
  const both = (t) => t.startsWith("B: ") && t.split("shared ").length === 2 && t.split("later ").length === 2 && t.includes("shared later omega\n");
  const shared = await onDisk(flight, both);
  check(both(shared), "and with someone else typing in the file meanwhile, it is not put in twice either", `disk ${JSON.stringify(shared)}, page ${JSON.stringify(await editorText(ana))}`);

  // ---- undo, with someone else in the file, and after the disk changed ---------
  // Monaco's own undo keeps places as line and column, and a line put in
  // above moved the text under them: ctrl-z took out what stood where the
  // typing had been, somebody else's as often as not (23 December).
  const undone = join(workdir, "undone.txt");
  await writeFile(undone, "alpha\nbeta\ngamma\n");
  await until(async () => (await ana.locator('.tree-row[data-path="undone.txt"]').count()) > 0, 10_000);
  await open(ana, "undone.txt");
  await open(bea, "undone.txt");
  const UNDO = process.platform === "darwin" ? "Meta+Z" : "Control+Z";
  await cursorAt(ana, 0);
  await ana.keyboard.type("mine");
  await onDisk(undone, (t) => t.startsWith("mine"));
  await cursorAt(bea, 0);
  await bea.keyboard.type("bea");
  await bea.keyboard.press("Enter");
  await onDisk(undone, (t) => t.startsWith("bea\nmine"));
  await focusEditor(ana);
  await ana.keyboard.press(UNDO);
  const theirs = await onDisk(undone, (t) => !t.includes("mine"));
  check(theirs === "bea\nalpha\nbeta\ngamma\n", "undo takes out what this guest typed, and none of what another typed above it", JSON.stringify(theirs));
  await cursorAt(ana, 0);
  await ana.keyboard.type("again");
  await onDisk(undone, (t) => t.startsWith("again"));
  await sleep(1000);
  await writeFile(undone, `from a script\n${await readFile(undone, "utf8")}`);
  await until(async () => (await editorText(ana)).includes("from a script"), 8000);
  await focusEditor(ana);
  await ana.keyboard.press(UNDO);
  const script = await onDisk(undone, (t) => !t.includes("again"));
  check(script === "from a script\nbea\nalpha\nbeta\ngamma\n", "nor what a program on the host wrote into it", JSON.stringify(script));
  await open(ana, "flight.txt");
  await bea.close();

  // ---- typing from an outage, after someone else's edit before it -------------
  // What was typed while the page was away was put back at the same offset in
  // the host's text, wherever that now fell: someone else's "Oh, " at the
  // start, and "brave " went into the middle of "hello" (found by reading, 9
  // October).
  const offset = join(workdir, "offset.txt");
  await writeFile(offset, "hello world\n");
  await until(async () => (await ana.locator('.tree-row[data-path="offset.txt"]').count()) > 0, 10_000);
  await open(ana, "offset.txt");
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  await cursorAt(ana, 6);
  await ana.keyboard.type("brave ");
  // The host has closed its document by now — ana was its only reader, and
  // it writes the file as it goes — so this is the text it opens next.
  await sleep(1500);
  await writeFile(offset, "Oh, hello world\n");
  guestHop.restore();
  await ana.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 });
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "offset.txt", null, { timeout: 15_000 });
  const placed = await onDisk(offset, (t) => t === "Oh, hello brave world\n");
  check(placed === "Oh, hello brave world\n", "typing from an outage lands where it was typed, though someone else's edit before it moved that", `disk ${JSON.stringify(placed)}, page ${JSON.stringify(await editorText(ana))}`);

  // ---- the host leaving in the moment after the guest is back -------------------
  // Back from a blip, the page asks for its open file again, and what is typed
  // until the host answers is held in the editor. A host gone before it
  // answered took the ask with it: the typing was not counted as unsent, the
  // saved copy was put over it, and another file opened meanwhile threw it
  // away. CI's Mac found it on 8 October, in the host-away section above.
  const held = join(workdir, "held.txt");
  await writeFile(held, "first line\n");
  await until(async () => (await ana.locator('.tree-row[data-path="held.txt"]').count()) > 0, 10_000);
  await open(ana, "held.txt");
  await ana.locator("#viewer .view-line").first().click();
  await ana.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  // The ask never reaches the host, and then the host goes.
  agentHop.stall("down");
  guestHop.restore();
  await ana.waitForFunction(() => !document.getElementById("viewer")?.dataset.editing, null, { timeout: 20_000 });
  await focusEditor(ana);
  await ana.keyboard.type(" held");
  agentHop.cut();
  await ana.locator("#away:not([hidden])").waitFor({ timeout: 10_000 });
  check(await leaving(), "typing into a file still being opened again when the host left makes leaving the page ask first");
  await sleep(1000);
  check((await editorText(ana)).includes("first line held"), "and it stays on screen while the host is away", JSON.stringify(await editorText(ana)));
  await ana.locator('.tree-row[data-path="note.txt"]').click();
  await until(async () => (await ana.locator("#viewer-title").textContent()).startsWith("note.txt ·"), 8000);
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });
  const kept = await onDisk(held, (t) => t === "first line held\n", 15_000);
  check(kept === "first line held\n", "and it reaches the file when the host is back, though another file was opened meanwhile", JSON.stringify(kept));
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "note.txt", null, { timeout: 15_000 });
  check(!(await leaving()), "and once it has, leaving asks nothing");
  // The other order: typed into while the host is away, left for another
  // file, and then the guest's own connection blips before the host is back.
  // The file kept for the host belonged to the last socket, and was thrown
  // away with it.
  agentHop.cut();
  await ana.locator("#away:not([hidden])").waitFor({ timeout: 10_000 });
  await focusEditor(ana);
  await ana.keyboard.type("PARKED ");
  await ana.locator('.tree-row[data-path="held.txt"]').click();
  await until(async () => (await ana.locator("#viewer-title").textContent()).startsWith("held.txt ·"), 8000);
  guestHop.cut();
  await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
  guestHop.restore();
  await ana.locator("#status", { hasText: "host away" }).waitFor({ timeout: 20_000 });
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });
  const note = join(workdir, "note.txt");
  const parked = await onDisk(note, (t) => t.includes("PARKED "), 15_000);
  check(parked.includes("PARKED "), "typing kept for a host that is away outlasts a blip of the guest's own before it is back", JSON.stringify(parked));
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "held.txt", null, { timeout: 15_000 });
  check(!(await leaving()), "and once it has gone, leaving asks nothing");

  // Typing held back for a file: typed while the page was asking for it again
  // after a blip of its own, the host gone before it answered, and then left
  // for note.txt — what the two sections below start from, as the one above.
  const holdTypingFor = async (path, text) => {
    await open(ana, path);
    await ana.locator("#viewer .view-line").first().click();
    await ana.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    guestHop.cut();
    await ana.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 10_000 });
    agentHop.stall("down");
    guestHop.restore();
    await ana.waitForFunction(() => !document.getElementById("viewer")?.dataset.editing, null, { timeout: 20_000 });
    await focusEditor(ana);
    await ana.keyboard.type(text);
    agentHop.cut();
    await ana.locator("#away:not([hidden])").waitFor({ timeout: 10_000 });
    await ana.locator('.tree-row[data-path="note.txt"]').click();
    await until(async () => (await ana.locator("#viewer-title").textContent()).startsWith("note.txt ·"), 8000);
  };
  const newFile = async (name, text) => {
    const file = join(workdir, name);
    await writeFile(file, text);
    await until(async () => (await ana.locator(`.tree-row[data-path="${name}"]`).count()) > 0, 10_000);
    return file;
  };

  // ---- asked for twice as the host comes back --------------------------------
  // A file with typing held back for it, gone back to while the host is away.
  // When they return it is asked for twice — for the typing, and as the file
  // on screen — and answered twice, with one document. The second answer is
  // ignored; taken as a document of its own, the editor would be bound to
  // two, and every keystroke after sent twice.
  const twice = await newFile("twice.txt", "first line\n");
  await holdTypingFor("twice.txt", " held");
  await ana.locator('.tree-row[data-path="twice.txt"]').click();
  await until(async () => (await ana.locator("#viewer-title").textContent()).startsWith("twice.txt"), 8000);
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });
  await ana.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "twice.txt", null, { timeout: 15_000 });
  await sleep(500);
  await ana.locator("#viewer .view-line").first().click();
  await ana.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  await ana.keyboard.type(" after");
  const twiceOnDisk = await onDisk(twice, (t) => t === "first line held after\n", 15_000);
  check(twiceOnDisk === "first line held after\n", "a file asked for twice as the host comes back is one document: what was held is in it once, and typing after reaches it", JSON.stringify(twiceOnDisk));

  // ---- held for a file the host refuses by the time it is back -----------------
  // The typing has nowhere to go, and the page says so — which file, and why
  // — rather than asking for it again for ever or dropping it in silence.
  const refused = await newFile("refused.txt", "first line\n");
  await holdTypingFor("refused.txt", " held");
  await writeFile(refused, Buffer.from([0, 0x9f, 0x92, 0x96, 0, 1, 2, 3]));
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });
  await ana.getByRole("tab", { name: "refused.txt", exact: true }).click();
  const recovery = await ana.getByRole("button", { name: "Save local copy", exact: true }).waitFor({ timeout: 15_000 }).then(() => true, () => false);
  // The recovery toolbar updates before Monaco paints the restored model.
  // Wait for the text a person sees as well as the available recovery action.
  const retainedVisible = recovery && await until(async () => (await editorText(ana)).includes(" held"), 15_000);
  check(retainedVisible, "typing for a refused file is retained with a local-copy recovery action", `shown ${JSON.stringify(await editorText(ana))}`);
  check(await leaving(), "retained typing still protects against leaving before it is kept");
  const localCopy = ana.waitForEvent("download");
  await ana.getByRole("button", { name: "Save local copy", exact: true }).click();
  const savedCopy = await localCopy;
  const keptText = await readFile(await savedCopy.path(), "utf8");
  check(keptText.includes(" held"), "the local download keeps the typing the host could not save");
  check(!(await leaving()), "after keeping a local copy, leaving asks nothing");

  // ---- a host whose machine is asleep -----------------------------------------
  // Its socket stays open, so the relay counts it as here; it answers
  // nothing. Someone arriving saw an empty, working session.
  process.kill(agent.pid, "SIGSTOP");
  const sam = await browser.newPage();
  await sam.goto(`${GUEST}/j/${link.session}#k=${link.key}`);
  await sam.fill("#name", "sam");
  await sam.click("#join button[type=submit]");
  const asleep = await sam.locator("#status", { hasText: "waiting for the host" }).waitFor({ timeout: 10_000 }).then(() => true, () => false);
  const button = await sam.locator("#new-terminal").isDisabled();
  check(asleep && button, "a host whose machine is asleep is waited for, not shown as an empty session", `status ${JSON.stringify(await sam.locator("#status").textContent())}, New terminal disabled ${button}`);
  process.kill(agent.pid, "SIGCONT");
  check(
    await sam.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 15_000 }).then(() => true, () => false),
    "and once it answers, the session is there",
  );
  await sam.close();

  // ---- the relay restarting -------------------------------------------------
  // The agent is held back, as it is when the guests' browsers notice first:
  // until it reconnects, the new relay has never heard of the session.
  agentHop.cut();
  procs.kill(relay);
  await sleep(300);
  relay = await startRelay();
  await sleep(3000);
  agentHop.restore();
  const backAfterRestart = await until(async () => {
    if (await ana.locator(".gate").count()) return `gave up: ${await ana.locator(".gate h1").textContent()}`;
    return (await ana.locator("#status").textContent()) === "connected" && (await ana.locator("#away").isHidden()) ? "in" : null;
  }, 40_000, 250);
  check(backAfterRestart === "in", "a guest outlasts a relay restart that the host's agent is slow to notice", String(backAfterRestart));
  await ana.locator(".term.shown .xterm").first().click();
  await ana.keyboard.type("echo restarted-$((40+2))\r");
  check(await until(async () => (await screen(ana)).includes("restarted-42"), 10_000), "and their terminal works afterwards");
  // The restarted relay lost the copy of the folder. The agent offers it
  // again — it used to go on claiming one was kept until a file changed — so
  // a host who drops now still leaves the files readable.
  await sleep(7000);
  agentHop.cut();
  const copyAgain = await until(async () => {
    const t = await ana.locator("#away").textContent();
    return /saved copy/.test(t) ? t : /No copy/.test(t) ? `none: ${t}` : null;
  }, 15_000);
  check(/saved copy/.test(String(copyAgain)) && !/^none/.test(String(copyAgain)), "after a relay restart the folder's copy is kept again", String(copyAgain));
  agentHop.restore();
  await ana.locator("#away[hidden]").waitFor({ state: "attached", timeout: 30_000 });

  // ---- an open file deleted on the host -------------------------------------
  // It stayed editable, and everything typed into it went nowhere.
  await writeFile(join(workdir, "doomed.txt"), "soon gone\n");
  await until(async () => (await ana.locator('.tree-row[data-path="doomed.txt"]').count()) > 0, 10_000);
  await open(ana, "doomed.txt");
  await ana.locator("#viewer .view-line").first().click();
  await ana.keyboard.type("kept ");
  await rm(join(workdir, "doomed.txt"));
  const stranded = await until(async () => {
    const t = await ana.locator("#viewer-title").textContent();
    return /not saved, read-only/.test(t) ? t : null;
  }, 10_000);
  check(stranded, "an open file deleted on the host says it can no longer be saved", JSON.stringify(await ana.locator("#viewer-title").textContent()));
  check((await editorText(ana)).includes("kept"), "and what was typed into it is still on screen to copy", JSON.stringify(await editorText(ana)));
  await ana.locator("#viewer .view-line").first().click();
  await ana.keyboard.type("more");
  await sleep(300);
  check(!(await editorText(ana)).includes("more"), "and it takes no more typing");

  // ---- Back out of the back/forward cache -----------------------------------
  // Playwright turns the cache off; this browser has it on, as people do.
  const cached = await chromium.launch({ channel: process.env.AJAR_BROWSER_CHANNEL || process.env.PAD_BROWSER_CHANNEL || "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] });
  browsers.push(cached);
  const dan = await guestPage(cached, link, "dan");
  await open(dan, "long.txt");
  await settleMidway(dan);
  const danAt = await where(dan);
  let restored = false;
  for (let attempt = 0; attempt < 2 && !restored; attempt++) {
    await dan.goto(`${GUEST}/`);
    await sleep(800);
    // A page out of the cache fires no load event.
    await dan.goBack({ waitUntil: "commit" });
    await sleep(500);
    restored = (await dan.evaluate(() => window.__restored).catch(() => 0)) > 0;
    if (!restored) {
      const why = await dan.evaluate(() => JSON.stringify(performance.getEntriesByType("navigation")[0]?.notRestoredReasons ?? null)).catch((e) => e.message);
      console.log(`  note: Back was not served from the cache: ${why}`);
      // A fresh load, not the cached page: put it back as it was and retry.
      if (!(await dan.locator("#name").count())) break;
      await dan.fill("#name", "dan");
      await dan.click("#join button[type=submit]");
      await dan.locator(".term.shown .xterm").first().waitFor({ timeout: 20_000 });
      await open(dan, "long.txt");
      await settleMidway(dan);
      // Where dan is now, for the comparison after the next Back.
      Object.assign(danAt, await where(dan));
    }
  }
  if (check(restored, "Back returns the session page from the cache")) {
    await dan.locator("#status", { hasText: /^connected$/ }).waitFor({ timeout: 20_000 }).catch(() => {});
    check(await dan.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "long.txt", null, { timeout: 15_000 }).then(() => true, () => false), "and it is live: the file is open for editing again");
    const danBack = await where(dan);
    check(danBack?.top === danAt.top && danBack?.cursor === danAt.cursor, "at the same place in it", `${JSON.stringify(danAt)} → ${JSON.stringify(danBack)}`);
    await focusEditor(dan);
    await dan.keyboard.type("CACHED ");
    check((await onDisk(long, (t) => t.includes("CACHED "))).includes("CACHED "), "and typing reaches the file");
    await dan.locator(".term.shown .xterm").first().click();
    await dan.keyboard.type("echo cached-$((50+5))\r");
    check(await until(async () => (await screen(dan)).includes("cached-55"), 10_000), "and the terminal answers");
    // Someone is "…" between arriving and saying who they are, so this waits
    // for the roster to settle rather than reading one moment of it.
    const roster = await until(async () => {
      const t = await ana.locator("#people").textContent();
      return /dan/.test(t) && !t.includes("…") ? t : null;
    }, 10_000);
    check(roster, "and nobody's roster gained a nameless guest", JSON.stringify(await ana.locator("#people").textContent()));
  }

  // For the end of this, once it has heard from the relay for a while.
  const quietHop = cuttableProxy(QUIET_PORT, PORT);
  await quietHop.listen();
  const gus = await browser.newPage();
  await gus.goto(`http://127.0.0.1:${QUIET_PORT}/j/${link.session}#k=${link.key}`);
  await gus.fill("#name", "gus");
  await gus.click("#join button[type=submit]");
  await gus.locator(".term.shown .xterm").first().waitFor({ timeout: 20_000 });

  // ---- the host's keys -------------------------------------------------------
  // The agent as a person runs it, in a terminal with its panel, its keys
  // pressed. Every other check here runs it with no panel, and so never
  // pressed one.
  const panelDir = await mkdtemp(join(tmpdir(), "ajar-guest-panel-"));
  const roFile = join(panelDir, "ro.txt");
  await writeFile(roFile, "start\n");
  const panel = startAgentInPanel(procs, [panelDir, "--relay", RELAY, "--name", "panelhost"]);
  const panelLink = await linkOf(panel, 20_000);
  const lag = laggyProxy(LAG_PORT, PORT, 250);
  await lag.listen();
  const pat = await browser.newPage();
  pat.errors = [];
  pat.on("pageerror", (e) => pat.errors.push(e.message));
  // Requests that failed, so "Couldn't load the editor" says which and why.
  // CI saw it twice on 11 October, Ubuntu then macOS, opening ro.txt through
  // the lag; eight runs here did not, and the second time no request had
  // failed at all.
  pat.on("requestfailed", (r) => pat.errors.push(`request failed: ${r.url()} ${r.failure()?.errorText}`));
  pat.on("response", (r) => {
    if (r.status() >= 400) pat.errors.push(`${r.status()} for ${r.url()}`);
  });
  // And what the page says went wrong: on 11 October, on CI's Mac, it was none
  // of the above, so the editor's own error is what is left.
  pat.on("console", (m) => {
    if (m.type() === "error" && m.text().startsWith("the editor did not load")) pat.errors.push(m.text().slice(0, 400));
  });
  await pat.goto(`http://127.0.0.1:${LAG_PORT}/j/${panelLink.session}#k=${panelLink.key}`);
  await pat.fill("#name", "pat");
  await pat.click("#join button[type=submit]");
  await pat.locator(".term.shown .xterm").first().waitFor({ timeout: 30_000 }).catch(async (e) => {
    const seen = await pat.evaluate(() => ({
      status: document.getElementById("status")?.textContent,
      gate: document.querySelector(".gate")?.textContent?.trim().slice(0, 200),
      tabs: document.getElementById("tabs")?.textContent,
    }));
    throw new Error(`pat, a quarter-second away, never got a terminal: ${JSON.stringify({ ...seen, errors: pat.errors })}\n${e.message}`);
  });
  await open(pat, "ro.txt");
  await pat.locator("#viewer .view-line").first().click();
  await pat.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  // Read-only on while pat is typing, a quarter of a second away: some of it
  // reaches the host after the switch and is refused there.
  const typing = pat.keyboard.type("abcdefghijklmnop", { delay: 40 });
  await sleep(300);
  panel.press("l");
  await typing;
  await pat.locator("#readonly:not([hidden])").waitFor({ timeout: 10_000 });
  await sleep(1500);
  panel.press("l");
  await pat.locator("#readonly[hidden]").waitFor({ state: "attached", timeout: 10_000 });
  await pat.waitForFunction(() => document.getElementById("viewer")?.dataset.editing === "ro.txt", null, { timeout: 15_000 });
  await sleep(600);
  await pat.locator("#viewer .view-line").first().click();
  await pat.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
  await pat.keyboard.type(" AFTER");
  const disk = await onDisk(roFile, (t) => t.includes("AFTER"), 10_000);
  const shown = await until(async () => {
    const t = await editorText(pat);
    return t.trimEnd() === disk.trimEnd() ? t : null;
  }, 8000);
  check(disk.includes("AFTER") && shown, "read-only switched on mid-typing and off again: later typing reaches the file, and the page agrees with it", `disk ${JSON.stringify(disk)}, page ${JSON.stringify(await editorText(pat))}`);

  // And while it is on, the host drops a guest's keystrokes itself — the
  // page not sending them is only manners.
  const wire = new Guest(`ws://127.0.0.1:${PORT}/ws`, panelLink.session, "wire", panelLink.key);
  await wire.connect();
  await wire.waitUntil((g) => g.ptys.size >= 1, "the terminal pat has");
  const [wirePty] = [...wire.ptys.keys()];
  await wire.ready(wirePty);
  panel.press("l");
  await wire.waitUntil((g) => g.ptyMessages.some((m) => m.t === "read_only" && m.read_only === true), "the read-only notice");
  wire.type(wirePty, "echo RO-$((6*7))\r");
  await sleep(1500);
  check(!(wire.ptys.get(wirePty) ?? "").includes("RO-42"), "with the host's [l] on, a guest's keystrokes are dropped at the host");
  wire.close();
  await pat.close();
  lag.close();
  panel.press("l");

  // Locked, then the relay restarts — as it does at every deploy. The new
  // relay has never heard of anyone; the agent vouches for those it let in,
  // and the lock keeps out everyone else.
  const quinn = await browser.newPage();
  quinn.errors = [];
  quinn.on("pageerror", (e) => quinn.errors.push(e.message));
  await quinn.goto(`${RELAY}/j/${panelLink.session}#k=${panelLink.key}`);
  await quinn.fill("#name", "quinn");
  await quinn.click("#join button[type=submit]");
  await quinn.locator(".term.shown .xterm").first().waitFor({ timeout: 30_000 });
  await until(async () => /quinn/.test(panel.output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")), 8000);
  panel.press("x");
  await quinn.locator("#locked:not([hidden])").waitFor({ timeout: 10_000 });
  check(
    await quinn.locator(".toast", { hasText: "locked this session" }).waitFor({ timeout: 5000 }).then(() => true, () => false),
    "locking is said in words, not only a badge",
  );
  procs.kill(relay);
  await sleep(300);
  relay = await startRelay();
  const quinnBack = await until(async () => {
    if (await quinn.locator(".gate").count()) return `turned away: ${await quinn.locator(".gate h1").textContent()}`;
    return (await quinn.locator("#status").textContent()) === "connected" && (await quinn.locator("#locked").isVisible()) ? "in" : null;
  }, 40_000, 250);
  check(quinnBack === "in", "a locked session takes its guests back after the relay restarts", String(quinnBack));
  // The badge was put up as the lock was turned, and by nothing else.
  await quinn.reload();
  await quinn.fill("#name", "quinn");
  await quinn.click("#join button[type=submit]");
  check(
    await quinn.locator("#locked:not([hidden])").waitFor({ timeout: 10_000 }).then(() => true, () => false),
    "a guest who reloads in a locked session is shown that it is locked",
  );
  check((await quinn.locator(".toast", { hasText: "locked this session" }).count()) === 0, "and is not told it as news");
  const rex = await browser.newPage();
  await rex.goto(`${RELAY}/j/${panelLink.session}#k=${panelLink.key}`);
  await rex.fill("#name", "rex");
  await rex.click("#join button[type=submit]");
  check(
    await rex.locator(".gate h1", { hasText: "This session is locked" }).waitFor({ timeout: 15_000 }).then(() => true, () => false),
    "and still turns away someone new",
  );
  await rex.close();

  // [k], quinn's number, Enter: the host's kick, pressed as the host would.
  // The number is the one the panel shows beside quinn; it is read from the
  // page, because the panel draws only what changed and its output cannot be
  // read back as rows.
  const number = await quinn.locator("#people .person.me").getAttribute("data-id");
  if (check(number, "quinn has a number to be kicked by", String(number))) {
    panel.press("k");
    await sleep(200);
    for (const digit of number) panel.press(digit);
    panel.press("\r");
    check(
      await quinn.locator(".gate h1", { hasText: "You were removed from this session" }).waitFor({ timeout: 10_000 }).then(() => true, () => false),
      "a guest the host kicks is told so",
    );
    await quinn.reload();
    if (await quinn.locator("#name").count()) {
      await quinn.fill("#name", "quinn");
      await quinn.click("#join button[type=submit]");
    }
    check(
      await quinn.locator(".gate h1", { hasText: "This session is locked" }).waitFor({ timeout: 15_000 }).then(() => true, () => false),
      "and does not get back into the locked session by reloading",
    );
  }
  await quinn.close();
  panel.press("q");
  await rm(panelDir, { recursive: true, force: true });

  // ---- the host away for longer than the relay waits, and a quiet connection --
  // Two that take about a minute each, together. With typing the host never
  // had, the page used to be taken down the moment the relay gave up, and the
  // typing with it; the banner had promised to send it.
  await open(ana, "long.txt");
  await ana.keyboard.press("Escape");
  await focusEditor(ana);
  await ana.keyboard.press(START);
  agentHop.cut();
  await ana.locator("#away:not([hidden])").waitFor({ timeout: 10_000 });
  await ana.keyboard.type("LETGO ");
  // Both ways gone, and neither end told.
  const quietAt = Date.now();
  quietHop.stall("up");
  quietHop.stall("down");
  const noticed = await gus.locator("#status", { hasText: "reconnecting" }).waitFor({ timeout: 80_000 }).then(() => Date.now() - quietAt, () => 0);
  quietHop.restore();
  check(noticed, `a guest whose connection goes quiet is told, and dials again${noticed ? ` (after ${Math.round(noticed / 1000)} s)` : ""}`);
  const stayed = await ana.locator("#away button", { hasText: "Save a copy" }).waitFor({ timeout: 60_000 }).then(() => true, () => false);
  if (check(stayed, "a page with typing the host never had is kept when the relay stops waiting for them", (await ana.locator(".gate h1").count()) ? await ana.locator(".gate h1").textContent() : "")) {
    check(await leaving(), "and leaving it still asks first");
    const [download] = await Promise.all([ana.waitForEvent("download", { timeout: 10_000 }), ana.click("#away button")]);
    const saved = await readFile(await download.path(), "utf8");
    check(download.suggestedFilename() === "long.txt" && saved.startsWith("LETGO "), "and what was typed can be saved from it", `${download.suggestedFilename()}: ${JSON.stringify(saved.slice(0, 40))}`);
    // Everyone with nothing to lose is told it is over.
    check(
      await dan.locator(".gate h1", { hasText: "The host has been away too long" }).waitFor({ timeout: 10_000 }).then(() => true, () => false),
      "while a page with nothing unsent says the host has been away too long",
    );
    agentHop.restore();
    const sent = await onDisk(long, (t) => t.includes("LETGO "), 45_000);
    check(sent.includes("LETGO "), "and when the host is back after all, it reaches the file", JSON.stringify(await ana.locator("#away").textContent()));
    check(!(await leaving()), "and leaving asks nothing again");
  }
  quietHop.close();

  for (const [who, page] of [["ana", ana], ["dan", dan], ["pat", pat], ["quinn", quinn]]) {
    check(page.errors.length === 0, `no page errors (${who})`, page.errors.join(" | "));
  }

  for (const b of browsers) await b.close();
  guestHop.close();
  agentHop.close();
  finish(procs, "the guest's page holds up through blips, Back, restarts and the host away");
}

main()
  .catch(async (e) => {
    fail(e.stack ?? String(e));
    for (const b of browsers) await b.close().catch(() => {});
    procs.killAll();
    process.exit(1);
  })
  .finally(() => {
    if (workdir) rm(workdir, { recursive: true, force: true }).catch(() => {});
  });
