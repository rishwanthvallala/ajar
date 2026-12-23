/**
 * The commands the pad provides itself, as files on the sandbox's PATH.
 *
 * Until 22 December each was a bash alias, and an alias is only there on a
 * line somebody types: `aws` in a script was "command not found", and so was
 * every other command here from `sh -c`, `xargs`, `find -exec`, a program's
 * `subprocess` — `sort` among them, or worse, the runtime's own broken `sort`.
 * They were aliases because a script on PATH hung the bash of the time,
 * sharrattj/bash 1.0.18. wasmer/bash 1.0.25, here since September, runs one,
 * `#!` line and all, and so does a program that starts one.
 *
 * They live outside the folder, in /ajar, which shell.ts puts first on PATH: a
 * `grep -r` or a `tar` of the folder used to search and pack them too. Not in
 * /usr/local: Node.js brings one of its own, which cannot be written to, and
 * with it there every command was gone. The page can write only inside
 * /workspace, so each is written there and moved.
 */
// `?raw` so the python stays python — embedded in a template literal the
// TypeScript lexer objects to its escape sequences, and every `` has to be
// doubled by hand forever after.
import SORT_PY from "./tools/sort.py?raw";
import TAIL_PY from "./tools/tail.py?raw";
import BOX_PY from "./tools/box.py?raw";
import MORE_PY from "./tools/more.py?raw";
import RUN_PY from "./tools/run.py?raw";
import EDIT_PY from "./tools/edit.py?raw";
import SITE_PY from "./tools/sitecustomize.py?raw";
import PADFETCH_PY from "./tools/_padfetch.py?raw";
import CURL_PY from "./tools/curl.py?raw";
import GO_PY from "./tools/go.py?raw";
import CXX_PY from "./tools/cxx.py?raw";
import LINES_SH from "./tools/lines.sh?raw";
// Built by scripts/build-awk.mjs, and committed: a URL to it in the build, so
// its bytes are one fetch the browser caches rather than part of the bundle.
import AWK_WASM from "./tools/awk.wasm?url";
import { CLANG_ALIASES, CXX_COMMANDS, TOOLCHAINS } from "./toolchains";
import type { Runtime } from "./runtime";

/** Where the commands are, and what they are made of. */
export const BIN = "/ajar/bin";
export const LIB = "/ajar/lib";
/** What every python imports first, in a directory of its own on PYTHONPATH so none of the tools can be imported by accident. */
export const SITE = `${LIB}/site`;
/** Where pip installs, inside the folder rather than the interpreter. */
export const DEPS = "/workspace/.deps";
/**
 * `~`: where `aws configure` and its like keep what they are told. In the
 * folder, since nothing else is shared — in /tmp it was gone with the shell,
 * and never there in a second terminal — and under `.ajar`, which is never
 * saved with the pad (sync.ts), listed, or put in a tar or a zip.
 */
export const HOME = "/workspace/.ajar/home";
/** Scratch of the shell's own (shell.ts, FUNCTIONS). */
export const KEPT = "/tmp/.pad";

/**
 * Run by python, through tools/run.py, which goes by the name it was called
 * by. Each costs a python start, 85 ms against 5 for a native command: worth
 * paying for one that otherwise does not exist or does not work, and not for
 * one that does.
 *
 * `sort`, `tail` and those after them in box.py are advertised by the shipped
 * coreutils and not compiled into it, or have no port at all; `find` shadows a
 * findutils that cannot spawn. more.py says what is wrong with the rest.
 */
export const PYTHON_COMMANDS = [
  // Programs of their own: sort.py, tail.py, edit.py, curl.py, go.py, cxx.py.
  "sort", "tail", "nano", "pico", "edit", "curl", "wget", "go", "gofmt", ...CXX_COMMANDS,
  // Installed by pip, and run as `python -m`: there to say so when they are not.
  "flask", "aws", "pip3",
  // box.py
  "find", "diff", "patch", "cmp", "tree", "du", "stat", "split", "xargs", "zip", "unzip", "bzip2", "bunzip2",
  "xz", "unxz", "hexdump", "xxd", "cal", "rev", "which", "sha256sum", "sha1sum", "md5sum",
  // more.py
  "mv", "tar", "chmod", "chown", "chgrp", "whoami", "logname", "groups", "id", "hostname", "timeout", "watch",
  "less", "more", "file", "strings", "column", "envsubst", "shasum", "uuidgen", "iconv", "dos2unix", "unix2dos",
  "tput", "stty", "bc", "sqlite3",
] as const;

/**
 * Which of a program's stdin, stdout and stderr are the terminal: bits 1, 2
 * and 4 of its exit status. `isatty` — and so `[ -t 1 ]` — says all of them
 * always are here, a pipe and a file too, which is why `ls | wc -l` counted
 * one line however many files there were and `gzip | …` refused to write
 * "compressed data to a terminal". `fd_filestat_get` tells them apart.
 *
 * 229 bytes, assembled by hand, 3 ms to run:
 *
 *   (func (export "_start") (local $r i32)
 *     ;; for each fd of 0, 1 and 2, at a = 1024 + 64 * fd
 *     (if (i32.and (i32.eqz (call $fd_filestat_get (fd) (a)))
 *                  (i32.eq (i32.load8_u offset=16 (a)) (i32.const 2)))  ;; a character device
 *       (then (local.set $r (i32.or (local.get $r) (i32.shl (i32.const 1) (fd))))))
 *     (call $proc_exit (local.get $r)))
 */
const TERMINALS = "AGFzbQEAAAABDgNgAn9/AX9gAX8AYAAAAk0CFndhc2lfc25hcHNob3RfcHJldmlldzEPZmRfZmlsZXN0YXRfZ2V0AAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQlwcm9jX2V4aXQAAQMCAQIFAwEAAQcTAgZtZW1vcnkCAAZfc3RhcnQAAgpeAVwBAX9BAEGACBAARUGACC0AEEECRnEEQCAAQQFyIQALQQFBwAgQAEVBwAgtABBBAkZxBEAgAEECciEAC0ECQYAJEABFQYAJLQAQQQJGcQRAIABBBHIhAAsgABABCw==";

/** In place of a native command that is right except for something: each a script that puts that right and runs it. */
const SCRIPTS: Record<string, string> = {
  // One name a line, and no colour by "auto", when nobody is looking.
  ls: `${LIB}/terminals
(( $? & 2 )) && exec /usr/bin/ls "$@"
for a; do
  shift
  case $a in --color|--color=auto|--color=tty|--color=if-tty) a=--color=never ;; esac
  set -- "$@" "$a"
done
exec /usr/bin/ls -1 "$@"`,
  // The runtime's cannot remove a folder with much in it, nor copy one, and
  // `cp` with any option at all is the Python one's: it knows them all.
  rm: `for a; do case $a in --) break ;; --recursive|--dir|-[!-]*[rRd]*|-[rRd]*) exec /usr/bin/python3 ${LIB}/run.py rm "$@" ;; esac; done
exec /usr/bin/rm "$@"`,
  cp: `for a; do case $a in --) break ;; -?*) exec /usr/bin/python3 ${LIB}/run.py cp "$@" ;; esac; done
exec /usr/bin/cp "$@"`,
  // Given no program but one on stdin, bash too takes itself to be at a
  // terminal: `curl … | bash -`, `bash -x < s.sh`. So it is told where from,
  // unless a program is named, given (-c), or a prompt asked for (-i). `sh` is
  // bash by its own name, which reads BASH_ENV: by the other it does not, and
  // an awk program of several lines in `sh s.sh` lost all but the first.
  ...Object.fromEntries(["bash", "sh"].map((name) => [name, `options=() all=("$@") stdin=
while (( $# )); do
  case $1 in
    -|--) shift; break ;;
    --rcfile|--init-file) options+=("$1" "$2"); shift; shift ;;
    --*) options+=("$1"); shift ;;
    -*[ci]*) exec /bin/bash "\${all[@]}" ;;
    [-+]*)
      words=\${1//[!oO]/}
      if [[ $1 == -*s* ]]; then stdin=1 a=\${1//s/}; [[ $a == - ]] || options+=("$a"); else options+=("$1"); fi
      shift
      while [[ $words ]]; do options+=("$1"); shift; words=\${words#?}; done ;;
    *) break ;;
  esac
done
if [[ $stdin || $# == 0 ]]; then
  ${LIB}/terminals
  (( $? & 1 )) || exec /bin/bash "\${options[@]}" /dev/stdin "$@"
fi
exec /bin/bash "\${all[@]}"`])),
  // Colour by default, into a file as well: `jq . > b.json` was not JSON.
  jq: `${LIB}/terminals
(( $? & 2 )) || set -- -M "$@"
exec /usr/bin/jq "$@"`,
  // And with its program on stdin node takes that for a person at a prompt.
  node: `${LIB}/terminals; t=$?
(( t & 2 )) || export NO_COLOR=1
if (( ! (t & 1) )) && [[ $# == 0 || $1 == - ]]; then shift; exec /usr/bin/node /dev/stdin "$@"; fi
exec /usr/bin/node "$@"`,
  egrep: `exec grep -E "$@"`,
  fgrep: `exec grep -F "$@"`,
  // Everything here is root already: what its options say is passed over, and
  // -s and -i are a shell, or a command for one.
  sudo: `shell= only=
while [[ $1 == -* ]]; do
  if [[ $1 == -- ]]; then shift; break; fi
  [[ $1 =~ ^-[A-Zabekns]*[si] || $1 == --login || $1 == --shell ]] && shell=1
  [[ $1 =~ ^-[vklK]+$ ]] && only=1
  [[ $1 =~ ^(-[EHnSbkKPAis]*[ugpCDRrTtU]|--(user|group|prompt|chdir|close-from|command-timeout|host))$ ]] && shift
  shift
done
while [[ $1 == [A-Za-z_]*=* ]]; do export "$1"; shift; done
if [[ $shell ]]; then (( $# )) && exec bash -c "$*"; exec bash; fi
[[ $1 ]] && exec "$@"
[[ $only ]] || { echo "usage: sudo COMMAND" >&2; exit 1; }`,
  // No `clear` ships in any package here, and it is the first thing people
  // type to tidy a terminal. It only has to say two sequences.
  clear: `printf '\\033[H\\033[2J\\033[3J'`,
  reset: `printf '\\033c'`,
  // With a PATH, clang looks for its own headers and libraries beside where that
  // finds it, /usr/bin, and they are not there: "'stddef.h' file not found".
  // `-c` failed always, in the same process ("unknown integrated tool"), and
  // twelve warnings about the package's own linker options came with it.
  ...Object.fromEntries(["clang", ...CLANG_ALIASES.map(([name]) => name)].map((name) => [name, `exec /usr/bin/clang -resource-dir /lib/clang/16 -fno-integrated-cc1 -Qunused-arguments "$@"`])),
};
// gzip asks `isatty` before writing to stdout or reading stdin, and refuses:
// -f where it is not a terminal after all. Not to unpack what is on stdin:
// with -f gzip copies what is not gzip, so an error page in place of the file
// came out of `curl … | gunzip` as its contents (23 December). Python does that.
for (const name of ["gzip", "gunzip", "zcat"]) {
  SCRIPTS[name] = `unpack=${name === "gzip" ? "" : 1} out= files= force=
for a; do
  case $a in
    --) files=1 ;;
    --decompress|--uncompress|--test) unpack=1 ;;
    --list) unpack=l ;;
    --force) force=1 ;;
    --stdout|--to-stdout) out=1 ;;
    --*) ;;
    -?*) [[ $a == *[dt]* && $unpack != l ]] && unpack=1; [[ $a == *l* ]] && unpack=l; [[ $a == *c* ]] && out=1; [[ $a == *f* ]] && force=1 ;;
    -) ;;
    *) files=1 ;;
  esac
done
if [[ ! $force && ( ! $files || ( $out && ! $unpack ) ) ]]; then
  ${LIB}/terminals; t=$?
  if [[ ! $unpack ]]; then (( t & 2 )) || force=-f
  elif (( ! (t & 1) )); then
    [[ $unpack == l ]] || exec /usr/bin/python3 ${LIB}/run.py gunzip "$@"
    force=-f
  fi
fi
[[ $force == -f ]] || force=
exec /usr/bin/${name} $force "$@"`;
}

/**
 * What to say for a command there is not, where something better than "not
 * found" can be said: bash calls `command_not_found_handle` with the line.
 */
const MISSING: readonly (readonly [string, string])[] = [
  ["git", "there is no git in the pad yet. Files are saved as you go, and Download takes them all as a zip"],
  ["vi|vim|nvim|emacs|view", "use `nano FILE`, or open the file in the editor"],
  ["jobs|fg|bg|disown", "this shell has no job control. `cmd &` runs in the background, `wait` waits for it and `kill -9 $!` ends it; + opens another terminal"],
  ["ps|top|htop|pgrep|pkill|killall|lsof|free|df|uptime|dmesg|mount", "a pad's programs cannot see each other or the machine"],
  ["ssh|scp|sftp|rsync|ping|telnet|nc|ncat|dig|nslookup|host|traceroute|ftp|ifconfig|ip|netstat|ss", "a pad has no network of its own. `curl` works for sites that answer web pages, and `pip` for packages"],
  ["apt|apt-get|yum|dnf|apk|brew|snap|dpkg", "nothing can be installed this way. `pip install` works, and C, C++, Go, Java, Node, PHP are fetched when first used"],
  ["man|info", "no manuals here; most commands answer `--help`"],
  ["npx", "not in the pad. `node FILE` runs a file"],
  ["make|cmake", "not in the pad. A shell script does it: `bash build.sh`"],
  ["docker|podman|kubectl|systemctl|service|crontab|at|screen|tmux|su", "not something a sandbox in a browser can run"],
  ["mkfifo|mknod", "this filesystem has no pipes or devices. Write to a file and read it back"],
  ["rustc|cargo|ruby|perl|lua|gdb|strace", "not available for this sandbox"],
  ["xdg-open|open", "click the file in the tree"],
  // A line that names one has it fetched first, and so has a script that does
  // (App.prepare); this is what is left, a script the line itself wrote.
  ...TOOLCHAINS.map((t): [string, string] => [t.commands.join("|"), `${t.name} is not here yet: it is fetched when a line typed here names it. Type that, then this again`]),
];
const NOT_FOUND = `command_not_found_handle() { case $1 in ${MISSING
  .map(([names, said]) => `${names}) echo "$1: ${said.replace(/[`$"\\]/g, "\\$&")}" >&2 ;;`)
  .join(" ")} *) echo "bash: $1: command not found" >&2 ;; esac; return 127; }`;

/**
 * Read by the terminal's shell, and by every bash script it starts (BASH_ENV).
 *
 * The runtime hands a program its arguments as lines, so one with a line
 * break in it arrives as two. For the commands that are given such things,
 * and for a few that turn up with one, tools/lines.sh finds another way in,
 * or refuses. It is read only then: this is read at every start of a bash,
 * and what is defined in the terminal's is said again after every command
 * (shell.ts, afterEach). It turns `-x` off for itself, or `bash -x s.sh` would
 * begin with forty lines of it. /bin/sh by its path does not read this, nor
 * does a program that is not one of these.
 */
const FUNCTIONS = `{ __x=$-; set +x; } 2>/dev/null
${NOT_FOUND}
for __n in awk sed jq grep egrep fgrep tr paste cut expr bash sh node php go java env sudo python python3 curl wget aws find xargs sqlite3 envsubst watch timeout; do
  eval "$__n() { if [[ \\"\\$*\\" == *\\$'\\\\n'* ]]; then (source ${LIB}/lines.sh; __pad_lines $__n \\"\\$@\\"); else command $__n \\"\\$@\\"; fi; }"
done
unset __n
{ [[ $__x == *x* ]] && set -x; unset __x; } 2>/dev/null
`;

let awkFetched: Promise<Uint8Array> | null = null;
/**
 * awk: The One True Awk — Kernighan's, the awk of the AWK book — built for
 * this runtime by scripts/build-awk.mjs, as no awk is published for it. A
 * WASIX program, so `system()`, `print | "cmd"` and `"cmd" | getline` start
 * their commands as any awk's do. It replaced a translator into python that
 * said of itself "it is not awk", and was right: ranges, `print length`,
 * `2^10` and `print > "file"` were all quietly wrong in it.
 *
 * And it starts as fast as a native command: 2 to 6 ms an invocation in the
 * browser against 85 for a python shim (20 October). Its limit is recursion,
 * about 500 calls deep before the browser's own stack runs out — a trap, exit
 * 11 and no message, and nothing of awk's memory written over (its stack is
 * first in memory, 8 MiB of it). Native, the same awk gets about 6,000 deep
 * on an 8 MiB stack, and mawk refuses 1,000.
 *
 * Fetched once a page — asked again only after a failure.
 */
export function awkWasm(): Promise<Uint8Array> {
  awkFetched ??= fetch(AWK_WASM).then(async (res) => {
    if (!res.ok) throw new Error(`awk.wasm: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  });
  awkFetched.catch(() => (awkFetched = null));
  return awkFetched;
}

/**
 * What python imports before anything else: how compiled modules are saved,
 * and then tools/sitecustomize.py, which goes in as `_padsite`.
 *
 * Python writes a module's `.pyc` under a temporary name and renames it into
 * place. Two pythons that start together do that for the same module at the
 * same moment: `sort x | tail -1`, the first time in a pad. The runtime
 * answers by panicking — "race condition on filesystem detected", in its
 * path_rename.rs — and the pipe never ended: in a new browser and a new
 * folder, about half the time on 22 December, and more on a busy machine. `pip
 * install … | tail` was the other place it was met. A name of each one's own
 * did not help; it is the place that must not be shared. So one python saves
 * in a folder at a time, and another that finds it busy does without: the
 * module is saved the next time.
 *
 * This file is read before that is put right, so it is never saved itself:
 * PYTHONDONTWRITEBYTECODE is set for it (shell.ts), and taken back here.
 */
const FIRST_PY = `import os, sys
import importlib._bootstrap_external as _files

def _saved(path, data):
    try:
        with open(path, "rb") as f:
            return f.read(16) == data[:16]
    except OSError:
        return False

def _write_atomic(path, data, mode=0o666):
    busy = os.path.join(os.path.dirname(path), ".saving")
    try:
        os.mkdir(busy)
    except OSError:
        return
    try:
        if not _saved(path, data):
            _save(path, data, mode)
    finally:
        os.rmdir(busy)

_save = _files._write_atomic
_files._write_atomic = _write_atomic
if os.environ.get("PYTHONDONTWRITEBYTECODE") == "pad":
    sys.dont_write_bytecode = False
import _padsite
`;

let setups = 0;
/** The program each of these is made with. */
const LANGUAGES: readonly (readonly [string, string])[] = [
  ["node", "node"], ["go", "go gofmt"], ["clang", ["clang", ...CLANG_ALIASES.map(([name]) => name)].join(" ")], ["cxx-llvm", CXX_COMMANDS.join(" ")],
];

/**
 * Put the commands where `run`'s shell finds them. For each shell afresh:
 * only /workspace is one filesystem for all of them, and every bash the page
 * starts has an /ajar and a /tmp of its own, empty.
 */
export async function installCommands(rt: Runtime, run: (command: string) => Promise<unknown>): Promise<void> {
  // A page that cannot fetch awk still gets a terminal; `awk` then says it is not there.
  const awk = await awkWasm().catch((e: Error) => {
    console.warn(`awk is missing from this shell: ${e.message}`);
    return null;
  });
  const modules: Record<string, string> = {
    "sort.py": SORT_PY, "tail.py": TAIL_PY, "box.py": BOX_PY, "more.py": MORE_PY, "run.py": RUN_PY,
    "edit.py": EDIT_PY, "curl.py": CURL_PY, "go.py": GO_PY, "cxx.py": CXX_PY,
  };
  const setup = `.ajar/setup-${++setups}`;
  // A script the shell reads, rather than a file moved for each command: every
  // program it starts is 8 ms before the first prompt, and it starts five.
  const file = (path: string, text: string) => `printf %s '${text.replaceAll("'", `'\\''`)}' > ${path}`;
  // A language's own only once it is here, so that `command -v gcc` tells the
  // truth: the shell is a fresh one when it has come (App.fetchFor).
  const needs = new Map(LANGUAGES.flatMap(([program, names]) => names.split(" ").map((name) => [name, program])));
  const command = (name: string, text: string) =>
    `${needs.has(name) ? `[ -e /usr/bin/${needs.get(name)} ] && ` : ""}${file(`${BIN}/${name}`, text)}`;
  const steps = [
    `/usr/bin/mkdir -p ${BIN} ${LIB} ${SITE} ${KEPT} ${HOME} /etc`,
    `/usr/bin/cp /workspace/${setup}/lib/* ${LIB}/`,
    ...(awk ? [`/usr/bin/cp /workspace/${setup}/awk ${BIN}/awk`] : []),
    file(`${SITE}/sitecustomize.py`, FIRST_PY),
    file(`${SITE}/_padsite.py`, SITE_PY),
    file(`${SITE}/_padfetch.py`, PADFETCH_PY),
    file(`${LIB}/functions.sh`, FUNCTIONS),
    file(`${LIB}/lines.sh`, LINES_SH),
    ...Object.entries(SCRIPTS).map(([name, text]) => command(name, `#!/bin/bash\n${text}\n`)),
    ...PYTHON_COMMANDS.map((name) => command(name, `#!/usr/bin/python3 ${LIB}/run.py\n`)),
    // Who uid 0 is: python's getpass, pathlib and pip ask, and there was no answer.
    `echo 'root:x:0:0:root:${HOME}:/bin/bash' > /etc/passwd; echo 'root:x:0:' > /etc/group`,
  ];
  await Promise.all([
    ...Object.entries(modules).map(([name, text]) => rt.write(`${setup}/lib/${name}`, text)),
    rt.writeBytes(`${setup}/lib/terminals`, Uint8Array.from(atob(TERMINALS), (c) => c.charCodeAt(0))),
    ...(awk ? [rt.writeBytes(`${setup}/awk`, awk)] : []),
    rt.write(`${setup}/install.sh`, `${steps.join("\n")}\n`),
  ]);
  // Cleared up by the shell and not by the page: a folder the page removes is
  // still in a listing here, and not there when opened, which `grep -r`
  // complains of.
  await run(`source /workspace/${setup}/install.sh; { /usr/bin/rm -f /workspace/${setup}/lib/* /workspace/${setup}/*; /usr/bin/rmdir /workspace/${setup}/lib /workspace/${setup}; } >/dev/null 2>&1`);
}
