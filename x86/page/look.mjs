#!/usr/bin/env node
// Opens the page, types at its shell, and looks: node x86/page/look.mjs <folder> <picture.png>
import { chromium, firefox, webkit } from "playwright";
import { serve } from "./serve.mjs";

const [root, picture] = process.argv.slice(2), { BROWSER = "chromium", CHANNEL } = process.env;
const { server, url } = await serve(root), b = await { chromium, firefox, webkit }[BROWSER].launch({ channel: CHANNEL }), p = await b.newPage({ viewport: { width: 1000, height: 640 } });
p.on("console", (m) => console.log(m.text())); p.on("pageerror", (e) => console.log(`page: ${e.stack}`));
const screen = () => p.evaluate(() => { const a = term.buffer.active; return Array.from({ length: a.length }, (_, k) => a.getLine(k).translateToString(true)).join("\n").trimEnd(); });
let bad = 0;
async function step(what, keys, want, secs = 30) {
  const t = Date.now(); await keys?.();
  while (Date.now() - t < secs * 1000 && !want.test(await screen())) await new Promise((r) => setTimeout(r, 30));
  const ok = want.test(await screen()); if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}, ${Date.now() - t} ms${ok ? "" : `\n${await screen()}`}`);
}
const type = (x) => () => p.keyboard.type(x), press = (...k) => async () => { for (const x of k) await p.keyboard.press(x); };
await p.goto(url);
await step("a prompt", null, /[$#] *$/);
await step("a command", type("uname -m; echo $((6*7)) > n; cat n\n"), /x86_64\n42\n.*[$#] *$/);
await step("python's prompt", type("python3 -q\n"), />>> *$/);
await step("python answers", type("sum(range(10))\n"), /\n45\n>>> *$/);
await step("python's loop stops", async () => { await p.keyboard.type("while True: pass\n\n"); await new Promise((r) => setTimeout(r, 1500)); await p.keyboard.press("Control+c"); }, /KeyboardInterrupt\n>>> *$/);
await step("back to the shell", press("Control+d"), /[$#] *$/);
await step("the whole screen", type("python3 full.py\n"), /size \d+x\d+ key/);
await step("an arrow", press("ArrowUp"), /key KEY_UP/);
await step("another size", () => p.setViewportSize({ width: 800, height: 500 }), /key KEY_RESIZE/);
await step("and away", type("q"), /left\n.*[$#] *$/);
await step("a job stopped", async () => { await p.keyboard.type("sleep 30\n"); await new Promise((r) => setTimeout(r, 1000)); await p.keyboard.press("Control+z"); }, /Stopped +sleep 30\n.*[$#] *$/);
if (picture) await p.screenshot({ path: picture });
console.log(await p.locator("footer").innerText());
await b.close(); server.close(); process.exit(bad ? 1 : 0);
