#!/usr/bin/env node
// Runs src/check.ts in a real browser and reports what it found.
//
// This cannot be a node test. The python package fails wasm validation under
// node — `Validate("Unknown validation error")` — and cross-origin isolation,
// which the runtime needs for SharedArrayBuffer, only exists in a browser.
//
//   npx vite build && node scripts/browser-check.mjs

import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = fileURLToPath(new URL("../dist/", import.meta.url));
const PORT = 5199;

const TYPES = {
  ".html": "text/html", ".css": "text/css", ".json": "application/json",
  ".map": "application/json", ".wasm": "application/wasm", ".webc": "application/webc",
  // Every flavour of module script. A browser refuses to execute one served as
  // octet-stream, and reports it as a load failure several frames away from the
  // file that was actually mistyped — which is a long way to travel for a
  // missing table entry.
  ".js": "text/javascript", ".mjs": "text/javascript", ".cjs": "text/javascript",
};

// A real relay, with a pad directory of its own. The store checks talk to
// this over HTTP rather than to a stub, because the parts most likely to be
// wrong — reserved names, status codes, the sequence number — live in it.
// Not check-guest's 8841, which it shared until the two ran side by side.
const RELAY_PORT = 8871;
const padDir = await mkdtemp(join(tmpdir(), "ajar-pad-check-"));
const relay = spawn(
  new URL("../../target/debug/ajar-relay", import.meta.url).pathname,
  ["--bind", `127.0.0.1:${RELAY_PORT}`, "--pad-dir", padDir],
  { stdio: "ignore" },
);
for (let i = 0; i < 60; i++) {
  const up = await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`).then(() => true).catch(() => false);
  if (up) break;
  await new Promise((r) => setTimeout(r, 250));
}

/** Hand `/api/*` to the relay so the page sees one origin. */
function proxy(req, res) {
  const up = httpRequest(
    { host: "127.0.0.1", port: RELAY_PORT, path: req.url, method: req.method, headers: req.headers },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    },
  );
  up.on("error", () => {
    res.statusCode = 502;
    res.end("relay unreachable");
  });
  req.pipe(up);
}

const server = createServer(async (req, res) => {
  // The same three Caddy sets in production. Without the first two the runtime
  // fails where it is constructed rather than where it is used.
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
  // A server that takes a request and never answers it, for the store's deadline.
  if (path === "/api/pad/never-answers") return;
  // And one that answers, starts the body, and never finishes it (audit DC-07).
  if (path === "/api/pad/stalls-its-body") {
    res.setHeader("Content-Type", "application/json");
    res.writeHead(200);
    res.write('{"exists":true,');
    return;
  }
  if (path.startsWith("/api/")) return proxy(req, res);
  try {
    const file = join(ROOT, path === "/" ? "index.html" : path);
    const body = await readFile(file);
    res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
    res.end(body);
  } catch {
    res.statusCode = 404;
    res.end("not found");
  }
});

await new Promise((r) => server.listen(PORT, r));

const browser = await chromium.launch({
  channel: process.env.PAD_BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : undefined),
});
const page = await browser.newPage();
const noise = [];
page.on("pageerror", (e) => noise.push(`pageerror: ${e.message.slice(0, 200)}`));
page.on("requestfailed", (r) => noise.push(`request failed: ${r.url().slice(-60)}`));

let timedOut = false;
// The page fetches the whole runtime first, and on CI, with no mirror, from
// Wasmer's CDN: 180 s ran out there on 23 October with the page past `sort`
// and nothing wrong, so it has longer.
const BUDGET_MS = 420_000;
await page.goto(`http://127.0.0.1:${PORT}/check.html`, { waitUntil: "domcontentloaded" });
await page
  .waitForFunction(() => (window.__results ?? []).includes("DONE"), null, { timeout: BUDGET_MS })
  .catch(() => { timedOut = true; });

const results = await page.evaluate(() => window.__results ?? []);
const running = await page.evaluate(() => window.__running && `${Math.round((Date.now() - window.__running.since) / 1000)} s since it began \`${window.__running.command}\``);
await browser.close();
server.close();
relay.kill();
await rm(padDir, { recursive: true, force: true });

// The notes first, each cut short, and the failures again at the very end:
// CI keeps only the end of the log where anyone can read it, and on its Mac
// a run's notes — the runtime's "fatal signal" chatter — filled all of it.
for (const n of noise) console.log(`  note: ${n.length > 300 ? `${n.slice(0, 300)}…` : n}`);
for (const line of results.filter((l) => l !== "DONE")) console.log(`  ${line.length > 2000 ? `${line.slice(0, 2000)}…` : line}`);

const failed = results.filter((l) => l.startsWith("FAIL"));
if (timedOut) {
  // Again, last: the results fill what CI keeps of the log, and the notes —
  // a request that failed, the runtime's own words — are what say why.
  for (const n of noise.slice(-15)) console.log(`  note: ${n.length > 200 ? `${n.slice(0, 200)}…` : n}`);
  console.log(`\n  the page never finished in ${BUDGET_MS / 1000} s; the last case it finished is the last line above the notes${running ? `, ${running}` : ""}\n`);
  process.exit(1);
}
if (failed.length) {
  console.log("\n  failed:");
  // The start of each: a result can carry the runtime's own output, and on
  // CI's Mac that was a wall of "fatal signal" that hid the check's name.
  for (const line of failed) console.log(`    ${line.length > 240 ? `${line.slice(0, 240)}…` : line}`);
  console.log(`\n  ${failed.length} check${failed.length === 1 ? "" : "s"} failed\n`);
  process.exit(1);
}
console.log("\n  the runtime holds\n");
