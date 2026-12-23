# The browser tier

`pad/`. A real bash, python and coreutils compiled to WebAssembly, running in
the visitor's tab. Nothing executes on the server.

Every finding below cost real time and none of it is documented upstream.

## Running it

```sh
npm ci
npm run build:pad && node pad/scripts/fetch-packages.mjs   # mirrors ~605 MB of wasm — 66.5 MB every visit runs, the rest the languages — with .zst and .gz copies beside it; needs cargo; once
node pad/scripts/build-java.mjs && node pad/scripts/build-cxx.mjs   # Java and C++, packages of our own; once, and only for those
npm run dev:pad
cargo run -p ajar-relay -- --bind 127.0.0.1:8787 --pad-dir ./ajar-pads
npm run check --workspace=ajar-pad
```

## The binary set

Pinned, mirrored, and served from this origin — **66.5 MB raw, 15.1 MB
compressed**, across ten `.webc` files for nine pinned packages and what they
pull in. A folder that ran last week has to run this week, and a registry
nobody here controls cannot promise that.

```
wasmer/bash@1.0.25           wasmer/grep@3.12.0      syrusakbary/jq@0.1.0
  └ wasmer/coreutils@1.0.27  wasmer/sed@4.9.0        wasmer/gzip@1.14.0
python/python@3.13.20        wasmer/find@4.10.0      wasmer/tar@1.35.0
                                                     saghul/quickjs@0.0.3
```

A version without `=` is a range: `wasmer/bash@1.0.25` means 1.0.25 or any
later 1.x. Everything in `runtime.ts` is pinned with `=` now, and coreutils —
bash's dependency, which no list of packages can pin, because bash resolves
its own range — is pinned in `public/sw.js`, by answering the SDK's registry
query with one version. Until 28 September it floated, and a coreutils
release on Wasmer's side changed what every visitor ran. It is 1.0.27, not
the smaller 1.0.25, because with 1.0.25 the browser check hangs every time.
Listing `sharrattj/coreutils` beside bash, an earlier attempt, downloaded both.
`sqlite/sqlite` was dropped the same day, 25 September: it was a second copy of
the engine python's `sqlite3` module carries, so the `sqlite3` command is gone
and `import sqlite3` is not.

Note the namespaces. `sharrattj/grep` does not exist and `wasmer/grep` does;
the registry's search endpoint returns nothing for any query, including
`python`. An earlier version of this document concluded several of these tools
were unavailable, which was a wrong conclusion from a broken search — see
[what else the registry has](#what-else-the-registry-has) for how that was
eventually done properly.

`wasmer/bash` rather than `sharrattj/bash`: the older build takes SIGINT on
`$(...)` and dies with exit 130, so command substitution killed the session
shell. Backticks were unaffected, which is why it survived so long. The same
upgrade fixed shell functions, which this document used to call a WASIX
limitation and which was only ever that build.

## Commands that come from python

Files in `/ajar/bin`, first on `PATH` (`commands.ts`), each a one-line script
that runs `tools/run.py` with python — and `awk`, which is no longer python's:
since 20 October it is The One True Awk, built for the sandbox (see
[awk](#awk) below). The ones there were first, and why:

| | Why |
|---|---|
| `diff`, `patch`, `cmp`, `zip`, `unzip`, `bzip2`, `bunzip2`, `xz`, `unxz`, `tree`, `xargs`, `xxd`, `which` | No port published anywhere |
| `sort`, `tail`, `split`, `stat`, `du`, `sha256sum`, `sha1sum`, `md5sum` | Advertised by the shipped coreutils and **not compiled into it** |
| `hexdump`, `cal`, `rev` | Published in `syrusakbary/util-linux`, where only `cal` runs |
| `nano` / `edit` | Neither nano nor vim can be installed, and curses cannot start |
| `find` | Published and working, but it cannot spawn, so `-exec` produces nothing — and it exits 1 even on success, unable to restore its cwd |

`sort` and `tail` are a file each, being large. The rest of these live in
`src/tools/box.py`, those of 22 December in `more.py`, and `run.py` picks by the
name it was called by. It imports them rather than running them, so Python
compiles box.py's 360 KB once a shell. A command costs a python start, about 100
ms in headless Chromium on the work Mac. `run.py` answers `--help` too, for each
that does not itself, from the docstring of the function it is.

**They were aliases until 22 December**, and an alias is only there on a line
somebody types: `./commands.sh` said `aws: command not found`, and so did every
other command here from a script, `xargs`, `find -exec` or `subprocess` — or it
ran the runtime's own broken `sort`. They were aliases because a script on
`PATH` hung the bash of the time (`sharrattj/bash` 1.0.18); `wasmer/bash` 1.0.25
runs one, `#!` line with arguments and all. Two things decide where they are:

- **Only `/workspace` is one filesystem for every shell.** Each bash the page
  starts has an `/ajar`, a `/tmp` and an `/etc` of its own, empty, so the
  commands are put there each time (`installCommands`). The page's filesystem
  calls reach only `/workspace`: it writes them to `.ajar/setup-N`, and the
  shell copies them out and removes it.
- **A package can bring a folder that cannot be written to.** They were in
  `/usr/local` for a day, and the shell opened after Node arrived had none.

A command there can call itself: `go.py` ran `go` and found `go.py`. A wrapper
names the real one by its path, `/usr/bin/go`.

Found by going through what else a terminal does, the same day, each checked
by `shell-check.mjs`:

- **`isatty` is always true**, for a pipe and a file as well. So `ls | wc -l`
  counted columns, `gzip` and `tar` refused a pipe, colour codes went into
  files, and `python`, `bash` and `node` given a program on stdin greeted a
  person. What can tell is `fstat`: a terminal is a character device.
  `commands.ts` carries a 229-byte program that says which of a command's three
  are (`TERMINALS`), and wrappers for `ls`, `jq`, `node`, `gzip`, `bash` ask it;
  `sitecustomize.py` puts Python's right. `[ -t 1 ]` in a script is still
  always true.
- **The runtime passes arguments and the environment as lines.** An argument
  with a line break in it arrived as two — any `python -c` or `awk` program laid
  out over several — and an exported variable with one stopped every later
  program from starting, with exit 28 and no message. `__pad_after` (shell.ts)
  unexports such a variable and says so, and gives an `export -f` to scripts by
  a file; `export -f` with the program that needs it on the same line, or in a
  script, still ends in 28. The arguments are
  [below](#an-argument-with-a-line-break-in-it).
- **The terminal's line is 4,096 bytes**; a longer command hung. It goes by a
  file now (`Shell.run`).
- **`cp -r`, `rm -r`, `mv` out of the folder and `tar czf`** failed or did half,
  so those go to `more.py`; plain `cp` and `rm` stay native.
- **clang looks for its headers beside where `PATH` finds it**, once `PATH` is
  exported, which it now is: its wrapper names the folder. `clang -c` had never
  worked, and does with `-fno-integrated-cc1`.

Not mendable from here: process substitution, `exec 3<`, `mkfifo` (no
`/dev/fd`); job control; `PIPESTATUS` and `pipefail`, which see only a
pipeline's last command; an exit status over 78, which becomes 79; times and
permissions of files; `python -m venv`. The user guide lists them.

Those exports are `PIP_TARGET` and `PYTHONPATH`, both pointing at
`/workspace/.deps`, and neither is a convenience. python's own site-packages
lives under a read-only `/nix/store` path: a plain `pip install` reports
success and the package is then not importable, because the write landed in a
layer that does not outlive the process. Sending it to the folder instead makes
it real for as long as the sandbox runs. They used to sync with the pad too,
until numpy's 1,336 files met the 500 a pad holds (18 October): `.deps` is
ignored by the sync now (sync.ts), and what reaches whoever opens the link is
`requirements.txt`, which a typed `pip install` adds to (`App.recordInstalled`)
and Run installs from (`App.installRequirements`).

`find` is the one entry in that table that shadows a *working* binary, and it
earns the exception twice over. `-exec` needs to spawn, which the binary cannot
do and python can — the same capability that makes `xargs` work here. And the
shipped one exits 1 after doing its work, having failed to restore its working
directory under WASIX, so `find … && …` never ran the second half. Both faults
are silent: a correct search that looks like a failed one.

It also hides `.ajar/` from a walk, which was found by running it against the
live site: `find . -name '*.py'` listed five files nobody wrote. The shims lived
there until 22 December; what is there now is the page's notes to the sandbox
and `~`, which `sync.ts` never publishes and the file tree does not draw.
Naming the directory still reaches it, exactly as a hidden one should.

The shipped coreutils — `wasmer/coreutils`, by way of bash — is uutils 0.0.7 as
a multi-call binary. `sort file` answers `file: function/utility not found`, and
so does `sort sort file` — the name is simply not among the functions built in.
`sharrattj/coreutils`, which the pad used to pin, is the identical build, so the
newer-package move that fixed bash does nothing here, and `kilyanni/coreutils`
(GNU 9.11) cannot be installed.

### An argument with a line break in it

There are commands that are given one all the time: a program of several lines
for `awk`, `sed`, `jq`, `bash -c`, `python -c`, `node -e` or `php -r`, a JSON
body for `curl -d`, a message for `jq --arg`. `FUNCTIONS` (commands.ts), read by
the terminal's shell and by each script through `BASH_ENV`, has a function for
each of these names, and for a few that turn up with one (`tr $'\n' ' '`, `grep`
of two patterns, `env`, `sudo`). When an argument has a line break they read
`tools/lines.sh`, which finds the way in that the program has: the program goes
in a file (`-f`), a value for jq in another (`--rawfile`), for awk and `tr` it
is written `\n`, which they read; a bash script's arguments are given by a `set`
in front of it, node's and PHP's by a file each reads before the program, and
what Python runs reads all of its own from one (`PAD_ARGS`,
`sitecustomize.py`).

**What has no such way is refused**, with the reason and status 126, which the
runtime makes 79: `cut`, `java`, a file's name with a line break in it. Until 23 December the first
argument with a line break was taken for the program wherever it stood, and the
ones after it had a space for each: `bash s.sh "$message"` gave the script
`source /tmp/.pad/program.…` for its `$1`, and `jq --arg body "$message"` made
`body` the text `-f`. Both exited 0.

The other way round, a program that Python starts is given its arguments through
the same functions when one has a line break (`_lines_kept_together`): of a
command of several lines in `subprocess.run(…, shell=True)` or `os.system` only
the first was run, and the same under `xargs`, `find -exec` and `timeout`.

Still split, with nothing said: an argument to a script run by its own name
(`./s.sh "$message"`, where `bash s.sh "$message"` is right) or to a native
command that is not one of these, and what node, PHP or a C program starts.

### Held to the real ones

Each shim is checked against the real tool before being trusted — awk on thirty
programs (while it was a shim), sort on fifteen cases, tail on twelve, the boxed set on twenty-three —
and then again inside the runtime. Each refuses what it does not implement
rather than ignoring it: a `sort` that silently drops `-k` is worse than one
that says it cannot.

That was not enough. A reviewer's differential harness on 19 October — 456
cases typed as a person would, each run through the shim and the real tool —
found 211 differences, 56 of them silently wrong answers: `sort` used only the
last of several `-k` keys, among them. Since 20 October **sort is GNU sort
9.4** for everything it takes — every key in order with its own modifiers,
`-g -h -M -V -R`, `-c`/`-C`/`-m`, bytes compared as bytes — and **tail is GNU
tail without following**: bytes throughout, GNU's counts and suffixes and its
old `+N` form, a file read back from its end only as far as needed. Both pass
the harness's 51 and 27 cases, and some thousands of random inputs, against
coreutils 9.4 in the C locale; what they refuse (`sort --debug`) they refuse by
name. `check.ts` sorts by two keys inside the runtime.

`tail -f` and `-F` are here since 23 December. They were refused because
nothing else wrote to a file: a server in the background does, and another
terminal, and other people in the pad. Nothing tells a program that a file
changed, so they look once a second, or every `-s`; Ctrl-C ends them. They go by
what a read gives and not by what the runtime says of the file: to an open file
that another terminal writes to, its size stays what it was, and a new file by
an old one's name has the old one's inode number.

A second harness, on 23 December, ran a thousand lines through the pad's
commands and the ones in Debian 13, and 478 of them differed. Many were an option
nobody had written, refused by name; these were silent, and wrong: `cp -r src/.
dst` made `dst/src`, `curl -f -o data.json` emptied the file at a 404,
`dos2unix *` broke every picture in the folder, `tar` packed `../x` under a name
it would not unpack, `gunzip` of an error page gave the page and exit 0, `bc` was
wrong past fifteen digits, and `sqlite3 -csv` did not quote. They are now a
check, `pad/scripts/tools-check.py`: a line a person might type is run in a
folder of its own, and what it prints, its status and what it leaves there are
held to what the real tool did, which is recorded beside it. It takes some
seconds and needs no browser, so **a line that goes wrong goes there first**.

The cost is one python start per invocation: **214 ms against 39 ms** for a
native command. Worth paying for a command that otherwise does not exist, and
not worth paying for one that works — which is why nothing already in coreutils
is shimmed.

### Four worth knowing individually

`xargs` needs to launch other programs, and so does `find -exec`. Neither is a
limitation of the runtime: python's `os.system`, `subprocess.run` and
`os.popen` all work here, though `os.fork` does not. It was the shipped
findutils binary that could not spawn, which is why `find` is a shim too.

`patch` applies context-matched hunks with no fuzz. It writes only inside the
folder it is in: a name that is absolute or goes up with `..` is passed over, as
GNU's does, and a file that is a link is not followed (23 December). A hunk whose context does
not match is refused rather than guessed at, because patch guessing wrong is
how a file silently becomes something nobody wrote. Since 20 October it is
GNU patch 2.7.6 otherwise, ported from its source: unified, context and
normal diffs, read by their hunks' counts (a removed line that began `-- ` had
been taken for a header, and the change silently not made); a hunk found at an
offset, leaving `.orig` as GNU does; a failed one in a `.rej` in GNU's form
while the rest apply, and stderr saying when fuzz would have placed it; files
made and deleted. `-F N` asks for fuzz, and gives GNU's result. Since 28
October, git's extended headers too: a rename or copy patches the new name
("patching file b (renamed from a)") and a rename removes the old one, `new
mode` and `new file mode` set the mode, and a header with no hunks under it —
a pure rename, a mode change, an empty file made or deleted — is acted on. A
git rename was refused, after the files before it in the patch had been
changed. A binary diff is skipped, as GNU skips it, and the rest applied.

`diff`, `cmp`, `xargs` and `find` are ports of GNU's too, since 20 October,
checked against diffutils 3.10 and findutils 4.9 on the review harness's 118
cases for the five and some thousands more: `diff` is GNU's algorithm and its
formats — normal output by default, `-u`, `-c`, `-y`, `-e`, `-r` (leaving out
`.ajar`, as `find` does) — with the "\ No newline at end of file" marker it
lacked, so GNU patch could not apply its diffs; `cmp` compares bytes, so a file
and its CRLF copy differ; `xargs` reads input as GNU's does, `-I` taking whole
lines, with its exit statuses, running `-P N`'s commands one at a time; and
`find` has GNU's grammar and errors, `-depth`, a `-delete` that removes a tree
from its leaves up, and most of its tests and actions — listing a directory's
entries sorted, where GNU takes the filesystem's order. What none of them can
do here they refuse by name (`find -fstype`, `patch -D`, `diff -l`).

`diff` stops looking for the shortest answer sooner than GNU's does
(`TOO_EXPENSIVE`): two files of 20,000 lines with nothing in common took it 47
seconds, and now 3 (`-d` still insists). Files that have more in common come out
the same.

`du` reports **apparent** size, which GNU calls `--apparent-size` and not its
default. Real `du` counts allocated blocks and this filesystem has none to
count; a number invented to look like a real one would be worse than the true
one. As GNU's apparent size does, a directory itself counts as nothing — only
its files and links — a file with several hard links is counted once, and
with more than one argument what one has counted already is not counted
again, so `du -s dir dir/sub` is one line.

Of the boxed set, fifteen were checked again on 20 October against the real
ones in Ubuntu 24.04 — GNU coreutils 9.4, vim's xxd 9.1, util-linux 2.39,
tree 2.1.1, ncal, Info-ZIP zip 3.0 and unzip 6.0, bzip2 1.0.8, xz 5.4.5: the
review harness's 98 cases for them and 669 more, all alike but for what each
refuses by name and what no two machines share (a file's inode and change
time in `stat`). Fifty-eight of the harness's cases had differed — `hexdump`
reading only its first file, `xxd` ignoring `-p`, `-r -p` and `-i`, `split`
reading bytes as text, `zip` replacing an archive it should have added to.
Some of what they now do differently from before:

- **`unzip` asks before replacing a file**, as unzip does, reading the answer
  from the terminal, and with no answer replaces none and exits 1; `-o` and
  `-n` decide without asking. After the archive's name only `-d` and `-x` are
  options; anything else there is a member's name. It used to replace without
  asking. Since 28 October an encrypted member wants `-P password`: without
  one it is skipped, "unable to get password", status 5, as unzip says when
  there is no terminal to ask on — it does not prompt. A name without the
  UTF-8 flag is read as UTF-8 when it is that, which is how Info-ZIP on Linux
  and macOS writes one, and as CP437 otherwise (`zip_names`).
- **`zip -`** writes the archive to standard output, and what zip says to
  standard error, since 28 October; it made a file called `-.zip`.
- **`zip` adds to an archive** that exists rather than writing a new one over
  it, and keeps directories. `-R`, which was taken for `-r`, is refused: in
  Info-ZIP it means something else.
- **`tree`** counts the directory it lists, as tree 2.1 does (`2 directories`
  where it said `1 directory`), and draws in UTF-8 unless the locale says
  otherwise — the pad sets none, so it draws.
- **`xxd`** refuses a cluster like `-rp`, which the real one reads as `-r`
  alone and so does the wrong thing quietly: it says to write `-r -p`.
- **`bzip2` and `xz`** write the same bytes as the real ones, at every level.

`watch` was left out until 22 December, when ctrl-c here still ended the shell
rather than the command. It is in `more.py`, drawing over itself until ctrl-c.

`bc` is a calculator and not the language: exact at any length, `scale`,
`ibase`, `obase`, `-l`, variables and arrays, answered a line at a time, so it
can be talked to; `if`, `while` and `define` are refused by name. `sqlite3` is
Python's own engine behind the shell's options, modes and dot commands —
`.import`, `.dump`, `.schema`, `.mode` and the rest that people use — printing
what sqlite3 3.46 prints.

## What else the registry has

Enumerating every package that ships a command found **550 of them, with 491
distinct command names**. An earlier search probed 420 name guesses across six
namespaces and concluded most of these did not exist — guessing is not
searching, and the enumeration took one query.

There is no server-side popularity sort. `Package.totalDownloads` exists but is
partial: only 189 of the 550 report any, and `python/python` reports zero,
which cannot be true. `likersCount` is sparser and more honest — python 36,
spidermonkey 28, sqlite 26, rustpython 22. Together they give a usable
shortlist; neither alone does.

Everything on that shortlist was probed. **None of it is worth shipping:**

| | |
|---|---|
| `rg` (ripgrep), `fd` | Listed by the API, `packages.load` cannot fetch them |
| `bzip2` | Installs, then exits 11 on every invocation |
| `util-linux` | `cal` works; `rev` and `hexdump` exit 1 |
| `ruby` | `ruby -e` works; a script file exits 1 |
| `rustpython` | Works, but cannot replace CPython — see below |

**`rustpython` is 22.3 MB against CPython's 58.9 and is not a saving.**
Installed without CPython, `pwd` still answers `/workspace` while every
relative path fails and `open()` raises `PermissionError` — the exact signature
of a sandbox missing CPython. The filesystem comes from the CPython package
rather than from the runtime. Alongside CPython it passes everything, where it
is redundant.

That is also why the probe catalogue has a `without` field: a candidate
proposed as a replacement, installed next to the thing it would replace, proves
nothing.

Two namespaces now list packages the SDK cannot fetch — `kilyanni/*` and
`liftm/*`. Registry presence is no guide to installability.

## Things about this runtime that are not obvious

**The JavaScript filesystem and the process filesystem were different
namespaces** under SDK 0.11. The JS root *was* the process's working
directory: a file written to `/out.csv` from the page was `out.csv` to the
program. A path that looks absolute to a process — `/app/main.py` — landed at
`/workspace/app/main.py` instead, so Python reported `[Errno 44]` for a file
`readDir` could plainly see. Since 0.18 (16 October) the JS view takes the
process's own paths, and only those inside `/workspace`; every path in this
application is still relative to the folder, and `at()` in `runtime.ts` makes
the sandbox's from it.

**The SDK cannot be bundled.** It resolves its worker with `new URL(…,
import.meta.url)`, and that worker statically imports two siblings. A bundler
flattens the layout, the siblings 404, and **every command hangs forever with
nothing thrown**. It is vendored verbatim — see `vendor-wasmer-sdk` in
`pad/vite.config.ts` — under a folder named for a hash of its files,
`/vendor/wasmer/<hash>/`, because Caddy keeps everything under `/vendor` for a
year without asking again (below).

**`spawnShell` must pass only `terminal`.** Naming stdin/stdout/stderr
alongside it replaces the pty with pipes, and the shell stops behaving like a
terminal.

**Even with the pty, stderr is a pipe of its own.** Only stdout is read, so
`Shell.run` sends each command's stderr into it (`eval '…' 2>&1`). Until 27
September nothing did, and every error went nowhere. A traceback showed as a
bare `exit 1`, `def f(in):` looked like the pad refusing to run code, and `ls`
of a missing folder printed nothing. `terminal-check.mjs` now checks that errors
arrive, in order, and that a typed `2>/dev/null` still silences them.

**And that stderr has to be read, though nothing in it is wanted.** Bash's line
editor draws there every line it is sent, and a prompt after each. Nothing read
it until 22 December, so it filled its pipe, and bash then stopped for good, no
ctrl-c reaching it: after 43 commands of 300 letters, or 1,800 of five. Any
terminal used long enough ended so, on the live site too. `Shell.discard` reads
it and drops it; `shell-check.mjs` pastes 150 such lines.

**Two pythons at once could stop a pipe for good.** Python saves a compiled
module by writing a temporary file and renaming it. `sort x | tail -1` in a new
pad is two pythons doing that for the same modules at the same moment, and the
runtime panics ("race condition on filesystem detected", its path_rename.rs),
after which the pipe never ends. So `sitecustomize.py` (`FIRST_PY` in
`commands.ts`) lets one python save in a folder at a time; another that finds it
busy goes without, and the module is saved the next time. Measured on 22
December, three new browsers at a time: the version before ended 13 pipes of 27,
this one 27 of 27; and `pip install numpy pandas matplotlib 2>&1 | tail -2`
eight of eight. The check needs the `mkdir` before the pipe: without it the
timing is another, and the version before passed as well. That was on a Mac. On
a loaded Linux machine a pipe still fails to end now and then, one without
python too: that is the runtime's, and in [open-points.md](../open-points.md).

**Bash functions used to define fine and hang when called** — and that was a
property of `sharrattj/bash@1.0.18`, not of WASIX, which this document
previously got wrong. `wasmer/bash@1.0.25` runs them. The same upgrade fixed
`$(...)`, which took SIGINT and killed the shell on the old build while
backticks worked, so it went unnoticed for a long time.

A script on `PATH` hung there too, which is why every command the pad adds was
an alias until 22 December (above).

**A full-screen program does work, despite what this used to imply.** `curses`
imports and `initscr()` fails — there is no terminfo database — but everything
underneath it is present: `os.get_terminal_size()` reports the real size,
`tty.setraw()` works, `sys.stdin.read(1)` returns one byte unbuffered, and
cursor escapes reach the terminal. `src/tools/edit.py` is an editor written
straight against ANSI on that basis, as `nano`, `pico` and `edit`.

What it writes is what nano writes (23 December): ^O and `y` ask for the name
with the present one in it, ^X takes only y, n or ^C for an answer, ^K after ^K
is one thing to paste, Tab is a tab, a CRLF file stays one and an empty one
stays empty. Until then ctrl-→ left the editor reading for a `~` that never
came, and any key but y at ^X — Enter among them — left without saving.

It binds nothing to ctrl-c, which reaches it as a key: while the alternate
buffer is up, the page passes ctrl-c through instead of stopping the program.
ctrl-x is the way out, which is nano's key anyway, and Stop ends it.

**ctrl-c is a signal through the pty, and bash survives it.** It used to end
the shell, on the belief that bash could not survive an interrupt. Measured on
27 September it does — and ending the shell never stopped the program anyway. `terminate()` and `kill()` end bash and nothing
under it, so a python loop went on printing into the terminal a minute after
ctrl-c. Written as `\x03` into the pty, the signal stops python in any state
within 30 ms, and bash keeps its directory and variables. Two details are in
`Shell.interrupt`: a program killed mid-read leaves the read pending, and it
swallows the next line unless a newline is sent first; and a signal that lands
on bash itself abandons the sentinel, so after 300 ms bash is asked for it
again: if it was only the line that was abandoned it answers, and the shell is
as it was. If nothing has after 1.5 s — a `sleep` in a loop takes the signal in
bash's place, and the loop goes on — the shell is ended, and the next one takes
up its state (`Shell.takeOver`).

**A line that is stopped before it has begun does not begin.** Between Enter
and the shell having the line there can be seconds: the runtime starting, a
language on its way, `requirements.txt` being installed. Ctrl-C printed `^C`
then, and the line ran all the same when they were done, `rm -rf build` as
readily as any; Run stayed a greyed-out button for the whole of Go's 273 MB; a
terminal closed meanwhile ran its line with nothing to stop it from; and what
was typed was lost. Since 23 December each line, and each Run, has an
`AbortController` (`Console.turn`), aborted by ctrl-c, Stop and closing the
terminal, and looked at before each step and before the shell is given
anything. A download goes on, since the runtime cannot be told to stop one, and
the next line that needs it gets it. Run's button is Stop from the press on
(`Console.hold`), and keys are kept for the program until it has the terminal
(`handOver`).

**No threads.** The first `Thread.start()` traps in the engine ("table index
is out of bounds") and the program hangs with no output. This is the registry's
python exactly as published, with the mirror bypassed, so it is not the trim.
`src/tools/sitecustomize.py` makes `start()` raise instead. pip's progress bar
starts a thread, which is why `pip install requests` used to freeze the page:
`PIP_PROGRESS_BAR=off` is set in the shell, and it installs in about 6 s.
socketserver's threading servers — `python -m http.server` — serve their
requests in turn instead, since 15 October ([networking.md](networking.md)),
and so does Werkzeug's, under Flask. Flask's debug mode asks for the
reloader, which watches files on a thread; since 16 October `run_simple` is
given `use_reloader=False` and says so, where it was this file's traceback.
sitecustomize changes a module only once it is imported, through a finder
first on `sys.meta_path`, so the tools that start a python for every
`sort` pay nothing for it.

**A pad of more than 200 text files was a page error.** Every file had a
Monaco model, every model listens to Monaco's language service, and that
emitter calls more than 200 listeners a leak — `[001] potential listener LEAK
detected` — thrown on a timer as an unexpected error. `pip install flask`
alone puts 187 files in `.deps` (not saved since 18 October, but models then).
It is not a leak here, and a pad holds 500,
so since 16 October `App.openEditor` drops that one report from Monaco's
`errorHandler` and passes every other error on; Monaco's console warning
stays. Since 18 October a file has a model only once the editor needs one
([Opening a pad of 500 files](#opening-a-pad-of-500-files)), so only someone
who opens more than 200 files in one visit gets that far.

**More than one terminal, since 16 October** (`terminals.ts`). Each is a
`TerminalSession` — its xterm, its console, its bash — in the one sandbox, so
they share the files, and a port one listens on is reachable from another. Run
and Stop are the front one's; what needs nothing to be running (a move, an
import) waits for all of them, and the javac and fetch bridges look for
requests while any runs. A language installed by one terminal's line is seen
only by shells opened after it (toolchains.ts), so a terminal whose shell is
older gets a fresh one, where it was, at its next line (`stale`). The first
terminal is the workspace's `#terminal`; the rest are made beside it.

**Ctrl-C reaches a program's child, not the program.** A program that started
another process still running — `subprocess.Popen(["sleep", "100"])` — takes no
notice of Ctrl-C here, and neither does the child it reaches; after a second and
a half `Shell.interrupt` ends bash, and the program goes on unseen. Flask's
debug mode was the common case, without starting anything itself: its debugger
makes a `multiprocessing.Value`, and the first lock like that starts Python's
resource tracker, a process of its own. Flask served on, holding its port,
behind a prompt that looked as though it had stopped, and the next run said
"Address in use". Since 16 October `sitecustomize.py` does not start the
tracker — what it would clean up goes with the sandbox — and when an interrupt
has to end the shell the console says the program may still be running. A
program with a real child is still unreachable; only a reload ends it.

**There was no home directory until 18 October.** `~` was not expanded, so a
tool that kept something under it — pip's cache, for one — made a directory
called `~` in the folder. pip's went into every pad that installed anything,
fifty files for Flask, saved for everyone, until 16 October: the shell sets
`PIP_NO_CACHE_DIR=1`, and `~/` is ignored by the sync like `__pycache__`. That
also deleted what a pad had stored there at its next command, until 23
December: `diff` now leaves alone whatever it ignores, since what it cannot see
in the sandbox it cannot call deleted, and a file a program had put under
`node_modules` went the first time anybody ran anything. Since 18
October the shell exports a `HOME`, so what a tool keeps there is the sandbox's
and never the pad's: `/tmp/home` at first, and `/workspace/.ajar/home` since 22
December, because each shell has a `/tmp` of its own and what `aws configure`
wrote in one terminal was not there in the next.

**bash prints no prompt and echoes nothing of its own input**, even with a real
pty attached — but it *does* restore the terminal around each foreground job,
so what a running program reads is echoed by the terminal. That division is
why the page draws the prompt and echoes while composing a line, never during
a command, and strips the echo of what it sent.

**A shell that has exited still looks alive.** The output stream stays open
after bash dies, so `watchForExit()` waits on the process instead, and the
console replaces a dead shell before the next command and says so.

**ctrl-d closes the program's input.** The byte alone does nothing — there is
no canonical mode to turn it into end-of-file — so the page closes stdin
instead. That is a real EOF, and bash's own stdin too, so bash exits once the
program does and the next command starts a fresh shell. At the prompt it
deletes forward; to `nano`, both ctrl-c and ctrl-d are just keys.

**`FileStat` carries `kind` and `size` and nothing else** — no modification
time, no hash — so the sync diff must read every file to know what changed.
Affordable under the pad's caps of 500 files and 200 MB — 25 MB until 7
October, 60 until 11 October, 100 until 29 October. Timed then, in a 100 MB pad of 50 files: a
command's change is stored 0.1 s after Enter, the diff included, as at 25 MB.
The sandbox's files are in memory, so reading them all is cheap; if the caps
rise again, time it again.

**A binary cannot restore its working directory**, so the shipped `find`
exited 1 after doing its work correctly and `find … && …` never ran its second
half. That is what made a shim worth writing rather than a quirk worth
documenting; python does not chdir, so the shim exits 0.

## Probing a package before shipping it

`pad/src/packages/catalogue.ts` lists candidate packages and what each has to
do to earn its megabytes; `npm run probe --workspace=ajar-pad` installs each in
a real browser and runs its checks (`--all` for the heavy ones, `--only <name>`
for one, `PROBE_VERBOSE=1` for the detail). Adding a binary is one entry there.

Each check declares the capability it proves, so a partial pass names what is
broken rather than counting: `broken: sort, tail -n, stat`. A package that
half-works is worse than one that is absent, because it fails later and
somewhere else.

Three rules, each learned by getting it wrong:

**Install the candidate alongside the full shipped set, never alone.** A
reduced sandbox changes behaviour in ways indistinguishable from a broken
package — without python the working directory is wrong and every relative
path resolves against `/`; with a partial set a file written by python is
invisible to `cat`. Both looked exactly like a package failing, and one was
reported as a production bug before the control disproved it.

**One line per check.** The shell detects a command's end with a sentinel
appended to the same line, so an embedded newline splits the command from its
sentinel and reads as a hang. A heredoc test killed the shell and made nine
working bash features look broken.

**Never pipe through an unverified tool.** Piping through the shipped `sort`,
which is broken, made `find`, `tar` and `xargs` all look broken too.

The `__shipped__` entry is a control, not a candidate: it installs exactly what
the product installs. When it passes and a candidate fails, the candidate is at
fault; when it fails, the harness is. It caught all three mistakes above.

A program that is not a package yet can be tried the same way:
`probe.html?files=<url>` fetches a manifest — `{"files": {path: url},
"commands": [...]}` — seeds the folder with those files, and runs each command
in one shell, reporting what each printed and how long it took. The sandbox
runs a `.wasm` straight from the folder (`./java.wasm -cp . Main`), which is
how Java was tried before it was packed.

### What the probe found

**Most of what it first reported as broken was the tests, not the tools.**
`tar -C` extracts and then exits 2 the way `find` does, and chaining with `&&`
hid a successful extraction behind the status. `sqlite` reads stdin and prints
an interactive banner, which `-batch` suppresses. `node -e` puts the first
argument at `argv[1]` because there is no script path. `clang` was compiling
`printf("0")`, because the shell's own `printf` had eaten the `%d` meant for
the C source. `find -size -1k` matches nothing because GNU rounds sizes up to
whole blocks. Six of the eight first reported were mine.

What the probe found that was real, and is now fixed: `$(...)` killed the
shell, shell functions hung, and `sort`, `tail`, `split`, `stat`, `du`,
`sha256sum` and `md5sum` were absent. The first two were a bash build; the rest
are python shims.

Still real and unfixed:

| | |
|---|---|
| `lua` | Does not start; even `lua -v` exits 45. The only published build |

`find -exec` was on this list — it produced nothing in all three forms, being
unable to spawn — until `find` became a shim like the rest.

**`git` works, and needs `--no-pager`.** `git log` alone spawns a pager that
does not exist and exits 79 with no output — indistinguishable from a commit
that never happened, and reported that way here before being diagnosed. If git
is ever shipped, `shell.ts` has to set `GIT_PAGER=cat`. Asked for on 30 October
and left for a decision — where its history would live, and whether remotes
are wanted: [open-points.md](../open-points.md#git-in-the-pad).

Registry presence is **not** installability. Every `kilyanni/*` and `liftm/*`
package returns full metadata from the GraphQL API and then fails
`packages.load` with "not found" — two namespaces, so it is a property of the
registry rather than one bad publisher. `kilyanni/coreutils` is GNU 9.11 at
half the size of ours and would remove seven shims if that ever changes, so the
entries stay.

## awk

`awk` is **The One True Awk** — Kernighan's, the awk macOS ships
(github.com/onetrueawk/awk, tag 20260426, its own permissive licence) — built
for WASIX by `pad/scripts/build-awk.mjs` and committed as
`pad/src/tools/awk.wasm`, 430 KB, put on `PATH` with the shims. Until 20 October it was
`awk.py`, a translator into Python whose own first line said it was not awk:
a reviewer's harness found 79 of its 169 cases wrong, 34 of them quietly —
`/a/,/b/` printed every line, `print length` printed `<built-in function len>`,
`2^10` was 8, two numbers concatenated were OR-ed. Against gawk 5.2.1 the real
one matches 168 of the 169; the last, `print 1 == 1.0`, is a syntax error, as
POSIX's grammar and BWK's have it (`print (1 == 1.0)` is not). And it starts
in 2–6 ms, where a python shim costs 140 or more.

Committed rather than built on deploy because CI has no package mirror, and
its browser checks run awk. The build runs in a pinned Ubuntu container, with
every download checked against `pad/scripts/awk/pins.mjs`: the registry's
`clang/clang` under Wasmer's own CLI, byacc for the grammar, binaryen's
`wasm-opt`. Four builds, one from fresh downloads, made the same bytes.
`node pad/scripts/build-awk.mjs` rebuilds it — about ten minutes the first
time, one after. What it took, each in `build.sh` or in `wasix.c`, linked in
ahead of libc:

- **byacc, not bison**: bison's parser crashes that clang — the 64 KiB stack
  C++ ran into ([C++](#c)) — where byacc's, of the same grammar, compiles.
- **`-fno-integrated-cc1`**: `clang -c` otherwise stops at "unknown integrated
  tool '-cc1'".
- **`wasm-opt --asyncify`**: awk's `exit` is a `longjmp` and its pipes a `fork`,
  and both need it; without, either ended awk with status 45.
- **its own `popen`**, from `fork`, `dup2` and `exec`: libc's crashes in the
  child it spawns. libc's `system()` works and is kept.
- **`chdir(getcwd())` at the start**: libc resolved a relative path against `/`
  until something had changed directory, so `awk 1 file` found no file.
- **status 141, silently**, when what it writes to has closed — `awk … | head
  -1` said "write error on /dev/stdout", where a real one dies of SIGPIPE.
- **8 MiB of stack, first in memory**, so running out traps rather than
  writing over awk's data.
- **printf's `%u`, `%o`, `%x` and `%X` through `intmax_t`** for a negative
  number, since 28 October: `run.c` casts the double straight to
  `uintmax_t`, which C leaves undefined below zero. Natively that wraps, and
  `printf "%x", -1` is `ffffffffffffffff` in BWK, gawk and mawk alike;
  WebAssembly's conversion gave 0. `build.sh` makes the one change with
  `sed`, refuses to build if it no longer finds the line, and checks the
  result. The recipe without it rebuilt the committed awk.wasm to the byte,
  so the change is all that differs.

`system()`, `print | "cmd"`, `"cmd" | getline`, `print >` a file and `-f
prog.awk` all work in the browser. Its limits: a function recursing about 500
deep in the browser — native BWK reaches some 6,000 — ends awk with status 11
and no word; it is UTF-8 by default, as the sandbox sets no
locale (`length("héllo")` is 5, 6 under `LC_ALL=C`); and there are no gawk
extensions.

C programs built with the pad's `clang` are likely to meet the same libc
faults — relative paths before a `chdir`, `setjmp` and `fork` without
asyncify, `popen` — seen under Wasmer's CLI while building awk, not yet tried
with a person's program in the browser.

## Languages on first use

Asked for on 12 October: java and javac, gcc, and other languages. The registry
has **no JVM, no javac, no gcc and no tcc** — found by listing it (47,033
packages, most of them app deployments; its listing repeats and skips, so every
likely name was then looked up too). So Java is a package of our own — see
[Java](#java) below. What the registry has, probed in the browser that day
(`probe-packages.mjs`, the catalogue's "languages" block):

| | Package | As published | What works |
|---|---|---|---|
| C | `clang/clang` | 106 MB | compiling and running C, exit status (`syrusakbary/clang`, the same build, also 4/4); a C binary runs as often as it likes |
| C++ | the same, `--driver-mode=g++` | — | lambdas, `<cstdio>`; `<iostream>` did not finish compiling in fifteen minutes. Since 18 October C++ is a package of our own — see [C++](#c) |
| JavaScript | `wasmer/edgejs` | 75 MB | `node`, `npm`, `pnpm` — all ten checks |
| PHP | `php/php` | 82 MB | all six checks |
| Go | `golang/go@=1.25.5-wasix-1` | 273 MB | single-file programs through `go run`, given absolute paths — see below |
| Common Lisp | `selwynsimsek/clisp` | 4 MB | the REPL and `-x` expressions; the command is `repl`; a file crashes it (exit 11) |
| Ruby | `katei/ruby` | — | `-e` only; a script file exits 1, and `-e "$(cat f.rb)"` prints nothing. Not offered |
| Zig | `fschuett/zig` | — | `zig version` only; `zig run` and `zig cc` fail with FileNotFound. Not offered |

None of them is installed on a visit. All but clisp are heavier than
everything the pad does ship, so each is fetched into the sandbox the first
time a line names one of its commands, or Run is pressed on a file it runs
(`toolchains.ts`): the terminal says what is being fetched and how big it is,
and the line then runs.

**A package installed into a running sandbox is seen only by processes it
starts afterwards** (`sandbox.installPackage`, measured 12 October): not the
shell already open, not a `bash -c` from it, and nothing under `/bin`. So after
fetching, the page opens a fresh shell where the old one was, and as it was
(`TerminalSession.replaceShell`, `Shell.takeOver`), and the line runs there.
After each command bash says what it then is — `declare -p`, `declare -f`,
`alias`, the directory — on its way to the marker, which the page keeps and
gives the next shell; since 22 December, and for a shell that ctrl-c or ctrl-d
ended too. The scripts a line runs are read for languages as well
(`scriptsIn`, toolchains.ts) — those it runs, not every path on it: until 23
December `cat ./README.md` fetched Go for the `go run` in the text, and
`python ./list.py` Node for a variable called `node`.

**Go cannot open a relative path, or learn its working directory.** `go run
main.go` answers `stat main.go: Bad file number`; in a module, `getwd: File name
too long`. With an absolute path a single-file program runs and builds, so `go`
and `gofmt` are `tools/go.py`, which makes every `.go` argument and
the path after `-o` absolute and runs the real command from the folder root,
where Go can tell where it is. Modules, and
so anything with more than one package, do not work. Inside a Go program a relative path fails the same
way (`open data.txt: Math result not representable`), so a program opens files
by absolute path. And a binary `go build` makes runs once: the second time,
`cannot execute binary file: Exec format error` — so `go run`, which builds
afresh each time, is the way to run one, and what Run uses. A C binary runs as
often as it likes.

Asked for by name alone, `golang/go` is "not in the registry": its only version
is a pre-release, which a bare name never resolves to. Pinned, it installs.

`fetch-packages.mjs` uses each of them once while recording, so they are
mirrored and their registry answers recorded like the rest; a first `go` from
Wasmer's CDN would otherwise be 273 MB uncompressed.

### Java

`java` and `javac` are **Ristretto** (github.com/theseus-rs/ristretto, Apache-2.0
OR MIT), a JVM written in Rust, built for WASI preview 1, running **Amazon
Corretto 25's class library** — the real one, not a reimplementation. `javac` is
the JDK's own compiler, run by that JVM. `pad/scripts/build-java.mjs` builds the
whole thing from pinned inputs: Ristretto at a commit, with
`pad/scripts/java/ristretto.patch`; Ristretto's own pinned Rust; the Corretto
linux/amd64 image by digest, trimmed with jlink to java.base, the compiler, and
the modules course and exercise code reaches for (logging, XML, SQL, the HTTP
client, prefs, scripting). It packs them with `webc-pack` into
`pad/public/packages/ajar-java-<hash>.webc`: two atoms, `java` and `javac`, and
the JDK as a volume mounted at `/usr/lib/jvm/java-25`, which the commands find
through `RISTRETTO_JDK_HOME` in their own environment. 60.5 MB, 11.1 MB zstd. The
same inputs make the same bytes, and so the same URL.

No registry has it, so `build-java.mjs` also writes `own.json`: the answer
registry.wasmer.io would give for `ajar/java`, and where its file is. The
service worker answers from it as it does from `registry.json`, and serves the
download for `packages.ajar.invalid` — a host nothing else answers for — from
the mirror. Nothing is published anywhere. `fetch-packages.mjs` serves both
while it records and keeps them when it prunes; deploy refuses an `own.json`
without `ajar/java` in it — and, since 18 October, without `ajar/cxx`, which
`build-cxx.mjs` writes beside it ([C++](#c)).

The alternatives, looked at that day: TeaVM compiles Java ahead of time to wasm
with a class library of its own, which lacks `Scanner` on `System.in`,
`printStackTrace` and more; CheerpJ runs a real JDK in the browser but is
proprietary, and needs a commercial licence to self-host. Ristretto ran the
real class library and already built for WASI.

**What the patch changes**, each found by a program that behaved differently
from HotSpot:

- WASI preview 1 has no HTTP, and Ristretto's runtime downloader pulled in
  wasip2 imports through `wstd`, which no preview 1 host can satisfy. It is
  compiled out there; the JDK comes from `RISTRETTO_JDK_HOME`.
- A preview 1 process starts in `/` whatever its shell's directory: both
  commands `chdir` to `$PWD` first, so `-cp .`, `javac Main.java` and a
  program's `new File("data.txt")` resolve as they would anywhere.
- `env::split_paths` is unsupported on WASI; `-cp` is split on `:`.
- `System.in.available()` threw, and `Scanner` swallowed it and read nothing.
- `Files.createDirectories`, `move`, `delete` and `copy`: `access0` returned -1
  where Java 21 and later want an errno, and WASI's errno numbers are not the
  Linux ones the class library compares against; `rename0`, `unlink0`, `rmdir0`,
  `link0`, `close0`, `statvfs0`, `bufferedCopy0` and `LinuxNativeDispatcher`'s
  natives had no WASI version.
- `Thread.sleep` blocked every Java thread, and a thread still running when
  `main` returned was cancelled: each call made its own task set, which died
  with it. One set now holds every thread, `sleep` yields, and the VM waits for
  non-daemon threads as a JVM does.
- An uncaught exception printed Ristretto's own summary without a trace; it is
  now `Exception in thread "main"` and Java's own `printStackTrace`.
- Java 25's launch protocol: `void main()` and instance main methods, so a
  compact source file runs.
- `java Main.java` compiles in memory and runs, as the JDK's source launcher
  does, and its diagnostics say `Main.java`, not `/Main.java`.
- `java -version` prints the class library's version as the JDK's launcher
  would, with Ristretto named on its last line.
- `javac` and `java Main.java` ask the page to compile first (`bridge.rs`;
  see the fast javac below), and compile here only when it does not answer.

**Measured** with `java-fidelity.mjs` (below), on 15 October: 15 programs —
strings and formatting, collections and streams, records and pattern switches,
`BigDecimal`, `java.time` with zones, regex, threads and executors, exceptions
with causes, `Scanner` on stdin, files, `System.exit`, compile-time constants —
run on HotSpot 25 and here, compared byte for byte: 14 identical. The 15th is
two messages HotSpot words in more detail (a `ClassCastException`'s module
suffix, a `NullPointerException`'s method names) and a missing
`ArrayStoreException`: Ristretto's `aastore` does not check the element type yet.
One run in about ten, `FilesIO` hung after its first line and was killed; not
seen again in the runs after it. In the pad, in Chromium: `java` on a compiled
class about 0.7 s. `Thread.getAllStackTraces` and the desktop do not work; there
is no `jshell`.

#### The fast javac

The package's `javac` interprets the JDK's compiler: about 6 s for a small file,
and a warm compiler in one VM was still 4.5 s. So the page compiles instead,
with javac compiled ahead of time to WebAssembly: 0.12 s for the same file in
the pad, `java Main.java` about 1 s with the run.

It is **teavm-javac** (github.com/konsoletyper/teavm-javac, Apache-2.0), which
compiles javac's own source with TeaVM to WebAssembly GC, built by
`build-java.mjs` with `pad/scripts/java/teavm-javac.patch`:

- javac's source is Corretto's, at the tag the class library is
  (`corretto-25` 25.0.4.10.1), not OpenJDK's jdk-25+36, so `javac -version`
  says what Corretto's says, and with a version bundle the JDK's build makes and
  teavm-javac did not have.
- It compiles against the real class library: `SdkBuilder.java` takes every
  class of the runtime's modules — less javac's own and zipfs — as its API,
  with constant values, signatures and annotations, and private members, which
  javac needs to say "has private access" rather than "cannot find symbol".
  1.8 MB. teavm-javac's own is TeaVM's class library, with gaps.
- TeaVM's class library parses and prints some numbers differently from the
  JDK — `4.9e-324` read as zero, so javac said "floating-point number too
  small" — and its WebAssembly traps on an integer division by zero, which
  javac folds in `int x = 10 / 0;` and expects to throw. TeaVM rewrites
  `Double`'s and `Float`'s parsing and printing to the JDK's own code, copied
  from the JDK in the build (`org.ajar.javac.jdkmath`), and constant folding's
  division, remainder and negation to `org.ajar.javac.Exact`. Found by, and
  checked with, the constants program in the fidelity set — they were found by
  Java Arena first (github.com/AntonyPerez0/Java-Arena).
- A command line, `PadJavac`: javac's own option table, help, errors and exit
  status over an in-memory folder (`MemoryFileManager`) that answers as javac's
  file manager does for -d, -cp, -sourcepath and a class or source found on the
  class path. `--help` prints the option list javac printed at build time,
  because javac sorts it with `java.text.Collator`, which TeaVM does not have.
  Annotation processing, plugins and doclint are not there; `--release` is 25
  only; `JDK_JAVAC_OPTIONS` is not read.

2.8 MB, 0.8 MB zstd, and the 1.8 MB class library; both load when Java arrives,
so they are ready by the first `javac`. How it is asked (`src/javac/`): while a
command runs, the page looks at `.ajar/javac/` every 40 ms. The sandbox's
`javac` writes everything javac would read — its folder, its arguments with
`@files` expanded, the sources they name, what is on the class and source
paths, `$CLASSPATH` — into one request; the page claims it with a file of its
own beside it, compiles it in a worker, and answers with what javac printed,
its exit status and the files it wrote, which the program in the sandbox then
writes, so they arrive as any program's files do. The page never renames or
removes the sandbox's files: a rename made from the page left the old name
listed in the sandbox, unreadable. The sandbox removes everything once it has
its answer. `java Main.java` sends the options the JDK's
source launcher gives javac, without `-implicit:none`, so classes from other
source files are compiled too, and loads the classes from the answer.

It needs WebAssembly GC and exception references — Chrome 137, Firefox 131,
Safari 18.4. Where it cannot load, the page says so once, writes no `ready`,
and `javac` compiles in the sandbox as before; checked by blocking its download.
A request the page has not claimed in two seconds, or one it could not
compile, is compiled in the sandbox too. 48 command lines compared with
HotSpot's javac below, identical in what they printed, their exit status and
every class file: 2 to 400 ms each, median 45 ms, under Node.

#### Checking it against HotSpot

`node pad/scripts/java-fidelity.mjs` runs the programs in
`pad/scripts/java/fidelity/run` on Corretto's HotSpot (podman, the pinned
image) and on the package as it ships (its atoms, extracted from the `.webc`
and run under Node's WASI), and compares what they printed. Then javac:
each of those programs, each program in `fidelity/errors` (which do not
compile), and the command lines in the script — help, a bad flag, -d with
packages, a class found on the class path, an error in a file compiled
implicitly, -Xlint, -Werror, -g, an `@file`, -Xmaxerrs, -XDrawDiagnostics — run
by HotSpot's javac and by the fast javac (`fast-javac.mjs`, as the page runs it),
or with `--javac sandbox` the package's own. A difference not in its `KNOWN`
list fails it. About four minutes; ten with `--javac both`.

On 15 October: 14 of 15 programs ran identically, the 15th the known one above;
the fast javac matched in all 48 javac cases; the package's own in 45. The other
three are one gap: its JDK has no `lib/ct.sym`, javac's signatures of every
release, which would be 10 MB for the slow javac alone — so it refuses
`--release 25` and its help lists no releases.

The licences: Ristretto and teavm-javac are Apache-2.0 (Ristretto also MIT);
the class library and javac are GPLv2 with the Classpath Exception, the class
library's notices in the package at `/usr/lib/jvm/java-25/legal`, the source of
both at github.com/corretto/corretto-25, tag 25.0.4.10.1.

### C++

`clang++`, `g++` and `c++` are **clang 22 as YoWASP builds it** (yowasp.org,
ISC; LLVM Apache-2.0 WITH LLVM-exception) with **wasi-sdk 34's libraries**,
packed by `pad/scripts/build-cxx.mjs` as `ajar/cxx`: 98.9 MB, 19.4 MB zstd.
C stays on the registry's `clang/clang`. Until 18 October C++ was that clang
too, and it compiled C++ without its standard library and no more: the review
of 17 October (H3) had `<vector>` crash it with exit 27, and `<iostream>` had
not finished in fifteen minutes on the 12th.

**Why it could not.** The registry's clang has wasm-ld's default stack:
`__data_end` 2,416,336, `__stack_pointer` and `__heap_base` 2,481,872 —
64 KiB. Parsing libc++'s headers recurses past that into the compiler's own
data, so what happens next is whatever the overwritten memory says: `<utility>`
ended in "out of bounds memory access" in 0.3 s, `<vector>` and `<iostream>`
ran on past five minutes (measured 18 October, in the browser and under
Wasmer's own CLI alike — not the browser's doing). The libraries were there,
libc++ and all. The stack cannot be widened in place: the heap starts at its
top, and that address is in the code as a constant.

**What replaced it.** YoWASP's npm package is clang, clang++ and wasm-ld in
one WASI preview 1 module (its `llvm.core.wasm`, before jco makes a component
of it) with an 8 MiB stack, the stack first. Its own sysroot's libc++ has no
exceptions, so a `throw` did not link; wasi-sdk's has, since 33, a second
build with them, in `eh/` beside `noeh/` — which only clang 23's driver knows
to choose between. So `/opt/cxx/sysroot` is wasi-sdk 34's `wasm32-wasip1` with
the `eh` build's headers and `libc++`, `libc++abi` and `libunwind` where clang
22 looks (and an empty `include/c++/v1`, without which clang adds no libc++
include path at all), and `/opt/cxx/clang` is clang's own headers and builtins,
less other machines' intrinsics. wasi-sdk 34 is LLVM 23; clang 22 compiles its
headers. Both downloads are pinned by hash in `pad/scripts/cxx/pins.mjs`.

**The steps.** A WASI module cannot start another, so the compiler cannot run
the steps it plans. `tools/cxx.py`, which the three names run (as
`go` is to `go.py`), asks it for them with `-###` and runs each — `cxx-llvm
clang++ -cc1 …`, then `cxx-llvm wasm-ld …` — as YoWASP's own `runClang` does.
Nor can it learn the shell's directory, so it is told (`-working-directory`)
and source files stay as typed, which is how an error names them; the output,
`-I`, `-L` and objects are made absolute. Every program is compiled with
`-fwasm-exceptions -mllvm -wasm-use-legacy-eh=false` and linked with
`-lunwind`: WebAssembly's exception handling, in the standard instructions the
libraries use, so try and catch work.

**An exception nothing catches** leaves `main`, under WebAssembly's exception
handling, as a trap: `std::terminate` is never called, and a program ended
with status 11 and not a word. Every program is linked with a wrapper around
wasi-libc's `__main_void` (`-Wl,--wrap=__main_void`, compiled once a session
into `/tmp/.cxx`), which says `terminate called after throwing an instance of
'std::runtime_error'` and its `what()`, as a native program does, and exits 1.
Not 134: this runtime reports a WASI program's status as 79 past a few dozen
(100 and 134 both came out as 79; 3 as 3).

**Measured** in the browser that day, with the package from the mirror: the
first `clang++` of a program using `<vector>`, `<map>`, `<string>`,
`<algorithm>` and `<iostream>` 3.0 s with the fetch, 1.4 s to compile; again
with `-O1`, 1.0 s. It read stdin, caught `std::out_of_range`, and printed what
it should. What it builds is a WASI program, 3.8 MB for that one with libc++
static in it.

## The shell, and detecting when a command ends

One shell per terminal. A sentinel is appended to the command **on the same
line**:

```ts
const quoted = `'${command.trimEnd().replaceAll("'", `'\\''`)}'`;
const line = `eval ${quoted} 2>&1; printf '\\001${this.token}:%s\\001' "$?"`;
```

The command goes through `eval` as one single-quoted word, so a `#`, an
unclosed quote or an unfinished `if` cannot swallow the sentinel; `eval` runs
in this shell, so `cd`, variables and a trailing `&` behave as typed. `2>&1`
puts errors in the same stream as the output and the sentinel, in order. The
token is random, one per shell, since 18 October: a program that printed
`\x01130\x01` ended its own command as far as the page could tell, and the
folder was saved half written while it went on running.

As a *second* line it gets eaten by anything reading stdin — which is how
`cat` with no arguments appeared to hang. `dropEcho()` searches for the echo
anywhere rather than at position 0, and `watchForExit()` uses `proc.wait()`
because the output stream stays open after bash dies.

**What is typed while a command runs, and not read by it,** stays in the
terminal, as in any. Two things went wrong with it until 23 December. A whole
line was bash's next, and it ran after the sentinel had said the command was
over: with the prompt already back, out of reach of Stop, and what it made was
not saved until some later command was. So when a line was typed, a command is
over once bash is back at its prompt and stays there, told by what its line
editor draws on stderr (`caughtUp`); not by a second sentinel, which a `cat`
typed ahead read and printed. And half a line, with no Enter, was in front of
the next command the page wrote — `ls__pad_c='echo hi'; …` — which then ran
nothing and said nothing, or a moment later in front of whatever was typed
next. Now bash is asked to read it (`leftOver`) and it goes on the prompt, where
a terminal would have it. Both cost nothing when nothing was typed.

## How a change travels

**Text in an open file** is a CRDT, straight between browsers on the doc
channel. The stream id is a hash of the path, so every browser agrees which
stream a file is on without being told. It is 32 bits, the frame's own, and
32 bits of hash collide — `file-1ezsubx.txt` and `file-6yp6oj.txt` share
one — so since 18 October each document message also names its path, after
the Yjs bytes: the path, its length in two bytes, then `0xFF` (`docPayload`
and `readDoc` in `peers.ts`). A page goes by the name, and drops a message
whose name is not on the stream it came on. A page from before reads Yjs's
encoding from the front and never reaches the name; a message from one names
nothing, and is taken for the file open on its stream, or dropped when two
are (audit DC-09).

**Everything else** goes through the store: a peer broadcasts only that
something *moved*, and everyone re-reads.

The re-read changes the editor and the file tree at once. It writes into the
sandbox only when the runtime is already up; until 2 October it waited for a
runtime still starting, so a browser still downloading one — a first visit,
for a while — showed nobody else's new or deleted files until it arrived. A
runtime that arrives late was seeded from an older snapshot, so before it is
ready `catchUp` writes in whatever changed since, looking again until a pass
finds nothing, and marks it ready in that same step. No command can run before
then, so nothing is written into a sandbox mid-command. `app-check.mjs` holds
one browser's packages back and deletes a file under it.

**A re-read merges into a document nobody else shares**, since 28 October. A
file this page has a live document of, and nobody in the room to bring it the
change, has the stored change carried into the document (`carryOver`), with
whatever was typed here kept. It took the newer version as known without it
in the document, so its next save went over the teammate's with the right
base (review of 28 October, C6 again). A document others do share keeps the
older version as known until the change arrives through the room, so a save
meanwhile is merged rather than sent over it.

**Only the files on screen are bound to their documents** — one per editor
group showing a file ([Editor tabs and groups](#editor-tabs-and-groups)). A file somebody else is
typing in, while this browser shows another, keeps the editor model it had
when it was last on screen; its document — and the sandbox, which each update
is written into — move on without it. So anything that writes a file into the
sandbox reads it with `App.current`: the document when it has state, the model
otherwise — or, for a file this browser has not needed a model of, its text
(since 18 October; see [Opening a pad of 500 files](#opening-a-pad-of-500-files)).
Run wrote models until 4 October, which put the older text back
into the sandbox, and the save after the run stored it over the newer — the
other person's last edit gone from the store until they typed again.
`accounts-check.mjs` has an editor press Run in one file while the owner types
in another.

**A typed line reads what the editor holds.** An edit reaches the sandbox when
its save comes round, a moment later; Run wrote the files first, a typed line
did not, so `javac Main.java` typed straight after an edit compiled the copy
from before it — found on 15 October, when javac began answering in
milliseconds from the page. `App.prepare` now writes edited files into the
sandbox before every typed line, through the same queue as the save after it.
`user-check.mjs` makes a Java file and compiles it at once.

### Seeding a document is the subtle part

Three attempts, and the first two are instructive:

- **Seeding every browser from the store** duplicates text. A CRDT identifies
  each character by who inserted it, so two browsers inserting the same string
  are two insertions and the merge keeps both.
- **Seeding under a fixed client id** is worse. Identical text dedupes, but
  *different* text produces conflicting operations under the same ids, which
  Yjs discards as already known. Two documents then exchange updates while
  silently ignoring each other — 73 frames sent, 72 received, no text moving.
- **Correct:** a newcomer asks the room and takes what it is given, seeding
  only when nobody answers. Which requires the relay to have said who is here
  first.

Waiting for that answer left three ways to lose what the screen showed, all
found on 2 October and all in `app.ts`'s `readyDoc`, `attach` and `onDoc`:

- **The wait ended on any update.** A newcomer hears other people's traffic
  about a file before the answer to its own request — the diffs they swap
  whenever somebody joins, a keystroke — and an update it cannot use leaves
  the text empty. It bound that, and the open file went blank until the real
  answer came. The wait now ends only when the document `hasState`: some
  history, and nothing pending.
- **The first file was bound twice.** Opening a folder shows it from
  `setFile` and again from `start`, and the second call was handed the
  document while the first was still waiting for it. Every caller now shares
  one wait.
- **Binding replaces the editor's text with the document's.** The editor
  shows the stored copy meanwhile, so it can be typed into, and that typing
  went with it. `pad/src/carry.ts` merges it into the document's text and
  makes the difference one edit, made again after binding so it reaches
  everybody and is saved. Since 18 October the merge is three-way and hunk
  by hunk (`merge`): each side's change is cut into line hunks, a hunk goes
  in where it was made when the other side left those lines alone, and lines
  both sides changed are compared again by character. Where the two still
  overlap, the same change goes in once; otherwise the other side's text
  stays and what was typed follows it. Since 28 October lines put in just
  before a line the other side changed are settled with it, by character, and
  a side whose text is on the way from the base to the other's — the same
  typing caught part way, which is what a teammate's save of a shared
  document holds — is taken as that typing once, the further of the two
  (`settle`, `onTheWay`). Nothing of the base appears twice,
  nothing typed is lost, and nothing somebody else wrote is removed. Until
  then it was one span from the first difference to the last, so two edits
  far apart carried everything between them over somebody else's work
  (audit DC-06). A stretch too long to compare that has no line found once
  on each side can still, when both changed it, show base text twice.
- **Typing straight after New file went in twice** until 15 October: `abc`
  was `abcabc`. A new file is unsaved from the start, so the document was
  seeded from the model — typing and all — and binding then carried the same
  typing over from the empty file shown. The stored copy can hold some of it
  too, saved while the room was asked. So a document this browser seeded, and
  nothing has changed since, is carried over from itself — only what it lacks
  of the typing goes in (`App.seeds`) — and one from somebody else, from what
  was shown, as before. Compared without a leading byte-order mark: Monaco
  sets one aside when it makes a model, and the difference read as the mark
  deleted (`pair-check.mjs` caught it).

`app-check.mjs` slows one browser's relay by 400 ms, types the moment the
editor appears, and checks the file never blanks and the line stays where it
was typed.

And it no longer gives up after 600 ms. A newcomer whose room answered more
slowly seeded the stored copy beside a document that had moved on from it —
the second attempt above, two documents ignoring each other; in the check, the
newcomer's copy of a line the room had added came out twice. Now a browser
asked for a file it does not have open answers `DOC_NONE`, and the newcomer
seeds only once everyone present has said so or left; otherwise it waits, up
to five seconds, for whoever does have it. The check slows one browser's relay
by 1.5 s and compares the whole text on both sides — a check of each side's
lines alone passed against the 600 ms wait.

**A file past 24 MiB is not a live document** (`LIVE_MAX` in `app.ts`), since
11 October. A live document reaches somebody arriving as its whole state, in
one message, and the relay takes 32 MB a frame. Over that it does not close
the socket — it stops reading it, so everything that page sends afterwards,
for every file, goes nowhere, and neither side says so. Measured with a 40 MB
file open in two places: the second never saw a keystroke. Pads held at most
25 MB until 7 October, so no file could get there; at 60, and now 100, one
can. Such a file opens read-only, with a line saying why; a command changes
it, and the store carries the change to everyone, as it does a binary file's.
A file already live in a page that grows past the limit stays live there. And
`Peers.doc` sends no message over 30 MiB (`MAX_DOC_MESSAGE`): a newcomer asking
for one is answered `DOC_NONE` and takes the stored copy, and the page says
the file has grown too large to share live. `pair-check` opens a 25 MB file in
two places. Whether a file is past the limit is decided by its length when that
is enough, and otherwise by counting its bytes once, a line at a time:
encoding the whole text instead left every later switch back to a 20 MB file
18 ms slower ([pad-store.md](pad-store.md#old-against-new-11-october)).

**The seed's client id comes from its text** since 4 October, not a fixed 0.
Viewers made the fixed id dangerous. A viewer keeps a document but cannot hand
it on — the relay drops everything a viewer sends but `DOC_WANT` and
`DOC_NONE` — so when the editors who shared its history leave, the next editor
to arrive hears `DOC_NONE` from everyone and seeds again from the stored copy.
Under one id for every seed, that new document claims the same characters as
the viewer's old one, and the viewer applied the new editor's typing against
the wrong ones: garbled text, nothing pending, nothing to notice. With the id
made from the text (`seedId` in `editing.ts` — 64-bit FNV-1a folded to the
53 bits a number holds exactly, since 18 October; the 32-bit one gave two
different seeds one id within tens of thousands of texts, audit DC-09), the same text still
dedupes, and a different one shares no ids — the newcomer's edits wait in the
viewer's document as unplaceable, which `App.unstick` notices after 1.5 s: it
throws the document away and asks the room again. `accounts-check.mjs` plays
exactly that, typing at the start of the file, where the garble shows.

**A document holds what an editor can, line endings included,** since 9
October. A Monaco model has one line ending, and made from text with both
`\r\n` and `\n` it converts them all; the binding maps model offsets to the
document's one for one, so every edit after a converted line ending landed a
character off in the document. A paste over a CSV value left part of the old
value behind — `beta,2` pasted over became `beta12331322` — in what was saved
and in what every other place showed when it opened the file, while the
screen that pasted looked right. So `seed` converts the stored text as
Monaco would (`eolOf`, its own rule: CRLF when more than half the line breaks
carry a CR), every place converting the same text the same way, so seeds
still dedupe; `replace` puts a command's output in with the document's own
line ending; and `bind` gives the model the document's. A document mixed
anyway — made by a page from before this, or written in from elsewhere — is
mended when bound, or when a remote update leaves the model a different
length from it: to LF, by deleting carriage returns, because two places
mending at once each delete the same characters, where two inserting the
same CR would put in two. `check.ts` plays all of it with real editors.

**A command's work is what it changed,** since 9 October. After a command,
the page diffs the sandbox against the stored copy and publishes what moved;
for an open file it used to take the sandbox's text back into the document as
well. But the sandbox's copy of an open file is the page's own, written in as
the document moved — and a moment old. Taken back, it put that older text
over whatever somebody had typed since, in every place: a command run in one
browser while somebody typed in another lost them characters. `Runtime` now
records what the page last wrote to each file and waits for writes in flight
before the diff reads; an open file still holding what the page wrote is one
the command did not touch, and is left alone — the editors save it. One the
command did change takes only that change, rebased onto the live text by
`carryOver`. And the sandbox's text is decoded with `ignoreBOM`, or a file
with a byte-order mark read back without one and every command published it
so. `pair-check.mjs` plays both, two places at once.

Until 15 October that held only if nothing wrote the file between the
command's change and the diff, and something did: every keystroke from
another place, and every save of theirs re-read here, is written into this
sandbox as it arrives, so the next command runs what everyone has. Landing
in that window, it put the old text back over the command's change, which
then read as untouched and was lost for everyone — macOS CI hit it once. Now
`commandOut` is set from a command's start until the diff after it has read
the sandbox, and in that time `intoSandbox` writes somebody else's text only
over a file that still holds what the page last wrote. The rest waits for
the diff, which puts the command's change on the document; the document then
goes back into the sandbox. `pair-check.mjs` makes the window certain with a
command that sleeps after its change.

Run wrote over the same rule until 23 December: it put every file back into
the sandbox as the page had it, so a log another terminal's command was
appending to lost its lines at each press. It goes through `intoSandbox` now
too. And what a command made while the relay was away was reported as not
saved and never offered again: a publish that fails for the connection is
owed (`App.owed`), tried again as a save is, and asked about on leaving.
`keep-check.mjs` plays both.

And the change was measured from the wrong text, until 16 October. A
collaborator's keystrokes still go into the sandbox while a command runs, as
long as the command has not changed the file, so the file a command reads is
not always the one the page wrote last: `sed -i` read `abcdef`, the page wrote
`abcdefg`, and sed wrote its change to `abcdef`. Measured from `abcdefg`, the
command had also deleted the `g` — one character lost on CI, and all of the
typing for a command that reads, waits, then writes. `Runtime` now keeps every
version it writes to each file while a command runs (`recordVersions`), and the
change is measured from the one the command's result differs from least: the
version it read. `pair-check.mjs` has a command that copies the file, sleeps
while the other place types, and writes its change to the copy.

**Two histories of one file are told apart, not merged,** since 9 October.
Seeding from the stored copy is safe only when nobody holds a live document,
and "nobody answered" is not the same thing: a place whose connection dropped
holds one and cannot say so. Back, its document and the newcomer's shared no
history, and the merge kept both — the file doubled. A document's own history
starts with one insert that has nothing to either side; an update carrying
such an insert from a client it has never seen, into a document with text,
is the other history (`DocSession.foreignRoot`). Both places see it, and the
one whose first insert has the smaller client id gives its document up and
rejoins (`App.rejoin`): it takes the room's, then replays what it typed since
the two parted — measured from its text when it lost the room, or from what
it seeded, whichever came later. That text is taken once, as the room is
lost (`App.inRoom`); until 18 October every failed retry took it again, with
the typing since in it, and a rejoin then saw nothing typed. And document
frames queued while the room is lost are not sent when it is back: the room
may have a history of its own by then, which cannot place them, and the
state exchange every join starts carries the same typing anyway (`Peers.lost`).
`pair-check.mjs` cuts a place's sockets the
way a sleeping laptop's are cut, types on both sides of the gap, and wants
one file with both people's work.

The same history can double a line too. A place out of the room that re-read
a teammate's save while it was gone merged the save into its document; back
in the room, the state exchange brought the same line from the teammate's
document as well, and both kept it (review of 28 October, dup-both). A
document merged into while out of the room is marked (`App.mergedAway`) and
rejoined, as above, rather than exchanged: the room's copy, and what was
typed here since the drop.

**A page out of the room says so**, since 28 October: "Offline" where the
people here are, once it has been out for `OFFLINE_AFTER_MS`, five seconds.
A page whose WebSocket a proxy blocked showed nothing there, saved its typing,
and heard nobody's. **A socket gone quiet is dialled again.** After a laptop
sleeps, or a NAT forgets the connection, the browser can hold a half-open
socket for minutes with nothing arriving, and the page went on saying
"2 here". The relay's pings are answered by the browser itself and never
reach a page, so the relay sends a pad page a small frame of its own, a beat,
with each ping, every 20 s (`ws.rs`, `BEAT`); a page that has heard beats and
then nothing for `SILENT_MS`, 50 s, drops the socket and dials again
(`Pulse` in `workspace-ui/src/socket.ts`, a guest's page's as well). One talking to a relay that sends no beats never takes
it for silent. `pair-check.mjs` blocks one page's socket and silences
another's.

### Seeding the sandbox is a separate problem, with the same shape

The document seeding above is about the *room*. Seeding the **sandbox** is
about one browser, and it got the order wrong for a while.

The runtime is created inside the first content change any model reports, and
`ensureRuntime` takes its snapshot synchronously at that instant — so the
snapshot lands *during* the editor binding, when the model being bound can
still be empty. Seeding from the models alone therefore gave the sandbox every
filename and no contents. Opening a shared link and running a file you had not
yourself edited did nothing at all, and said nothing about why.

`pad/src/seed.ts` puts the three sources in the order each becomes true:

1. **The store**, as the base layer — the only source already correct when the
   runtime starts.
2. **The model**, where it has something, so unsaved edits run — or the
   file's text, for one the editor has not needed a model of, which reads the
   same way.
3. **The document**, where there is one, since it is what fills the model.

An empty model is taken only for a path the store has never heard of, which is
the one case where empty is the truth rather than a file that has not loaded.
And since 18 October the store's layer leaves out what the pad never keeps —
`.deps`, `.ajar`, `.git` — even where an old pad stored some: a
`sitecustomize.py` under `.deps` ran for the next visitor before anything was
on screen.

It lives in its own module because the moment it runs is a race, and a race is
untestable from the outside: three separate attempts to catch the bug through
a driven browser all passed against the broken code. As a pure function it is
ordinary, and `src/check.ts` asserts it directly.

## Colours, and what they cost

Measured on 2 October in headless Chromium against the built pad, with the pad
API answered in-page. Open is navigation to first painted line; a keystroke is
an edit to the next frame; tokenizing is Monaco forced through the whole file —
the work it otherwise does in idle time.

| File | Open | Keystroke p50 / max | Whole-file tokenizing |
|---|---:|---:|---:|
| python, 100k lines, 5.2 MB | 2237 ms | 17 / 18 ms | 631 ms |
| the same as plain text | 2183 ms | 17 / 19 ms | 0 |
| python, 290k lines, 15.7 MB | 2387 ms | 17 / 38 ms | 1853 ms |
| the same as plain text | 2369 ms | 17 / 18 ms | 0 |
| csv, 100k rows, 9.5 MB | 2275 ms | 17 / 21 ms | — |
| the same as plain text | 2248 ms | 16 / 20 ms | 0 |

Colouring does not make a long file slow to open or to type in. Its cost is
CPU spent in idle frames. The CSV tokenizer on its own takes about 250 ms per
100k rows, timed in Node. Monaco stops tokenizing by itself at 20 MB or 300k
lines, so the pad adds no limit of its own. **Colours** in the editor header
switches it off for anyone who wants that anyway.

### Two people in one long file

Measured on 4 October with `pad/scripts/typing-perf.mjs`: two headless
Chromium pages on one pad through a real relay, the runtime up in both, one
typing 200 characters into the middle of `big.py`. Long tasks are the browser's
own (over 50 ms); lag is how late a 50 ms timer fires on that page.

| `big.py` | Typing | Typist: long tasks, lag p95 / max | Watcher: long tasks, lag p95 / max |
|---|---|---:|---:|
| 0.1 MB | steady, 20 a second | 0, 10 / 15 ms | 0, 2 / 3 ms |
| 4.8 MB | steady | 0, 18 / 33 ms | 0, 6 / 45 ms |
| 4.8 MB | bursts of 10, 0.7 s apart | **19 (3.1 s), 146 / 174 ms** | 0, 7 / 36 ms |
| 4.8 MB, saving after 2 s | bursts | 0, 14 / 42 ms | 0, 8 / 15 ms |

**The suspect was innocent.** Every remote update writes the whole file into
the watcher's sandbox (the `DOC_UPDATE` branch of `onDoc`), and the watcher
never had a long task, at 4.8 MB.

**The save was the cost.** A save sends the whole file: at 4.8 MB that was
80–165 ms of the typist's main thread — the request body, the timer's own
work, collection after — once per pause of half a second, which is most of
them. Live collaboration does not depend on it — the room carries every
keystroke as it is typed — so a file over 1 MB now saves 2 s after typing
stops rather than 0.5 s, and the long tasks went. Since 11 October a save of
a file over 16 KB sends only what changed — one edit, measured from the text
the page last stored and named by that text's hash — and the relay applies it
to exactly that version or answers 409, when the page sends the file whole
([pad-store.md](pad-store.md)). A keystroke's save in a 300 KB file is 165
bytes rather than 310 KB; the 2 s delay for a file over 1 MB stays, as hashing
the stored text is still the size of the file.

**Closing a tab inside the save delay used to lose that typing**, unless
someone else in the room saved the same file. The page now saves what is
waiting when it is hidden and when it goes; `keepalive` lets the browser
finish a request of up to 64 KB after the page has gone, so a bigger file
relies on the hidden moment, which comes first.

## Opening a pad of 500 files

An outside review of 17 October found that a pad of 500 files made 500
editor models as it opened, with Monaco's listener-leak warnings, and was
usable after 61 s. Measured on 18 October with `pad/scripts/open-perf.mjs`:
headless Chromium on this Mac, a local relay, 500 files in folders, and a
return visit, the page and the runtime cached. Two runs each, before and
after the change below. Editor is the first file on screen, ready the page
wired up, terminal a typed `find` answering with all 500 files. Slow is
Chromium's throttles — 20 Mbit/s with 80 ms of latency, the CPU four times
slower — with the pad's reads gzipped, as Caddy sends them.

| Pad | Link | Editor | Ready | Terminal | Longest task |
|---|---|---:|---:|---:|---:|
| 500 × 2.4 KB | local | 0.30 → 0.28 s | 0.38 → 0.35 s | 1.5 → 1.5 s | 0.15 → 0.15 s |
| 500 × 165 KB, 78 MB | local | 1.2–1.4 → 1.2 s | 1.3–1.5 → 1.3 s | 3.0–3.6 → 2.9–3.1 s | 0.31–0.33 → 0.25–0.26 s |
| 500 × 2.4 KB | slow | 0.61 → 0.50 s | 0.90 → 0.77 s | 8.3 → 8.1 s | 0.6 → 0.6 s |
| 500 × 165 KB, 78 MB | slow | 6.1–6.2 → 4.9–5.2 s | 6.4–6.6 → 5.2–5.6 s | 17.4–17.5 → 15.7–16.2 s | 1.23–1.29 → 0.82–0.97 s |

Models went from 500 to 1, the leak warnings from 4 to none, and the heap
after opening from 19 to 14 MB for the small pad and from 94 to 89 MB for
the large one.

**At the 200 MiB cap, since 29 October**: `open-perf.mjs full`, 500 files of
400 KB, 190 MB, local and unthrottled, on this Mac — the editor at 3.8 s
(1.2 for the 78 MB pad, measured straight after on the same build), ready at 3.8 (1.3), the
terminal answering at 6.5 (2.9), a 200 MB heap after opening (89), and a
longest task of 0.6 s (0.2). One model, no warnings. Throttled it was not
timed; the read is the most of it, and it is the pad's size.

**The models were not the 61 s,** and nothing here came near it. For the
small pad they were 25 ms. For 78 MB of text they were the largest part of
the page's own work — 1.0 s of `App.start`'s 1.25 s with the CPU slowed, in
one long task — and still less than the network: in the slow case most of
the wait is the pad's read, 4 s for 9 MB gzipped, and then the same read
again (below).

**A file has a model only once the editor needs it, since 18 October**
(`pad/src/texts.ts`). Saving, seeding the sandbox, Run, a move, a download
and the history read a file's text, from its model when it has one. A model
is made for the file shown (`App.show`), for one a run marks a problem in,
for `requirements.txt` when a typed `pip install` adds to it, and for a file
somebody else moved while typing in it here was not yet saved; once made,
it stays, with its undo, until the file goes. New text for a file without a
model is told as a change to a model is (`App.changed`), so it is saved and
marked as an edit to its model would have been. A command that makes 499
files, with another place watching, saved them and showed them there in
4 to 5 s before and after; each place ended with one model rather than 500.

**Text kept as text is kept exactly.** A model converts mixed line endings
to one and sets a byte-order mark aside, and until 18 October that converted
text was what the sandbox was given of every file nobody had opened — and
what the first command saved of it, for everyone. A CSV from Excel lost its
mark at the first Run anywhere in the pad. A file opened in the editor
takes the editor's line ending, as before
([above](#seeding-a-document-is-the-subtle-part)).

`user-check.mjs` opens a 500-file pad and finds one model and no warning, a
file opened from the tree given its model then, and a byte-order mark and
mixed line endings in files nobody opened in the sandbox byte for byte and
saved by no command. Against the code before, all four failed: 500 models,
4 warnings, and both files saved converted. `check.ts` holds `Texts` to the
same.

**The room's welcome no longer reads the whole pad again,** since later the
same day. `onPresence` calls `refresh` on every welcome — to catch a save
made between the page's read and its joining the room — and whenever anyone
joins or leaves. For the 78 MB pad on the slow link the welcome's was a second
9 MB, finished 7 s after the editor was up, and the terminal waited behind it:
14.8 s without that read, on the code before, against 17.4 s. Now the read
says how far the page has the pad (`x-pad-seq`), and a pad no further on is
answered with that and who the page is to it, about 100 bytes
(`Store::unchanged_since` in the relay, `Pad.unchanged` here). `pair-check.mjs`
has a second place join and wants the first's read again to be that.

**Somebody else arriving no longer makes every page ask for every open
document,** since 14 November, and a pad that moved on is read as what
changed. Only a page's own welcome asks the room again. Every arrival and
departure used to make every page ask, and every holder answered everyone:
about D·N·(N−1)² frames for N people with D files open (scaling.md, item 2).
What that was for — a page back in the room with typing the others lack —
comes from the returning page's own asking now. A holder that sees more in
the asker's state vector than it has asks back (`DocSession.behind`). A
deletion moves no clock on, so the returning page also sends its deletions
(`DocSession.deletions`). Others arriving or leaving still read the pad
again, for a save whose nudge no room carried, after 0.2–1 s and once however
many arrive. A read of a pad that moved on brings only the files written
since the page last read it (`x-pad-since`, [pad-store.md](pad-store.md)),
and `refresh` runs one at a time.

**A save's number is no longer taken as how far the page has read.** Each
write moves a pad on by one, and a page set its sequence to what its save came
back with. When somebody else's write went in just before, that skipped it:
its nudge, arriving after, asked for nothing newer than the page had, and what
it changed stayed unseen there until something else changed. `Store` now
keeps the furthest it has seen the pad at, read or written, and a write that
comes back more than one past it says so (`onBehind`); the page then reads the
pad whole, and takes in only a read at least as far on as its own last save,
so a read that left that save out cannot undo it here. `pair-check.mjs` makes
a write straight to the API while the page's own is on its way, with no nudge
at all; before, the page never saw it.

## Opening a pad to paste into

Most visits open a pad, paste or type into the editor, and share the link,
and until 20 October the editor waited for the terminal to do it. Measured
that day with `open-perf.mjs paste`: an empty pad, opened as a first visit —
nothing cached, no service worker — and then as a return one, three runs each,
before and after the change below, in headless Chromium on this Mac with a
local relay. Slow is the throttles above, with the page's files gzipped as
Caddy sends them. Editor is the starter on screen, keys the editor holding
the keyboard's focus — where a paste lands — and shell a typed `echo`
answering.

| Visit | Link | Editor | Keys | Terminal | Shell |
|---|---|---:|---:|---:|---:|
| first | local | 0.20 → 0.17 s | 0.24 → 0.17 s | 0.24 → 0.22 s | 1.1–1.2 → 1.1 s |
| return | local | 0.07 → 0.06 s | 0.09–0.11 → 0.06 s | 0.09–0.11 → 0.09 s | 0.7–0.9 → 0.7–0.8 s |
| first | slow | 1.45–1.50 → 1.16–1.19 s | 1.73–1.76 → 1.16–1.19 s | 1.73–1.76 → 1.54–1.57 s | 7.7–7.8 → 7.4 s |
| return | slow | 0.36–0.40 → 0.27–0.29 s | 0.41–0.48 → 0.27–0.29 s | 0.41–0.48 → 0.36–0.38 s | 5.8–6.1 → 5.7–6.0 s |

What the page fetched before the editor showed went from 1,313 to 1,123 KB
compressed. What it waited for:

- **The terminal.** `App.open` opened the terminal — xterm, 74 KB compressed,
  fetched then — and only after that focused the editor, so the editor was on
  screen and took no key until the terminal had been fetched and drawn; on a
  return visit, the terminal's work held up the editor's first frame as well.
  The editor is focused first now, and the terminal opens once the editor has
  been drawn (`painted` in app.ts). Run or Ctrl+Enter pressed in between waits
  as it does while the pad is read (`App.opening`), and `__pad`, which the
  checks wait for, still comes once the terminal is there.
- **The shell's code, with the page's.** `terminals.ts` brought `shell.ts`
  into the page's first scripts, and with it every tool it writes into the
  sandbox — box.py and the rest, 400 KB, 110 KB compressed. `addTerminal`
  imports it with xterm now.
- **The service worker.** On a first visit `bootstrap.ts` waited for the
  worker that serves the runtime's packages to install — three files fetched,
  then an activation — before it made the app at all. The runtime alone waits
  now (`AppHooks.mirrored`, in `ensureRuntime`, `warm` and `prefetchSoon`), so its first
  download still goes through the worker. With nothing between the workspace
  and the app any more, `bootstrap.ts`'s own answer to Run, and its
  `data-wanted`, went too: `App` answers from the first paint.
- **The pad's read, for the editor's code.** Monaco — 690 KB compressed, and
  290 KB for its languages and the standard editor features with them — was
  asked for once the pad had been read. `main.ts` asks for it as the page
  starts, when the address is a pad's (`editor-load.ts`), so it comes beside
  the page's own scripts and the read. A pad that turns out to be private has
  fetched it for nothing.

What is left before the editor is mostly Monaco: 980 of the 1,123 KB on the
slow first visit, and its parsing the longest task, about 210 ms with the CPU
slowed. The terminal and the shell are no later than they were: the runtime
starts after the terminal, as before. The 500-file pad
[above](#opening-a-pad-of-500-files), local, one run each: editor 0.29 →
0.21 s, ready 0.36 → 0.26 s, its `find` answering 1.59 → 1.47 s.

**The runtime waits to be asked for** (16 November). Until then it started for
every visitor as soon as the folder was on screen (`App.warm`): the SDK's wasm
and the packages a start loads — Python, bash, coreutils and the rest, 15 of a
first visit's 16.5 MB — downloaded, then Python compiled and a shell opened,
whether or not the visitor ever ran anything. Most people only edit, data most
of them, and paid for it in bytes and in seconds of a busy CPU. Now:

- **Opening a pad** is the editor and the terminal, as before — the terminal's
  prompt and line editing are the page's own (`Console`), and need no runtime.
- **Its bytes** come by themselves once the page has settled: loaded, drawn, 2
  s more and the browser idle (`App.prefetchSoon`). Only on a connection that
  can spare them: no data saver, and 5 Mbit/s or better by the browser's own
  estimate where it gives one (Chromium's `navigator.connection`), or by how
  fast this page's larger files came where it does not (`spareConnection`).
  The SDK's wasm and the files of every package a start loads, worked out from
  the mirror's recorded answers (`startFiles`), one at a time at low priority,
  each body read through and dropped — into the browser's cache, nothing
  compiled, nothing run (`prefetchBytes`).
- **The start** — Python compiled, the shell opened — waits for somebody to
  reach for it: Run, a command, going into the terminal, or editing a file Run
  can run (`App.warmFor`). Editing a table, or anything Run does not run,
  starts nothing, and nor does a change arriving from somebody else in such a
  file. A Run on a fast link starts from the cache; on a slow one, or with data
  saver on, it downloads what it needs then, as it did before 25 September.

`user-check.mjs` has a newcomer type into a new `table.csv`: no runtime
started; once settled, its bytes fetched and still nothing started; Run then
starts it and runs. And with data saver on, nothing fetched unasked.
`check.ts` holds `spareConnection` to each case.

On production after 7a69f59, from the maintainer's office, each a first visit
with nothing cached: somebody who only edits had the
editor at 1.0 s and 1.02 MB, the page whole at 1.09 MB, and nothing of the
runtime asked for until 3.0 s; on that fast link its bytes then came by
themselves, done at 5.2 s, and it was not started. Somebody pressing Run at
once had the editor at 0.64 s and the starter's output at 4.5 s — the Run
starting the runtime itself, as nothing had been fetched yet.

`user-check.mjs` holds back `sw.js` and the terminal's code on a first visit
— in its own server: a service worker fetches its script past Playwright's
routes, and a page with routes has its requests sent past its worker — and
pastes a line into the editor meanwhile. Then it presses Run, lets them
through, and wants the pasted line's output, and the worker's own counts to
show it saw the runtime's downloads. The test it replaces held `sw.js` with a
route, which never held it, and took a run for done from text the last run
kept for the pad also shows.

## The download

Wasmer's CDN sends `.webc` with no content encoding at all: **66.5 MB raw**
for the ten files the runtime fetches, after trimming — 84 MB as published.
From this origin, pre-compressed with zstd, the set is **15.1 MB**, and an immutable
cache header makes any later visit free. (An earlier figure here, 124 MB, was
`du` over a directory that also holds the `.zst` and `.gz` copies.)

It is a service worker because the SDK has no registry override and does its
downloads inside workers with their own globals, where patching `fetch` would
not reach. SDK 0.11 can now load a package from bytes — `packages.load(bytes)`
used to fail with `FeatureNotEnabled { "authoring" }` — and was measured doing
so on 25 September, but the worker still covers everything the registry path
fetches without the page having to.

### What is in it, and what is trimmed

Python is 48 MB of the 66.5 once trimmed, and 61.7 MB as published. Unpacked on
25 September, the published package is:

| | raw | zstd | |
|---|---|---|---|
| `python.wasm` | 18.1 MB | 4.6 MB | the interpreter, with every C library a module might use linked in |
| stdlib `.pyc` | 10.2 MB | 3.0 MB | the same modules again, precompiled |
| stdlib `.py` | 9.7 MB | 1.7 MB | |
| pip | 5.7 MB | 1.2 MB | installed, so `pip install` works |
| `ensurepip` | 1.8 MB | 1.7 MB | **trimmed** — a second pip, as a wheel, which barely compresses |
| IDLE, tkinter, turtle | 3.2 MB | 0.8 MB | **trimmed** — they need Tcl/Tk, which this runtime does not have |
| terminfo | 6.8 MB | 0.5 MB | **trimmed** — two identical copies of 2,899 terminal types; one copy, fourteen types remain |
| tzdata, `help()` text | 3.9 MB | 0.3 MB | kept — usable, if rarely |

The interpreter's 12 MB of code is roughly a third CPython, a fifth OpenSSL —
all of it, post-quantum and legacy ciphers included — a sixth SQLite with
full-text search, R-trees and sessions, a seventh libc, and a C++ standard
library. That is what a static WASIX build of a general-purpose CPython costs;
shrinking it would mean building one here, which is not worth it yet.

The trimming is `pad/scripts/webc-trim`, run by `fetch-packages.mjs` with the
rules written out in that script. It keeps the manifest and every atom byte
for byte and rewrites only the filesystem, and a trimmed package is named with
the rules' hash so a changed rule is a new URL. The SDK checks a package
against the registry's hash — the strings `image hash mismatch` and
`FailOnHashMismatch` are in it — but as shipped it runs a mirrored package whose
bytes differ. `app-check.mjs` goes through the mirror and presses Run, so an
SDK that stopped accepting one would fail there before it reached anybody.

### The registry's answers

The bytes were never all of it. On every start the runtime asks
`registry.wasmer.io` where each package is — ten lookups, one after another,
about three seconds of a cold Run — and when one failed, as it did from one
network in three local runs of eight on 2 October, the terminal said so and Run
never answered. Since 12 October `fetch-packages.mjs` records the answers the
page received into `packages/registry.json` (59 KB for the shipped set; 145 KB
once the languages' answers joined it later that day; coreutils already pinned),
and the service worker answers each lookup from it; a package it has no answer
for still asks the registry. `--registry-only` records them again through the
mirror already on disk, without the downloads. `app-check` runs a browser that
cannot resolve `registry.wasmer.io` at all, not one with a route — a route does
not see what a service worker fetches — and presses Run; with the worker
asking the registry instead, that check fails. `deploy.sh` refuses to ship
without the file.

The two lists, `manifest.json` and `registry.json`, are not cached as
immutable with the packages: they change when a package does, and a returning
browser holding a year-old list was pointed at files a later deploy removed.
They revalidate each visit, as does `own.json`, Java's and C++'s, beside them
(every `/packages/*.json`; `deploy/caddy/check.sh` asserts the first two).

**The vendored SDK is in a folder named for what is in it,** since 21
October: `/vendor/wasmer/<hash>/`, twelve hex digits of a hash of the files the
build copies, which a new version changes and nothing else does. Until then it
was `/vendor/wasmer/` for every version, kept for a year, which the code review
of 16 September had said (F36). A browser that had kept files of the SDK from before 0.18 (16
October) and fetched one of them afresh ran 0.18's WebAssembly against the
old glue:
`WebAssembly.instantiate(): Import #1 "./wasmer_sdk_js_bg.js"
"__wbg___wasmerHostFileSystem_…": function import requires a callable`, on the
status line, and no Run or command started in that browser again. Production's
own files matched; the browser's did not. A new folder is a new address, so a
browser in that state fetches the whole SDK again on its next visit. The build
removes the folders of other versions, and `deploy.sh`'s `rsync --delete` the
copies on the server, so a tab open across a deploy that changes the SDK, and
had not loaded it yet, gets 404 for it and needs a reload.

The preview origin's `/wasmer-host.js` is one file of the SDK's, with no imports
of its own; the build copies it to `/vendor/wasmer/service-worker-host.js` too,
where the Caddyfile can find it without knowing the version.

**Wisp is not, and why that broke the live pad for 65 minutes.** Wisp was
named for its version the same way, which changed the page's import map — the
one inline script, which the Caddyfile's Content-Security-Policy allows by its
SHA-256. The browser refused the changed map, so the SDK's
`import("@mercuryworkshop/wisp-js/client")` had nothing to resolve it, and every
first command said `Failed to resolve module specifier
"@mercuryworkshop/wisp-js/client"` and started nothing. No check here sends the
policy, so all of them passed; a live first visit found it. From the deploy at
18:05 UTC to the one at 19:10 that put it right: two runs in between failed on
checks the change could not reach, and one waited for macOS runners GitHub
did not have. Wisp is back at
`/vendor/wisp/src/`, so its staleness is still open (F36): a wisp-js upgrade
needs the map's new path and its new hash in the policy together.
**`pad/scripts/csp-check.mjs` fails a build whose page has an inline script
the policy does not name,** saying each hash: `scripts/check.sh` runs it after
the build, so CI fails, and `deploy.sh` before it ships one.

**The page is asked for again each visit,** since the same day: the Caddyfile
serves `index.html` and the few files beside it `no-cache`, an empty 304 when
nothing changed. With no `Cache-Control` at all, as before, a browser may keep
a page as long as it guesses — commonly a tenth of the time since it last
changed — and a page kept past a deploy asks for scripts the deploy removed and
an SDK it replaced. `deploy/caddy/check.sh` asserts both, and that a script
under `/assets` is still immutable.

The URL list is **observed, not derived**: `pad/scripts/fetch-packages.mjs`
runs the app once and records what it asks for. Asking the registry for each
package's download URL returned, for coreutils, a `.tar.gz` the runtime never
requests, and said nothing about two dependencies the packages pull in on
their own — three of eight URLs were wrong or missing.

Two traps:

**A service worker's response keeps the original request URL**, so a network
log attributes every mirrored download to `cdn.wasmer.io` and reads like total
failure while the mirror works perfectly. The check asserts on the worker's
own counters instead.

**The worker must strip `Content-Encoding` and `Content-Length`.** `fetch` has
already decompressed the body, but those headers still describe the compressed
form, and the SDK — which decodes HTTP itself, inside wasm — tries to
decompress bytes that are already plain, failing with `zstd content-encoding
is not supported on wasm32`.

Caddy also needs `precompressed zstd gzip` for `.webc`: its `encode` directive
decides from Content-Type and does not know that extension.

## Zips, in and out

`pad/src/zip.ts`, about 300 lines and no library: the browser's own
`CompressionStream("deflate-raw")` does the deflating both ways, and the rest
is the format's headers and a CRC. Names are written with the UTF-8 flag
(0x0800) and read as UTF-8 when it is set, CP437 when not, which is what old
Windows zips use.

**Reading checks before it inflates.** The central directory says how many
entries and how many bytes they unpack to; over the pad's 500 files or 200 MB is
refused there, before any inflating. A zip can lie about those sizes — the
classic zip bomb — so the inflated bytes are counted again as they come, and
each entry's size and CRC must match what the directory claimed. Encrypted
entries, methods other than stored and deflate, and ZIP64 are refused with a
reason rather than read wrongly.

**What a zip becomes** is `prepareImport`'s decision, kept apart from reading
so it can be checked on its own:

- Junk out: `__MACOSX/`, `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, and
  what `sync.ts` already never publishes (`__pycache__`, `.git`,
  `node_modules`). Before anything is counted or opened, since 23 December: a
  Mac's zip of 300 files holds 600 entries, and was refused for it.
- Names as UTF-8 where they read as UTF-8, whether or not the zip says so —
  macOS and Info-ZIP do not — and otherwise in the old code page.
- Sizes as the pad will count them, base64 for what is not text, so a zip that
  would not fit is refused before anything is sent.
- One wrapping folder off: when every entry is under the same top folder.
  GitHub's Download ZIP and macOS's Compress both wrap a project that way. The
  whole-pad download wraps in `<name>/` for the same reason, so a pad's own zip
  round-trips whatever its layout. A downloaded *folder* is not restored as
  that folder: `src.zip` holds `src/…` alone, which unwraps.
- The relay's path rule (`pad::check_path`), byte length included, applied
  before sending, so nothing is written that the store would refuse half-way.
- Text as text, everything else as base64: strict UTF-8 with no NUL byte is
  text (`textOf`, the same rule a command's files are sorted by — see
  [binary files](#binary-files)). Binary files used to be left out here.

**Importing into an open pad** is one store write, in `queueWrite` behind any
save, then each file applied the way a peer's change would be: through the
editor if the file is open (so its live document carries it to everyone),
through `replace` on a document that is open but not bound, otherwise to the
model, and in every case to the sandbox. A file that would change is asked
about first, in one dialog for all of them. An untouched starter — a new pad's
`main.py`, unsaved and unchanged — is removed rather than left beside the zip.

**From the dashboard**, Import a zip reads and checks the zip first, then makes
the pad and writes into it; a write that fails deletes the pad it just made.

## Binary files

The store has always had two encodings, `utf8` and `base64`; until 5 October
only text reached it from the page. After a command, `diff` read every file
with `readText`, which does not refuse a binary — it replaces what is not
UTF-8 — so an image or a zip made in the terminal was published as garbled
text, and everyone else's tree, sandbox and download got the garbled copy.

Now `diff` reads bytes (`readBytes`) and sorts them with `textOf`: strict
UTF-8 with no NUL is text, anything else goes as base64. The page keeps two
maps of what the store holds — `known` for text, `binaries` for the rest — and
a file that changes kind is one change, not a removal and an addition.
Binary files travel everywhere text does, except into the editor:

- **The sandbox**: seeded with them as bytes when it starts, caught up with
  any that change while it loads, and written with `writeBytes` when another
  browser's change arrives.
- **The tree**: listed in italics; clicking one says it is not text and how
  big it is. They download, move and delete like any file. A viewer's binary
  files stay in their own sandbox, and a viewer cannot delete the pad's.
- **Zips**: imported as they are, and in every download.

The cost is reading each binary file's bytes and encoding them as base64 after
every command — the diff already read every file as text, and a pad is capped
at 200 MB; base64 makes a binary file a third larger against that cap.

## numpy, pandas and matplotlib

From 16 October they install with pip, from Wasmer's own builds. The pad's
Python, `python/python@=3.13.20`, loads native modules: it is built as a
dynamically linked main module, and dlopens a `.cpython-313-wasm32-wasi.so`.
PyPI has no wheels for it. Wasmer keeps an index of them at
`python-registry.wasmer.app`, with numpy, pandas, matplotlib, pillow,
contourpy and kiwisolver among them, tagged `cp313-cp313-wasix_wasm32`.
Three things make `pip install numpy` reach it:

- **The index, beside PyPI:** `PIP_EXTRA_INDEX_URL` in the shell
  (`WHEELS` in shell.ts). The egress endpoint allows its host
  (deploy/wisp-server.mjs).
- **The platform, named:** this interpreter calls itself
  `wasi_0_0_0_wasm32`, so pip passed over the wheels and spent two minutes
  failing to compile numpy's source. `PIP_PLATFORM=wasix_wasm32` fixes that.
  pip then insists on `PIP_ONLY_BINARY=:all:`, so a package published only as
  source no longer installs. Teaching pip's tag list the extra platform was
  tried first, and pip still took the source.
- **An SDK that can load them:** see below.

Measured in the browser, with the CPU free:

| | Install | Import |
|---|---|---|
| numpy, a 5.4 MB wheel | 6.5 s | 0.4 s |
| pandas | 10 s | 1.5 s |
| matplotlib, and what it pulls in | 20–40 s | — |

A plot saved with matplotlib takes about a second.

**Why the SDK is 0.18.0.** Each version had something the pad could not ship:
- **0.11.0** loaded numpy and pandas, but not two of matplotlib's C++ modules
  in one process: `table index is out of bounds`, from importing
  `matplotlib._path` and `matplotlib.ft2font` together, and the SDK's worker
  died.
- **0.19.0 and 0.19.1** load all of matplotlib, but Ctrl-C no longer stops a
  loop that makes no system calls: `while True: pass` ran on until the pad
  ended the shell, cwd and variables lost.
- **0.16.0 and 0.18.0** stop that loop in 5 ms, and 0.18.0 draws and saves a
  plot.

So it is 0.18.0, until a later version has both. The same upgrade changed
`box.fs`: it takes the process's own paths now, only inside `/workspace`.
`at()` in runtime.ts makes them, and the fetch and javac bridges name
`/workspace/.ajar/…`.

**Plots.** `MPLBACKEND=Agg`, so drawing never looks for a window, and
`MPLCONFIGDIR` in `.deps`, so the font cache is built once per sandbox. `plt.show()` is replaced (tools/sitecustomize.py): each figure is
saved as `figure-<n>.png` where the program ran, and the program prints
`ESC ] 7777 ; pad-image=<path> BEL`, a number no terminal standard uses. The
terminal takes that escape off the screen (`registerOscHandler`, terminals.ts)
and the app shows the image in place of the editor, read from the sandbox
because the pad's own copy arrives only after the command. Any image file
opened from the tree shows the same way (`images.ts`). They go in as `data:`
URLs, since the CSP allows no other source for images.

**requirements.txt** is installed before the first thing that runs Python,
and again when it changes: `App.installRequirements`. pip resolves a file at
once, so when it fails each line is tried on its own and only the ones that
failed are named; a failure is never recorded as installed. A typed
`pip install` that worked adds its packages to the file
(`App.recordInstalled`, `requirements.ts`), since `.deps` is not saved — so the
file is how the packages reach the next person, whose sandbox installs them.

**What a pad cannot keep** is said, not refused with everything else.
`App.publish` checks a command's files against the relay's rules first
(`unstorable`, the 500-file cap) and leaves those out, naming them in the
status line and above the prompt; a batch the relay refuses anyway is sent
again one file at a time. Until 18 October one file with a backslash in its
name, or the 1,336 of numpy, stopped every later command's files from saving:
refused, never remembered, sent again and refused again. The files left out
stay out of `known`, so a later command offers them again.

## Where a file was left

`show` keeps each file's view state — `saveViewState` on the way out,
`restoreViewState` on the way back — so a file opens where it was left. Until
6 October it opened at line 1 every time.

Keeping the view is not enough if the text is then replaced under it: a file
changed while somebody looked elsewhere was brought up to date with
`setValue`, which throws the view and the cursor away. Two places did that —
binding a document to its model, and `setFile` — and both now replace only
the stretch that differs (`replaceText` in `editing.ts`: the longest common
start and end kept, the middle edited), which moves the view only as far as
the text before it changed. `DocSession.replace` does the same for a
document, so a change made that way reaches everyone with the file open as an
edit, not as a new file that sends them to its top.

Fixing this found a bug of the room's. A command's change to a file this page
had a live document for, but was not showing, went into the model and the
store and not into the document — so not to anybody in the room with it on
screen, whose next save could put the old text back, and not to this page
either: showing the file again bound it to the stale document, which put the
old text back here. `publish` now sends it into the document too, as an
import does.

## Back, and the back-forward cache

A browser keeps a page it leaves in its back-forward cache, frozen as it is,
and shows it again on Back. The pad used to tear itself down on `pagehide` —
editor, terminal, documents and room disposed, every listener aborted — which
is right for a page leaving for good and wrong for one going into the cache:
Back from Your pads brought back the file list over an empty editor that
answered nothing. Until 6 October; no check saw it, because Playwright launches
Chromium with `--disable-back-forward-cache`.

`bootstrap.ts` now tears down only when `pagehide` says the page is not being
kept (`persisted` false). On `pageshow` with `persisted`, `App.resume` puts
back what the world changed while the page was frozen: the room gets a fresh
socket — the old one was closed by the browser, though Chrome still calls it
`OPEN` when `pageshow` runs, and a browser that never delivers that close
would leave the room dead — and the pad is read again, which also says who
this browser is to it now (signed in or out on Your pads meanwhile). Anything
an action left busy as it navigated away — New pad, Save as my copy, Copy a
pad's dialog — is freed, on the pad and on the dashboard, or it would ignore
every click after Back.

## Empty files and folders

The store keeps paths and their contents, nothing else, so a folder exists
only while a path implies it. Until 6 October that meant three losses: an
empty file made with New file was never saved, since nothing in it had
changed; a folder made with New folder lived only in the tab that made it;
and an empty folder made with `mkdir` was invisible to the diff, which listed
files. New folder also wrote a `.keep` into the sandbox, which the next
command then published as a file in everyone's tree.

Now an empty folder is kept by a **marker**: an empty `.keep` inside it, the
git convention (`MARKER` in `sync.ts`). The tree draws the folder and never
the marker. New file saves at once; New folder stores its marker at once; and
`diff` lists empty directories (`Runtime.list(dir, true)`) and reports each as
its marker — a sandbox may hold the marker as a real file, or only as the
empty directory, and the diff says the same either way.

Folders have to go as well as come. A removal that arrives from another
browser goes through `removeAndPrune`, which also removes the folders it leaves
empty: left behind, this page's next command would publish them back — an
empty folder somebody moved elsewhere reappearing where it was. A folder
moved or deleted here goes whole (`removeTree`). Deleting a file from the
tree prunes the same way, so the folder goes from the sandbox as it goes from
the tree. Since 23 December a delete goes to the store first, each file with
the version this page knows, and to the sandbox only if there is one: it used
to wait for the runtime, a minute on a slow line, and took with a folder
whatever a teammate had put in it meanwhile, unseen. What changed in between
stays, and the status line names it. A file, a binary file and a folder are
all asked about in the page's own dialog. What arrives from another place is
put in the sandbox with removals before writes, so a file that has become a
folder can be one here too. Folders now have a delete button too; without one, an empty folder
the pad kept could be removed only from the terminal.

Markers travel like files otherwise: in moves, in Save as my copy and Copy a
pad, and in every download, so an empty folder survives a zip and coming back.
A zip from elsewhere that lists an empty directory brings it in kept by a
marker; one that lists every directory, as most do, gets markers only for the
empty ones.

## Moving files

Drag and drop in the tree (`files.ts`), and a new name — Rename beside the
row, or F2 on it — for the rest; both end in `App.move`. A move is **one store write** holding the
new paths and `null` for the old ones, so nobody can read the pad between the
two and see the file in both places or in neither. Then this page catches up
the way an import does — the new paths' text, the editor following the open
file, the old documents closed and any models disposed, the sandbox written
if it is up — and the `moved` nudge sends everyone else to re-read, where the
old path goes and the new one arrives like any other change. It never waits
for the sandbox, so a move on a first visit is immediate.

The text that moves is `current(path)` — the live document when there is one —
so typing not yet saved goes along. A folder's binary files, which only the
store holds, go in the same write. Dragged onto a file that exists, it asks
first; a folder into itself, or a file onto a folder's name, is refused in
words. Renamed, a name that is taken is refused under the name instead: a
rename that replaced a file would do it by a typo.

The tree is not redrawn while a drag is under way: the row being dragged has to
outlive it, so a collapsed folder does not open on hover as it would in an
editor — drop on it, and it opens after. Someone else on the pad who had the
old file open follows it, since 18 October: their re-read sees one file go and
one arrive with its text, or with its name in another folder, takes them to
the new name, where they were in it, and puts typing of theirs not yet saved
onto it (`refresh`; review of 17 October, M1). Until then they were moved to
another file, and that typing was lost with the old one.

Two things that fix got wrong, found against production on 19 October and fixed
on the 20th. It took every moved file's text for typing, whether or not
anything had been typed in it, and carried the difference onto the file as the
mover left it — so `mv app.py src/app.py && sed -i …` in one place was undone by
a page merely open in another (C3). Typing is now what this page holds beyond
what it last knew stored, and only that is carried. And it took a file deleted
while another of its name was made elsewhere for a move, and put the old text
into the new file (C5): a file of the same name, its text changed, is now taken
for the moved one only while it is still recognisably that file — most of its
lines in common, or a short one most of its text at the same start and end
(`alike`). `pair-check.mjs` runs both, and fails both against the code before.

**A rename says which file became which**, since 28 October: the `moved`
nudge carries the old and new names (`Peers.moved`), and a page that has the
old one open follows it by name (`App.renamedTo`), not by its text. Typing
had changed the text, so to the re-read the rename of a file being typed in
was one file gone and another arrived; the typist's editor lost the file
under it and the keyboard, and kept 9 to 12 of 38 keys (review of 28
October). It keeps showing the old file until the new one is in its place,
carries what was typed up to then, and gives the editor its focus back.
What it carries counts as typing when the room's document of the new file
arrives, too: that document is the mover's, and keys typed here that had not
reached the mover when it moved are in neither it nor the new file's text.
Counted only from the moment the new file was shown, they went — two of 38
on CI's slower machines, none on this Mac, until `pair-check.mjs` held the
mover's messages back 400 ms (`window.__lag`).
And a rename that meets a newer save of a file it moves reads the pad again,
merges into the files it moves, and moves once more: it put the older copy
under the new name.

## Naming in the tree

**Rename is a button on every row, since 24 October** — a pencil, before
Download and Delete, for those who may move things (`FileTree.actions`). It
was F2 alone: nothing to see, and on a phone, with no F2, nothing at all. A
row's buttons sit together at its end, shown on hover or focus and always on
a touch screen, and the name then ends in an ellipsis short of them
(`--actions`, how many the row has). The name has an element of its own for
that: text straight in the row, which is a flex box, takes no ellipsis, and
on a phone a long name ran on under the buttons. `user-check.mjs` renames a
file by its button; `accounts-check.mjs` finds none for a viewer.

New file, New folder and Rename (or F2) type the name into the tree, where the
thing will be, as an editor's explorer does; they were `prompt()`s, which asked for a
whole path and said nothing of where that was. The row is an input in a row
like the others (`FileTree.startNaming`): a new file's goes first among the
files of its folder, a folder's first among the folders, a rename's in place
of the row, its name selected up to the extension.

- **Where it goes** is the folder clicked last, as in VS Code, or beside the
  open file when a file was clicked since; the space under the rows is the
  top. That folder opens, so the row can be seen.
- **The name is the path within that folder**; a `/` makes the folders on the
  way, and a leading `/` is from the top — the keyboard's way to move a file
  up, which a name within its folder cannot. `pathFor` and `nameProblem` in
  `files.ts`, checked in `check.ts`.
- **What is wrong is said under it as it is typed**, and Enter does nothing
  until it is put right; Escape, or an empty name, makes nothing.
- **Clicking elsewhere keeps a name that will do**, and drops one that will
  not. Not until the click is over: the tree is redrawn from scratch whenever
  anything changes, and redrawn on the blur, the row being clicked was gone
  before its click, which then went nowhere. A file made that way is not
  opened either: what was clicked is what was wanted.
- **The tree is redrawn under it all the time** — a save, someone else's
  change, a command — so the same input goes into each new tree, with its
  caret, and its focus if it had it. A row whose folder somebody moved or
  deleted meanwhile ends the naming.

## Editor tabs and groups

Tabs, and groups of them split right or down, since 29 October (PR #5). The
tabs, the splits, their keys and dragging are `packages/workspace-ui`'s
(`EditorGroups`, with `EditorLayoutModel` holding what is open where), shared
with the workspace; the layout is kept per pad in this browser, file names
only, and a restored tab whose file is gone is pruned once the pad is read.
Here each group has a Monaco editor of its own (`App.editorViews`), made the
first time the group shows a file; `App.editor` and `App.active` are the
focused group's.

**A file is bound to its document once, however many groups show it.** The
same file in two groups is one model in two editors, so the text, its undo
and the room's edits are shared; the document binds to the model
(`DocSession.bindModel`), and each editor showing it only attaches its
cursor and the others' (`attachView`). Bound once per editor, typing went in
once per binding. The document tells this browser's own edits from the
room's by the transaction's origin, the model, where it went by `tr.local`.

**Undo is the document's, not Monaco's, while the two are bound**, since 23
December. Monaco keeps the places of what was typed as line and column, and a
teammate's change moved the text under them: one ctrl-z took the start off
somebody else's line and stored it, for everyone. A `Y.UndoManager` follows
the characters this page put in, and only those, and `SharedUndo`
(`packages/workspace-ui/src/undo.ts`) puts it in place of the model's own
undo and redo, so the keys, the menu and a phone's key row all reach it. A
step still ends where Monaco ends one. ajar's client does the same. A change
from outside — the room's, a command's, a peer's file — also empties Monaco's
own stack (`editFromOutside`), for the file with no document bound.

**A file somebody removes while this page has typing in it not yet saved**
is kept: read-only, in this page only (`orphaned`, and in `local`, as a
viewer's own copy is), out of every save and command's publication, in the
journal, with Save local copy and Discard local changes above it, and leaving
asks until one is taken. Only for this page's own typing (`dirty`): kept for
any difference from the stored copy, every page open on a file somebody
typed in and deleted before their save went in kept one, of typing that was
theirs. And when the pad has the name again — somebody made the file anew,
or restored it — the pad's takes it, live and editable, and what this page
kept moves beside it as `name (kept).ext`, kept as before (`App.setAside`).
It went on showing its old copy, read-only, and never the new file.
`pair-check.mjs` makes all three, the first and last failing against the
PR as it came; `scripts/editor-recovery.test.cjs` holds `App` to them too.

## Starters

An empty file of a kind the pad knows offers what it could start as, on its
first line: a Monaco content widget (`App.paintStarter`), a link and "or start
typing", gone with the first character. Taking it is an ordinary edit, so it
is undone by one undo and reaches everyone as typing does. `starters.ts`
writes them with a tab per level and gives them the editor's indent; each
prints the same two things, so one that runs is easy to tell. Java's class
is named after the file when the name can be a class's, and otherwise is a
`class Main` that is not public, which `javac` and `java File.java` both take.
C++'s uses `<iostream>`, `<string>` and `<vector>`, since 18 October (it was
`<cstdio>`, while C++ was the registry's clang). Each
runnable one is run by `PAD_LANGUAGES=1 user-check.mjs`; Python's by every
run.

## Format

Monaco's formatters live in its language workers, which cannot start here, so
the editor had none. `format.ts` maps an extension to a formatter compiled to
WebAssembly, each fetched the first time a file of its kind is formatted — by
dynamic `import()` of its Vite entry, whose `.wasm` Vite emits under
`/assets`, so a page that never formats fetches none of them:

| Files | Formatter | npm | wasm |
|---|---|---|---|
| `.py` `.pyi` | Ruff | `@wasm-fmt/ruff_fmt` | 1.2 MB |
| C, C++, Java, C#, `.proto` | clang-format | `@wasm-fmt/clang-format` | 2.6 MB |
| `.go` | gofmt | `@wasm-fmt/gofmt` | 0.27 MB |
| JS, TS, JSX, CSS, SCSS, Less, HTML, Vue, Svelte, GraphQL | Biome, malva, markup_fmt | `@wasm-fmt/web_fmt` | 3.4 MB |
| `.json` | VS Code's own, jsonc-parser | `jsonc-parser` | — |
| `.sql` | sqlformat | `@wasm-fmt/sql_fmt` | 0.24 MB |
| `.yaml` | pretty_yaml | `@wasm-fmt/yamlfmt` | 0.30 MB |
| `.toml` | Taplo | `@wasm-fmt/taplo_fmt` | 0.34 MB |
| `.md` | dprint | `@wasm-fmt/markdown` | 0.52 MB |
| `.sh` `.bash` | shfmt | `@wasm-fmt/shfmt` | 0.40 MB |
| `.php` | Mago | `@wasm-fmt/mago_fmt` | 1.3 MB |
| `.lua` | StyLua | `@wasm-fmt/lua_fmt` | 0.59 MB |

All MIT, pinned exactly. JSON is not Biome's: it keeps an object that fits on
a line on one line, so minified JSON stayed minified, where jsonc-parser
expands it as VS Code does and writes every number as it was written. Java is
Google's style and C and C++ LLVM's, with the indent set here.

The result goes in as one edit of only what changed (`carryOver` against
itself), so one undo takes it back and somebody typing further down is not
replaced under. Text typed while a formatter loads is not formatted over; the
status says to format again. A formatter's complaint is said by line: Ruff and
Mago give a byte offset, which `problemOf` turns into one.

The indent is the browser's (`pad.indent` in local storage), 4 unless set to
2, and every model is given it rather than one Monaco guesses from the file,
so Tab, Format and a starter agree. Go and Makefiles take tabs whatever it is.
Format and Spaces sit beside Colours, quiet as it is; Format only where
something formats the file. Format Document and Insert Starter Code are also
Monaco actions, so they have Shift-Alt-F, the right-click menu and F1.

## Project search

(`search.ts` and the three beside it, like `format.ts`, `starters.ts`,
`markdown.ts`, `images.ts` and `problems.ts` named in the sections above,
are in `packages/workspace-ui/src` since 19 November: a session's page uses
them too — [workspace-ui.md](workspace-ui.md), "What the page is built
from".)

The magnifiers beside Files open `ProjectSearch` (`search.ts`) in the same
sidebar, retaining the tree. The mobile entry opens the existing drawer.
`search-keys.ts` owns platform labels and exact modifier matching; a capture
listener handles shortcuts before Monaco or xterm, leaving modal dialogs,
composition, AltGraph and unrelated combinations alone — and, off a Mac, the
terminal: there Ctrl-P is bash's previous command and nano's previous line,
and taking it opened Search instead (review of 28 October). A Mac's shortcuts
are ⌘ ones, which the terminal does not use. The shared drawer's
focus trap includes inputs and selectors.

The lazy `search-worker.ts` index receives changed and deleted files; query
generations discard stale results. `search-match.ts` performs escaped literal
Unicode matching and supplies UTF-16 offsets, line numbers and bounded
snippets. At most 5,000 results are returned. Queries wait 150 ms; batches
yield between files. The index reads `App.current`, never creates models for
search, and includes live text and viewer-local copies. File changes and
document updates invalidate results. There is no query endpoint or storage.

Replacement previews use exact text snapshots. The app obtains ready live
documents, rejects oversized results, and checks access, command/workspace
activity and current text again before each file. Bound models receive one
batch of edits; inactive documents use `DocSession.editMany`, one Yjs local
transaction, then update cached text/models. Both use normal save and journal
paths. No multi-file atomicity or global undo is promised. A stale file is
skipped rather than recomputed under the confirmation the user already gave.

`node pad/scripts/search-check.mjs` exercises matching and the built UI against
a portable in-memory store and peer relay. `SEARCH_BROWSER` selects Chromium,
Firefox or WebKit. `SEARCH_RELAY=http://127.0.0.1:8787` uses a running real
relay for persistence and the two-browser replacement checks. CI exercises
Chromium on Windows/macOS/Linux plus Firefox/WebKit on Linux. Actual Safari
still needs a manual smoke check; Playwright WebKit is not Safari.

## Suggestions as you type

Grey text at the cursor — the rest of the line — from a model that runs in
the tab: `packages/complete`, wired in by `complete.ts`. The model is the
autocomplete study's (`pad/autocomplete`, README §2.7): 36M parameters, 4-bit,
18.95 MB, its own WebAssembly engine in a worker. Its README has the API and
the numbers; what matters for the pad:

- **When it loads.** At the first key typed in the editor, so a visitor who
  only reads a pad never fetches it — 16.95 MB as zstd — and never on a phone
  or with Save-Data. Once it has loaded in a browser (`pad.suggest.loaded`) it
  starts with the editor, from Cache Storage, in about 0.1 s.
- **Where it comes from.** `/packages/ajar-complete.json` and the two
  content-named files it names, beside the mirrored wasm packages and under
  the same rules: immutable, precompressed, rate-limited per file, kept out of
  git, carried by `deploy.sh` and back by `from-ci.sh`. `ajar-` is the prefix
  `fetch-packages.mjs` leaves alone when it prunes.
  `packages/complete/scripts/install-model.mjs` writes them. A deploy without
  them has no Suggest switch (deploy.sh says so) and is otherwise the same:
  the build looks for the manifest (`__SUGGEST__` in `vite.config.ts`), and a
  deploy from CI copies the server's packages in before it builds. Until 23
  October the page found out at the first key, so the switch offered the
  download and then vanished as typing began, on every visit.
- **The page.** Cross-origin isolation lets the engine run long prompts on
  four threads (150 ms rather than 430 for a cursor somewhere new); the
  policy needs nothing new — workers and wasm from `'self'` were already
  allowed. The engine, its three other builds and the worker are Vite
  assets, hashed under `/assets`.
- **What it does to typing.** Nothing on the page's thread but building the
  request: the prompt, the model and the decoding are the worker's. A warm
  keystroke is answered in about 10 ms, and a newer one stops an older one
  between chunks, read from shared memory. The provider asks for no debounce.
- **Others on the pad.** Grey text is Monaco's, not the document's: nothing
  reaches the shared document until Tab, and then as typing does. Only Tab:
  Monaco also binds Ctrl+Right (Cmd+Right on a Mac) to take the next word of
  grey text, so the key that moves by a word or to the line's end put
  suggested text into the shared file (review of 28 October). Unbound while
  suggestions are on (`packages/complete/src/monaco.ts`); `complete-check.mjs`
  presses it with grey text showing.
- **Off.** Suggest beside Format, per browser (`pad.suggest`), drawn struck
  through like Colours when off. Read-only files (too large to share live)
  get no suggestions.

**What it costs an opening, measured 23 October** with `open-perf.mjs paste`
and a first visit that types a key and waits for the model, so the return
visits start it with the editor; three return visits, against the same build
without the model. Locally: keys at 0.06 s and the shell at 0.67–0.69 s,
against 0.06 and 0.66–0.77; suggestions ready at 0.12–0.16 s. On the slow link
(20 Mbit/s, 80 ms, the CPU four times slower): keys at 0.27–0.28 s, the
terminal at 0.34–0.36 and the shell at 5.6 s, against 0.27–0.31, 0.33–0.37
and 5.6–5.9; suggestions ready at 0.45–0.48 s. Nothing measurable. A paste is
Ctrl/Cmd+V, which the first-key trigger leaves out, so somebody who only
pastes never fetches the model; somebody who types on a first visit fetches it
beside the runtime, and on a slow link their first Run waits for both.

Checked by `pad/scripts/complete-check.mjs` (in `check.sh pad-more`; it skips
without the model, as CI is): nothing fetched before a key, the model
compressed on the wire, grey text while typing, Tab taking it into the file
and the save, a second browser seeing only what was taken, the reload from
Cache Storage, and the switch.

## What it does not do

- **An anonymous pad has no locks.** Deliberate — the trade for a clean
  shareable URL. A pad owned by an account has roles — owner, editor, viewer —
  through its view and edit links; see [accounts.md](accounts.md). **Neither
  kind is encrypted:** the server can read every pad. See
  [security.md](security.md#what-the-pad-does-not-have).
- **A socket reaches PyPI, and Wasmer's index of wheels, and nowhere else.**
  `pip install` works, through an endpoint we run that allows `pypi.org`,
  `files.pythonhosted.org` and `python-registry.wasmer.app` on 443 and
  refuses the rest. `curl`, `wget`, `urllib` and `requests` go through the
  page's fetch instead, to sites that let a web page read them. No `git clone`, no `ssh`,
  no reaching your own machines. See [networking.md](networking.md).
- **A process that never exits never syncs.** The folder is published at
  command exit, which is a real transaction boundary — it either ran or it did
  not, and a half-written file is never shared. Fine for paste-run-look; wrong
  for a dev server.
- **No `make`, `ssh`, `vim` or `less`.** `ssh` is impossible rather than
  unbuilt. `curl` is the page's (above), not curl's. `make` is possible now that spawning works
  and is simply not written. `nano` exists; `vim` does not.

## Saving when it goes wrong (audit of 17 October)

- **A 409** — a save of edits against a version the store no longer holds —
  reads the store's version and merges this page's change onto it
  (`App.writeOverStale`, `carryOver`), never sends the whole file over it,
  which lost the newer version while saying "saved" (DC-03). A file sent
  whole carries the hash of the version it was typed over too, since 20
  October, and is refused and merged the same way: a page whose room was out
  of reach — so it heard of nobody's saves — wrote its copy over a newer one,
  and said "saved" (review of 19 October, C6). Since 28 October every write
  does: a command's output, a rename's files and New file too, a file being
  made with an empty base and a deletion with its own
  ([pad-store.md](pad-store.md)); they went whole with none, and wrote over a
  teammate's save this page had not read. The merged text goes back with the
  version it was merged over, and is read and merged again, up to
  `STALE_TRIES`, if that moved meanwhile. In a room with somebody else, what
  the store has and the shared document lacks is given `LIVE_SETTLE_MS` to
  arrive through the room before the merge is worked out again and put into
  the document — not the model — as one edit (`App.mergeInto`): a teammate's
  save holds this page's typing half done, and merging the whole line onto
  that kept both, `    # oth    x = 1` (N1).
- **A 400, 413 or 507** of several files is sent again one file at a time, so
  that one the pad refuses does not hold up the rest, and that one stays
  unsaved (`dirty`), named, until the next edit tries it again (DC-04; until
  23 December every file waited with it).
- **A save that could not be delivered** is tried again after a second, then
  two, up to thirty, at least five after a 429, and at once when the browser
  says it is online or the room answers. It was sent twice a second for as
  long as a relay was away, which kept a rate limit from ever lifting.
- **While saving fails**, the unsaved text and the stored text it was typed
  over are kept in `localStorage` (`App.journal`, `pad.unsaved.<name>`),
  cleared as each file saves, and merged back on the next visit
  (`App.recoverJournal`); leaving asks first while there is any (DC-05).
  Each tab has a key of its own since 28 October, `pad.unsaved.<name>.<tab>`,
  and holds a Web Lock, `pad.tab.<name>.<tab>`, while it is open; a page
  recovers only the journals whose lock is free — tabs that closed — merging
  each onto what it holds, and the old shared key with them. One key for all
  of a browser's tabs let the second tab offline write over the first's
  typing (review of 19 October, item 7). A file taken back to what is stored
  before its save comes round — an undo after Replace — leaves no entry
  either; it came back at the next visit. A page being left with a save on
  its way keeps what that save does not hold in the journal too: the browser
  may cut the request, and what was typed after it left was in nothing. A
  file made offline whose name somebody else has taken meanwhile is merged
  with theirs, or kept beside it as `name (kept)` where theirs is not text;
  it wrote over theirs, until 23 December.
- **A response body** is under the same deadline as its headers, as an idle
  time, not a total (`request` in store.ts, DC-07).
- **A zip import** joins the live documents of files it replaces that another
  place has open, so the import is in their editor, not undone by their next
  keystroke (DC-01). **A move** never deletes a path another file of the same
  move arrives at (DC-02). **A zip** is inflated under a running limit and
  stopped at the entry's declared size (DC-08).
- **A failed start of the runtime** is forgotten, so the next Run tries again
  (R6); **a file that cannot be read** is kept as stored, not published as
  deleted (R8).

## After the verification of 18 October

What the reviewer's second look at the deployed pad found, and what changed:

- **Run pressed while the pad is opening** was dropped without a word: the
  button is there from the first paint, but it had no handler until `wire`,
  and `run` returned for want of a terminal. It is answered from the start
  now; until `start` finishes (`App.opening`) a press says "Run starts as soon
  as the pad is open" and is remembered (`runWanted`), and the run starts when
  it is. Ctrl+Enter goes the same way. `user-check.mjs` holds the pad's read
  back 1.5 s and clicks during it (review N1).
- **`pip install x > log 2>&1` is recorded** in requirements.txt, as the guide
  says to type to keep clear of a pipe that hangs: the recorder took any `>`
  as "not a plain install" (`plainInstall` in requirements.ts). Output sent to
  a file is fine, and so is a command after `&&`, which runs only if pip's
  succeeded; a pipe, `;` or `||` is still not, since the line's exit status is
  then another command's (review N2).
- **After Ctrl-C on a piped `python` or `pip` command**, the terminal says that
  Python in the page may be stuck and a reload clears it, since the next
  `python` otherwise just prints nothing. The page does not start the runtime
  again itself: that would end whatever the other terminals are running.
- **F6 is said where the terminal is**: its text box is described by a
  hidden line a screen reader reads as it takes focus, its area's title says
  so, and the first wait's grey line says "F6 leaves the terminal" beside
  "ctrl-c stops a running command" (WCAG 2.1.2 asks that the way out be told).
- **A JavaScript error is marked in the editor**: the runtime's Node
  evaluates the program, so its frames say `<anonymous>:5:1`; the file is the
  one the command ran (`problemsIn`'s `evaluated`).
- **The final empty line's number** has its own AA grey, where Monaco's own dim
  came to 1.8:1 (`theme.ts`).
- **A phone on its side** shows the editor and the terminal side by side,
  each the screen's height, with the files a drawer as on a phone upright:
  one above the other, the terminal had two rows. Only on a touch screen
  (`pointer: coarse`, under 30 rem tall, landscape) — a desktop window zoomed
  to the same shape keeps its splitter. `check-pad-layout.cjs` opens one at
  844×390.

## After the second verification, 18 October (night)

- **Run pressed before the app exists.** On a first visit the workspace is
  drawn and the page then waits for its service worker before `App` is made,
  and a press in that wait was still lost. `bootstrap.ts` answers the button
  from its first paint now: a press marks it (`data-wanted`) and says so on
  the status line, and `App.start` runs it once the pad is open.
  `user-check.mjs` holds `sw.js` back in a browser of its own and clicks.
  Since 20 October the page waits for the worker nowhere but in the runtime,
  so `App` itself is there from the first paint
  ([Opening a pad to paste into](#opening-a-pad-to-paste-into)).
- **A JavaScript syntax error** is said at its own line and marked there. The
  runtime's node gave the line one past — it counts the wrapper it parses each
  file in — and then printed its parser's own frames and its `pos`, `loc` and
  `raisedAt`; `RuntimeNotices` puts the line right and leaves the rest out,
  and `problemsIn` marks `SyntaxError: … (line:column)` in the file `node`
  ran. Marks are made again once a command's files are the page's, so a file
  the same line made is marked too.
- **`/help` is the user's guide**, `docs/use/pad.md` built in (`help.ts`), in
  the type a pad's Markdown has. It was a name kept for the site that said it
  was no pad's address, and the guide — F6 with it — was on no page. Its links
  to the rest of the documentation go to the repository.
- **`clang++ --version`**, `--help` and the rest that ask the compiler about
  itself run as they are (`tools/cxx.py`): through `-###`, the answer was
  taken for its header and left out.
- **Comments in the dark theme** are VS Code's own green, 5.2:1 on the
  editor's background, where Monaco's came to 4.39:1 (`theme.ts`).

## After the re-review of 28 October

A second outside look at the deployed pad (ef6138f), with two people in a
file, a page whose socket was blocked or went quiet, and the shell's tools
against their real ones. Each item is in its section; `pair-check.mjs` makes
every collaboration case and fails each against ef6138f.

- **A save refused as stale in a live room doubled the line** being typed
  (N1); now merged by character into the document after the room has had a
  moment ([Saving when it goes wrong](#saving-when-it-goes-wrong-audit-of-17-october),
  [Seeding a document](#seeding-a-document-is-the-subtle-part)).
- **A page with no room overwrote after any re-read** (C6 again); a re-read
  now merges into its document ([How a change travels](#how-a-change-travels)).
- **Command output, a rename and New file went whole with no version**;
  every write names one now, and the relay holds a new file and a deletion
  to theirs ([pad-store.md](pad-store.md)).
- **A page back in the room after re-reading had a teammate's line twice**
  (dup-both); it rejoins instead. **One journal for all of a browser's tabs**,
  and an undo after Replace brought back at the next visit; per tab now.
- **Nothing said a page was out of the room**, and a half-open socket said
  "2 here" for minutes; "Offline", and a relay beat that a quiet socket is
  dialled again without.
- **A rename took the keyboard from whoever was typing** in the file
  ([Moving files](#moving-files)), and **Ctrl+Right took a word of grey text**
  ([Suggestions](#suggestions-as-you-type)).
- **axe's serious findings**: the search results had `aria-label` on a plain
  `div`, a name it may not have (`aria-prohibited-attr`); they are a region
  now. And on an iPad, Monaco's keyboard button had no name; it is "Show the
  keyboard, to type in the editor".
- **The tools.** `patch` follows git's renames, copies and modes and acts on
  a header with no hunks — a pure rename, a mode change, an empty file — as
  GNU patch 2.8 does in 13 of 15 git diffs tried against it, the other two
  on purpose (below), where it applied the files before a rename and then
  refused it. `unzip` reads a name Info-ZIP
  wrote in UTF-8 without the flag as UTF-8 (`café.txt` was `caf├⌐.txt`), takes
  `-P`, and skips an encrypted member it has no password for with Info-ZIP's
  words and status 5, where it was a traceback, leaving the file it would
  have replaced. `zip -` writes the archive to standard output. awk's printf
  `%u`, `%o`, `%x` and `%X` of a negative number wrap, as BWK, gawk and mawk
  do natively, where WebAssembly's conversion made them 0 ([awk](#awk)).
- **A boxed tool compiled box.py, 290 KB, on every command**, which the
  review measured as 72 of a command's 110 to 120 ms on a host CPython;
  imported by the program each command runs (`run.py` since), Python keeps it
  compiled beside itself. In headless Chromium on this Mac: 103 ms a command,
  against 158 run as a script (`check.ts` measures both).

Still open: two people in a room whose saves are both refused as stale in the
same moment each merge for themselves, and within the settle window that can
still put a change in twice. Deliberately different from GNU: a git "Binary
files differ" header, which says nothing of what changed, is a skipped file
and status 1, where GNU says "patching file" and leaves it, or makes a new
one empty.
