#!/usr/bin/env node
// The programs the pad builds for itself — make, git, vim, less, perl, zsh,
// lua, man, and ps, top and the rest of procps — used as they are used anywhere: a
// source edited and built again, a merge, a page of a log, a file changed by
// vim's keys, a script with modules. And what the engine built here gives the
// others: python's threads, its processes and its environments.
//
//   npx vite build && node scripts/programs-check.mjs
//   PAD_ORIGIN=https://code.rishwanth.dev node scripts/programs-check.mjs
//
// They come from runtime/build.sh, and this passes with nothing checked
// where they have not been built, as on CI.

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
const PORT = 5253;
const LIVE = process.env.PAD_ORIGIN ?? null;
// Built by runtime/build.sh, which CI does not run: it has them by their hashes.
const own = existsSync(join(ROOT, "packages/own.json")) ? await readFile(join(ROOT, "packages/own.json"), "utf8") : "";
if (!LIVE && !own.includes('"ajar/git"')) {
  console.log("  the pad's own programs are not in its packages (runtime/build.sh): nothing to check");
  process.exit(0);
}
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

const profile = process.env.PROFILE ?? (await mkdtemp(join(tmpdir(), "pad-programs-")));
const context = await marked(await chromium.launchPersistentContext(profile, { channel: process.env.PAD_BROWSER_CHANNEL || undefined, headless: true, viewport: { width: 1280, height: 800 } }), ORIGIN);
const page = context.pages()[0] ?? (await context.newPage());
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));

const failed = [];
const expect = (name, pass, detail) => {
  console.log(pass ? `  ok   ${name}` : `  FAIL ${name}\n         ${detail}`);
  if (!pass) failed.push(`  FAIL ${name}`);
};

// A page that has stopped answers no question, and playwright waits for one
// without end: on CI the job was cancelled after its hour, and its output with
// it (22 December). So this ends itself, and says where it was.
let doing = "opening the pad";
const DEADLINE = 10 * 60_000;
setTimeout(() => {
  console.log(`  FAIL stopped after ${DEADLINE / 60_000} minutes at: ${doing}`);
  process.exit(1);
}, DEADLINE).unref();

const settle = (ms = 150) => page.waitForTimeout(ms);
const idle = (ms) => page.waitForFunction(() => window.__pad?.shellBusy() === false, null, { timeout: ms }).then(() => true, () => false);
/** What the last command printed, without its colours and what a pager sets. */
const output = async () => (await page.evaluate(() => window.__pad.lastOutput() ?? "")).replace(/\r|\x1b(\[[?>\d;]*[A-Za-z]|[=>])/g, "").trimEnd();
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
  doing = command.slice(0, 200);
  const before = await page.evaluate(() => window.__pad.ran());
  await paste(command);
  await press("Enter");
  // One more has ended than had. That the shell is free would not say so: it
  // is before the command begins, too, and a slow machine is slow to begin.
  const ended = await page.waitForFunction((n) => window.__pad.ran() > n, before, { timeout: ms }).then(() => true, () => false);
  // Over, and staying so: a paste of several commands is several of them.
  const over = ended && (await idle(ms)) && (await settle(80), await idle(ms));
  return over ? await output() : `still running after ${ms} ms: ${await lastLine()}`;
}
/**
 * One command and what it has to print: the text, or a pattern. A pipe that
 * does not end is stopped and asked once more, and that is said: on a busy
 * machine the runtime loses the end of one now and then, `cat x | grep y` too
 * (docs/open-points.md), and all after it would fail for that.
 */
async function prints(name, command, want, ms) {
  let got = await run(command, ms);
  if (got.startsWith("still running") && command.includes("|")) {
    console.log(`  note: a pipe did not end, and is asked again: ${command.slice(0, 80)}`);
    await press("Control+c");
    await idle(10_000);
    got = await run(command, ms);
  }
  expect(name, want instanceof RegExp ? want.test(got) : got === want, `got ${JSON.stringify(got.slice(-400))}, wanted ${want instanceof RegExp ? want : JSON.stringify(want)}`);
}

try {
  await page.goto(`${ORIGIN}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__pad, null, { timeout: 60_000 });
  // The editor comes last: before it the terminal shows a prompt and may not
  // be listening, and a line pasted then is lost.
  await page.waitForFunction(() => window.monaco, null, { timeout: 60_000 });
  await idle(60_000);
  await page.click("#terminal");
  // Not `idle`: the runtime may still be on its way, from Wasmer's CDN where
  // there is no mirror, and until it is here nothing is busy.
  await paste("echo ready"); await press("Enter");
  const answered = await page.waitForFunction(() => /^ready/.test(window.__pad.lastOutput() ?? ""), null, { timeout: 240_000 }).then(() => true, () => false);
  expect("the shell answers", answered, await lastLine());
  await idle(30_000);

  const type = (text) => page.keyboard.type(text);
  /** A full-screen program: started, given keys, and what is on the screen. */
  async function keys(command, ...presses) {
    doing = command;
    await paste(command);
    await press("Enter");
    // Here, and drawing: its first use fetches it.
    await page.waitForFunction(() => window.__pad.shellBusy(), null, { timeout: 60_000 }).catch(() => {});
    await settle(2500);
    for (const p of presses) {
      if (/^(Enter|Escape|Tab|Arrow\w+|Control\+.)$/.test(p)) await press(p);
      else await type(p);
      await settle(250);
    }
  }
  const shows = async (name, want) => { const got = await screen(); expect(name, want.test(got), JSON.stringify(got.slice(-500))); };

  // A program fetched when first typed comes with a new shell. It had a /tmp of
  // its own: `cd /tmp/x; git init` made a repository in the pad's folder.
  await run("mkdir /tmp/kept; cd /tmp/kept; echo here > f");
  await prints("what is in /tmp is there when a program arrives", "make --version | wc -c > n; pwd; cat f; test -s n && ls | wc -l; cd /workspace; rm -r /tmp/kept", "/tmp/kept\nhere\n2", 120_000);

  // ---- make ----
  await run("printf 'out: in\\n\\tsort $< > $@\\nall: a b\\na b:\\n\\t@sleep .2; echo made $@ $(shell echo x)\\nbad:\\n\\tfalse\\nsub:\\n\\t$(MAKE) out\\n' > Makefile; printf 'b\\na\\n' > in");
  await prints("make builds, and says when there is nothing to do", "make; make; cat out", "sort in > out\nmake: 'out' is up to date.\na\nb", 120_000);
  await prints("a source changed is built again, though it is as long", "sleep 1; printf 'd\\nc\\n' > in; make; cat out", "sort in > out\nc\nd");
  await prints("several at once, and a makefile's own shell", "make -j2 all | sort", "made a x\nmade b x");
  await prints("a recipe that fails fails make, and says where", "make bad; echo $?; make none; echo $?", /^false\nmake: \*\*\* \[Makefile:7: bad\] Error 1\n2\nmake: \*\*\* No rule to make target 'none'\. {2}Stop\.\n2$/);
  await prints("make runs make", "touch in; sleep 1; touch in; make sub", /make\[1\]: Entering directory.*\nsort in > out\nmake\[1\]: Leaving directory/);
  await run("printf 'int puts(const char*);int main(){puts(\"built\");}' > p.c; printf 'p: p.o\\n' > c.mk");
  await prints("what a makefile compiles with is fetched before it runs", "make -f c.mk p && ./p", /cc +-c -o p\.o p\.c\ncc +p\.o +-o p\nbuilt$/, 300_000);

  // ---- git ----
  await run("rm -f ./*; git config --global user.name 'A Person'; git config --global user.email a@example.com; git config --global init.defaultBranch main", 120_000);
  await prints("git commits every change, those of a moment and a length included", "git init -q g; cd g; for i in 1 2 3 4 5; do echo $i > f; git add .; git commit -qm \"commit $i\"; done; git log --oneline | wc -l; git status --short; find .git -name 'tmp_*' | wc -l", "5\n0");
  await prints("a branch, a merge and its graph", "git switch -qc side; echo s > s; git add .; git commit -qm side; git switch -q -; echo 6 > f; git commit -qam six; git merge -q side -m merged; git log --format=%s --graph | head -4", /^\* {3}merged\n\|\\ {2}\n\| \* side\n\* \| six$/);
  await prints("a conflict is marked, and given up", "git switch -qc other HEAD~2; echo x > f; git commit -qam x; git merge main; echo $?; cat f; git merge --abort; git status --short; git switch -q main", /CONFLICT \(content\).*\n.*\n1\n<<<<<<< HEAD\nx\n=======\n6\n>>>>>>> main$/);
  await prints("stash, rebase and gc", "echo y >> f; git stash -q; git stash pop -q; git diff --stat | tail -1; git checkout -q f; git rebase -q HEAD~1; echo $?; git gc -q; git fsck 2>/dev/null; git count-objects -v | grep ^garbage:", / 1 file changed, 1 insertion\(\+\)\n0\n(.*\n)*garbage: 0$/);
  await prints("another folder is cloned, pulled from and pushed to", "cd ..; git clone -q g h; cd h; echo n > n; git add n; git commit -qm n; git push -q origin HEAD:pushed; git -C ../g log -1 --format=%s pushed; git pull -q; echo $?; cd ../g", "n\n0");
  await prints("a site is not, and why is said", "git clone https://github.com/a/b 2>&1 | grep network", /a pad has no network for git/);
  await prints("a hook runs", "mkdir -p .git/hooks; printf '#!/bin/sh\\necho hook ran\\n' > .git/hooks/pre-commit; echo h > h; git add h; git commit -qm h; rm .git/hooks/pre-commit", "hook ran");
  await run("for i in $(seq 30); do echo $i > f; git commit -qam \"many $i\"; done");
  await keys("git log", "/many 7", "Enter");
  await shows("a long log is paged, and searched", /many 7\n/);
  await press("q"); await idle(10_000);
  await keys("git commit --amend", "Control+k", "amended", "Control+x", "y", "Enter"); await idle(10_000);
  await prints("a message is written in the editor", "git log -1 --format=%s", "amended");
  await run("echo z >> f");
  await keys("git add -p", "y", "Enter"); await idle(10_000);
  await prints("and part of a file is staged by answering", "git status --short; git commit -qm z", "M  f");

  // ---- less ----
  await run("seq 200 > a.txt");
  await keys("seq 500 | less", "G");
  await shows("less reads a pipe, and its keys from the terminal", /499\n500\n\(END\)/);
  await press("q"); await idle(10_000);
  await keys("less a.txt", "Control+c", "G");
  await shows("ctrl-c is for less to answer, and does not end it", /199\n200\n\(END\)/);
  await press("q"); await idle(10_000);
  await keys("less a.txt", "Control+z"); await idle(10_000);
  await keys("fg", "G");
  await shows("ctrl-z stops it, and fg brings it back as it was", /199\n200\n\(END\)/);
  await press("q"); await idle(10_000);
  await prints("into a pipe it only passes on, and more ends by itself", "seq 3 | less | wc -l; seq 2 | more", "3\n1\n2");

  await keys("top", "Control+z"); await idle(10_000);
  await keys("fg", "q"); await idle(10_000);
  await prints("and top the same", "jobs; echo $?", "0");

  // ---- vim ----
  await run("cd ..; printf 'def f(x):\\n    return x\\n' > a.py; vim --version | head -1", 120_000);
  await keys("vim a.py", "Go", "print(f(3))", "Escape", ":set nu", "Enter");
  await shows("vim edits, by its own keys", /1 def f\(x\):\n +2 +return x\n +3 +print\(f\(3\)\)\n/);
  await type(":w"); await press("Enter"); await settle(300);
  await type(":!python %"); await press("Enter"); await settle(1500);
  await shows("runs a command", /\n3\n+Press ENTER/);
  await press("Enter"); await settle(300);
  await type(":help undo"); await press("Enter"); await settle(800);
  await shows("has its help", /undo\.txt \[Help\]/);
  await type(":qa"); await press("Enter"); await idle(10_000);
  await prints("and what it wrote is there", "tail -1 a.py", "print(f(3))");
  await keys("vim a.py", "dd", "Control+z"); await idle(10_000);
  await prints("ctrl-z leaves it stopped", "jobs", /Stopped +vim a\.py/);
  await keys("fg", ":q!", "Enter"); await idle(10_000);
  await prints("and fg goes on with it", "jobs; tail -1 a.py", "print(f(3))");

  // Any wait of under a second was over at once, so what looks for a key ten times
  // a second never slept.
  await prints("a wait for a key of a third of a second is that long", "perl -MTime::HiRes=time -e 'my $t = time; my $in = \"\"; vec($in, 0, 1) = 1; select($in, undef, undef, 0.3); my $s = time - $t; print $s > 0.25 && $s < 2 ? \"waited\" : $s'", "waited");
  // A key that comes after a program last looked and before it waits, and went unheard
  // until the wait was over. Here it is pressed while a loop asks the engine nothing.
  await run([
    "cat > heard.pl <<'E'", "use strict; use Time::HiRes qw(time); $| = 1;", "my $begun;",
    "$SIG{TSTP} = sub { print time - $begun < 5 ? 'heard' : 'late', \"\\n\"; exit };",
    "my $t = time; for (1 .. 1000000) {} my $n = int(1500000 / (time - $t));",
    "$begun = time; print \"counting\\n\"; for (1 .. $n) {}",
    "my $in = ''; vec($in, 0, 1) = 1; select($in, undef, undef, 10); print \"never\\n\";", "E",
  ].join("\n"));
  await paste("perl heard.pl"); await press("Enter");
  await page.waitForFunction(() => /\ncounting/.test(document.querySelector("#terminal .xterm-rows")?.innerText ?? ""), null, { timeout: 60_000 }).catch(() => {});
  await settle(200); await press("Control+z"); await idle(20_000);
  expect("a key pressed just before a program waits ends the wait", /heard(\n|$)/.test(await output()), await output());

  // ---- perl ----
  await prints("perl's one line", "printf 'a b\\nc d\\n' | perl -lane 'print $F[1]'; perl -pi -e 's/x/y/g' a.py; head -1 a.py", "b\nd\ndef f(y):", 120_000);
  await prints("its select waits for the files it is given, and says which are ready", "(sleep 0.3; echo hi; sleep 1) | perl -MIO::Select -e '$| = 1; my $s = IO::Select->new(\\*STDIN); print scalar(my @a = $s->can_read(0.05)); print scalar(@a = $s->can_read(5)); print <STDIN>; my ($r, $w) = (q(), q()); vec($w, 1, 1) = 1; print scalar(select($r, $w, undef, 5)), vec($w, 1, 1)'", "01hi\n11", 60_000);
  await run([
    "cat > t.pl <<'E'", "#!/usr/bin/perl", "use strict; use warnings;", "use Data::Dumper; use List::Util qw(sum); use JSON::PP; use POSIX qw(floor); use Digest::MD5 qw(md5_hex); use Storable qw(dclone); use Encode;",
    "$Data::Dumper::Indent = 0;", "print Dumper(dclone({ a => [1, 2**40] })), ' ', sum(1 .. 10), ' ', encode_json([1, 'x']), ' ', md5_hex('a'), \"\\n\";",
    "my $said = `echo from shell`; print $said; system('sh', '-c', 'exit 3'); print $? >> 8, \"\\n\";",
    "my $pid = fork() // die; if (!$pid) { exit 5 } waitpid($pid, 0); print $? >> 8, \"\\n\";",
    "eval { local $SIG{ALRM} = sub { die \"alarm\\n\" }; alarm 1; sleep 5 }; print $@;", "E",
  ].join("\n"));
  await prints("its modules, a program's output, a fork and an alarm", "chmod +x t.pl; ./t.pl", "$VAR1 = {'a' => [1,'1099511627776']}; 55 [1,\"x\"] 0cc175b9c0f1b6a831c399e269772661\nfrom shell\n3\n5\nalarm");

  // ---- lua ----
  await prints("lua, its libraries and a program's output", "echo 'for w in (\"a b\"):gmatch(\"%a\") do io.write(w, \"-\") end print(#arg, io.popen(\"echo hi\"):read())' > t.lua; lua t.lua x; echo 'print(2^3)' | lua -", "a-b-1\thi\n8.0", 120_000);

  // ---- processes ----
  // Asked once it is there: a command begins as a copy of the bash that starts it, and a
  // busy machine showed it as that (CI, 29 December).
  await prints("ps has what runs, and by whom it was started", "sleep 50 & until pgrep -x sleep > /dev/null; do sleep 0.1; done; ps -o pid,ppid,comm | tail -n +2 | sed 's/  */ /g; s/^ //'; pgrep -x sleep | wc -l; pkill sleep; wait $! 2>/dev/null; echo $?", /^\[1\] \d+\n1 0 bash\n(.*\n)*(\d+) 1 sleep\n(.*\n)*1\n(\[1\].*\n)?143$/, 60_000);
  await prints("ps aux has the command's line", "sleep 41 & sleep 1; ps aux | grep '[s]leep 41' | wc -l; kill %1; wait $! 2>/dev/null; true", /(^|\n)1(\n|$)/);
  await prints("free, uptime and df answer", "free -m | awk 'NR==2 {print ($2 > 100)}'; uptime | grep -c 'load average'; df -h . | wc -l", "1\n1\n2");
  await prints("top, once and to a pipe", "top -b -n 1 | grep -c -e '^Tasks:' -e ' bash$'", /^[2-9]$/);
  await keys("top -d 1");
  await shows("top draws the screen", /Tasks:.*total[\s\S]*PID USER[\s\S]* top/);
  await press("q"); await idle(10_000);
  await keys("top -d 1");
  await press("Control+c");
  expect("and ctrl-c ends it", await idle(5_000), await lastLine());
  await prints("time says how long a program worked, and not how long it took", "TIMEFORMAT='%U %R'; time sleep 1; time python3 -c 'for i in range(4000000): pass'; unset TIMEFORMAT", /^0\.0\d\d 1\.\d+\n(0\.[1-9]|[1-9])/);
  await prints("a program that does nothing but work is stopped", "timeout -s INT 1 python3 -c 'while True: pass' 2>/dev/null; echo $?; timeout 1 python3 -c 'while True: pass'; echo $?", "124\n124");
  await prints("a shell hears of its children", "bash -c 'trap \"echo child\" CHLD; sleep .1 & wait; echo over' | sort -u", "child\nover");

  // ---- python's threads and processes ----
  await prints("python's threads", "python3 -c 'import threading as t, concurrent.futures as c; print(list(c.ThreadPoolExecutor(4).map(lambda x: x*x, range(5)))); e = t.Event(); t.Timer(.1, e.set).start(); print(e.wait(5))'", "[0, 1, 4, 9, 16]\nTrue", 60_000);
  await run([
    "cat > mp.py <<'E'", "import multiprocessing as m, concurrent.futures as c, math", "def add(q, lock, n):", "    with lock: q.put(n)", "if __name__ == '__main__':",
    "    q, lock = m.Queue(), m.Lock()", "    ps = [m.Process(target=add, args=(q, lock, i)) for i in range(4)]", "    for p in ps: p.start()", "    print(sorted(q.get(timeout=20) for _ in ps))", "    for p in ps: p.join()",
    "    print([p.exitcode for p in ps])", "    with m.Pool(3) as p: print(p.map(math.factorial, range(6)))", "    with c.ProcessPoolExecutor(2) as p: print(list(p.map(math.sqrt, [4, 9])))", "E",
  ].join("\n"));
  await prints("and its processes, with a lock, a queue and a pool", "python3 mp.py", "[0, 1, 2, 3]\n[0, 0, 0, 0]\n[1, 1, 2, 6, 24, 120]\n[2.0, 3.0]", 60_000);
  await prints(
    "and asyncio's, their output read as it comes and one ended",
    ["cat > aio.py <<'E'", "import asyncio as a, subprocess as s", "async def main():",
      "    p = await a.create_subprocess_exec('echo', 'hi', stdout=s.PIPE); print(await p.communicate())",
      "    p = await a.create_subprocess_exec('seq', '20000', stdout=s.PIPE); print(len([l async for l in p.stdout]), await p.wait())",
      "    p = await a.create_subprocess_exec('wc', '-c', stdin=s.PIPE, stdout=s.PIPE); print(await p.communicate(b'x' * 300000))",
      "    p = await a.create_subprocess_shell('sleep 30'); p.kill(); print(await p.wait())",
      "a.run(main())", "E", "python3 aio.py; rm aio.py"].join("\n"),
    "(b'hi\\n', None)\n20000 0\n(b'300000\\n', None)\n-9",
    60_000,
  );
  // A folder comes in parts of about a hundred names. Listed again for each, what
  // was deleted moved the rest along, and as many were never seen: 451 of 1,000 left.
  await prints("a folder emptied while it is read is empty", `python -c '
import os
os.mkdir("full"); os.chdir("full")
for i in range(600): open(f"file{i}", "w").close()
os.symlink("file1", "link"); os.mkdir("sub")
print(all(e.inode() == os.lstat(e.name).st_ino for e in os.scandir()))
for e in os.scandir():
    (os.rmdir if e.is_dir() else os.unlink)(e.name)
print(os.listdir())'; rm -r full`, "True\n[]");
  await prints("an environment of its own", "python3 -m venv env && . env/bin/activate && python -c 'import sys; print(sys.prefix != sys.base_prefix)'; which python pip | sed \"s:$PWD/::\"; deactivate; python3 -c 'import sys; print(sys.prefix == sys.base_prefix)'; rm -r env", "True\nenv/bin/python\nenv/bin/pip\nTrue", 120_000);

  // ---- man ----
  await prints("man has the pages of the commands here", "man tar | sed -n 3,4p; man 3 printf | grep -c 'int fprintf'; whatis git-rebase", /tar - an archiving utility\n1\ngit-rebase\(1\) - Reapply commits/, 120_000);
  await prints("git's help is its page there", "git help rebase | sed -n 3,4p", /git-rebase - Reapply commits/);
  await prints("…finds one by what it does, and shows --help for one without", "man -k 'copy files' | grep -c '^cp'; man aws | grep -c 'no manual page'; man nonesuch", "1\n1\nman: no manual entry for nonesuch");
  await keys("man ls", "/sort", "Enter", "q");
  await prints("…and pages it", "echo $?", "0");

  // ---- zsh ----
  await prints("zsh runs a script, its own way", "printf '#!/usr/bin/env zsh\\na=(x y z)\\necho $a[2] ${#a} ${(U)a}\\nprint -l *.(lua|py)(N) | head -1\\n(exit 3); echo $?\\n' > t.zsh; chmod +x t.zsh; ./t.zsh", "y 3 X Y Z\na.py\n3", 120_000);
  await keys("zsh -f", "echo $((6*7))", "Enter", "sleep 30", "Enter", "Control+c", "ec", "Tab", " done", "Enter");
  await shows("and is a shell to type at, ctrl-c and tab too", /\n42\n[\s\S]*sleep 30[\s\S]*\ndone\n/);
  await type("exit"); await press("Enter"); await idle(10_000);
  await prints("and bash is there after it", "echo $0 | grep -c bash", "1");

  expect("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (e) {
  expect("the run completed", false, String(e.message).split("\n")[0]);
} finally {
  await context.close();
  if (!process.env.PROFILE) await rm(profile, { recursive: true, force: true });
  server.close();
}

if (failed.length) console.log(`\n  failed:\n${failed.join("\n")}`);
console.log(failed.length ? `\n  ${failed.length} failed` : "\n  the programs built here are what they are anywhere");
process.exit(failed.length ? 1 : 0);
