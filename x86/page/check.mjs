#!/usr/bin/env node
// Runs commands in a real browser: node x86/page/check.mjs <folder> <runs> <command> [<command> ...]
// BROWSER: chromium, firefox or webkit; CHANNEL: an installed one, as chrome. CWD, ROOT_ENV: where,
// and NAME=value, a line each; UID_: as whom. SHOW: how much of what it says; KEEP=1: what it writes stays for the next; LOUD=1: what was translated; TRACE=1: every call.
// VISITS: how often all of it, with the browser closed between.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright";
import { serve } from "./serve.mjs";

const [root, runs, ...commands] = process.argv.slice(2), { BROWSER = "chromium", CHANNEL, ROOT_ENV, VISITS = 1 } = process.env;
const given = { docker: process.env.IMAGE, runs: +runs, env: (ROOT_ENV ?? "").split("\n").filter(Boolean), loud: !!process.env.LOUD, trace: !!process.env.TRACE, cwd: process.env.CWD, keep: !!process.env.KEEP, uid: +(process.env.UID_ ?? 0) };
const { server, url } = await serve(root), profile = mkdtempSync(join(tmpdir(), "x86-check-"));
let bad = 0;
for (let v = 1; v <= +VISITS; v++) {
  // What a browser keeps is in its profile: each visit is another start of it with the same
  const b = await { chromium, firefox, webkit }[BROWSER].launchPersistentContext(profile, { channel: CHANNEL });
  console.log(`${BROWSER} ${b.browser()?.version() ?? ""}${VISITS > 1 ? `, visit ${v}` : ""}`);
  for (const c of commands) {
    const p = await b.newPage(); p.on("console", (m) => console.log(m.text())); p.on("pageerror", (e) => console.log(`page: ${e.stack}`));
    await p.goto(`${url}?quiet`); await p.waitForFunction("globalThis.run");
    const r = await p.evaluate(async ([c, given]) => {
      let text = ""; const d = new TextDecoder();
      const r = await run(["/bin/sh", "-c", c], { ...given, write: (fd, b) => { text += d.decode(b, { stream: true }); }, say: (s) => console.log(s) });
      await r.settled?.();
      return { ...r, settled: null, text };
    }, [c, given]);
    if (process.env.QUIET) { console.log(`\x01${r.text}\x02`); } else console.log(`$ ${c}\n${r.text.slice(0, +(process.env.SHOW ?? 1500))}-- exit ${r.code}, ${r.ms.join(", ")} ms, ${(r.fetched / 1048576).toFixed(1)} MB of files`);
    if (r.code) bad++;
    await p.close();
  }
  await b.close();
}
server.close(); rmSync(profile, { recursive: true, force: true }); process.exit(bad ? 1 : 0);
