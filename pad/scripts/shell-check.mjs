#!/usr/bin/env node
// The pad's shell, held to what a person knows of bash: the pad's own
// commands inside a script, commands of several lines, what survives a ctrl-c,
// output into a pipe and a file.
//
// terminal-check.mjs is the keys and the screen, user-check.mjs the page
// around it. This began on 22 December, when `aws` in a script was "command
// not found": every command the pad adds was an alias, which only a line
// somebody types has. Looking for what else a terminal does and this one did
// not found the rest of what is here — `ls | wc -l` said 1, a here-document
// could not be typed, `$?` was 0 on the next line whatever had failed.
//
//   npx vite build && node scripts/shell-check.mjs
//   PAD_ORIGIN=https://code.rishwanth.dev node scripts/shell-check.mjs
//
// The language case needs the package mirror (public/packages), and is left
// out where there is none, as on CI.

import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../../web/package.json", import.meta.url))("playwright");
import { marked } from "./check-mark.mjs";
const ROOT = fileURLToPath(new URL("../dist/", import.meta.url));
const PORT = 5221;
const LIVE = process.env.PAD_ORIGIN ?? null;
const LANGUAGES = LIVE || existsSync(join(ROOT, "packages"));
const TYPES = {
  ".html": "text/html", ".css": "text/css", ".json": "application/json", ".map": "application/json",
  ".wasm": "application/wasm", ".webc": "application/webc", ".js": "text/javascript", ".mjs": "text/javascript",
};

const server = createServer(async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
  if (path.startsWith("/api/pad/")) {
    res.setHeader("Content-Type", "application/json");
    return res.end(req.method === "PUT" ? JSON.stringify({ seq: 1 }) : JSON.stringify({ exists: false, seq: 0, files: {} }));
  }
  if (path === "/sw.js") res.setHeader("Service-Worker-Allowed", "/");
  try {
    const file = join(ROOT, path);
    const body = await readFile(file);
    res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
    res.end(body);
  } catch {
    res.setHeader("Content-Type", "text/html");
    res.end(await readFile(join(ROOT, "index.html")));
  }
});
if (!LIVE) await new Promise((r) => server.listen(PORT, r));
const ORIGIN = LIVE ?? `http://127.0.0.1:${PORT}`;

const profile = process.env.PROFILE ?? (await mkdtemp(join(tmpdir(), "pad-shell-")));
const context = await marked(await chromium.launchPersistentContext(profile, { channel: process.env.PAD_BROWSER_CHANNEL || undefined, headless: true, viewport: { width: 1280, height: 800 } }), ORIGIN);
const page = context.pages()[0] ?? (await context.newPage());
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));

const failed = [];
const expect = (name, pass, detail) => {
  console.log(pass ? `  ok   ${name}` : `  FAIL ${name}\n         ${detail}`);
  if (!pass) failed.push(`  FAIL ${name}`);
};

const settle = (ms = 150) => page.waitForTimeout(ms);
const idle = (ms) => page.waitForFunction(() => window.__pad?.shellBusy() === false, null, { timeout: ms }).then(() => true, () => false);
/** What the last command printed, without its colours. */
const output = async () => (await page.evaluate(() => window.__pad.lastOutput() ?? "")).replace(/\r/g, "").trimEnd();
const screen = () => page.evaluate(() => (document.querySelector("#terminal .xterm-rows")?.innerText ?? "").replace(/\u00a0/g, " "));
const lastLine = async () => (await screen()).split("\n").map((l) => l.trimEnd()).filter(Boolean).at(-1) ?? "";
const press = (key) => page.keyboard.press(key);
async function paste(text) {
  await page.evaluate((t) => {
    const data = new DataTransfer();
    data.setData("text/plain", t);
    document.querySelector("#terminal .xterm-helper-textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}
/** Paste a command, of however many lines, press Enter, and give back what it printed. */
async function run(command, ms = 30_000) {
  await paste(command);
  await press("Enter");
  await settle();
  // Over, and staying so: a paste of several commands is several of them.
  const over = (await idle(ms)) && (await settle(80), await idle(ms));
  return over ? await output() : `still running after ${ms} ms: ${await lastLine()}`;
}
/** One command and what it has to print: the text, or a pattern. */
async function prints(name, command, want, ms) {
  const got = await run(command, ms);
  expect(name, want instanceof RegExp ? want.test(got) : got === want, `got ${JSON.stringify(got.slice(-400))}, wanted ${want instanceof RegExp ? want : JSON.stringify(want)}`);
}

try {
  await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__pad, null, { timeout: 60_000 });
  await page.click("#terminal");
  await idle(240_000);
  await prints("the shell answers", "echo ready", "ready", 240_000);

  // ---- the pad's own commands, wherever a command can be ----
  await run("mkdir t; cd t; printf 'b\\na\\nc\\n' > three");
  await prints("they are found in a script", "echo 'sort three | tail -1; curl --version | head -1; tree -L 1 | tail -1' > s.sh; bash s.sh", /^c\ncurl .*\n.*\d files?$/);
  await prints("…run by its name, and by sh", "chmod +x s.sh; ./s.sh | head -1; sh s.sh | head -1", "c\nc");
  await prints("…in a program's subprocess, xargs and find -exec", "python -c 'import subprocess;print(subprocess.check_output([\"sort\",\"three\"]).decode().split())'; echo three | xargs sort | head -1; find . -name three -exec sort {} \\; | head -1", "['a', 'b', 'c']\na\na");
  await prints("aws in a script says how to have it", "echo 'aws s3 ls' > a.sh; bash a.sh", /^aws: .*pip install awscli/);
  await prints("which and command -v find them", "which curl; command -v sort", "/ajar/bin/curl\n/ajar/bin/sort");
  await prints("and a search of the folder does not", "cd ..; grep -rl GNU . ; ls -A | grep -vc ajar; cd t", /^\d+$/);
  await prints("a command there is not says so", "foozle; echo $?", /^bash: foozle: command not found\n\d+$/);

  // ---- a pipe or a file is not a terminal ----
  await prints("ls into a pipe is a name a line", "ls | wc -l; x=$(ls three s.sh); echo \"$x\"", /^3\ns\.sh\nthree$/);
  await prints("no colour codes in a file", "python -c '1/0' 2> e; cat -v e | grep -c '\\^\\['; echo '{\"a\":1}' | jq . | cat -v | head -1", "0\n{");
  await prints("a program on stdin is run, not talked to", "echo 'print(6*7)' | python; echo 'echo in $1' | bash -s x", "42\nin x");
  await prints("gzip and tar take a pipe", "gzip < three | zcat | wc -l; tar czf - three | tar tzf -", "3\nthree");
  await prints("a folder is copied and removed whole", "mkdir -p d/e; for i in {1..60}; do echo $i > d/e/$i; done; cp -r d f; ls f/e | wc -l; rm -rf d f; ls -d d f 2>&1 | wc -l", "60\n2");

  await prints("~ is every terminal's, and in no copy or archive of the folder",
    "echo key > ~/.k; cd ..; zip -qr /tmp/a.zip . ; tar cf /tmp/a.tar . ; cp -r . /tmp/copy; unzip -l /tmp/a.zip | grep -c 'ajar'; tar tf /tmp/a.tar | grep -c ajar; ls -A /tmp/copy | grep -c ajar; ls /tmp/copy/t/three; rm -r /tmp/copy; cat ~/.k; cd t", "0\n0\n0\n/tmp/copy/t/three\nkey");

  // ---- commands of several lines ----
  await prints("a here-document, pasted", "cat <<END | cat -A\none $((1+1))\n\ttab\nEND", "one 2$\n^Itab$");
  await prints("a loop, pasted", "for i in 1 2; do\n  echo $i\ndone", "1\n2");
  await prints("a program in quotes, over several lines", "python -c '\nfor i in range(2):\n    print(i)\n'; awk '{\n  print $2\n}' <<< 'a b'; bash -c 'echo one\necho $1' z two", "0\n1\nb\none\ntwo");
  await prints("a line break in an argument stays one argument", "python -c 'import sys; print(sys.argv[1:])' $'a\\nb' c", "['a\\nb', 'c']");
  await prints("a line of 30,000 characters", `echo ${"x".repeat(30_000)} | wc -c`, "30001");
  await page.keyboard.type("for i in 5 6; do");
  await press("Enter"); await settle(500);
  const waiting = await lastLine();
  await page.keyboard.type("echo $i; done");
  await press("Enter"); await settle(); await idle(10_000);
  expect("typed, an unfinished one asks for the rest", waiting === ">" && (await output()) === "5\n6", `prompt ${JSON.stringify(waiting)}, printed ${JSON.stringify(await output())}`);
  await page.keyboard.type("echo 'left open");
  await press("Enter"); await settle(500);
  await press("Control+c"); await settle();
  await prints("…and ctrl-c leaves it", "echo clean", "clean");

  // ---- the shell itself ----
  await run("(exit 3)");
  await prints("$? is the last command's, on the next line", "echo $?", "3");
  await prints("!! is the last command", "!!", "0");
  await prints("history has what was typed, and no more", "history | tail -2 | sed 's/^ *[0-9]* *//'", "echo $?\nhistory | tail -2 | sed 's/^ *[0-9]* *//'");
  await prints("a variable with a line break in it can be exported, and says it is not", "export KEY=$'a\\nb'", /KEY has a line break/);
  await prints("…and programs still start", "ls three; echo \"$KEY\" | wc -l; unset KEY", "three\n2");
  await run("greet() { echo hello $1; }; export -f greet");
  await prints("an exported function is there in a script", "echo 'greet you' > g.sh; bash g.sh; ls three", "hello you\nthree");
  await prints("set -e ends the shell at a failure, and not before", "set -e; true", "");
  await prints("…with set +e to go back", "set +e; false; echo on", "on");

  // ---- ctrl-c, ctrl-d, ctrl-z ----
  await run("N=7; export M=8; hey() { echo hey; }; alias yo='echo yo'");
  await paste("while true; do sleep 0.2; done"); await press("Enter"); await settle(1000);
  await press("Control+c");
  await idle(10_000);
  const as = "echo $N $M; pwd; hey; yo; sort three | head -1";
  await prints("ctrl-c ends a loop, and the shell is as it was", as, "7 8\n/workspace/t\nhey\nyo\na");
  await run("clear");
  await paste("i=0; while (( i < 90000000 )); do i=$((i+1)); done"); await press("Enter"); await settle(700);
  await press("Control+c"); await idle(10_000);
  await run("echo [$((i > 0))]");
  await paste("python -c 'x = input()'"); await press("Enter"); await settle(1500);
  await press("Control+c"); await idle(10_000);
  await run("echo here");
  expect("…and bash's own work and input() are stopped without a new shell", /\[1\]/.test(await screen()) && !/the shell|__pad/.test(await screen()), await screen());
  await prints("…which still answers", as, "7 8\n/workspace/t\nhey\nyo\na");
  await paste("cat"); await press("Enter"); await settle(1000);
  await press("Control+d");
  await idle(10_000);
  await prints("one ctrl-d ended comes back as it was", as, "7 8\n/workspace/t\nhey\nyo\na");
  await paste("sleep 2; echo slept"); await press("Enter"); await settle(700);
  await press("Control+z");
  expect("ctrl-z leaves the command running", (await idle(10_000)) && /slept/.test(await screen()), await lastLine());
  await run("exit");
  await prints("exit is a fresh start", "echo [$N]; pwd", "[]\n/workspace");

  // Bash's line editor draws what it is sent on a stderr the page did not
  // read, and stopped for good when that was full: 43 lines like these.
  await paste(`${`: ${"x".repeat(300)}\n`.repeat(150)}echo still here\n`);
  const wentOn = await page.waitForFunction(() => /^still here/.test(window.__pad.lastOutput() ?? ""), null, { timeout: 60_000 }).then(() => true, () => false);
  expect("a long session goes on", wentOn, await lastLine());

  // Two of the pad's commands at once, the first thing in a pad: two pythons
  // saving the same compiled modules, which the runtime panicked over
  // (commands.ts, FIRST_PY). New browsers, three at a time, and a new folder
  // first: without the folder the timing is another, and what this is for
  // passed 27 times of 27. With it, the version before lost 3 to 6 of 9.
  if (!LIVE) {
    const ends = async () => {
      const dir = await mkdtemp(join(tmpdir(), "pad-shell-"));
      const other = await chromium.launchPersistentContext(dir, { channel: process.env.PAD_BROWSER_CHANNEL || undefined, headless: true, viewport: { width: 1280, height: 800 } });
      try {
        const at = other.pages()[0] ?? (await other.newPage());
        const over = (ms) => at.waitForFunction(() => window.__pad?.shellBusy() === false, null, { timeout: ms }).then(() => true, () => false);
        await at.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
        await over(60_000);
        await at.waitForFunction(() => window.monaco, null, { timeout: 60_000 });
        await at.click("#terminal");
        for (const command of ["mkdir t; cd t; printf 'b\\na\\nc\\n' > three", "sort three | tail -1"]) {
          await at.keyboard.insertText(command);
          await at.keyboard.press("Enter");
          await at.waitForTimeout(150);
          if (!(await over(15_000))) return false;
        }
        return (await at.evaluate(() => window.__pad.lastOutput() ?? "")).trim() === "c";
      } finally {
        await other.close();
        await rm(dir, { recursive: true, force: true });
      }
    };
    const all = [];
    for (let i = 0; i < 3; i++) all.push(...(await Promise.all([ends(), ends(), ends()])));
    expect("a pipe between two of the pad's commands ends, in a new browser", all.every(Boolean), `${all.filter(Boolean).length} of ${all.length} did`);
  }

  // ---- a language, first named in a script ----
  if (LANGUAGES) {
    await run("N=9; printf 'node -p 6*7 | sort\\n' > n.sh");
    await prints("a script's languages are fetched, and the pad's commands stay", "bash n.sh; echo $N; which sort", "42\n9\n/ajar/bin/sort", 180_000);
    await run("printf 'int puts(const char*);int main(){puts(\"c\");}' > m.c; echo 'gcc -c m.c && gcc m.o -o m && ./m' > c.sh"); await prints("gcc compiles, in a script too", "bash c.sh", "c", 180_000);
  }

  expect("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (e) {
  expect("the run completed", false, String(e.message).split("\n")[0]);
} finally {
  await context.close();
  if (!process.env.PROFILE) await rm(profile, { recursive: true, force: true });
  server.close();
}

if (failed.length) console.log(`\n  failed:\n${failed.join("\n")}`);
console.log(failed.length ? `\n  ${failed.length} failed` : "\n  the shell does what bash does");
process.exit(failed.length ? 1 : 0);
