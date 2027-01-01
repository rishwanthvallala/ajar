#!/usr/bin/env node
// Runs commands in a real browser: node x86/page/check.mjs <folder> <runs> <command> [<command> ...]
// BROWSER: chromium, firefox or webkit; CHANNEL: an installed one, as chrome. CWD, ROOT_ENV: where,
// and NAME=value, a line each; UID_: as whom. SHOW: how much of what it says; LOUD=1: what was translated.
import { chromium, firefox, webkit } from "playwright";
import { serve } from "./serve.mjs";

const [root, runs, ...commands] = process.argv.slice(2), { BROWSER = "chromium", CHANNEL, ROOT_ENV } = process.env;
const { server, url } = await serve(root), b = await { chromium, firefox, webkit }[BROWSER].launch({ channel: CHANNEL });
console.log(`${BROWSER} ${b.version()}`);
let bad = 0;
for (const c of commands) {
  const p = await b.newPage(); p.on("console", (m) => console.log(m.text())); p.on("pageerror", (e) => console.log(`page: ${e.stack}`));
  await p.goto(url); await p.waitForFunction("globalThis.run");
  const r = await p.evaluate(async ([c, runs, env, loud, cwd, uid]) => {
    let text = ""; const d = new TextDecoder();
    const r = await run(["/bin/sh", "-c", c], { runs, env, loud, cwd, uid, write: (fd, b) => { text += d.decode(b, { stream: true }); }, say: (s) => console.log(s) });
    return { ...r, text };
  }, [c, +runs, (ROOT_ENV ?? "").split("\n").filter(Boolean), !!process.env.LOUD, process.env.CWD, +(process.env.UID_ ?? 0)]);
  console.log(`$ ${c}\n${r.text.slice(0, +(process.env.SHOW ?? 1500))}-- exit ${r.code}, ${r.ms.join(", ")} ms, ${(r.fetched / 1048576).toFixed(1)} MB of files`);
  if (r.code) bad++;
  await p.close();
}
await b.close(); server.close(); process.exit(bad ? 1 : 0);
