#!/usr/bin/env node
// Uses the page's form as somebody would: node x86/page/pick.mjs [picture.png]
import { chromium, firefox, webkit } from "playwright";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "./serve.mjs";

const { BROWSER = "chromium", CHANNEL } = process.env, { server, url } = await serve(), profile = mkdtempSync(join(tmpdir(), "x86-pick-"));
let bad = 0, p, b, asked = [];
const open = async (at = "") => { b = await { chromium, firefox, webkit }[BROWSER].launchPersistentContext(profile, { channel: CHANNEL, viewport: { width: 1000, height: 560 } }); p = await b.newPage(); p.on("dialog", (d) => d.accept()); p.on("pageerror", (e) => console.log(`page: ${e.stack}`)); p.on("request", (q) => { if (q.url().includes("/blobs/")) asked.push(q.url()); }); await p.goto(url + at); };
const screen = () => p.evaluate(() => { const a = term.buffer.active; return Array.from({ length: a.length }, (_, k) => a.getLine(k).translateToString(true)).join("\n").trimEnd(); }), note = () => p.locator("footer").innerText();
async function step(what, act, read, want, secs = 40) {
  const t = Date.now(); await act?.(); while (Date.now() - t < secs * 1000 && !want.test(await read())) await new Promise((r) => setTimeout(r, 30));
  const ok = want.test(await read()); if (!ok) bad++; console.log(`${ok ? "ok  " : "FAIL"} ${what}, ${Date.now() - t} ms${ok ? "" : `: ${await read()} / ${await note()}`}`);
}
const go = (image, command = "") => async () => { await p.fill("[name=image]", image); await p.fill("[name=command]", command); await p.keyboard.press("Enter"); };
await open();
await step("it says what it is for", null, note, /public image/);
await step("a name that is none", go("No Such!"), note, /is not an image's name/);
await step("one there is not", go("nosuchimage-at-all"), note, /there is no nosuchimage-at-all/);
await step("debian, its own command", go("debian:13-slim"), screen, /root@pad:\/# *$/);
await step("it can be typed at", () => p.keyboard.type("cat /etc/debian_version; id -un\n"), screen, /\n13\.\d+\nroot\nroot@pad/);
await step("and stopped", async () => { await p.keyboard.type("echo one > /root/f; rm /etc/issue; echo so\\ far\n"); await p.waitForFunction(() => /\nso far/.test(Array.from({ length: 24 }, (_, k) => term.buffer.active.getLine(k)?.translateToString(true)).join("\n"))); await p.click("#stop"); }, note, /^Stopped\. Its files are kept/);
await step("what it wrote is there when it runs again", go("debian:13-slim", "sh -c 'cat /root/f /etc/issue; echo two >> /root/f'"), screen, /^one\ncat: \/etc\/issue: No such file or directory$/);
await step("and it ends", null, note, /^It ended\. Its files are kept/);
await step("another, and a command with quotes", go("alpine:3", `sh -c 'echo "two  words" $((6*7))'`), screen, /^two {2}words 42$/);
await step("its end is told", null, note, /^It ended\./);
await b.close(); asked = [];
await open("?image=debian:13-slim&run=bash");
await step("a later visit, by its address", null, screen, /root@pad:\/# *$/);
const typed = (x) => () => p.keyboard.type(x);
await step("what the visit before wrote", typed("cat /root/f\n"), screen, /\none\ntwo\n/);
await step("more of it", typed("seq 200000 > /root/n; mkdir /root/d; echo th''ree >> /root/f; echo done''.\n"), screen, /\ndone\./);
const first = p; p = await b.newPage(); await p.goto(`${url}?image=debian:13-slim&run=${encodeURIComponent("sh -c 'cat /root/f; echo four >> /root/f; sleep 1'")}`);
await step("another tab has what was kept before, or says why not", null, note, /not kept: it is open in another tab/);
await p.close(); p = first; await new Promise((r) => setTimeout(r, 1500)); // a second after a change it is kept
await b.close(); await open("?image=debian:13-slim&run=bash");
await step("the browser was closed, and nothing was stopped", null, screen, /root@pad:\/# *$/);
await step("it is all there", typed("cat /root/f; tail -1 /root/n; ls -d /root/d\n"), screen, /\none\ntwo\nthree\n200000\n\/root\/d\n/);
if (process.argv[2]) await p.screenshot({ path: process.argv[2] });
await step("begun anew", async () => { await p.click("#stop"); await p.click("#anew"); }, note, /is deleted/);
await step("it is as the image is", go("debian:13-slim", "sh -c 'ls /root/f; cat /etc/issue'"), screen, /cannot access '\/root\/f'[^]*\nDebian GNU/);
const layers = asked.length; if (layers) bad++; console.log(`${layers ? "FAIL" : "ok  "} and for none of it anything was fetched again: ${layers}`);
await b.close(); server.close(); rmSync(profile, { recursive: true, force: true }); process.exit(bad ? 1 : 0);
