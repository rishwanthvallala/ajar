"""Commands the sandbox lacks, or has in a build that does not work here.

Beside box.py, and run the same way (run.py). Two kinds:

Broken as shipped, measured on 22 December in the runtime's coreutils 0.0.7 and
tar 1.35:

- `rm -r` lost its place in a folder it was deleting from: 400 files left 15
  behind and "Directory not empty"
- `cp -r` printed "operation not supported" for each folder, and `cp -a` and
  `cp -p` copied nothing
- `mv` out of /workspace to /tmp was "Invalid argument": another filesystem
- `tar czf` could not start gzip, "Cannot fork", and a plain archive it did
  make recorded every file with no permissions at all

And not there at all: chmod, timeout, whoami, less, file, bc and the rest.

A file here has no permissions, owner or settable time — the filesystem keeps
none — so chmod, chown and chgrp check what they are given and change nothing.
"""

import os
import re
import stat
import subprocess
import sys
import time


class Usage(Exception):
    """Said as `name: message`, and exit 2 (or `code`)."""

    def __init__(self, message, code=2):
        super().__init__(message)
        self.code = code


def complain(name, message):
    sys.stdout.flush()
    sys.stderr.write(f"{name}: {message}\n")


def options(argv, flags, valued="", long=None):
    """`-abc value --long=value` as a dict, and the operands.

    `flags` and `valued` are single letters, without and with a value. `long`
    maps a long name to its letter. Options and operands may be mixed, as GNU
    allows; anything not named is refused by name.
    """
    long = long or {}
    found, operands, i = {}, [], 0
    while i < len(argv):
        a = argv[i]
        i += 1
        if a == "--":
            operands += argv[i:]
            break
        if a.startswith("--"):
            word, eq, value = a[2:].partition("=")
            letter = long.get(word)
            if letter is None:
                raise Usage(f"unsupported option '--{word}'")
            if letter in valued and letter not in flags:
                if not eq:
                    if i >= len(argv):
                        raise Usage(f"option '--{word}' needs a value")
                    value = argv[i]
                    i += 1
                found[letter] = value
            else:
                found[letter] = value if eq else True
            continue
        if not a.startswith("-") or a == "-":
            operands.append(a)
            continue
        letters = a[1:]
        while letters:
            c, letters = letters[0], letters[1:]
            if c in flags:
                found[c] = True
            elif c in valued:
                if not letters and i >= len(argv):
                    raise Usage(f"option '-{c}' needs a value")
                found[c] = letters or argv[i]
                i += 0 if letters else 1
                letters = ""
            else:
                raise Usage(f"unsupported option '-{c}'")
    return found, operands


def yes(question):
    sys.stderr.write(question)
    sys.stderr.flush()
    return sys.stdin.readline().strip().lower() in ("y", "yes")


# ------------------------------------------------------------ files


def _remove_tree(path, failed, said):
    """Everything under `path`, then it: each folder listed whole before anything in it goes."""
    for name in os.listdir(path):
        child = os.path.join(path, name)
        try:
            if os.path.isdir(child) and not os.path.islink(child):
                _remove_tree(child, failed, said)
            else:
                os.unlink(child)
                said(child)
        except OSError as e:
            failed(child, e)
    os.rmdir(path)
    said(path)


def cmd_rm(argv):
    o, paths = options(argv, "rRfidvI", long={"recursive": "r", "force": "f", "verbose": "v", "dir": "d", "interactive": "i", "one-file-system": "I", "preserve-root": "I"})
    recursive, force = "r" in o or "R" in o, "f" in o
    if not paths:
        if force:
            return 0
        raise Usage("missing operand", 1)
    status = 0

    def failed(path, e):
        nonlocal status
        status = 1
        complain("rm", f"cannot remove '{path}': {e.strerror}")

    said = (lambda p: print(f"removed '{p}'")) if "v" in o else (lambda p: None)
    for path in paths:
        name = os.path.basename(path.rstrip("/"))
        if os.path.realpath(path) == "/" or name in (".", ".."):
            complain("rm", f"refusing to remove '{path}'")
            status = 1
            continue
        try:
            if not os.path.lexists(path):
                if not force:
                    raise FileNotFoundError(2, "No such file or directory")
                continue
            folder = os.path.isdir(path) and not os.path.islink(path)
            if folder and not recursive and "d" not in o:
                raise IsADirectoryError(21, "Is a directory")
            if o.get("i") and not force and not yes(f"rm: remove {'directory ' if folder else ''}'{path}'? "):
                continue
            if folder and recursive:
                _remove_tree(path, failed, said)
            elif folder:
                os.rmdir(path)
                said(path)
            else:
                os.unlink(path)
                said(path)
        except OSError as e:
            failed(path, e)
    return status


def _copy_bytes(src, dst):
    with open(src, "rb") as r, open(dst, "wb") as w:
        while chunk := r.read(1 << 20):
            w.write(chunk)


def _within(path, folder):
    path, folder = os.path.realpath(path), os.path.realpath(folder)
    return path == folder or path.startswith(folder.rstrip("/") + "/")


def _targets(name, operands, o):
    """Each source with where it goes, as cp and mv both read their operands."""
    if "t" in o:
        into, sources = o["t"], operands
        if not os.path.isdir(into):
            raise Usage(f"target '{into}': No such file or directory", 1)
    else:
        if not operands:
            raise Usage("missing file operand", 1)
        if len(operands) == 1:
            raise Usage(f"missing destination file operand after '{operands[0]}'", 1)
        *sources, last = operands
        if "T" in o or not os.path.isdir(last):
            if len(sources) > 1:
                raise Usage(f"target '{last}': Not a directory" if os.path.lexists(last) else f"target '{last}': No such file or directory", 1)
            if last.endswith("/") and not os.path.isdir(last) and not os.path.isdir(sources[0]):
                raise Usage(f"cannot create regular file '{last}': Not a directory", 1)
            return [(sources[0], last)]
        into = last
    return [(s, os.path.join(into, os.path.basename(os.path.abspath(s)))) for s in sources]


# The page's notes to the sandbox, and its `~`, where `aws configure` keeps a
# key: a copy or an archive of the folder leaves it out, as find does.
HIDDEN = ".ajar"

COPYING = {"recursive": "r", "archive": "a", "force": "f", "interactive": "i", "no-clobber": "n", "update": "u", "verbose": "v",
           "target-directory": "t", "no-target-directory": "T", "dereference": "L", "no-dereference": "P", "preserve": "p", "no-preserve": "p"}


def _keeps(o, name, src, dst):
    """Whether what is at `dst` stays: -n, -u, or an answer to -i."""
    if not os.path.lexists(dst) or o.get("f"):
        return False
    if o.get("n"):
        return True
    if o.get("u") and os.stat(dst).st_mtime >= os.stat(src).st_mtime:
        return True
    return bool(o.get("i")) and not yes(f"{name}: overwrite '{dst}'? ")


def cmd_cp(argv):
    o, operands = options(argv, "rRafinuvpdLPHxT", "t", COPYING)
    recursive = any(c in o for c in "rRa")
    links = "L" not in o and ("P" in o or "d" in o or recursive)
    status = 0

    def copy(src, dst, top=True):
        nonlocal status
        try:
            if links and os.path.islink(src):
                if os.path.lexists(dst):
                    if _keeps(o, "cp", src, dst):
                        return
                    os.unlink(dst)
                os.symlink(os.readlink(src), dst)
            elif os.path.isdir(src):
                if not recursive:
                    complain("cp", f"-r not specified; omitting directory '{src}'")
                    status = 1
                    return
                if top and _within(os.path.dirname(os.path.abspath(dst)), src):
                    complain("cp", f"cannot copy a directory, '{src}', into itself, '{dst}'")
                    status = 1
                    return
                if os.path.lexists(dst) and not os.path.isdir(dst):
                    raise NotADirectoryError(20, f"cannot overwrite non-directory '{dst}' with directory")
                names = os.listdir(src)
                os.makedirs(dst, exist_ok=True)
                if "v" in o:
                    print(f"'{src}' -> '{dst}'")
                for name in names:
                    if name != HIDDEN:
                        copy(os.path.join(src, name), os.path.join(dst, name), False)
                return
            else:
                if os.path.isdir(dst):
                    raise IsADirectoryError(21, f"cannot overwrite directory '{dst}' with non-directory")
                if os.path.exists(src) and os.path.exists(dst) and os.path.realpath(src) == os.path.realpath(dst):
                    complain("cp", f"'{src}' and '{dst}' are the same file")
                    status = 1
                    return
                if _keeps(o, "cp", src, dst):
                    return
                _copy_bytes(src, dst)
            if "v" in o:
                print(f"'{src}' -> '{dst}'")
        except OSError as e:
            status = 1
            complain("cp", e.strerror if "cannot" in (e.strerror or "") else f"cannot copy '{src}' to '{dst}': {e.strerror}")

    for src, dst in _targets("cp", operands, o):
        copy(src, dst)
    return status


def cmd_mv(argv):
    o, operands = options(argv, "finuvT", "t", COPYING)
    status = 0
    for src, dst in _targets("mv", operands, o):
        try:
            if not os.path.lexists(src):
                raise FileNotFoundError(2, "No such file or directory")
            folder = os.path.isdir(src) and not os.path.islink(src)
            if os.path.lexists(dst) and os.path.realpath(src) == os.path.realpath(dst) and os.path.basename(src) == os.path.basename(dst):
                raise OSError(22, f"'{src}' and '{dst}' are the same file")
            if folder and _within(os.path.dirname(os.path.abspath(dst)), src):
                raise OSError(22, f"cannot move '{src}' to a subdirectory of itself, '{dst}'")
            if _keeps(o, "mv", src, dst):
                continue
            if os.path.lexists(dst):
                there = os.path.isdir(dst) and not os.path.islink(dst)
                if there and not folder:
                    raise OSError(21, f"cannot overwrite directory '{dst}' with non-directory")
                if folder and not there:
                    raise OSError(20, f"cannot overwrite non-directory '{dst}' with directory '{src}'")
                if there and os.listdir(dst):
                    raise OSError(39, f"cannot move '{src}' to '{dst}': Directory not empty")
            try:
                os.rename(src, dst)
            except OSError:
                # Another filesystem — /tmp from /workspace — which this
                # runtime calls an invalid argument: copied, and then removed.
                if cmd_cp(["-a", "-T", "--", src, dst]):
                    status = 1
                    continue
                if folder:
                    lost = []
                    _remove_tree(src, lambda p, e: lost.append((p, e)), lambda p: None)
                else:
                    os.unlink(src)
            if "v" in o:
                print(f"renamed '{src}' -> '{dst}'")
        except OSError as e:
            status = 1
            complain("mv", e.strerror if "'" in (e.strerror or "") else f"cannot move '{src}' to '{dst}': {e.strerror}")
    return status


MODE = re.compile(r"^(\+?[0-7]{1,5}|[ugoa]*([-+=]([rwxXst]*|[ugo]))+(,[ugoa]*([-+=]([rwxXst]*|[ugo]))+)*)$")


def _marks(name, argv, what, check):
    """chmod, chown, chgrp: their arguments checked, their files found, and nothing changed."""
    reference = any(a.startswith("--reference=") for a in argv)
    rest = [a for a in argv if a not in ("-R", "-v", "-c", "-f", "-h", "-Rv", "-vR", "-Rf", "-fR", "--recursive", "--verbose", "--changes", "--silent", "--quiet", "--") and not a.startswith("--reference=")]
    if not reference:
        if not rest:
            raise Usage("missing operand", 1)
        mark, *rest = rest
        if not check(mark):
            raise Usage(f"invalid {what}: '{mark}'", 1)
        if not rest:
            raise Usage(f"missing operand after '{mark}'", 1)
    status = 0
    for path in rest:
        if not os.path.exists(path):
            complain(name, f"cannot access '{path}': No such file or directory")
            status = 1
    return status


def cmd_chmod(argv):
    return _marks("chmod", argv, "mode", MODE.match)


def cmd_chown(argv):
    return _marks("chown", argv, "user", lambda m: re.match(r"^[\w.-]*(:[\w.-]*)?$", m))


def cmd_chgrp(argv):
    return _marks("chgrp", argv, "group", lambda m: re.match(r"^[\w.-]+$", m))


# -------------------------------------------------------------- tar

TAR_LONG = {"create": "c", "extract": "x", "get": "x", "list": "t", "file": "f", "gzip": "z", "gunzip": "z", "bzip2": "j", "xz": "J",
            "verbose": "v", "directory": "C", "to-stdout": "O", "keep-old-files": "k", "auto-compress": "a", "append": "r",
            "exclude": "X", "strip-components": "S", "files-from": "T", "dereference": "h", "preserve-permissions": "p",
            "same-permissions": "p", "no-same-owner": "o", "no-same-permissions": "o", "overwrite": "o", "wildcards": "W", "touch": "m"}


def cmd_tar(argv):
    import fnmatch
    import tarfile

    if not argv:
        raise Usage("you must say what to do: -c makes an archive, -x unpacks one, -t lists one")
    # `tar czf a.tgz x`: the first word's letters are options, their values the words after it.
    if not argv[0].startswith("-"):
        letters, rest, argv = argv[0], list(argv[1:]), []
        for c in letters:
            argv.append("-" + c)
            if c in "fCT":
                if not rest:
                    raise Usage(f"option '{c}' needs a value")
                argv.append(rest.pop(0))
        argv += rest
    found, excludes, names, where = {}, [], [], "."
    i = 0
    while i < len(argv):
        a = argv[i]
        i += 1
        if a == "--":
            names += [(where, n) for n in argv[i:]]
            break
        if a.startswith("--"):
            word, eq, value = a[2:].partition("=")
            c = TAR_LONG.get(word)
            if word == "version":
                print("tar (the pad's, over Python's tarfile)")
                return 0
            if c is None:
                raise Usage(f"unsupported option '--{word}'")
            pairs = [(c, value if eq else None)]
        elif a.startswith("-") and a != "-":
            pairs, letters = [], a[1:]
            while letters:
                c, letters = letters[0], letters[1:]
                if c in "fCT":
                    pairs.append((c, letters or None))
                    letters = ""
                elif c in "cxtrzjJvOkapohmP":
                    pairs.append((c, None))
                else:
                    raise Usage(f"unsupported option '-{c}'")
        else:
            names.append((where, a))
            continue
        for c, value in pairs:
            if c in "fCTXS" and value is None:
                if i >= len(argv):
                    raise Usage(f"option '-{c}' needs a value")
                value = argv[i]
                i += 1
            if c == "C":
                where = os.path.join(where, value)
                if not os.path.isdir(where):
                    raise Usage(f"{value}: Cannot open: No such file or directory")
                found["C"] = where
            elif c == "X":
                excludes.append(value.rstrip("/"))
            elif c == "T":
                with (sys.stdin if value == "-" else open(value)) as lines:
                    names += [(where, n) for n in lines.read().splitlines() if n]
            else:
                found[c] = value if value is not None else True
    doing = [c for c in "cxtr" if c in found]
    if len(doing) != 1:
        raise Usage("say one of -c (make), -x (unpack), -t (list) and -r (add to)")
    doing, file = doing[0], found.get("f", "-")
    loud, status = "v" in found, 0
    # What -v names goes to stderr when the archive or a file is on stdout.
    log = sys.stderr if (doing in "cr" and file == "-") or "O" in found else sys.stdout

    def excluded(name):
        parts = name.strip("/").split("/")
        for pattern in excludes:
            pattern = pattern[2:] if pattern.startswith("./") else pattern
            for start in range(len(parts)):
                for end in range(start + 1, len(parts) + 1):
                    if fnmatch.fnmatchcase("/".join(parts[start:end]), pattern):
                        return True
        return False

    if doing in "cr":
        if not names:
            raise Usage("nothing to put in it: name some files")
        how = "gz" if "z" in found else "bz2" if "j" in found else "xz" if "J" in found else ""
        if "a" in found:
            how = {"gz": "gz", "tgz": "gz", "bz2": "bz2", "tbz": "bz2", "tbz2": "bz2", "xz": "xz", "txz": "xz"}.get(file.rpartition(".")[2], "")
        if file == "-" and os.isatty(1):
            raise Usage("Refusing to write archive contents to terminal (missing -f option?)")
        if doing == "r":
            if how or file == "-":
                raise Usage("only a plain archive in a file can be added to")
            archive = tarfile.open(file, "a")
        elif file == "-":
            archive = tarfile.open(fileobj=sys.stdout.buffer, mode=f"w|{how}", dereference="h" in found)
        else:
            archive = tarfile.open(file, f"w:{how}", dereference="h" in found)
        own = os.path.realpath(file) if file != "-" else None

        def keep(info):
            if excluded(info.name):
                return None
            # This filesystem has no permissions to record: what a file made anywhere else would have.
            script = False
            if info.isfile():
                with open(current[0], "rb") as f:
                    script = f.read(2) == b"#!"
            info.mode = 0o755 if info.isdir() or script else 0o777 if info.issym() else 0o644
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            if loud:
                print(info.name + ("/" if info.isdir() else ""), file=log)
            return info

        current = [""]

        def add(path, name):
            nonlocal status
            current[0] = path
            if own and os.path.realpath(path) == own:
                complain("tar", f"{name}: file is the archive; not dumped")
                return
            try:
                before = excluded(name)
                if before:
                    return
                archive.add(path, name, recursive=False, filter=keep)
                if os.path.isdir(path) and (not os.path.islink(path) or "h" in found):
                    for child in sorted(os.listdir(path)):
                        if child != HIDDEN:
                            add(os.path.join(path, child), f"{name}/{child}")
            except OSError as e:
                complain("tar", f"{name}: Cannot stat: {e.strerror}")
                status = 2

        with archive:
            for base, name in names:
                if name.startswith("/"):
                    complain("tar", "Removing leading `/' from member names")
                add(os.path.join(base, name), name.rstrip("/") or name)
        return status

    if file == "-" and os.isatty(0):
        raise Usage("Refusing to read archive contents from terminal (missing -f option?)")
    try:
        if file == "-":
            archive = tarfile.open(fileobj=sys.stdin.buffer, mode="r|*")
        else:
            archive = tarfile.open(file, "r:*")
    except FileNotFoundError:
        raise Usage(f"{file}: Cannot open: No such file or directory")
    except tarfile.ReadError:
        raise Usage(f"{file}: This does not look like a tar archive")
    wanted = [n.rstrip("/") for _, n in names]
    seen = set()
    strip = int(found.get("S", 0))
    into = found.get("C", ".")

    def chosen(name):
        if excluded(name):
            return False
        if not wanted:
            return True
        for w in wanted:
            if name == w or name.startswith(w + "/") or ("W" in found and fnmatch.fnmatchcase(name, w)):
                seen.add(w)
                return True
        return False

    try:
        with archive:
            for m in archive:
                if not chosen(m.name.rstrip("/")):
                    continue
                shown = m.name + ("/" if m.isdir() else "")
                if doing == "t":
                    if loud:
                        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(m.mtime))
                        kind = stat.S_IFDIR if m.isdir() else stat.S_IFLNK if m.issym() else stat.S_IFREG
                        link = f" -> {m.linkname}" if m.issym() else ""
                        print(f"{stat.filemode(kind | m.mode)} {m.uname or m.uid}/{m.gname or m.gid} {m.size:>9} {when} {shown}{link}")
                    else:
                        print(shown)
                    continue
                name = m.name.lstrip("/")
                if strip:
                    name = "/".join(name.split("/")[strip:])
                    if not name:
                        continue
                if loud:
                    print(shown, file=log)
                if "O" in found:
                    if m.isfile():
                        sys.stdout.buffer.write(archive.extractfile(m).read())
                    continue
                if "k" in found and os.path.lexists(os.path.join(into, name)) and not m.isdir():
                    complain("tar", f"{name}: Cannot open: File exists")
                    status = 2
                    continue
                m = m.replace(name=name, uid=None, gid=None, uname=None, gname=None, deep=False)
                try:
                    # Refuses a name or a link that would land outside the folder.
                    archive.extract(m, into, filter="tar")
                except (tarfile.FilterError, OSError) as e:
                    complain("tar", f"{shown}: {getattr(e, 'strerror', None) or e}")
                    status = 2
    except (tarfile.ReadError, EOFError, OSError) as e:
        raise Usage(f"{file}: {e}")
    for w in wanted:
        if w not in seen:
            complain("tar", f"{w}: Not found in archive")
            status = 2
    return status


# ------------------------------------------------------------- who and where


def cmd_whoami(argv):
    print("root")


def cmd_id(argv):
    o, _ = options(argv, "ugGnr", long={"user": "u", "group": "g", "groups": "G", "name": "n"})
    if any(c in o for c in "ugG"):
        print("root" if "n" in o else "0")
    else:
        print("uid=0(root) gid=0(root) groups=0(root)")


def cmd_hostname(argv):
    print("pad")


# ------------------------------------------------------------- running things


def _seconds(text):
    m = re.fullmatch(r"(\d+(?:\.\d*)?|\.\d+)([smhd]?)", text)
    if not m:
        raise Usage(f"invalid time interval '{text}'")
    return float(m[1]) * {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[m[2]]


def cmd_timeout(argv):
    i = 0
    while i < len(argv) and argv[i].startswith("-") and len(argv[i]) > 1:
        a = argv[i]
        i += 1
        if a in ("-s", "-k", "--signal", "--kill-after"):
            i += 1
        elif not re.match(r"^(-s.+|-k.+|--signal=.*|--kill-after=.*|--preserve-status|--foreground|-v|--verbose)$", a):
            raise Usage(f"unsupported option '{a}'")
    if len(argv) < i + 2:
        raise Usage("usage: timeout SECONDS COMMAND [ARGUMENTS...]")
    limit, line = _seconds(argv[i]), argv[i + 1:]
    try:
        child = subprocess.Popen(line)
    except OSError as e:
        raise Usage(f"failed to run command '{line[0]}': {e.strerror}", 127)
    until = time.monotonic() + limit if limit else float("inf")
    while child.poll() is None:
        if time.monotonic() >= until:
            # SIGKILL, whatever was asked: a sleeping program here does not
            # hear the others until it wakes (22 December).
            child.kill()
            gone = time.monotonic() + 1
            while child.poll() is None and time.monotonic() < gone:
                time.sleep(0.02)
            # Said, because the status that says it anywhere else, 124,
            # cannot be told here: the runtime makes any past 78 a 79.
            complain("timeout", f"stopped {line[0]} after {argv[i]}")
            sys.stderr.flush()
            os._exit(124)
        time.sleep(0.02)
    return child.returncode


def cmd_watch(argv):
    every, i, quiet, once = 2.0, 0, False, False
    while i < len(argv) and argv[i].startswith("-"):
        a = argv[i]
        i += 1
        if a in ("-n", "--interval"):
            every = _seconds(argv[i]) if i < len(argv) else every
            i += 1
        elif re.match(r"^-n\S+$", a):
            every = _seconds(a[2:])
        elif a in ("-t", "--no-title"):
            quiet = True
        elif a in ("-g", "--chgexit"):
            once = True
        elif a not in ("-d", "-c", "-x", "--differences", "--color"):
            raise Usage(f"unsupported option '{a}'")
    line = " ".join(argv[i:])
    if not line:
        raise Usage("usage: watch [-n SECONDS] COMMAND")
    before = None
    try:
        while True:
            said = subprocess.run(line, shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT).stdout
            sys.stdout.write("\x1b[H\x1b[2J" + ("" if quiet else f"Every {every:g}s: {line}    {time.strftime('%H:%M:%S')}\n\n"))
            sys.stdout.flush()
            sys.stdout.buffer.write(said)
            sys.stdout.flush()
            if once and before not in (None, said):
                return 0
            before = said
            time.sleep(every)
    except KeyboardInterrupt:
        return 0


# --------------------------------------------------------------- reading


def _inputs(name, paths):
    """Each file's bytes, `-` and none at all being stdin; a missing one is said, and None."""
    for path in paths or ["-"]:
        try:
            if path == "-":
                yield path, sys.stdin.buffer.read()
            else:
                with open(path, "rb") as f:
                    yield path, f.read()
        except OSError as e:
            complain(name, f"{path}: {e.strerror}")
            yield path, None


def cmd_less(argv):
    """All of it, at once: the terminal scrolls back, and holds more than a page."""
    paths = [a for a in argv if a == "-" or not a.startswith(("-", "+"))]
    if not paths and os.isatty(0):
        raise Usage("missing file name")
    status = 0
    for path, data in _inputs("less", paths):
        if data is None:
            status = 1
            continue
        sys.stdout.buffer.write(data)
        if data and not data.endswith(b"\n") and os.isatty(1):
            sys.stdout.buffer.write(b"\n")
    return status


MAGIC = [
    (b"\x89PNG\r\n\x1a\n", "PNG image data", "image/png"), (b"\xff\xd8\xff", "JPEG image data", "image/jpeg"),
    (b"GIF8", "GIF image data", "image/gif"), (b"%PDF-", "PDF document", "application/pdf"),
    (b"PK\x03\x04", "Zip archive data", "application/zip"), (b"PK\x05\x06", "Zip archive data (empty)", "application/zip"),
    (b"\x1f\x8b", "gzip compressed data", "application/gzip"), (b"BZh", "bzip2 compressed data", "application/x-bzip2"),
    (b"\xfd7zXZ\0", "XZ compressed data", "application/x-xz"), (b"\x28\xb5\x2f\xfd", "Zstandard compressed data", "application/zstd"),
    (b"\0asm", "WebAssembly (wasm) binary module", "application/wasm"), (b"\x7fELF", "ELF executable", "application/x-executable"),
    (b"SQLite format 3\0", "SQLite 3.x database", "application/vnd.sqlite3"), (b"\xca\xfe\xba\xbe", "compiled Java class data", "application/java-vm"),
    (b"PAR1", "Apache Parquet", "application/vnd.apache.parquet"), (b"OggS", "Ogg data", "application/ogg"), (b"ID3", "MP3 audio", "audio/mpeg"),
]


def _kind(path):
    if os.path.islink(path):
        return f"symbolic link to {os.readlink(path)}", "inode/symlink"
    if os.path.isdir(path):
        return "directory", "inode/directory"
    with open(path, "rb") as f:
        head = f.read(65536)
    if not head:
        return "empty", "inode/x-empty"
    for start, said, mime in MAGIC:
        if head.startswith(start):
            return said, mime
    if head[:4] == b"RIFF" and head[8:12] in (b"WEBP", b"WAVE"):
        return ("WebP image", "image/webp") if head[8:12] == b"WEBP" else ("WAVE audio", "audio/x-wav")
    if head[257:262] == b"ustar":
        return "POSIX tar archive", "application/x-tar"
    if b"\0" in head:
        return "data", "application/octet-stream"
    ends = ", with CRLF line terminators" if b"\r\n" in head else "" if b"\n" in head else ", with no line terminators"
    try:
        # A character cut at the end of what was read is not a fault in it.
        head.decode("utf-8") if len(head) < 65536 else head[:-4].decode("utf-8", "strict")
        text = "ASCII text" if head.isascii() else "Unicode text, UTF-8 text"
    except UnicodeDecodeError:
        text = "ISO-8859 text"
    if head.startswith(b"#!"):
        with_ = head[2:].split(b"\n", 1)[0].strip().decode("latin-1")
        language = {"python": "Python", "bash": "Bourne-Again shell", "sh": "POSIX shell", "node": "Node.js"}
        base = re.sub(r"[\d.]+$", "", os.path.basename(with_.split()[-1] if "env" in with_ else (with_.split() or [""])[0]))
        return f"{language.get(base, with_)} script, {text} executable{ends}", f"text/x-{base or 'script'}"
    if head.lstrip()[:1] in (b"{", b"["):
        import json

        try:
            with open(path, "rb") as f:
                json.loads(f.read())
            return "JSON text data", "application/json"
        except ValueError:
            pass
    if re.match(rb"\s*(<!doctype html|<html)", head, re.I):
        return f"HTML document, {text}{ends}", "text/html"
    return text + ends, "text/plain"


def cmd_file(argv):
    o, paths = options(argv, "biLhz", long={"brief": "b", "mime": "i", "mime-type": "i"})
    if not paths:
        raise Usage("usage: file [-b] [-i] FILE...", 1)
    width = max(len(p) for p in paths) + 1
    for path in paths:
        try:
            said, mime = _kind(path)
        except OSError as e:
            said = mime = f"cannot open `{path}' ({e.strerror})"
        said = mime if "i" in o else said
        print(said if "b" in o else f"{(path + ':').ljust(width)} {said}")


def cmd_strings(argv):
    argv = [f"-n{a[1:]}" if re.fullmatch(r"-\d+", a) else a for a in argv]
    o, paths = options(argv, "a", "nt", {"bytes": "n", "all": "a", "radix": "t"})
    least, status = int(o.get("n", 4)), 0
    for _, data in _inputs("strings", paths):
        if data is None:
            status = 1
            continue
        for m in re.finditer(rb"[\t\x20-\x7e]{%d,}" % least, data):
            at = {"d": f"{m.start():7d} ", "x": f"{m.start():7x} ", "o": f"{m.start():7o} "}.get(o.get("t"), "")
            print(at + m[0].decode())
    return status


def cmd_column(argv):
    o, paths = options(argv, "tex", "socN", {"table": "t", "separator": "s", "output-separator": "o", "table-columns": "N", "output-width": "c"})
    lines = [l for _, d in _inputs("column", paths) if d is not None for l in d.decode("utf-8", "replace").splitlines() if l.strip()]
    if "t" in o:
        rows = [(re.split("[" + re.escape(o["s"]) + "]", l) if "s" in o else l.split()) for l in lines]
        if "N" in o:
            rows.insert(0, o["N"].split(","))
        widths = [max(len(r[i]) for r in rows if i < len(r)) for i in range(max(map(len, rows), default=0))]
        for r in rows:
            print(o.get("o", "  ").join(c if i == len(r) - 1 else c.ljust(widths[i]) for i, c in enumerate(r)))
        return 0
    if not lines:
        return 0
    try:
        wide = int(o["c"]) if "c" in o else os.get_terminal_size().columns
    except OSError:
        wide = 80
    cell = (max(map(len, lines)) // 8 + 1) * 8
    across = max(1, wide // cell)
    down = -(-len(lines) // across)
    for r in range(down):
        row = lines[r * across:(r + 1) * across] if "x" in o else lines[r::down]
        print("".join(c.ljust(cell) for c in row).rstrip())


def cmd_envsubst(argv):
    text = sys.stdin.read()
    only = set(re.findall(r"\$\{?(\w+)", argv[0])) if argv else None
    sys.stdout.write(re.sub(r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))",
                            lambda m: m[0] if only is not None and (m[1] or m[2]) not in only else os.environ.get(m[1] or m[2], ""), text))


def cmd_shasum(argv):
    import hashlib

    argv = [f"-a{a[1:]}" if re.fullmatch(r"-(1|224|256|384|512)", a) else a for a in argv]
    o, paths = options(argv, "bt", "a", {"algorithm": "a"})
    kind = {"1": "sha1", "224": "sha224", "256": "sha256", "384": "sha384", "512": "sha512"}.get(o.get("a", "1"))
    if not kind:
        raise Usage(f"unrecognized algorithm '{o['a']}'")
    status = 0
    for path, data in _inputs("shasum", paths):
        if data is None:
            status = 1
        else:
            print(f"{hashlib.new(kind, data).hexdigest()}  {path}")
    return status


def cmd_uuidgen(argv):
    import uuid

    print(uuid.uuid4())


def _lines_end(name, argv, change):
    status = 0
    paths = [a for a in argv if a == "-" or not a.startswith("-")]
    for path, data in _inputs(name, paths):
        if data is None:
            status = 1
        elif path == "-":
            sys.stdout.buffer.write(change(data))
        else:
            with open(path, "wb") as f:
                f.write(change(data))
            complain(name, f"converting file {path}...")
    return status


def cmd_iconv(argv):
    o, paths = options(argv, "c", "fto", {"from-code": "f", "to-code": "t", "output": "o"})
    drop = "ignore" if "c" in o or "//" in o.get("t", "") else "strict"
    out, status = [], 0
    try:
        for _, data in _inputs("iconv", paths):
            if data is None:
                status = 1
            else:
                out.append(data.decode(o.get("f", "utf-8"), drop).encode(o.get("t", "utf-8").split("//")[0], drop))
    except (UnicodeError, LookupError) as e:
        raise Usage(str(e), 1)
    if "o" in o:
        with open(o["o"], "wb") as f:
            f.write(b"".join(out))
    else:
        sys.stdout.buffer.write(b"".join(out))
    return status


# -------------------------------------------------------------- the terminal


def cmd_tput(argv):
    if argv[:1] == ["-T"]:
        argv = argv[2:]
    if not argv:
        raise Usage("usage: tput CAPABILITY")
    what, args = argv[0], argv[1:]
    n = [int(a) for a in args if a.isdigit()] + [0, 0]
    try:
        size = os.get_terminal_size()
    except OSError:
        size = os.terminal_size((80, 24))
    if what in ("cols", "lines", "colors"):
        print({"cols": size.columns, "lines": size.lines, "colors": 256}[what])
        return 0

    def color(base, c):
        return f"\x1b[{base + c}m" if c < 8 else f"\x1b[{base + 52 + c}m" if c < 16 else f"\x1b[{base + 8};5;{c}m"

    codes = {"clear": "\x1b[H\x1b[2J", "reset": "\x1bc", "init": "", "sgr0": "\x1b[0m", "bold": "\x1b[1m", "dim": "\x1b[2m", "smul": "\x1b[4m",
             "rmul": "\x1b[24m", "rev": "\x1b[7m", "smso": "\x1b[7m", "rmso": "\x1b[27m", "blink": "\x1b[5m", "sitm": "\x1b[3m", "ritm": "\x1b[23m",
             "setaf": color(30, n[0]), "setab": color(40, n[0]), "cup": f"\x1b[{n[0] + 1};{n[1] + 1}H", "home": "\x1b[H", "el": "\x1b[K",
             "ed": "\x1b[J", "el1": "\x1b[1K", "civis": "\x1b[?25l", "cnorm": "\x1b[?25h", "smcup": "\x1b[?1049h", "rmcup": "\x1b[?1049l",
             "cuu1": "\x1b[A", "cuu": f"\x1b[{n[0]}A", "cud1": "\n", "sc": "\x1b7", "rc": "\x1b8", "bel": "\x07", "op": "\x1b[39;49m"}
    if what not in codes:
        raise Usage(f"unknown terminfo capability '{what}'", 4)
    sys.stdout.write(codes[what])


def cmd_stty(argv):
    import termios

    if not os.isatty(0):
        raise Usage("'standard input': Inappropriate ioctl for device", 1)
    size = os.get_terminal_size()
    if argv == ["size"]:
        print(size.lines, size.columns)
        return 0
    if not argv or argv in (["-a"], ["--all"]):
        flags = termios.tcgetattr(0)[3]
        said = [("" if flags & getattr(termios, n.upper()) else "-") + n for n in ("isig", "icanon", "echo")]
        print(f"speed 38400 baud; rows {size.lines}; columns {size.columns};\n{' '.join(said)}")
        return 0
    if argv == ["-g"]:
        print("sane")
        return 0
    mode = termios.tcgetattr(0)
    line = termios.ECHO | termios.ICANON | termios.ISIG
    for a in argv:
        if a in ("sane", "cooked", "-raw", "-cbreak"):
            mode[3] |= line
        elif a in ("raw", "-cooked"):
            mode[3] &= ~line
        elif a == "cbreak":
            mode[3] &= ~(termios.ECHO | termios.ICANON)
        elif a.lstrip("-") in ("echo", "icanon", "isig"):
            bit = getattr(termios, a.lstrip("-").upper())
            mode[3] = mode[3] & ~bit if a.startswith("-") else mode[3] | bit
        elif not re.fullmatch(r"-?\w+", a):
            raise Usage(f"invalid argument '{a}'", 1)
    termios.tcsetattr(0, termios.TCSANOW, mode)


# ------------------------------------------------------------- calculating


def cmd_bc(argv):
    """bc's expressions: its numbers and their scale, variables, sqrt, comparisons, ibase
    and obase, and -l's functions. Not its programs: `if`, `while` and `define` are refused."""
    import decimal
    from decimal import Decimal

    decimal.getcontext().prec = 400
    math = "-l" in argv
    paths = [a for a in argv if not a.startswith("-")]
    text = "\n".join((d or b"").decode() for _, d in _inputs("bc", [*paths, "-"] if paths and not os.isatty(0) else paths))
    text = re.sub(r"/\*.*?\*/|#[^\n]*|\\\n", " ", text, flags=re.S)
    names = {"scale": Decimal(20 if math else 0), "ibase": Decimal(10), "obase": Decimal(10), "last": Decimal(0)}
    tokens = re.findall(r'"[^"]*"|[0-9A-F]*\.[0-9A-F]+|[0-9A-F]+\.?|[a-z_][a-z0-9_]*|[-+*/%^]=|[<>=!]=|&&|\|\||\+\+|--|\S|\n', text)
    at = 0

    def peek():
        return tokens[at] if at < len(tokens) else None

    def take(want=None):
        nonlocal at
        t = peek()
        if want is not None and t != want:
            raise Usage("syntax error", 1)
        at += 1
        return t

    def places(x):
        return max(0, -x.as_tuple().exponent)

    def cut(x, n):
        return x.quantize(Decimal(1).scaleb(-n), rounding=decimal.ROUND_DOWN)

    def scale():
        return int(names["scale"])

    def divide(a, b):
        if b == 0:
            raise ZeroDivisionError
        return cut(a / b, scale())

    def power(a, b):
        n = int(b)
        if n < 0:
            return divide(Decimal(1), power(a, Decimal(-n)))
        return cut(a ** n if n else Decimal(1), min(places(a) * n, max(scale(), places(a))))

    def apply(op, a, b):
        if op == "+":
            return a + b
        if op == "-":
            return a - b
        if op == "*":
            return cut(a * b, min(places(a) + places(b), max(scale(), places(a), places(b))))
        if op == "/":
            return divide(a, b)
        if op == "%":
            return cut(a - divide(a, b) * b, max(scale() + places(b), places(a)))
        return power(a, b)

    def number(t):
        base = int(names["ibase"])
        if base == 10:
            return Decimal(t.translate(str.maketrans("ABCDEF", "999999"))) if len(t) > 1 else Decimal(int(t, 16))
        whole, _, part = t.partition(".")
        value = Decimal(int(whole or "0", base))
        return value + (cut(Decimal(int(part, base)) / Decimal(base) ** len(part), len(part)) if part else 0)

    def primary():
        t = take()
        if t is None:
            raise Usage("syntax error", 1)
        if t == "(":
            v = compare()
            take(")")
            return v
        if t == "-":
            return -powers()
        if re.match(r"[0-9A-F.]", t) and t != ".":
            return number(t)
        if t == ".":
            return names["last"]
        if t in ("++", "--"):
            name = take()
            names[name] = names.get(name, Decimal(0)) + (1 if t == "++" else -1)
            return names[name]
        if re.match(r"[a-z]", t):
            if peek() == "(":
                take()
                v = compare()
                take(")")
                if t == "sqrt":
                    return cut(v.sqrt(), max(scale(), places(v)))
                if t == "length":
                    return Decimal(len(v.as_tuple().digits))
                if t == "scale":
                    return Decimal(places(v))
                if math and t in "scale" and len(t) == 1:
                    import math as m

                    if t in "el":
                        return cut(v.exp() if t == "e" else v.ln(), scale())
                    return cut(Decimal({"s": m.sin, "c": m.cos, "a": m.atan}[t](v)), min(scale(), 15))
                raise Usage(f"function {t} not defined", 1)
            if t in ("if", "while", "for", "define", "auto", "return", "print", "read", "halt"):
                raise Usage(f"'{t}' is not in this bc, which does expressions; python does the rest", 1)
            if peek() in ("++", "--"):
                old = names.get(t, Decimal(0))
                names[t] = old + (1 if take() == "++" else -1)
                return old
            return names.get(t, Decimal(0))
        raise Usage("syntax error", 1)

    def powers():
        a = primary()
        if peek() == "^":
            take()
            b = powers()
            return power(a, b)
        return a

    def terms():
        a = powers()
        while peek() in ("*", "/", "%"):
            a = apply(take(), a, powers())
        return a

    def sums():
        a = terms()
        while peek() in ("+", "-"):
            a = apply(take(), a, terms())
        return a

    def compare():
        if at + 1 < len(tokens) and re.fullmatch(r"[a-z_]\w*", tokens[at]) and tokens[at + 1] in ("=", "+=", "-=", "*=", "/=", "%=", "^="):
            name, op = take(), take()
            v = compare()
            names[name] = v if op == "=" else apply(op[0], names.get(name, Decimal(0)), v)
            return names[name]
        a = sums()
        while peek() in ("<", ">", "<=", ">=", "==", "!="):
            op, b = take(), sums()
            a = Decimal(int({"<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b, "==": a == b, "!=": a != b}[op]))
        return a

    def written(x):
        base = int(names["obase"])
        if base != 10:
            n, digits = abs(int(x)), ""
            while n:
                n, d = divmod(n, base)
                digits = ("0123456789ABCDEF"[d] if base <= 16 else f" {d:0{len(str(base - 1))}d}") + digits
            return ("-" if x < 0 else "") + (digits or "0")
        s = format(abs(x), "f")
        if x == 0:
            return "0"
        return ("-" if x < 0 else "") + (s[1:] if s.startswith("0.") else s)

    status = 0
    while at < len(tokens):
        t = peek()
        if t in (";", "\n"):
            take()
            continue
        if t in ("quit", "halt"):
            break
        try:
            if t.startswith('"'):
                sys.stdout.write(take()[1:-1])
                continue
            quiet = at + 1 < len(tokens) and re.fullmatch(r"[a-z_]\w*", t) and tokens[at + 1].endswith("=") and tokens[at + 1] not in ("==", "<=", ">=", "!=")
            v = compare()
            if peek() not in (None, ";", "\n"):
                raise Usage("syntax error", 1)
            if not quiet:
                names["last"] = v
                print(written(v))
        except (Usage, ZeroDivisionError, decimal.DecimalException) as e:
            complain("bc", "divide by zero" if isinstance(e, ZeroDivisionError) else str(e) or "cannot be computed")
            status = 1
            while peek() not in (None, "\n"):
                take()
    return status


def cmd_sqlite3(argv):
    """`sqlite3 FILE ["SQL"...]`, and SQL on stdin, by the engine Python carries."""
    import sqlite3

    header, sep, i = False, "|", 0
    while i < len(argv) and argv[i].startswith("-"):
        a = argv[i].lstrip("-")
        i += 1
        if a in ("header", "headers"):
            header = True
        elif a == "csv":
            sep = ","
        elif a == "separator" and i < len(argv):
            sep = argv[i]
            i += 1
        elif a == "version":
            print(sqlite3.sqlite_version)
            return 0
        elif a not in ("batch", "noheader", "bail"):
            raise Usage(f"unsupported option '-{a}'", 1)
    path, sql = argv[i] if i < len(argv) else ":memory:", argv[i + 1:]
    db = sqlite3.connect(path, isolation_level=None)

    def show(statement):
        dot = statement.strip()
        if dot.startswith("."):
            word, *names = dot.split()
            if word == ".tables":
                statement = "select name from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by 1"
            elif word == ".schema":
                statement = "select sql || ';' from sqlite_master where sql is not null" + (f" and tbl_name = '{names[0]}'" if names else "")
            elif word in (".quit", ".exit"):
                raise SystemExit(0)
            else:
                complain("sqlite3", f"{word} is not here; .tables, .schema and .quit are")
                return 1
        try:
            rows = db.execute(statement)
            if header and rows.description:
                print(sep.join(c[0] for c in rows.description))
            for row in rows:
                print(sep.join("" if v is None else str(v) for v in row))
            return 0
        except sqlite3.Error as e:
            complain("Error", str(e))
            return 1

    def each(text):
        part, status = "", 0
        for line in text.splitlines(keepends=True):
            if not part.strip() and line.lstrip().startswith("."):
                status |= show(line)
                continue
            for piece in re.split(r"(?<=;)", line):
                part += piece
                if part.strip() and sqlite3.complete_statement(part):
                    status |= show(part)
                    part = ""
        return status | (show(part) if part.strip() else 0)

    if sql:
        return max(each(s) for s in sql)
    if not os.isatty(0):
        return each(sys.stdin.read())
    print(f"SQLite {sqlite3.sqlite_version} — end each statement with ; and leave with .quit")
    part = ""
    while True:
        try:
            line = input("   ...> " if part.strip() else "sqlite> ")
        except EOFError:
            print()
            return 0
        part += line + "\n"
        if part.lstrip().startswith(".") or sqlite3.complete_statement(part):
            each(part)
            part = ""


COMMANDS = {
    "rm": cmd_rm, "cp": cmd_cp, "mv": cmd_mv, "tar": cmd_tar,
    "chmod": cmd_chmod, "chown": cmd_chown, "chgrp": cmd_chgrp,
    "whoami": cmd_whoami, "logname": cmd_whoami, "groups": cmd_whoami, "id": cmd_id, "hostname": cmd_hostname,
    "timeout": cmd_timeout, "watch": cmd_watch,
    "less": cmd_less, "more": cmd_less, "file": cmd_file, "strings": cmd_strings, "column": cmd_column, "envsubst": cmd_envsubst,
    "shasum": cmd_shasum, "uuidgen": cmd_uuidgen, "iconv": cmd_iconv,
    "dos2unix": lambda a: _lines_end("dos2unix", a, lambda d: d.replace(b"\r\n", b"\n")),
    "unix2dos": lambda a: _lines_end("unix2dos", a, lambda d: re.sub(rb"\r?\n", b"\r\n", d)),
    "tput": cmd_tput, "stty": cmd_stty, "bc": cmd_bc, "sqlite3": cmd_sqlite3,
}


def main(name, argv):
    try:
        code = COMMANDS[name](argv) or 0
        sys.stdout.flush()
    except Usage as e:
        complain(name, str(e))
        code = e.code
    except BrokenPipeError:
        # `| head`: box.py's main says why.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        code = 0
    raise SystemExit(code)
