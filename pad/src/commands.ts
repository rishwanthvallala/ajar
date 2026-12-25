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
import MACHINE_PY from "./tools/machine.py?raw";
import MORE_PY from "./tools/more.py?raw";
import RESOURCE_PY from "./tools/resource.py?raw";
import RUN_PY from "./tools/run.py?raw";
import EDIT_PY from "./tools/edit.py?raw";
import SITE_PY from "./tools/sitecustomize.py?raw";
import PADLOCKS_PY from "./tools/_padlocks.py?raw";
import PADFETCH_PY from "./tools/_padfetch.py?raw";
import CURL_PY from "./tools/curl.py?raw";
import GO_PY from "./tools/go.py?raw";
import CXX_PY from "./tools/cxx.py?raw";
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
  "mv", "tar", "dd", "install", "chmod", "chown", "chgrp", "whoami", "logname", "groups", "id", "hostname", "timeout", "watch",
  "file", "strings", "column", "envsubst", "shasum", "uuidgen", "iconv", "dos2unix", "unix2dos",
  "tput", "stty", "bc", "sqlite3",
  // machine.py
  "df", "mount", "killall", "man", "getconf", "locale",
] as const;

const NO_REMOTE = `echo "git: a pad has no network for git, so nothing to clone from or push to but another folder here" >&2; exit 128`;

/** In place of a native command that is right except for something: each a script that puts that right and runs it. */
const SCRIPTS: Record<string, string> = {
  // The runtime's cannot remove a folder with much in it, nor copy one, and
  // `cp` with any option at all is the Python one's: it knows them all.
  rm: `for a; do case $a in --) break ;; --recursive|--dir|-[!-]*[rRd]*|-[rRd]*) exec /usr/bin/python3 ${LIB}/run.py rm "$@" ;; esac; done
exec /usr/bin/rm "$@"`,
  cp: `for a; do case $a in --) break ;; -?*) exec /usr/bin/python3 ${LIB}/run.py cp "$@" ;; esac; done
exec /usr/bin/cp "$@"`,
  // The runtime's own hands a program its arguments as lines, so one with a
  // line break in it arrives as two: `env X=1 python3 -c` of several lines.
  env: `[[ "$*" == *$'\\n'* ]] || exec /usr/bin/env "$@"
while [[ $1 == -* ]]; do
  case $1 in
    -|-i|--ignore-environment) for v in $(compgen -e); do export -n "$v"; done ;;
    -u) unset "$2"; shift ;;
    -u*) unset "\${1#-u}" ;;
    --unset=*) unset "\${1#*=}" ;;
    --) shift; break ;;
    *) exec /usr/bin/env "$@" ;;
  esac
  shift
done
while [[ $1 == [A-Za-z_]*=* ]]; do export "$1"; shift; done
exec "$@"`,
  // awk reads the escapes in a value it is given, and will not have a line
  // break in one; other awks take it, and \\n is the same to this one.
  awk: `[[ "$*" == *$'\\n'* ]] || exec ${LIB}/awk "$@"
args=() given=
while (( $# )); do
  case $1 in
    --) args+=(--); shift; break ;;
    -v|-F) args+=("$1" "\${2//$'\\n'/\\\\n}"); shift; shift ;;
    -f) given=1; args+=("$1" "$2"); shift; shift ;;
    -f*) given=1; args+=("$1"); shift ;;
    -?*) args+=("\${1//$'\\n'/\\\\n}"); shift ;;
    *) break ;;
  esac
done
[[ $given ]] || (( ! $# )) || { args+=("$1"); shift; }
for a; do
  [[ $a == [A-Za-z_]*=* ]] && a=\${a//$'\\n'/\\\\n}
  args+=("$a")
done
exec ${LIB}/awk "\${args[@]}"`,
  // As they are where gzip is installed. Called by those names itself, this one
  // takes both for `gzip -cdf`, which copies out what is not gzip, status 0.
  gunzip: `exec /usr/bin/gzip -d "$@"`,
  zcat: `exec /usr/bin/gzip -cd "$@"`,
  // What git runs to reach another machine. Said here, or it is "'remote-https'
  // is not a git command"; shell.ts names the first as git's ssh too.
  "git-remote-https": NO_REMOTE,
  "git-remote-http": NO_REMOTE,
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
/**
 * What to say for a command there is not, where something better than "not
 * found" can be said: bash calls `command_not_found_handle` with the line.
 */
const MISSING: readonly (readonly [string, string])[] = [
  ["nvim|emacs", "use `vim FILE` or `nano FILE`, or open the file in the editor"],
  ["htop|btop", "use `top`"],
  ["lsof|dmesg|sysctl", "there is no such record here. `ps` and `top` show what is running"],
  ["ssh|scp|sftp|rsync|ping|telnet|nc|ncat|dig|nslookup|host|traceroute|ftp|ifconfig|ip|netstat|ss", "a pad has no network of its own. `curl` works for sites that answer web pages, and `pip` for packages"],
  ["apt|apt-get|yum|dnf|apk|brew|snap|dpkg", "nothing can be installed this way. `pip install` works, and C, C++, Go, Java, Node, PHP are fetched when first used"],
  ["info|apropos|whatis", "no manuals here; most commands answer `--help`"],
  ["npx", "not in the pad. `node FILE` runs a file"],
  ["cmake|ninja|meson", "not in the pad. `make` is, and a shell script does it too: `bash build.sh`"],
  ["docker|podman|kubectl|systemctl|service|crontab|at|screen|tmux|su", "not something a sandbox in a browser can run"],
  ["mkfifo|mknod", "this filesystem has no pipes or devices. Write to a file and read it back"],
  ["rustc|cargo|ruby|gdb|strace", "not available for this sandbox"],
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
 * It turns `-x` off for itself, or `bash -x s.sh` would begin with it.
 * /bin/sh by its path does not read this.
 */
const FUNCTIONS = `{ __x=$-; set +x; } 2>/dev/null
${NOT_FOUND}
{ [[ $__x == *x* ]] && set -x; unset __x; } 2>/dev/null
`;

/**
 * What readline does with the keys it has nothing for, in Python. It gives the
 * line up by a jump that Python's build of it cannot make, so ctrl-g, F5, or
 * any other such key ended Python there and then. They draw the line again.
 */
const UNUSED_KEYS = [
  ..."cgoz\\^".split("").map((key) => `\\C-${key === "\\" ? "\\\\" : key}`),
  "\\e\\e", "\\e\\C-g", "\\C-x\\C-g", "\\e[Z", "\\e[E",
  ..."PQRS".split("").map((key) => `\\eO${key}`),
  ...[2, 5, 6, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24].map((key) => `\\e[${key}~`),
  ...[2, 3, 4, 5, 6].flatMap((held) => [..."ABCDHFPQRS"].filter((key) => held !== 5 || !"CD".includes(key)).map((key) => `\\e[1;${held}${key}`)),
];
const INPUTRC = `$if python
${UNUSED_KEYS.map((key) => `"${key}": redraw-current-line`).join("\n")}
"\\e[1;5C": forward-word
"\\e[1;5D": backward-word
$endif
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
    "sort.py": SORT_PY, "tail.py": TAIL_PY, "box.py": BOX_PY, "more.py": MORE_PY, "machine.py": MACHINE_PY, "run.py": RUN_PY,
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
    ...(awk ? [`/usr/bin/cp /workspace/${setup}/awk ${LIB}/awk`] : []),
    file(`${SITE}/sitecustomize.py`, FIRST_PY),
    file(`${SITE}/_padsite.py`, SITE_PY),
    file(`${SITE}/_padfetch.py`, PADFETCH_PY),
    file(`${SITE}/_padlocks.py`, PADLOCKS_PY),
    file(`${SITE}/resource.py`, RESOURCE_PY),
    file(`${LIB}/functions.sh`, FUNCTIONS),
    file("/etc/inputrc", INPUTRC),
    ...Object.entries(SCRIPTS).map(([name, text]) => command(name, `#!/bin/bash\n${text}\n`)),
    ...PYTHON_COMMANDS.map((name) => command(name, `#!/usr/bin/python3 ${LIB}/run.py\n`)),
    // Who uid 0 is: python's getpass, pathlib and pip ask, and there was no answer.
    `echo 'root:x:0:0:root:${HOME}:/bin/bash' > /etc/passwd; echo 'root:x:0:' > /etc/group`,
  ];
  await Promise.all([
    ...Object.entries(modules).map(([name, text]) => rt.write(`${setup}/lib/${name}`, text)),
    ...(awk ? [rt.writeBytes(`${setup}/awk`, awk)] : []),
    rt.write(`${setup}/install.sh`, `${steps.join("\n")}\n`),
  ]);
  // Cleared up by the shell and not by the page: a folder the page removes is
  // still in a listing here, and not there when opened, which `grep -r`
  // complains of.
  await run(`source /workspace/${setup}/install.sh; { /usr/bin/rm -f /workspace/${setup}/lib/* /workspace/${setup}/*; /usr/bin/rmdir /workspace/${setup}/lib /workspace/${setup}; } >/dev/null 2>&1`);
}
