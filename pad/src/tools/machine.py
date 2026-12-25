"""Commands about the machine, which here is a page's sandbox. Run as box.py's are (run.py).

`ps`, `top`, `free` and the rest of procps are the real ones (toolchains.ts).
These have no build that would know anything here: what there is to say is in
/proc, which the engine makes, and in the files.
"""

import os
import re
import signal
import subprocess
import sys

from more import Usage, complain, options

# Every file is in the engine's memory, of which there is at most this.
MEMORY = 4 << 30
MOUNTS = (("tmpfs", "/"), ("tmpfs", "/workspace"))


def _on(path):
    """The mounted folder a path is in."""
    path = os.path.realpath(path)
    return "/workspace" if (path + "/").startswith("/workspace/") else "/"


def _held(folder):
    """Bytes in the files below, and how many there are. Of `/`, what is not the system's own."""
    size = files = 0
    for top in [folder] if folder != "/" else ["/tmp", "/ajar", "/etc"]:
        for where, _, names in os.walk(top):
            for name in names:
                try:
                    size += os.lstat(os.path.join(where, name)).st_size
                except OSError:
                    continue
                files += 1
    return size, files


def _human(n, unit):
    names = ["", "K", "M", "G", "T"]
    at = 0
    while n >= unit and at < len(names) - 1:
        n /= unit
        at += 1
    up = -(-n // 1) if n >= 10 or not at else -(-n * 10 // 1) / 10
    return f"{up:g}" + names[at] if n >= 10 or not at else f"{up:.1f}{names[at]}"


def cmd_df(argv):
    """usage: df [-h] [-H] [-k] [-m] [-T] [-i] [-P] [-a] [FILE]...

    How much the pad's files take. They are in the page's memory, which is at most 4 GB
    together with the programs'.    -h  in K, M, G    -T  the filesystem's type    -i  how many files"""
    opts, paths = options(argv, "hHkmTiPal", "Bt", {"human-readable": "h", "si": "H", "print-type": "T", "inodes": "i", "portability": "P", "all": "a", "total": "total", "local": "l"})
    code = 0
    wanted = []
    for path in paths:
        if os.path.lexists(path):
            wanted.append(_on(path))
        else:
            complain("df", f"{path}: No such file or directory")
            code = 1
    if paths and not wanted:
        return code
    rows = []
    for kind, at in MOUNTS:
        if wanted and at not in wanted:
            continue
        size, files = _held(at)
        total, used = (0, files) if "i" in opts else (MEMORY, size)
        free = max(0, total - used)
        rows.append((kind, total, used, free, at))
    if "total" in opts:
        rows.append(("total", *(sum(row[i] for row in rows) for i in (1, 2, 3)), "-"))
    if "i" in opts:
        heads = ["Inodes", "IUsed", "IFree", "IUse%"]
        show = str
    elif "h" in opts or "H" in opts:
        heads = ["Size", "Used", "Avail", "Use%"]
        show = lambda n: _human(n, 1000 if "H" in opts else 1024)
    else:
        block = 1 << 20 if "m" in opts else 1024
        heads = ["1M-blocks" if "m" in opts else "1024-blocks" if "P" in opts else "1K-blocks", "Used", "Available", "Capacity" if "P" in opts else "Use%"]
        show = lambda n: str(-(-n // block))
    table = [["Filesystem", *(["Type"] if "T" in opts else []), *heads, "Mounted on"]]
    for kind, total, used, free, at in rows:
        share = f"{-(-used * 100 // total)}%" if total else "-"
        table.append([kind, *([kind if kind != "total" else "-"] if "T" in opts else []), show(total), show(used), show(free), share, at])
    wide = [max(len(row[i]) for row in table) for i in range(len(table[0]))]
    left = {0, 1} if "T" in opts else {0}
    for row in table:
        print(" ".join([*(cell.ljust(w) if i in left else cell.rjust(w) for i, (cell, w) in enumerate(zip(row[:-1], wide))), row[-1]]))
    return code


def cmd_mount(argv):
    """usage: mount

    What is mounted, from /proc/mounts. Nothing can be added: there is one filesystem, in memory."""
    if [a for a in argv if a != "-l"]:
        raise Usage("nothing can be mounted here: the only files there are are the pad's", 32)
    with open("/proc/mounts") as f:
        for line in f:
            what, at, kind, how = line.split()[:4]
            print(f"{what} on {at} type {kind} ({how})")


def _running():
    """Each process: its number, and what it was called with."""
    for pid in sorted(int(name) for name in os.listdir("/proc") if name.isdigit()):
        try:
            with open(f"/proc/{pid}/cmdline", "rb") as f:
                yield pid, [os.fsdecode(a) for a in f.read().split(b"\0")[:-1]]
        except OSError:
            continue


def cmd_killall(argv):
    """usage: killall [-SIGNAL | -s SIGNAL] [-q] [-v] [-l] NAME...

    Ends every program of that name.    -q  say nothing if there is none    -v  say what was ended"""
    names, number, quiet, loud = [], signal.SIGTERM, False, False
    args = iter(argv)
    for a in args:
        said = next(args, "") if a in ("-s", "--signal") else re.sub(r"^(-s|--signal=|-(?=[A-Z0-9]))", "", a) if re.match(r"^(-s.|--signal=|-[A-Z0-9])", a) else None
        if said is not None:
            number = int(said) if said.isdigit() else getattr(signal, "SIG" + said.upper().removeprefix("SIG"), None)
            if number is None:
                raise Usage(f"{said}: unknown signal; killall -l lists signals.", 1)
        elif a in ("-l", "--list"):
            print(" ".join(s.name.removeprefix("SIG") for s in signal.Signals))
            return 0
        elif a in ("-q", "--quiet"):
            quiet = True
        elif a in ("-v", "--verbose"):
            loud = True
        elif a.startswith("-") and len(a) > 1:
            raise Usage(f"unsupported option '{a}'", 1)
        else:
            names.append(a)
    if not names:
        raise Usage("usage: killall [-SIGNAL] NAME...", 1)
    code = 0
    running = [(pid, command) for pid, command in _running() if pid not in (os.getpid(), 1)]
    for name in names:
        # A script goes by its own name, not its interpreter's.
        found = [pid for pid, command in running if name in {os.path.basename(a) for a in command[:1] + [a for a in command[1:2] if "/" in a and not a.startswith("-")]}]
        for pid in found:
            try:
                os.kill(pid, number)
            except ProcessLookupError:
                continue
            if loud:
                complain("killall", f"Killed {name}({pid}) with signal {number}")
        if not found:
            code = 1
            if not quiet:
                complain(name, "no process found")
    return code


def cmd_man(argv):
    """usage: man [SECTION] NAME
       man -k WORD

    Shows the manual page of NAME, or, for a command that has none, what it says of
    itself given --help. -k lists the pages that say WORD of themselves."""
    import shutil

    # The pages, and what formats them, come when a line first says `man`
    # (toolchains.ts); this is before them on PATH for what has no page.
    real = next((r for r in ("/usr/bin/man", "/bin/man") if os.path.exists(r)), None)
    if real:
        # PAGER is `cat` here, for the programs that would page without less.
        pager = os.environ.get("PAGER")
        os.environ.setdefault("MANPAGER", pager if pager and pager != "cat" else "less -s")
        asked = subprocess.run([real, "-w", *argv], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not asked.returncode or any(a.startswith("-") for a in argv):
            sys.stdout.flush()
            if sys.stdout.isatty():
                os.execv(real, ["man", *argv])
            # Bold is a letter printed twice, for a pager and not for a pipe.
            told = subprocess.run([real, *argv], stdout=subprocess.PIPE)
            sys.stdout.buffer.write(re.sub(".\b", "", told.stdout.decode(errors="replace"), flags=re.S).encode())
            return told.returncode
    names = [a for a in argv if not a.startswith("-") and not re.fullmatch(r"[1-9][a-z]*", a)]
    if not names:
        raise Usage("What manual page do you want?", 1)
    name = names[-1]
    built_in = subprocess.run(["bash", "-c", 'help -m -- "$1" 2>/dev/null', "bash", name], stdout=subprocess.PIPE).stdout
    where = shutil.which(name)
    if where:
        try:
            told = subprocess.run([name, "--help"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=20)
        except (OSError, subprocess.TimeoutExpired):
            told = None
        text = told.stdout if told and told.stdout.strip() else b""
    else:
        text = b""
    if not text and not built_in:
        complain("man", f"no manual entry for {name}")
        return 16
    title = f"{name.upper()}(1)"
    page = f"{title}\n\n".encode() + (text or built_in) + f"\n(There is no manual page: this is what `{name if text else 'help ' + name}{' --help' if text else ''}` says.)\n".encode()
    if sys.stdout.isatty():
        # The pager a git here has; a page that fits is only printed.
        if len(page.splitlines()) >= os.get_terminal_size().lines and shutil.which("less"):
            subprocess.run(["less", "-R"], input=page)
            return 0
    sys.stdout.buffer.write(page)
    return 0


def cmd_getconf(argv):
    """usage: getconf [-a] NAME [PATH]

    A limit of the system's: PAGESIZE, _NPROCESSORS_ONLN, ARG_MAX, PATH_MAX, LONG_BIT."""
    fixed = {"LONG_BIT": 32, "WORD_BIT": 32, "CHAR_BIT": 8, "INT_MAX": 2 ** 31 - 1, "INT_MIN": -2 ** 31, "PATH_MAX": 4096, "NAME_MAX": 255, "PIPE_BUF": 4096,
             "PATH": "/usr/bin:/bin", "GNU_LIBC_VERSION": None, "SSIZE_MAX": 2 ** 31 - 1, "UINT_MAX": 2 ** 32 - 1, "_NPROCESSORS_CONF": os.cpu_count(), "_NPROCESSORS_ONLN": os.cpu_count()}

    def value(name):
        if name in fixed:
            return fixed[name]
        key = "SC_" + {"PAGESIZE": "PAGESIZE"}.get(name, name.removeprefix("_SC_").removeprefix("_"))
        if key not in os.sysconf_names:
            raise KeyError(name)
        try:
            return os.sysconf(key)
        except (OSError, ValueError):
            return None

    if argv[:1] in (["-a"], ["--all"]):
        for name in sorted({*fixed, *(key.removeprefix("SC_") for key in os.sysconf_names)}):
            said = value(name)
            print(f"{name:<35}{'' if said is None or said == -1 else said}")
        return 0
    if not argv or len(argv) > 2:
        raise Usage("usage: getconf NAME", 2)
    try:
        said = value(argv[0])
    except KeyError:
        raise Usage(f"Unrecognized variable `{argv[0]}'", 2) from None
    print("undefined" if said is None or said == -1 else said)


def cmd_locale(argv):
    """usage: locale [-a | -m | NAME]

    The language programs are told: C.UTF-8, the only one with its data here."""
    if argv[:1] in (["-a"], ["--all-locales"]):
        print("C\nC.UTF-8\nPOSIX")
        return 0
    if argv[:1] in (["-m"], ["--charmaps"]):
        print("UTF-8")
        return 0
    if argv == ["charmap"]:
        print("UTF-8")
        return 0
    lang, every = os.environ.get("LANG", ""), os.environ.get("LC_ALL", "")
    print(f"LANG={lang}\nLANGUAGE={os.environ.get('LANGUAGE', '')}")
    for name in ("CTYPE", "NUMERIC", "TIME", "COLLATE", "MONETARY", "MESSAGES", "PAPER", "NAME", "ADDRESS", "TELEPHONE", "MEASUREMENT", "IDENTIFICATION"):
        own = os.environ.get(f"LC_{name}", "")
        print(f"LC_{name}={own}" if own and not every else f'LC_{name}="{every or lang or "POSIX"}"')
    print(f"LC_ALL={every}")


COMMANDS = {"df": cmd_df, "mount": cmd_mount, "killall": cmd_killall, "man": cmd_man, "getconf": cmd_getconf, "locale": cmd_locale}
