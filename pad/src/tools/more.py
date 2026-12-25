"""Commands the sandbox lacks, or has in a build that does not work here.

Beside box.py, and run the same way (run.py). Two kinds:

Broken as shipped, measured on 22 December in the runtime's coreutils 0.0.7 and
tar 1.35:

- `rm -r` lost its place in a folder it was deleting from: 400 files left 15
  behind and "Directory not empty"
- `cp -r` printed "operation not supported" for each folder, and `cp -a` and
  `cp -p` copied nothing
- `mv` out of /workspace to /tmp was "Invalid argument": another filesystem
- `dd` could not make its output file, nor write to a pipe (25 December)
- `tar czf` could not start gzip, "Cannot fork", and a plain archive it did
  make recorded every file with no permissions at all

And not there at all: chmod, timeout, whoami, file, bc and the rest.

A file here has no permissions or owner — the filesystem keeps none — so chmod, chown and chgrp check what they are given and change nothing.
"""

import codecs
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
    maps a long name to its letter, or to a word for one that has none. Options
    and operands may be mixed, as GNU allows; anything not named is refused by
    name. The dict is in the order each was last given, for those of which the
    last counts.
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
            found.pop(letter, None)
            if letter in tuple(valued):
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
            found.pop(c, None)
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


def _what(path):
    """What `rm` calls a file in its question about it."""
    if os.path.islink(path):
        return "symbolic link"
    if os.path.isdir(path):
        return "directory"
    return "regular empty file" if os.path.isfile(path) and not os.path.getsize(path) else "regular file"


def _remove_tree(path, failed, said=lambda *_: None, ask=None):
    """Everything under `path`, then it: each folder listed whole before anything in it goes.

    Whether all of it went. `ask` is asked about each thing, and a folder that
    keeps something stays without another word, as GNU's does."""
    names, kept = os.listdir(path), False
    if ask and names and not ask(f"descend into directory '{path}'"):
        return False
    for name in names:
        child = os.path.join(path, name)
        try:
            if os.path.isdir(child) and not os.path.islink(child):
                kept |= not _remove_tree(child, failed, said, ask)
            elif ask and not ask(f"remove {_what(child)} '{child}'"):
                kept = True
            else:
                os.unlink(child)
                said(child)
        except OSError as e:
            failed(child, e)
            kept = True
    if kept or (ask and not ask(f"remove directory '{path}'")):
        return False
    os.rmdir(path)
    said(path, "directory ")
    return True


def cmd_rm(argv):
    """usage: rm [-rfivdI] FILE...

    -r  folders too, with all that is in them    -f  no questions, and nothing said of what is not there
    -i  ask about each    -I  ask once, for more than three or a folder    -v  say each    -d  an empty folder"""
    o, paths = options(argv, "rRfidvIx", long={"recursive": "r", "force": "f", "verbose": "v", "dir": "d", "interactive": "i", "one-file-system": "x",
                                               "preserve-root": "x", "no-preserve-root": "x"})
    recursive = "r" in o or "R" in o
    # The last of the three is what counts; --interactive says which by its value.
    asked = next((c for c in reversed(o) if c in "fiI"), "")
    if asked == "i" and o["i"] is not True:
        asked = {"never": "f", "no": "f", "none": "f", "once": "I", "always": "i", "yes": "i"}.get(o["i"])
        if asked is None:
            raise Usage(f"invalid argument '{o['i']}' for '--interactive'", 1)
    force = "f" in o
    if not paths:
        if force:
            return 0
        raise Usage("missing operand", 1)
    status = 0

    def failed(path, e):
        nonlocal status
        if force and isinstance(e, (FileNotFoundError, NotADirectoryError)):
            return
        status = 1
        complain("rm", f"cannot remove '{path}': {e.strerror}")

    said = (lambda p, kind="": print(f"removed {kind}'{p}'")) if "v" in o else (lambda *_: None)
    ask = (lambda question: yes(f"rm: {question}? ")) if asked == "i" else None
    if asked == "I" and (recursive or len(paths) > 3):
        if not yes(f"rm: remove {len(paths)} argument{'' if len(paths) == 1 else 's'}{' recursively' if recursive else ''}? "):
            return 0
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
            if folder and recursive:
                _remove_tree(path, failed, said, ask)
                continue
            if ask and not ask(f"remove {_what(path)} '{path}'"):
                continue
            os.rmdir(path) if folder else os.unlink(path)
            said(path, "directory " if folder else "")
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
            if "parents" in o:
                raise Usage("with --parents, the destination must be a directory", 1)
            if last.endswith("/") and not os.path.isdir(last) and not os.path.isdir(sources[0]):
                raise Usage(f"cannot create regular file '{last}': Not a directory", 1)
            return [(sources[0], last)]
        into = last
    if "parents" in o:
        return [(s, os.path.join(into, s.strip("/"))) for s in sources]
    pairs = []
    for s in sources:
        last = os.path.basename(s.rstrip("/"))
        # `src/.` is what is in src, and so is `..`: it goes into the folder
        # itself, and not into one of src's name in it.
        pairs.append((s, into if last in (".", "..") else os.path.join(into, last)))
    return pairs


# The page's notes to the sandbox, and its `~`, where `aws configure` keeps a
# key: a copy or an archive of the folder leaves it out, as find does.
HIDDEN = ".ajar"

COPYING = {"recursive": "r", "archive": "a", "force": "f", "interactive": "i", "no-clobber": "n", "update": "u", "verbose": "v",
           "target-directory": "t", "no-target-directory": "T", "dereference": "L", "no-dereference": "P", "preserve": "p", "no-preserve": "x",
           "one-file-system": "x", "link": "l", "symbolic-link": "s", "backup": "b", "suffix": "S", "remove-destination": "remove", "parents": "parents"}


def _keeps(o, name, src, dst):
    """Whether what is at `dst` stays: -n, -u, or an answer to -i.

    -f is not asked: it is for a file that cannot be opened. Only mv has it
    undo the others, and then the last of -f, -i and -n is what counts."""
    if not os.path.lexists(dst):
        return False
    how = next((c for c in reversed(o) if c in ("fin" if name == "mv" else "in")), "")
    older = o.get("u")
    if older not in (None, True, "older", "all", "none"):
        raise Usage(f"unsupported value '{older}' for '--update'", 1)
    if older == "none" or how == "n":
        return True
    if older in (True, "older") and os.stat(dst).st_mtime >= os.stat(src).st_mtime:
        return True
    return how == "i" and not yes(f"{name}: overwrite '{dst}'? ")


def _back_up(o, dst):
    """-b and --backup: what is at `dst` put aside, under the name GNU gives it."""
    if ("b" not in o and "S" not in o) or not os.path.lexists(dst) or o.get("b") in ("none", "off"):
        return
    how = o.get("b", True)
    if how not in (True, "simple", "never", "numbered", "t", "existing", "nil"):
        raise Usage(f"invalid argument '{how}' for 'backup type'", 1)
    folder, name = os.path.split(dst)
    numbers = [int(m[1]) for n in os.listdir(folder or ".") if (m := re.fullmatch(re.escape(name) + r"\.~(\d+)~", n))]
    if how in ("numbered", "t") or (how in (True, "existing", "nil") and numbers):
        os.rename(dst, f"{dst}.~{max(numbers, default=0) + 1}~")
    else:
        os.rename(dst, dst + o.get("S", "~"))


def _same_place(path):
    return os.path.join(os.path.realpath(os.path.dirname(path) or "."), os.path.basename(path))


def cmd_cp(argv, hidden=True):
    """usage: cp [-rapfinuvlsbLPT] [-t FOLDER] SOURCE... DESTINATION

    -r  folders too    -a  as they are, links as links    -n  leave what is there    -u  only over what is older
    -i  ask first    -l, -s  a link, or a symbolic one, in place of a copy    -b  keep what is there as NAME~
    -v  say each    --parents  with the folders of its name    --remove-destination  a new file, not written over"""
    o, operands = options(argv, "rRafinuvpdLPHxTlsb", "tS", COPYING)
    recursive = any(c in o for c in "rRa")
    links = "L" not in o and ("P" in o or "d" in o or "a" in o or (recursive and "l" not in o))
    status, made = 0, set()

    def wrong(message):
        nonlocal status
        status = 1
        complain("cp", message)

    def copy(src, dst, above=()):
        try:
            link = links and os.path.islink(src)
            if os.path.isdir(src) and not link:
                if not recursive:
                    return wrong(f"-r not specified; omitting directory '{src}'")
                if not above and _within(os.path.dirname(os.path.abspath(dst)), src):
                    return wrong(f"cannot copy a directory, '{src}', into itself, '{dst}'")
                here = os.path.realpath(src)
                if here in above:
                    # Only by following links, -L: without end otherwise.
                    return wrong(f"cannot copy cyclic symbolic link '{src}'")
                if os.path.lexists(dst) and not os.path.isdir(dst):
                    raise NotADirectoryError(20, f"cannot overwrite non-directory '{dst}' with directory '{src}'")
                names, new = os.listdir(src), not os.path.isdir(dst)
                os.makedirs(dst, exist_ok=True)
                if "v" in o and new:
                    print(f"'{src}' -> '{dst}'")
                for name in names:
                    if name != HIDDEN or not hidden:
                        copy(os.path.join(src, name), os.path.join(dst, name), (*above, here))
                return
            if not os.path.lexists(src) or not (link or os.path.exists(src)):
                raise FileNotFoundError(2, f"cannot stat '{src}': No such file or directory")
            if os.path.isdir(dst) and not (link and os.path.islink(dst)):
                raise IsADirectoryError(21, f"cannot overwrite directory '{dst}' with non-directory")
            if os.path.exists(src) and os.path.exists(dst) and os.path.realpath(src) == os.path.realpath(dst) and not (link and os.path.islink(dst)):
                return wrong(f"'{src}' and '{dst}' are the same file")
            if _keeps(o, "cp", src, dst):
                return
            if not above:
                if _same_place(dst) in made:
                    return wrong(f"will not overwrite just-created '{dst}' with '{src}'")
                made.add(_same_place(dst))
            _back_up(o, dst)
            if "remove" in o and os.path.lexists(dst):
                os.unlink(dst)
            if "s" in o:
                if not src.startswith("/") and os.path.dirname(dst) not in ("", "."):
                    return wrong(f"'{dst}': can make relative symbolic links only in current directory")
                if os.path.lexists(dst) and "f" in o:
                    os.unlink(dst)
                os.symlink(src, dst)
            elif "l" in o:
                if os.path.lexists(dst) and "f" in o:
                    os.unlink(dst)
                os.link(src if link else os.path.realpath(src), dst, follow_symlinks=False)
            elif link:
                if os.path.lexists(dst):
                    os.unlink(dst)
                os.symlink(os.readlink(src), dst)
            elif os.path.islink(dst) and not os.path.exists(dst):
                return wrong(f"not writing through dangling symlink '{dst}'")
            else:
                _copy_bytes(src, dst)
            if "v" in o:
                print(f"'{src}' -> '{dst}'")
        except OSError as e:
            wrong(e.strerror if "cannot" in (e.strerror or "") else f"cannot copy '{src}' to '{dst}': {e.strerror}")

    for src, dst in _targets("cp", operands, o):
        if "parents" in o and os.path.lexists(src):
            os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
        copy(src, dst)
    return status


def cmd_mv(argv):
    """usage: mv [-finuvbT] [-t FOLDER] SOURCE... DESTINATION

    -n  leave what is there    -u  only over what is older    -i  ask first    -b  keep what is there as NAME~    -v  say each"""
    o, operands = options(argv, "finuvTb", "tS", {k: v for k, v in COPYING.items() if v in tuple("finuvTbtS")})
    status, made = 0, set()
    for src, dst in _targets("mv", operands, o):
        try:
            if not os.path.lexists(src):
                raise FileNotFoundError(2, f"cannot stat '{src}': No such file or directory")
            folder = os.path.isdir(src) and not os.path.islink(src)
            if os.path.lexists(dst) and _same_place(src.rstrip("/")) == _same_place(dst.rstrip("/")):
                raise OSError(22, f"'{src}' and '{dst}' are the same file")
            if folder and _within(os.path.dirname(os.path.abspath(dst)), src):
                raise OSError(22, f"cannot move '{src}' to a subdirectory of itself, '{dst}'")
            if _keeps(o, "mv", src, dst):
                continue
            if _same_place(dst) in made:
                raise OSError(17, f"will not overwrite just-created '{dst}' with '{src}'")
            _back_up(o, dst)
            if os.path.lexists(dst):
                there = os.path.isdir(dst) and not os.path.islink(dst)
                if there and not folder:
                    raise OSError(21, f"cannot overwrite directory '{dst}' with non-directory")
                if folder and not there:
                    raise OSError(20, f"cannot overwrite non-directory '{dst}' with directory '{src}'")
                if there and os.listdir(dst):
                    raise OSError(39, f"cannot move '{src}' to '{dst}': Directory not empty")
            made.add(_same_place(dst))
            try:
                os.rename(src, dst)
            except OSError:
                # Another filesystem — /tmp from /workspace — which this
                # runtime calls an invalid argument: copied, and then removed.
                if os.path.islink(dst):
                    os.unlink(dst)    # replaced, and what it points to left alone
                if cmd_cp(["-a", "-T", "--", src, dst], hidden=False):
                    status = 1
                    continue
                if folder:
                    lost = []
                    _remove_tree(src, lambda p, e: lost.append((p, e)))
                    for path, e in lost:
                        complain("mv", f"cannot remove '{path}': {e.strerror}")
                        status = 1
                else:
                    os.unlink(src)
            if "v" in o:
                print(f"renamed '{src}' -> '{dst}'")
        except OSError as e:
            status = 1
            complain("mv", e.strerror if "'" in (e.strerror or "") else f"cannot move '{src}' to '{dst}': {e.strerror}")
    return status


MODE = re.compile(r"^(\+?[0-7]{1,5}|[ugoa]*([-+=]([rwxXst]*|[ugo]))+(,[ugoa]*([-+=]([rwxXst]*|[ugo]))+)*)$")
MARKING = ("--recursive", "--verbose", "--changes", "--silent", "--quiet", "--no-dereference", "--dereference", "--preserve-root", "--no-preserve-root")


def _marks(name, argv, what, check, flags):
    """chmod, chown, chgrp: their arguments checked, their files found, and nothing changed."""
    reference, quiet, rest = False, False, []
    for i, a in enumerate(argv):
        if a == "--":
            rest += argv[i + 1:]
            break
        if a in MARKING or re.fullmatch(f"-[{flags}]+", a):
            quiet |= a in ("--silent", "--quiet") or (a[1] != "-" and "f" in a)
        elif a.startswith("--reference="):
            reference = True
        elif a.startswith("-") and a != "-" and not check(a):
            raise Usage(f"unsupported option '{a}'", 1)
        else:
            rest.append(a)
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
            if not quiet:
                complain(name, f"cannot access '{path}': No such file or directory")
            status = 1
    return status


def cmd_chmod(argv):
    """usage: chmod [-R] MODE FILE...

    A file has no permissions in the pad: MODE and the files are checked, and nothing is changed."""
    return _marks("chmod", argv, "mode", MODE.match, "Rvcf")


DD_SIZES = {"c": 1, "w": 2, "b": 512}
DD_SIZES |= {u: 1024 ** n for n, u in enumerate("KMGTP", 1)} | {f"{u}iB": 1024 ** n for n, u in enumerate("KMGTP", 1)} | {f"{u}B": 1000 ** n for n, u in enumerate("KMGTP", 1)}
DD_SIZES |= {"k": 1024, "kB": 1000}
DD_CONV = {"notrunc", "ucase", "lcase", "swab", "sync", "noerror", "excl", "nocreat", "fsync", "fdatasync"}


def _dd_number(text, what):
    """`4k`, `2x512`, `1M`: and whether it was given in bytes, `4B`."""
    total = 1
    whole = text
    in_bytes = text.endswith("B") and text[:-1].isdigit()
    if in_bytes:
        text = text[:-1]
    for part in text.split("x"):
        m = re.fullmatch(r"(\d+)(\w*)", part)
        if not m or (m[2] and m[2] not in DD_SIZES):
            raise Usage(f"invalid number: '{whole}'", 1)
        total *= int(m[1]) * DD_SIZES.get(m[2], 1)
    if what in ("bs", "ibs", "obs") and not total:
        raise Usage(f"invalid number: '{whole}'", 1)
    return total, in_bytes


def cmd_dd(argv):
    """usage: dd [if=FILE] [of=FILE] [bs=N] [count=N] [skip=N] [seek=N] [conv=...] [status=none|noxfer]

    ibs=, obs=    a size for each side; a number takes c, b, k, M, G, kB, MB and 2x512
    conv=         notrunc ucase lcase swab sync noerror excl nocreat fsync fdatasync
    iflag=, oflag=  fullblock count_bytes skip_bytes seek_bytes append"""
    o = {}
    for a in argv:
        name, eq, value = a.partition("=")
        if not eq or name not in ("if", "of", "bs", "ibs", "obs", "count", "skip", "seek", "conv", "status", "iflag", "oflag", "iseek", "oseek"):
            raise Usage(f"unrecognized operand '{a}'", 1)
        o[{"iseek": "skip", "oseek": "seek"}.get(name, name)] = value
    number = {k: _dd_number(o[k], k) for k in ("bs", "ibs", "obs", "count", "skip", "seek") if k in o}
    ibs, obs = (number.get("bs", number.get(k, (512,)))[0] for k in ("ibs", "obs"))
    conv = set(filter(None, o.get("conv", "").split(",")))
    flags = {side: set(filter(None, o.get(side, "").split(","))) for side in ("iflag", "oflag")}
    for given, known, what in ((conv, DD_CONV, "conversion"), (flags["iflag"], {"fullblock", "count_bytes", "skip_bytes"}, "input flag"), (flags["oflag"], {"append", "seek_bytes"}, "output flag")):
        for word in given - known:
            raise Usage(f"unsupported {what}: '{word}'", 1)
    if o.get("status", "none") not in ("none", "noxfer", "progress"):
        raise Usage(f"invalid status level: '{o['status']}'", 1)
    if {"ucase", "lcase"} <= conv or {"excl", "nocreat"} <= conv:
        raise Usage("cannot combine " + ("lcase and ucase" if "ucase" in conv else "excl and nocreat"), 1)

    def measure(key, flag, size):
        amount, in_bytes = number.get(key, (0, False))
        return amount if in_bytes or flag in flags["iflag"] | flags["oflag"] else amount * size

    skip, seek = measure("skip", "skip_bytes", ibs), measure("seek", "seek_bytes", obs)
    in_bytes = "count" in number and (number["count"][1] or "count_bytes" in flags["iflag"])
    left = number["count"][0] if "count" in number else None
    source, target = 0, 1
    try:
        if "if" in o:
            source = os.open(o["if"], os.O_RDONLY)
            if os.path.isdir(o["if"]):
                complain("dd", f"error reading '{o['if']}': Is a directory")
                return 1
        if "of" in o:
            how = os.O_WRONLY | (0 if "nocreat" in conv else os.O_CREAT) | (os.O_EXCL if "excl" in conv else 0) | (os.O_APPEND if "append" in flags["oflag"] else 0)
            target = os.open(o["of"], how, 0o666)
    except OSError as e:
        complain("dd", f"failed to open '{e.filename}': {e.strerror}")
        return 1
    device = "of" in o and not os.path.isfile(o["of"])
    if "of" in o and not device and "notrunc" not in conv:
        os.ftruncate(target, seek)
    if seek and "append" not in flags["oflag"] and not device:
        try:
            os.lseek(target, seek, os.SEEK_CUR if target == 1 else os.SEEK_SET)
        except OSError:
            complain("dd", "'standard output': cannot seek: Illegal seek")
            return 1

    def read(size):
        got = os.read(source, size)
        while "fullblock" in flags["iflag"] and got and len(got) < size and (more := os.read(source, size - len(got))):
            got += more
        return got

    status = 0
    if skip:
        try:
            end = os.fstat(source).st_size
            os.lseek(source, skip, os.SEEK_CUR)
            if os.path.isfile(o.get("if", "")) and skip > end:
                complain("dd", f"'{o['if']}': cannot skip to specified offset")
        except OSError:
            # A pipe: read past.
            while skip and (got := os.read(source, min(skip, 1 << 16))):
                skip -= len(got)
    began, read_in, written, total, held = time.monotonic(), [0, 0], [0, 0], 0, b""

    def write(data):
        nonlocal total
        written[len(data) < obs] += 1
        while data:
            n = os.write(target, data)
            total += n
            data = data[n:]

    try:
        while left is None or left > 0:
            got = read(min(ibs, left) if in_bytes else ibs)
            if not got:
                break
            read_in[len(got) < ibs] += 1
            if left is not None:
                left -= len(got) if in_bytes else 1
            if "sync" in conv:
                got = got.ljust(ibs, b"\0")
            if "swab" in conv:
                even = len(got) & ~1
                swapped = bytearray(got)
                swapped[0:even:2], swapped[1:even:2] = got[1:even:2], got[0:even:2]
                got = bytes(swapped)
            if "ucase" in conv or "lcase" in conv:
                got = got.upper() if "ucase" in conv else got.lower()
            # With bs= alone each block read is written as it came.
            if "bs" in o:
                write(got)
                continue
            held += got
            while len(held) >= obs:
                write(held[:obs])
                held = held[obs:]
        if held:
            write(held)
    except BrokenPipeError:
        raise
    except OSError as e:
        complain("dd", f"error {'writing' if e.errno in (27, 28) else 'reading'} '{o.get('of') or o.get('if') or 'standard output'}': {e.strerror}")
        status = 1
    if o.get("status") != "none":
        took = max(time.monotonic() - began, 1e-6)
        said = f"{read_in[0]}+{read_in[1]} records in\n{written[0]}+{written[1]} records out\n"
        if o.get("status") != "noxfer":
            def scaled(n, step, units):
                i = 0
                while n >= step and i < len(units) - 1:
                    n, i = n / step, i + 1
                return f"{n:.0f} {units[i]}" if n >= 10 or not i else f"{n:.1f} {units[i]}"

            size = "".join(f", {scaled(total, step, units)}" for step, units in ((1000, ("B", "kB", "MB", "GB")), (1024, ("B", "KiB", "MiB", "GiB"))) if total >= step).strip(", ")
            said += f"{total} byte{'' if total == 1 else 's'}{f' ({size})' if size else ''} copied, {took:.6g} s, {scaled(total / took, 1000, ('B/s', 'kB/s', 'MB/s', 'GB/s')) if total else '0.0 kB/s'}\n"
        sys.stderr.write(said)
    return status


def cmd_install(argv):
    """usage: install [-Dvpb] [-m MODE] [-t FOLDER] SOURCE... DESTINATION, or install -d FOLDER...

    -d  make folders    -D  make the folders DESTINATION is in    -C  leave a file that is the same    -v  say each"""
    o, operands = options(argv, "dDvpbCcsT", "mtogS", {
        "directory": "d", "mode": "m", "target-directory": "t", "no-target-directory": "T", "verbose": "v", "owner": "o", "group": "g",
        "preserve-timestamps": "p", "compare": "C", "strip": "s", "backup": "b", "suffix": "S"})
    if "m" in o and not MODE.match(o["m"]):
        raise Usage(f"invalid mode '{o['m']}'", 1)

    def folders(path):
        made, at = [], path
        while at and not os.path.isdir(at):
            made.append(at)
            at = os.path.dirname(at.rstrip("/"))
        for folder in reversed(made):
            os.mkdir(folder)
            if "v" in o:
                print(f"install: creating directory '{folder}'")

    status = 0
    if "d" in o:
        if not operands:
            raise Usage("missing file operand", 1)
        for path in operands:
            try:
                folders(path)
            except OSError as e:
                complain("install", f"cannot create directory '{path}': {e.strerror}")
                status = 1
        return status
    if "D" in o:
        where = o.get("t") or (os.path.dirname(operands[-1]) if len(operands) == 2 else "")
        try:
            folders(where)
        except OSError as e:
            complain("install", f"cannot create directory '{where}': {e.strerror}")
            return 1
    for src, dst in _targets("install", operands, o):
        try:
            if not os.path.exists(src):
                raise FileNotFoundError(2, f"cannot stat '{src}': No such file or directory")
            if os.path.isdir(src):
                raise OSError(21, f"omitting directory '{src}'")
            if os.path.isdir(dst):
                raise OSError(21, f"cannot overwrite directory '{dst}' with non-directory")
            if os.path.exists(dst) and os.path.samefile(src, dst):
                raise OSError(22, f"'{src}' and '{dst}' are the same file")
            if "C" in o and os.path.isfile(dst) and not os.path.islink(dst):
                with open(src, "rb") as a, open(dst, "rb") as b:
                    if a.read() == b.read():
                        continue
            _back_up(o, dst)
            if os.path.lexists(dst):
                os.unlink(dst)    # a new file, so a link there is replaced and not written through
                if "v" in o:
                    print(f"removed '{dst}'")
            _copy_bytes(src, dst)
            if "p" in o:
                there = os.stat(src)
                os.utime(dst, ns=(there.st_atime_ns, there.st_mtime_ns))
            if "v" in o:
                print(f"'{src}' -> '{dst}'")
        except OSError as e:
            status = 1
            complain("install", e.strerror if "'" in (e.strerror or "") else f"cannot create regular file '{dst}': {e.strerror}")
    return status


def cmd_chown(argv):
    """usage: chown [-R] USER[:GROUP] FILE...

    A file has no owner in the pad: the files are checked, and nothing is changed."""
    return _marks("chown", argv, "user", lambda m: re.match(r"^[\w.][\w.-]*(:[\w.-]*)?$|^:[\w.-]+$", m), "RvcfhHLP")


def cmd_chgrp(argv):
    """usage: chgrp [-R] GROUP FILE...

    A file has no group in the pad: the files are checked, and nothing is changed."""
    return _marks("chgrp", argv, "group", lambda m: re.match(r"^[\w.][\w.-]*$", m), "RvcfhHLP")


# -------------------------------------------------------------- tar

TAR_LONG = {"create": "c", "extract": "x", "get": "x", "list": "t", "file": "f", "gzip": "z", "gunzip": "z", "bzip2": "j", "xz": "J",
            "verbose": "v", "directory": "C", "to-stdout": "O", "keep-old-files": "k", "auto-compress": "a", "append": "r",
            "exclude": "exclude", "exclude-from": "X", "exclude-vcs": "vcs", "null": "null", "transform": "name", "xform": "name",
            "one-top-level": "top", "totals": "totals", "update": "u", "catenate": "A", "concatenate": "A", "delete": "delete", "strip-components": "S", "files-from": "T", "dereference": "h", "preserve-permissions": "p",
            "same-permissions": "p", "no-same-owner": "o", "no-same-permissions": "o", "overwrite": "o", "wildcards": "W", "touch": "m"}
# What --exclude-vcs leaves out, as GNU lists it.
VCS = ["CVS", "RCS", "SCCS", ".git", ".gitignore", ".gitmodules", ".gitattributes", ".cvsignore", ".svn", ".arch-ids", "{arch}",
       "=RELEASE-ID", "=meta-update", "=update", ".bzr", ".bzrignore", ".bzrtags", ".hg", ".hgignore", ".hgtags", "_darcs"]
# Endings that say how -a compresses, and those of what is not here.
SUFFIXES = {"gz": "gz", "tgz": "gz", "taz": "gz", "bz2": "bz2", "bz": "bz2", "tbz": "bz2", "tbz2": "bz2", "tz2": "bz2", "xz": "xz", "txz": "xz"}
NO_SUFFIXES = ("zst", "tzst", "lz", "tlz", "lzma", "lzo", "Z", "taZ")


def _tar_name(name):
    """A name on a line of its own, whatever is in it, as tar prints it."""
    for c, said in ("\\", "\\\\"), ("\n", "\\n"), ("\t", "\\t"), ("\r", "\\r"):
        name = name.replace(c, said)
    return name


def _transformed(expressions):
    """--transform's `s/this/that/flags`, one or several, as a function of a name."""
    import box

    changes = []
    for text in expressions:
        while text:
            parts, i = [], 2
            if text[0] != "s" or len(text) < 2:
                raise Usage(f"--transform takes s/this/that/, not '{text}'")
            for _ in range(2):
                part = ""
                while i < len(text) and text[i] != text[1]:
                    if text[i] == "\\" and i + 1 < len(text):
                        part += text[i + 1] if text[i + 1] == text[1] else text[i:i + 2]
                        i += 2
                    else:
                        part += text[i]
                        i += 1
                if i >= len(text):
                    raise Usage(f"--transform: no end to '{text}'")
                parts.append(part)
                i += 1
            flags, _, text = text[i:].partition(";")
            if not re.fullmatch(r"[gix]*", flags):
                raise Usage(f"unsupported flags '{flags}' in --transform")
            into = [int(p[1]) if re.fullmatch(r"\\\d", p) else 0 if p == "&" else os.fsencode(p[1:] if p[0] == "\\" else p)
                    for p in re.findall(r"\\.|&|[^\\&]+", parts[1], re.S)]
            changes.append((box._gnu_regex(parts[0], "extended" if "x" in flags else "basic", "i" in flags), into, 0 if "g" in flags else 1))

    def change(name):
        raw = os.fsencode(name)
        for found, into, count in changes:
            raw = found.sub(lambda m: b"".join(p if isinstance(p, bytes) else m[p] or b"" for p in into), raw, count=count)
        return os.fsdecode(raw)

    return change


def cmd_tar(argv):
    """usage: tar -c|-x|-t|-r|-u|-A [-zjJavkOhp] [-f ARCHIVE] [-C FOLDER] [NAME]...

    tar czf a.tgz folder    make one          tar xzf a.tgz -C into    unpack one    tar tf a.tgz    list it
    -z, -j, -J  gzip, bzip2, xz (-a: by the archive's ending)    -v  say each    -k  leave what is there    -O  to stdout
    --exclude=PATTERN  -X FILE  --exclude-vcs  --strip-components=N  --transform=s/a/b/  --one-top-level[=FOLDER]
    -T FILE  --null  --wildcards  --totals  --delete"""
    import fnmatch
    import tarfile

    if not argv:
        raise Usage("you must say what to do: -c makes an archive, -x unpacks one, -t lists one")
    # `tar czf a.tgz x`: the first word's letters are options, their values the words after it.
    if not argv[0].startswith("-"):
        letters, rest, argv = argv[0], list(argv[1:]), []
        for c in letters:
            argv.append("-" + c)
            if c in "fCTX":
                if not rest:
                    raise Usage(f"option '{c}' needs a value")
                argv.append(rest.pop(0))
        argv += rest
    found, excludes, names, where, changes = {}, [], [], ".", []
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
                if c in "fCTX":
                    pairs.append((c, letters or None))
                    letters = ""
                elif c in "cxtruAzjJvOkapohmP":
                    pairs.append((c, None))
                else:
                    raise Usage(f"unsupported option '-{c}'")
        else:
            names.append((where, a))
            continue
        for c, value in pairs:
            if c in ("f", "C", "T", "X", "S", "exclude", "name") and value is None:
                if i >= len(argv):
                    raise Usage(f"option '-{c}' needs a value")
                value = argv[i]
                i += 1
            if c == "C":
                where = os.path.join(where, value)
                if not os.path.isdir(where):
                    raise Usage(f"{value}: Cannot open: No such file or directory")
                found["C"] = where
            elif c == "exclude":
                excludes.append(value)
            elif c == "vcs":
                excludes += VCS
            elif c == "name":
                changes.append(value)
            elif c in "XT":
                try:
                    with (sys.stdin.buffer if value == "-" else open(value, "rb")) as lines:
                        lines = [os.fsdecode(n) for n in lines.read().split(b"\0" if "null" in found and c == "T" else b"\n") if n]
                except OSError as e:
                    raise Usage(f"{value}: Cannot open: {e.strerror}")
                if c == "X":
                    excludes += lines
                else:
                    names += [(where, n) for n in lines]
            else:
                found[c] = value if value is not None else True
    doing = [c for c in ("c", "x", "t", "r", "u", "A", "delete") if c in found]
    if len(doing) != 1:
        raise Usage("say one of -c (make), -x (unpack), -t (list), -r (add to), -u (add what is newer), -A (add an archive) and --delete")
    doing, file = doing[0], found.get("f", "-")
    renamed = _transformed(changes) if changes else lambda name: name
    loud, status = "v" in found, 0
    # What -v names goes to stderr when the archive or a file is on stdout.
    log = sys.stderr if (doing in ("c", "r") and file == "-") or "O" in found else sys.stdout

    def excluded(name):
        # As GNU: the name as it is in the archive, `./` and all, from its
        # start or from any folder in it, and what is under what matches.
        parts = name.split("/")
        for pattern in excludes:
            for start in range(len(parts)):
                for end in range(start + 1, len(parts) + 1):
                    if fnmatch.fnmatchcase("/".join(parts[start:end]), pattern):
                        return True
        return False

    if doing in ("u", "A", "delete"):
        try:
            with tarfile.open(file, "r:") as archive:
                there = {m.name: m.mtime for m in archive}
        except FileNotFoundError:
            if doing != "u":
                raise Usage(f"{file}: Cannot open: No such file or directory")
            there = {}
        except (tarfile.ReadError, OSError):
            raise Usage(f"{file}: only a plain archive in a file can be changed")
    if doing == "A":
        with tarfile.open(file, "a") as archive:
            for base, name in names:
                try:
                    with tarfile.open(os.path.join(base, name), "r:") as other:
                        for m in other:
                            archive.addfile(m, other.extractfile(m) if m.isreg() else None)
                except (tarfile.ReadError, OSError) as e:
                    complain("tar", f"{name}: Cannot open: {getattr(e, 'strerror', None) or e}")
                    status = 2
        return status
    if doing == "delete":
        gone, kept = {n.rstrip("/") for _, n in names}, file + ".new"
        with tarfile.open(file, "r:") as archive, tarfile.open(kept, "w:", format=archive.format or tarfile.GNU_FORMAT) as out:
            for m in archive:
                if not any(m.name == n or m.name.startswith(n + "/") for n in gone):
                    out.addfile(m, archive.extractfile(m) if m.isreg() else None)
        os.replace(kept, file)
        for n in gone:
            if not any(name == n or name.startswith(n + "/") for name in there):
                complain("tar", f"{n}: Not found in archive")
                status = 2
        return status

    if doing in ("c", "r", "u"):
        if not names:
            raise Usage("nothing to put in it: name some files")
        how = "gz" if "z" in found else "bz2" if "j" in found else "xz" if "J" in found else ""
        if "a" in found:
            ending = file.rpartition(".")[2]
            if ending in NO_SUFFIXES:
                raise Usage(f"{file}: no compressor for .{ending} here; .tar.gz, .tar.bz2 and .tar.xz are")
            how = SUFFIXES.get(ending, "")
        if file == "-" and os.isatty(1):
            raise Usage("Refusing to write archive contents to terminal (missing -f option?)")
        if doing != "c":
            if how or file == "-":
                raise Usage("only a plain archive in a file can be added to")
            archive = tarfile.open(file, "a")
        elif file == "-":
            archive = tarfile.open(fileobj=sys.stdout.buffer, mode=f"w|{how}", dereference="h" in found)
        else:
            archive = tarfile.open(file, f"w:{how}", dereference="h" in found)
        own = os.path.realpath(file) if file != "-" else None

        def keep(info):
            # This filesystem has no permissions to record: what a file made anywhere else would have.
            script = False
            if info.isfile():
                with open(current[0], "rb") as f:
                    script = f.read(2) == b"#!"
            info.mode = 0o755 if info.isdir() or script else 0o777 if info.issym() else 0o644
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            if doing == "u" and info.mtime <= there.get(info.name, float("-inf")):
                return None
            if loud:
                print(_tar_name(info.name) + ("/" if info.isdir() else ""), file=log)
            info.name = renamed(info.name)
            return info if info.name else None

        current = [""]

        def add(path, name):
            nonlocal status
            current[0] = path
            if own and os.path.realpath(path) == own:
                complain("tar", f"{name}: file is the archive; not dumped")
                return
            try:
                if excluded(name):
                    return
                archive.add(path, name, recursive=False, filter=keep)
                if os.path.isdir(path) and (not os.path.islink(path) or "h" in found):
                    for child in sorted(os.listdir(path)):
                        if child != HIDDEN:
                            add(os.path.join(path, child), f"{name}/{child}")
            except BrokenPipeError:
                raise    # `| head`: whoever read the archive has gone
            except OSError as e:
                complain("tar", f"{name}: Cannot stat: {e.strerror}")
                status = 2

        with archive:
            for base, name in names:
                into = name.rstrip("/") or name
                if name.startswith("/"):
                    complain("tar", "Removing leading `/' from member names")
                if ".." in name.split("/"):
                    # Under a name with `..` in it nothing would unpack it.
                    out = into.rpartition("..")
                    complain("tar", f"Removing leading `{out[0]}{out[1]}/' from member names")
                    into = out[2].strip("/") or "."
                add(os.path.join(base, name), into)
        if "totals" in found:
            complain("tar", f"Total bytes written: {archive.offset}")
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
    top = found.get("top")
    if top is True:
        top = os.path.basename(file)
        for ending in SUFFIXES:
            top = top.removesuffix("." + ending)
        top = top.removesuffix(".tar")
        if file == "-" or top == os.path.basename(file):
            raise Usage("Cannot deduce top-level directory name; please set it explicitly with --one-top-level=DIR")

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
                shown = _tar_name(m.name) + ("/" if m.isdir() else "")
                if doing == "t":
                    if loud:
                        when = time.strftime("%Y-%m-%d %H:%M", time.localtime(m.mtime))
                        kind = stat.S_IFDIR if m.isdir() else stat.S_IFLNK if m.issym() else stat.S_IFREG
                        link = f" -> {m.linkname}" if m.issym() else ""
                        print(f"{stat.filemode(kind | m.mode)} {m.uname or m.uid}/{m.gname or m.gid} {m.size:>9} {when} {shown}{link}")
                    else:
                        print(shown)
                    continue
                name = renamed(m.name.lstrip("/"))
                if strip:
                    name = "/".join(name.split("/")[strip:])
                if top and name.split("/")[0] != top:
                    name = f"{top}/{name}" if name not in ("", ".") else top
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
                link = {"linkname": renamed(m.linkname)} if m.islnk() else {}
                whole = m
                m = m.replace(name=name, **link, uid=None, gid=None, uname=None, gname=None, deep=False)
                at = os.path.join(into, name)
                try:
                    # A link that is there is replaced, and what it points to left alone.
                    if os.path.islink(at) or (os.path.lexists(at) and not os.path.isdir(at)):
                        os.unlink(at)
                    # Refuses a name or a link that would land outside the folder.
                    try:
                        archive.extract(m, into, filter="tar")
                    except KeyError:
                        # A second name of a file that is not unpacked, or not under the name it had.
                        with open(at, "wb") as f:
                            f.write(archive.extractfile(whole).read())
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
    """usage: whoami

    Who runs things in the pad: root, and there is nobody else."""
    print("root")


def cmd_id(argv):
    """usage: id [-u|-g|-G] [-n] [USER]"""
    o, who = options(argv, "ugGnr", long={"user": "u", "group": "g", "groups": "G", "name": "n"})
    for name in who:
        if name not in ("root", "0"):
            raise Usage(f"'{name}': no such user", 1)
    if any(c in o for c in "ugG"):
        print("root" if "n" in o else "0")
    else:
        print("uid=0(root) gid=0(root) groups=0(root)")


def cmd_hostname(argv):
    """usage: hostname"""
    print("pad")


# ------------------------------------------------------------- running things


def _seconds(text, code=2):
    m = re.fullmatch(r"(\d+(?:\.\d*)?|\.\d+)([smhd]?)", text)
    if not m:
        raise Usage(f"invalid time interval '{text}'", code)
    return float(m[1]) * {"": 1, "s": 1, "m": 60, "h": 3600, "d": 86400}[m[2]]


def cmd_timeout(argv):
    """usage: timeout [-s SIGNAL] [-k AFTER] [-v] [--preserve-status] TIME COMMAND [ARGUMENT]...

    TIME is in seconds, or with s, m, h or d after it. What runs past it is
    sent TERM, or SIGNAL, and KILL if it is there AFTER that: status 124, or
    with --preserve-status the command's own."""
    import signal

    i, name, after, own, loud = 0, "TERM", None, False, False
    while i < len(argv) and argv[i].startswith("-") and len(argv[i]) > 1:
        a = argv[i]
        i += 1
        if a == "--":
            break
        value = re.match(r"^(-[sk]|--signal|--kill-after)=?(.*)$", a, re.S)
        if value:
            said = value[2]
            if not said:
                if i >= len(argv):
                    raise Usage(f"option requires an argument -- '{a.lstrip('-')}'", 125)
                said = argv[i]
                i += 1
            if value[1] in ("-s", "--signal"):
                name = said
            else:
                after = _seconds(said, 125)
        elif a == "--preserve-status":
            own = True
        elif a in ("-v", "--verbose"):
            loud = True
        elif a != "--foreground":
            raise Usage(f"unsupported option '{a}'", 125)
    if len(argv) < i + 2:
        raise Usage("usage: timeout SECONDS COMMAND [ARGUMENTS...]", 125)
    limit, line = _seconds(argv[i], 125), argv[i + 1:]
    number = int(name) if name.isdigit() else getattr(signal, "SIG" + name.upper().removeprefix("SIG"), None)
    if number is None:
        raise Usage(f"'{name}': invalid signal", 125)
    try:
        child = subprocess.Popen(line)
    except OSError as e:
        raise Usage(f"failed to run command '{line[0]}': {e.strerror}", 127 if isinstance(e, FileNotFoundError) else 126)

    def send(signum):
        if loud:
            complain("timeout", f"sending signal {signal.Signals(signum).name.removeprefix('SIG')} to command '{line[0]}'")
        child.send_signal(signum)

    late = False
    try:
        child.wait(limit or None)
    except subprocess.TimeoutExpired:
        late = True
        send(number)
        try:
            child.wait(after or None)
        except subprocess.TimeoutExpired:
            number = signal.SIGKILL
            send(number)
            child.wait()
    if late and not own:
        return 137 if number == signal.SIGKILL else 124
    if child.returncode < 0:
        # As its command did, so that the shell says so.
        sys.stdout.flush()
        if -child.returncode != signal.SIGKILL:
            signal.signal(-child.returncode, signal.SIG_DFL)
        os.kill(os.getpid(), -child.returncode)
    return child.returncode


def cmd_watch(argv):
    """usage: watch [-n SECONDS] [-t] [-g] COMMAND

    COMMAND again every 2 seconds, or SECONDS, until ctrl-c.    -t  no title    -g  until what it says changes"""
    every, i, quiet, once = 2.0, 0, False, False
    while i < len(argv) and argv[i].startswith("-"):
        a = argv[i]
        i += 1
        if a in ("-n", "--interval"):
            every = _seconds(argv[i]) if i < len(argv) else every
            i += 1
        elif re.match(r"^(-n|--interval=)\S+$", a):
            every = _seconds(a.removeprefix("--interval=").removeprefix("-n"))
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


def _kind(path, follow=False):
    """What `path` holds, its MIME type and its character set, as `file` says them."""
    if os.path.islink(path) and not follow:
        return f"symbolic link to {os.readlink(path)}", "inode/symlink", "binary"
    if os.path.isdir(path):
        return "directory", "inode/directory", "binary"
    with open(path, "rb") as f:
        head = f.read(65536)
    if not head:
        return "empty", "inode/x-empty", "binary"
    for start, said, mime in MAGIC:
        if head.startswith(start):
            return said, mime, "binary"
    if head[:4] == b"RIFF" and head[8:12] in (b"WEBP", b"WAVE"):
        return ("WebP image", "image/webp", "binary") if head[8:12] == b"WEBP" else ("WAVE audio", "audio/x-wav", "binary")
    if head[257:262] == b"ustar":
        return "POSIX tar archive", "application/x-tar", "binary"
    for mark, code, said in ((b"\xff\xfe", "utf-16le", "little"), (b"\xfe\xff", "utf-16be", "big")):
        if head.startswith(mark):
            return f"Unicode text, UTF-16, {said}-endian text", "text/plain", code
    if b"\0" in head:
        return "data", "application/octet-stream", "binary"
    ends = ", with CRLF line terminators" if b"\r\n" in head else "" if b"\n" in head else ", with no line terminators"
    try:
        # A character cut at the end of what was read is not a fault in it.
        codecs.getincrementaldecoder("utf-8")().decode(head, final=len(head) < 65536)
        text, code = ("ASCII text", "us-ascii") if head.isascii() else ("Unicode text, UTF-8 text", "utf-8")
    except UnicodeDecodeError:
        text, code = "ISO-8859 text", "iso-8859-1"
    if head.startswith(b"#!"):
        with_ = head[2:].split(b"\n", 1)[0].strip().decode("latin-1")
        language = {"python": "Python", "bash": "Bourne-Again shell", "sh": "POSIX shell", "node": "Node.js"}
        base = re.sub(r"[\d.]+$", "", os.path.basename(with_.split()[-1] if "env" in with_ else (with_.split() or [""])[0]))
        return f"{language.get(base, with_)} script, {text} executable{ends}", f"text/x-{base or 'script'}", code
    if head.lstrip()[:1] in (b"{", b"["):
        import json

        try:
            with open(path, "rb") as f:
                json.loads(f.read())
            return "JSON text data", "application/json", code
        except ValueError:
            pass
    if re.match(rb"\s*(<!doctype html|<html)", head, re.I):
        return f"HTML document, {text}{ends}", "text/html", code
    return text + ends, "text/plain", code


def cmd_file(argv):
    """usage: file [-biL] FILE...

    What each file holds.    -b  without its name    -i  as a MIME type    -L  of what a link points to"""
    o, paths = options(argv, "biLhzkpNn0", long={"brief": "b", "mime": "i", "mime-type": "type", "mime-encoding": "code", "dereference": "L", "no-dereference": "h"})
    if not paths:
        raise Usage("usage: file [-b] [-i] FILE...", 1)
    width = max(len(p) for p in paths) + 1
    for path in paths:
        try:
            said, mime, code = _kind(path, "L" in o)
            said = f"{mime}; charset={code}" if "i" in o else mime if "type" in o else code if "code" in o else said
        except OSError as e:
            said = f"cannot open `{path}' ({e.strerror})"
        print(said if "b" in o else f"{(path + ':').ljust(width)} {said}")


def cmd_strings(argv):
    """usage: strings [-n LEAST] [-t d|o|x] FILE...

    The runs of printable characters in a file, of 4 or more, or LEAST."""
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
    """usage: column [-t] [-s SEPARATORS] [-o BETWEEN] [-N NAMES] [-c WIDTH] [-x] [FILE]...

    Lines in columns, as many as fit.    -t  a table: each line's words, or what is between SEPARATORS, lined up"""
    o, paths = options(argv, "tex", "socN", {"table": "t", "separator": "s", "output-separator": "o", "table-columns": "N", "output-width": "c"})
    read = [d for _, d in _inputs("column", paths)]
    status = 1 if None in read else 0
    lines = [l for d in read if d is not None for l in d.decode("utf-8", "replace").splitlines() if l.strip()]
    if "t" in o:
        rows = [(re.split("[" + re.escape(o["s"]) + "]", l) if "s" in o else l.split()) for l in lines]
        if "N" in o:
            rows.insert(0, o["N"].split(","))
        widths = [max(len(r[i]) for r in rows if i < len(r)) for i in range(max(map(len, rows), default=0))]
        for r in rows:
            print(o.get("o", "  ").join(c if i == len(r) - 1 else c.ljust(widths[i]) for i, c in enumerate(r)))
        return 0 if rows else status
    if not lines:
        return status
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
    """usage: envsubst ['$ONLY $THESE'] < FILE

    $NAME and ${NAME} in stdin replaced from the environment, all or those named.    -v  name the variables in its argument"""
    if argv[:1] in (["-v"], ["--variables"]):
        if len(argv) != 2:
            raise Usage("missing arguments", 1)
        for m in re.finditer(r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))", argv[1]):
            print(m[1] or m[2])
        return 0
    if argv[:1] and argv[0].startswith("-"):
        raise Usage(f"unsupported option '{argv[0]}'", 1)
    text = sys.stdin.read()
    only = set(re.findall(r"\$\{?(\w+)", argv[0])) if argv else None
    sys.stdout.write(re.sub(r"\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))",
                            lambda m: m[0] if only is not None and (m[1] or m[2]) not in only else os.environ.get(m[1] or m[2], ""), text))


def cmd_shasum(argv):
    """usage: shasum [-a 1|224|256|384|512] [-b] [FILE]...
       shasum [-a N] -c [FILE]

    SHA-1 of each file, or the one -a names.    -c  check the files a list of them names"""
    import box

    argv = [f"-a{a[1:]}" if re.fullmatch(r"-(1|224|256|384|512)", a) else a for a in argv]
    names = {"check": "c", "binary": "b", "text": "t", "warn": "w", "status": "s", "quiet": "q", "strict": "S", "tag": "tag", "ignore-missing": "ignore"}
    o, paths = options(argv, "bctswSq", "a", {"algorithm": "a", **names})
    which = o.get("a", "1")
    if which not in ("1", "224", "256", "384", "512"):
        raise Usage(f"unrecognized algorithm '{which}'")
    asked = {"c": "--check", "b": "--binary", "t": "--text", "w": "--warn", "s": "--status", "q": "--quiet", "S": "--strict", "tag": "--tag", "ignore": "--ignore-missing"}
    return box.cmd_sum([asked[c] for c in o if c != "a"] + ["--", *paths], "sha" + which, "shasum")


def cmd_gunzip(argv):
    """usage: gunzip [-t] < FILE

    What gzip packed, unpacked.    -t  only whether it is whole"""
    # Of stdin alone, in place of `gzip -d`, which takes a pipe for a terminal
    # here and with -f copies whatever is not gzip (commands.ts, SCRIPTS).
    import zlib

    long = {"decompress": "d", "uncompress": "d", "stdout": "c", "to-stdout": "c", "test": "t", "quiet": "q", "verbose": "v", "keep": "k",
            "no-name": "n", "name": "N", "suffix": "S", "ascii": "a", "synchronous": "y", "rsyncable": "R", "fast": "1", "best": "9"}
    o, _ = options(argv, "dctqvknNaryR123456789", "S", long)
    read = lambda: sys.stdin.buffer.read(1 << 16)
    out = sys.stdout.buffer

    def trouble(message, code=1):
        out.flush()
        complain("gzip", f"stdin: {message}")
        return code

    block, members = read(), 0
    if not block:
        return trouble("unexpected end of file")
    while block:
        if len(block) < 2:
            block += read()
        if block[:2] != b"\x1f\x8b":
            if not members:
                return trouble("not in gzip format")
            while block and not block.strip(b"\0"):    # what fills a tape to its end
                block = read()
            return trouble("decompression OK, trailing garbage ignored", 2) if block else 0
        engine, members = zlib.decompressobj(31), members + 1
        while not engine.eof:
            if not block:
                return trouble("unexpected end of file")
            before = engine.copy()
            try:
                plain = engine.decompress(block)
            except zlib.error as e:
                try:    # what came of it before the fault, which the engine keeps to itself
                    for i in range(len(block)):
                        out.write(b"" if "t" in o else before.decompress(block[i : i + 1]))
                except zlib.error:
                    pass
                return trouble(f"invalid compressed data--{'crc error' if 'check' in str(e) else 'format violated'}")
            if "t" not in o:
                out.write(plain)
            block = engine.unused_data or read()
    return 0


def cmd_uuidgen(argv):
    """usage: uuidgen

    A new random UUID."""
    import uuid

    print(uuid.uuid4())


def _lines_end(name, argv, change):
    """dos2unix and unix2dos. A file with a byte in it that is no text's is left
    alone, unless -f: `dos2unix *` in a folder with a picture in it would
    otherwise take the CR out of its signature, and nothing opens it again."""
    long = {"force": "f", "quiet": "q", "keepdate": "k", "newfile": "n", "oldfile": "o", "to-stdout": "O", "info": "i", "safe": "s", "remove-bom": "r", "keep-bom": "b"}
    info = next((a for a in argv if re.fullmatch(r"-i[a-z0]*|--info(=[a-z0]*)?", a)), None)
    o, paths = options([a for a in argv if a != info], "fqknoOsrb", long=long)
    quiet, status = "q" in o, 0

    def tell(message):
        if not quiet:
            complain(name, message)

    if info is not None:
        flags = info[2:] if info[1] != "-" else info.partition("=")[2]
        if set(flags) - set("c"):
            raise Usage(f"unsupported flags in '{info}'", 1)
        for path, data in _inputs(name, paths):
            if data is None:
                status = 2
                continue
            crlf = data.count(b"\r\n")
            if flags != "c":
                mark = next((said for start, said in ((codecs.BOM_UTF8, "UTF-8   "), (b"\xff\xfe", "UTF-16LE"), (b"\xfe\xff", "UTF-16BE")) if data.startswith(start)), "no_bom  ")
                kind = "binary" if _not_text(data) else "text  "
                print(f"  {crlf:6d}  {data.count(10) - crlf:6d}  {data.count(13) - crlf:6d}  {mark}  {kind}{'' if path == '-' else '  ' + path}")
            elif (data.count(10) > crlf if name == "unix2dos" else crlf) and not _not_text(data):
                print(path)
        return status

    if "n" in o and len(paths) % 2:
        raise Usage("target of file " + paths[-1] + " not specified in new-file mode", 1)
    pairs = [(paths[i], paths[i + 1]) for i in range(0, len(paths), 2)] if "n" in o else [(p, p) for p in paths or ["-"]]
    for path, to in pairs:
        _, data = next(_inputs(name, [path]))
        if data is None:
            status = 2
            continue
        if data[:2] in (codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE) and len(data) % 2 == 0:
            data = data.decode("utf-16", "replace").encode("utf-8")
        if _not_text(data) and "f" not in o:
            tell(f"Skipping binary file {path}")
            continue
        if name == "dos2unix" and data.startswith(codecs.BOM_UTF8) and "b" not in o:
            data = data[3:]
        data = change(data)
        if path == "-" or "O" in o:
            sys.stdout.buffer.write(data)
            continue
        tell(f"converting file {path}{'' if to == path else f' to file {to}'}...")
        try:
            with open(to, "wb") as f:
                f.write(data)
        except OSError as e:
            complain(name, f"{to}: {e.strerror}")
            status = 2
    return status


def _not_text(data):
    return re.search(rb"[^\t\n\f\r\x20-\xff]", data) is not None


def cmd_dos2unix(argv):
    """usage: dos2unix [-fqkO] FILE...
       dos2unix [-fqk] -n FILE NEW...

    Lines that end in CR and LF, ended in LF; a file that is not text is left alone, unless -f.
    -n  into a new file    -O  to stdout    -i  say what is in it, and change nothing    -q  say nothing"""
    return _lines_end("dos2unix", argv, lambda d: d.replace(b"\r\n", b"\n"))


def cmd_unix2dos(argv):
    """usage: unix2dos [-fqkO] FILE...
       unix2dos [-fqk] -n FILE NEW...

    Lines that end in LF, ended in CR and LF; a file that is not text is left alone, unless -f.
    -n  into a new file    -O  to stdout    -i  say what is in it, and change nothing    -q  say nothing"""
    return _lines_end("unix2dos", argv, lambda d: re.sub(rb"\r?\n", b"\r\n", d))


# //TRANSLIT's words for what no decomposition gives, as glibc has them.
TRANSLIT = {"\u201c": '"', "\u201d": '"', "\u201e": ",,", "\u2018": "'", "\u2019": "'", "\u201a": ",", "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-",
            "\u2014": "--", "\u2015": "-", "\u2212": "-", "\u20ac": "EUR", "\u00a3": "GBP", "\u00a5": "JPY", "\u20b9": "INR", "\u00a9": "(C)", "\u00ae": "(R)", "\u2122": "(TM)",
            "\u00ab": "<<", "\u00bb": ">>", "\u2039": "<", "\u203a": ">", "\u00d7": "x", "\u00df": "ss", "\u00e6": "ae", "\u00c6": "AE", "\u0153": "oe", "\u0152": "OE",
            "\u00f8": "o", "\u00d8": "O", "\u0111": "d", "\u0110": "D", "\u0142": "l", "\u0141": "L", "\u2022": "o", "\u2190": "<-", "\u2192": "->", "\u2264": "<=", "\u2265": ">=",
            "\u00a2": "c", "\u00f7": "/", "\u00b7": ".", "\u00b1": "+-", "\u00f0": "d", "\u00d0": "D", "\u00fe": "th", "\u00de": "TH", "\u0131": "i",
            "\u2260": "!=", "\u00a1": "!", "\u00b4": "'", "\u00b8": ",", "\u00bc": " 1/4 ", "\u00bd": " 1/2 ", "\u00be": " 3/4 "}


def cmd_iconv(argv):
    """usage: iconv [-f FROM] [-t TO[//TRANSLIT|//IGNORE]] [-c] [-o FILE] [FILE]...

    Text from one character set in another.    //TRANSLIT  what TO lacks, as near as it can be written: cafe for café
    -c, //IGNORE  what TO lacks, left out"""
    import unicodedata

    o, paths = options(argv, "cs", "fto", {"from-code": "f", "to-code": "t", "output": "o"})
    to, _, how = o.get("t", "utf-8").partition("//")
    read, to, how = o.get("f", "utf-8").partition("//")[0] or "utf-8", to or "utf-8", how.upper()
    if how.strip("/") not in ("", "TRANSLIT", "IGNORE", "TRANSLIT//IGNORE"):
        raise Usage(f"unsupported conversion '//{how}'", 1)
    try:
        codecs.lookup(read), codecs.lookup(to)
    except LookupError as e:
        raise Usage(str(e), 1)
    out, status = [], 0

    def near(e):
        found = ""
        for c in e.object[e.start:e.end]:
            said = TRANSLIT.get(c) or "".join(d for d in unicodedata.normalize("NFKD", c) if not unicodedata.combining(d))
            try:
                said.encode(to)
            except UnicodeEncodeError:
                said = "?"
            found += said if unicodedata.combining(c) or said.strip() or c.isspace() else "?"
        return found, e.end

    codecs.register_error("near", near)
    drop = "ignore" if "c" in o or "IGNORE" in how else "near" if how else "strict"

    def convert(data):
        """What could be converted; and why the rest could not, or None."""
        failed = None
        try:
            text = data.decode(read, "ignore" if "c" in o or "IGNORE" in how else "strict")
        except UnicodeDecodeError as e:
            text, failed = data[:e.start].decode(read), f"cannot convert: illegal input sequence at position {e.start}"
        try:
            made = text.encode(to, drop)
        except UnicodeEncodeError as e:
            made, failed = text[:e.start].encode(to), f"cannot convert: {to} has no '{text[e.start]}'; //TRANSLIT writes it as near as it can"
        if drop == "ignore" and failed is None and len(text) != len(made.decode(to, "ignore")):
            failed = ""    # left out, as asked, and said in the status as glibc does
        return made, failed

    for _, data in _inputs("iconv", paths):
        if data is None:
            status = 1
            continue
        made, failed = convert(data)
        out.append(made)
        if failed is not None:
            status = 1
            if failed:
                complain("iconv", failed)
                break
    if "o" in o:
        with open(o["o"], "wb") as f:
            f.write(b"".join(out))
    else:
        sys.stdout.buffer.write(b"".join(out))
    return status


# -------------------------------------------------------------- the terminal


def cmd_tput(argv):
    """usage: tput [-T TERM] CAPABILITY [NUMBER]...
       tput -S    the capabilities one a line on stdin

    bold, sgr0, setaf 1, cup ROW COLUMN, cols, lines, clear, el, civis, cnorm and the like"""
    if argv[:1] == ["-T"]:
        argv = argv[2:]
    elif argv and re.fullmatch(r"-T.+", argv[0]):
        argv = argv[1:]
    if argv == ["-S"]:
        return max((cmd_tput(line.split()) or 0 for line in sys.stdin if line.strip()), default=0)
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
    """usage: stty [-a|-g|size|sane|raw|cbreak|[-]echo|[-]icanon|[-]isig]..."""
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


REFUSED = ("if", "else", "while", "for", "break", "continue", "define", "auto", "return", "read", "random", "limits", "warranty")


def cmd_bc(argv):
    """usage: bc [-l] [-q] [FILE]...

    Expressions, one a line: + - * / % ^, sqrt(), length(), scale(), comparisons, && || !, variables, arrays,
    scale, ibase, obase and last, print, and with -l s() c() a() l() e() j().
    Not its programs: `if`, `while` and `define` are refused by name."""
    asked, paths = options(argv, "lqsw", {"mathlib": "l", "quiet": "q", "standard": "s", "warn": "w"})
    sys.set_int_max_str_digits(0)
    bc = Calculator("l" in asked)
    for path in paths:
        try:
            with open(path, encoding="utf-8", errors="surrogateescape") as f:
                if not bc.read(f):
                    return bc.status
        except OSError as e:
            complain("bc", f"{path}: {e.strerror}")
            return 1
    if os.isatty(0) and "q" not in asked:
        print("bc: an expression a line, and quit or Ctrl-D to leave")
    # A line at a time, answered as it comes: on a terminal it said nothing until Ctrl-D.
    bc.read(sys.stdin)
    return bc.status


class Calculator:
    """GNU bc's numbers, each a whole number and how many of its digits are after the point, so that nothing is
    rounded that bc does not cut off, however long it is."""

    def __init__(self, math):
        self.math = math
        self.status = 0    # as bc's, whatever goes wrong, unless it is what this one does not do
        self.names = {"scale": (20 if math else 0, 0), "ibase": (10, 0), "obase": (10, 0), "last": (0, 0)}
        self.column = 0
        self.width = int(os.environ.get("BC_LINE_LENGTH") or 70)

    def read(self, stream):
        """Every line of it. False once one says quit."""
        text, number = "", 0
        while True:
            line = stream.readline()
            number += 1
            text += line
            # What goes on into the next line: a comment, a string, a \ at the end.
            bare = re.sub(r'"[^"]*"|/\*.*?\*/|#[^\n]*', " ", text, flags=re.S)
            if line and ('"' in bare or "/*" in bare or bare.endswith("\\\n")):
                continue
            if not text:
                return True
            if not self.line(text, number):
                return False
            text = ""

    def line(self, text, number):
        text = re.sub(r'("[^"]*")|/\*.*?\*/|#[^\n]*|\\\n', lambda m: m[1] or " ", text, flags=re.S)
        self.tokens = re.findall(r'"[^"]*"|[0-9A-F]+\.?[0-9A-F]*|\.[0-9A-F]+|[a-z][a-z0-9_]*|[-+*/%^]=|[<>=!]=|&&|\|\||\+\+|--|[^\s]', text)
        self.at = 0
        if "quit" in self.tokens:
            return False    # as it is read, before anything on its line is done
        try:
            todo = self.statements()
        except Usage as e:
            sys.stdout.flush()
            complain("bc", f"line {number}: {e}")
            return True
        try:
            for one in todo:
                if one() == "halt":
                    return False
        except (Usage, ZeroDivisionError) as e:
            sys.stdout.flush()
            complain("bc", str(e) if isinstance(e, Usage) else "divide by zero")
        finally:
            sys.stdout.flush()
        return True

    # ------------------------------------------------------------ reading

    def peek(self):
        return self.tokens[self.at] if self.at < len(self.tokens) else None

    def take(self, want=None):
        t = self.peek()
        if t is None or (want is not None and t != want):
            raise Usage("syntax error")
        self.at += 1
        return t

    def refuse(self, word):
        self.status = 1
        raise Usage(f"'{word}' is not in this bc, which does expressions; python does the rest")

    def statements(self):
        todo = []
        while self.peek() is not None:
            if self.peek() == ";":
                self.take()
                continue
            todo.append(self.statement())
            if self.peek() not in (None, ";"):
                raise Usage("syntax error")
        return todo

    def statement(self):
        t = self.peek()
        if t == "{":
            self.refuse(t)
        if t[0] == '"':
            self.take()
            return lambda: self.put(t[1:-1])
        if t == "halt":
            self.take()
            return lambda: "halt"
        if t == "print":
            self.take()
            parts = []
            while True:
                if (self.peek() or "")[:1] == '"':
                    text = self.take()[1:-1]
                    named = {"n": "\n", "t": "\t", "a": "\a", "b": "\b", "f": "\f", "r": "\r", "q": '"', "\\": "\\"}
                    parts.append(lambda text=re.sub(r"\\(.)", lambda m: named.get(m[1], m[0]), text): self.put(text))
                else:
                    value = self.either()
                    parts.append(lambda value=value: self.show(value(), ""))
                if self.peek() != ",":
                    break
                self.take()
            return lambda: [part() for part in parts] and None
        value = self.either()
        return value if getattr(value, "quiet", False) else lambda: self.show(value(), "\n")

    def binary(self, ops, inner):
        """Left to right, whatever is as tight as `ops`."""
        a = inner()
        while self.peek() in ops:
            op, left, right = self.take(), a, inner()
            a = lambda op=op, left=left, right=right: self.apply(op, left(), right())
        return a

    # From the loosest to the tightest: || && ! comparisons = +- */% ^ and then
    # a minus sign, so that -2^2 is 4 here as it is in bc, and in no other language.
    def either(self):
        return self.binary(("||",), self.both)

    def both(self):
        return self.binary(("&&",), self.compared)

    def compared(self):
        return self.binary(("<", ">", "<=", ">=", "==", "!="), self.sums)

    def sums(self):
        return self.binary(("+", "-"), self.terms)

    def terms(self):
        return self.binary(("*", "/", "%"), self.powers)

    def powers(self):
        a = self.primary()
        if self.peek() != "^":
            return a
        self.take()
        b = self.powers()
        return lambda: self.apply("^", a(), b())

    def primary(self):
        t = self.take()
        if t == "(":
            value = self.either()
            self.take(")")
            return lambda: value()    # and so printed, though it is an assignment
        if t == "!":
            value = self.compared()
            return lambda: (int(not value()[0]), 0)
        if t == "-":
            value = self.primary()
            return lambda: (lambda n, s: (-n, s))(*value())
        if re.match(r"\.?[0-9A-F]", t):
            return lambda: self.number(t)
        if t in ("++", "--"):
            get, put = self.place(self.take())
            return lambda: put(self.apply(t[0], get(), (1, 0)))
        if t == ".":
            t = "last"
        if not re.match(r"[a-z]", t):
            raise Usage("syntax error")
        if t in REFUSED:
            self.refuse(t)
        if self.peek() == "(":
            return self.called(t)
        get, put = self.place(t)
        op = self.peek()
        if op in ("++", "--"):
            self.take()

            def after():
                old = get()
                put(self.apply(op[0], old, (1, 0)))
                return old
            return after
        if op in ("=", "+=", "-=", "*=", "/=", "%=", "^="):
            self.take()
            value = self.sums()

            def assigned():
                return put(value() if op == "=" else self.apply(op[0], get(), value()))
            assigned.quiet = True
            return assigned
        return get

    def place(self, name):
        """How to read and how to change a variable, or an element of an array."""
        if not re.match(r"[a-z]", name) or name in REFUSED:
            raise Usage("syntax error")
        if self.peek() == "[":
            self.take()
            index = self.either()
            self.take("]")
            key = lambda: (name, self.whole(index()))
        else:
            key = lambda: name

        def put(value):
            k = key()
            if k in ("scale", "ibase", "obase"):
                value = (self.whole(value), 0)
                low, high = {"scale": (0, None), "ibase": (2, 36), "obase": (2, None)}[k]
                if value[0] < low or (high and value[0] > high):
                    value = (low if value[0] < low else high, 0)
                    complain("bc", f"{k} set to {value[0]}")
            self.names[k] = value
            return value
        return lambda: self.names.get(key(), (0, 0)), put

    def called(self, name):
        self.take("(")
        given = [self.either()]
        while self.peek() == ",":
            self.take()
            given.append(self.either())
        self.take(")")
        known = {"sqrt": 1, "length": 1, "scale": 1, **({"s": 1, "c": 1, "a": 1, "l": 1, "e": 1, "j": 2} if self.math else {})}
        if name in known and len(given) != known[name]:
            raise Usage("syntax error")

        def call():
            if name not in known:
                raise Usage(f"function {name} not defined" + ("; bc -l has it" if name in "scalej" else ""))
            n, s = given[-1]()
            if name == "scale":
                return s, 0
            if name == "length":
                return max(1, len(str(abs(n) // 10 ** s).lstrip("0")) + s), 0
            if name == "sqrt":
                if n < 0:
                    raise Usage("square root of a negative number")
                if n == 0 or n == 10 ** s:
                    return n // 10 ** s, 0
                to = max(self.scale, s)
                import math

                return math.isqrt(n * 10 ** (2 * to - s)), to
            return self.curve(name, n, s, self.whole(given[0]()) if name == "j" else 0)
        return call

    # ---------------------------------------------------------- arithmetic

    @property
    def scale(self):
        return self.names["scale"][0]

    @staticmethod
    def whole(value):
        n, s = value
        return abs(n) // 10 ** s * (-1 if n < 0 else 1)

    @staticmethod
    def cut(n, s, to):
        """With `to` digits after the point: the rest are dropped, never rounded."""
        if to >= s:
            return n * 10 ** (to - s), to
        return abs(n) // 10 ** (s - to) * (-1 if n < 0 else 1), to

    def divide(self, a, b, to):
        (n, s), (m, r) = a, b
        if not m:
            raise ZeroDivisionError
        top, under = abs(n) * 10 ** (to + r), abs(m) * 10 ** s
        return top // under * (-1 if (n < 0) != (m < 0) else 1), to

    def apply(self, op, a, b):
        (n, s), (m, r) = a, b
        if op == "*":
            return self.cut(n * m, s + r, min(s + r, max(self.scale, s, r)))
        if op == "/":
            return self.divide(a, b, self.scale)
        if op == "%":
            q, digits = self.divide(a, b, self.scale)
            return self.apply("-", a, self.cut(q * m, digits + r, max(s, r + self.scale)))
        if op == "^":
            times = self.whole(b)
            if m % 10 ** r:
                complain("bc", f"only the whole part of an exponent counts: {times}")
            if times < 0:
                return self.divide((1, 0), (n ** -times, s * -times), self.scale)
            return self.cut(n ** times, s * times, min(s * times, max(self.scale, s)))
        to = max(s, r)
        n, m = n * 10 ** (to - s), m * 10 ** (to - r)
        if op in "+-":
            return (n + m if op == "+" else n - m), to
        return int({"<": n < m, ">": n > m, "<=": n <= m, ">=": n >= m, "==": n == m, "!=": n != m, "&&": n and m, "||": n or m}[op] != 0), 0

    def curve(self, name, n, s, order):
        """-l's functions, to more digits than are asked for, and then cut."""
        import decimal
        from decimal import Decimal

        to = self.scale
        x = Decimal(n).scaleb(-s, decimal.Context(prec=max(28, len(str(n)) + 1)))
        if name == "l" and n <= 0:
            return (1 - 10 ** to) * 10 ** to, to
        with decimal.localcontext() as c:
            c.Emax, c.Emin = decimal.MAX_EMAX, decimal.MIN_EMIN
            c.prec = to + len(str(abs(n))) + 20 + (max(0, int(x)) // 2 if name == "e" else 0)
            if abs(x) > 10 ** 6 and name != "l" and name != "a":
                raise Usage(f"{name}() of so large a number is not in this bc")

            def series(term, step, k):
                """The sum of terms, each the one before by step(k), until they no longer count."""
                total, least = Decimal(0), Decimal(10) ** -(to + 15)
                while abs(term) > least or k == 0:
                    total += term
                    k += 1
                    term *= step(k)
                return total

            def arctan(v):
                halved = 0
                while abs(v) > Decimal("0.1"):
                    v, halved = v / (1 + (1 + v * v).sqrt()), halved + 1
                square = -v * v
                return v * series(Decimal(1), lambda k: square * (2 * k - 1) / (2 * k + 1), 0) * 2 ** halved

            if name == "e":
                y = x.exp()
            elif name == "l":
                y = x.ln()
            elif name == "a":
                y = arctan(x)
            elif name == "j":
                sign = -1 if order < 0 and order % 2 else 1
                order, c.prec, term = abs(order), c.prec + int(abs(x)), Decimal(sign)
                for k in range(1, order + 1):
                    term *= x / 2 / k
                y = series(term, lambda k: -x * x / 4 / (k * (k + order)), 0)
            else:
                turn = 8 * arctan(Decimal(1))
                v = x - turn * (x / turn).to_integral_value()
                square = -v * v
                y = v * series(Decimal(1), lambda k: square / (2 * k * (2 * k + 1)), 0) if name == "s" else series(Decimal(1), lambda k: square / (2 * k * (2 * k - 1)), 0)
            return int(y.scaleb(to)), to

    def number(self, text):
        base = self.names["ibase"][0]
        whole, _, part = text.partition(".")
        if len(whole) == 1 and not part:
            return int(whole, 36), 0
        if base == 10 and text.replace(".", "").isdigit():
            return int((whole or "0") + part), len(part)
        value = 0
        for c in whole + part:    # a digit the base does not have is the highest that it has
            value = value * base + min(int(c, 36), base - 1)
        return value * 10 ** len(part) // base ** len(part), len(part)

    # -------------------------------------------------------------- saying

    def put(self, text):
        for piece in re.split(r"(\n)", text):
            sys.stdout.write(piece)
            self.column = 0 if piece == "\n" else self.column + len(piece)

    def show(self, value, end):
        self.names["last"] = value
        text = self.written(*value)
        if self.width > 2:
            out = []
            for c in text:    # folded with a \ before the 70th column
                self.column += 1
                if self.column == self.width - 1:
                    out.append("\\\n")
                    self.column = 1
                out.append(c)
            text = "".join(out)
        sys.stdout.write(text + end)
        if end:
            self.column = 0

    def written(self, n, s):
        base, sign, n = self.names["obase"][0], "-" if n < 0 else "", abs(n)
        if not n:
            return "0"
        whole, part = divmod(n, 10 ** s)
        if base == 10:
            return sign + (str(whole) if whole else "") + (f".{part:0{s}d}" if s else "")
        wide = len(str(base - 1))
        digit = (lambda d: "0123456789ABCDEF"[d]) if base <= 16 else lambda d: f"{d:0{wide}d}"
        gap, digits = "" if base <= 16 else " ", []
        while whole:
            whole, d = divmod(whole, base)
            digits.append(gap + digit(d))
        text = sign + "".join(reversed(digits))
        if s:
            after, reached = [], 1
            while len(str(reached)) <= s:
                part *= base
                after.append(digit(part // 10 ** s))
                part, reached = part % 10 ** s, reached * base
            text += "." + gap.join(after)
        return text


def cmd_sqlite3(argv):
    """usage: sqlite3 [options] [FILE] [SQL or .COMMAND]...

    SQL from the command line, or from stdin, by the engine Python carries.
    How rows are written: -list -csv -json -column -box -table -markdown -line -quote -html -tabs,
    -header, -separator SEP, -nullvalue TEXT. Also -readonly, -bail, -cmd COMMAND and -init FILE.
    `.help` lists the commands with a dot."""
    path, first, given, init, i = None, [], [], None, 0
    db = {"readonly": False, "bail": False}
    set_ = []

    def value(name):
        nonlocal i
        i += 1
        if i > len(argv):
            raise Usage(f"option '-{name}' needs a value", 1)
        return argv[i - 1]

    while i < len(argv):
        a = argv[i]
        i += 1
        if not a.startswith("-") or len(a) < 2:
            if path is None:
                path = a
            else:
                given.append(a)
            continue
        name = a.removeprefix("-").removeprefix("-")
        if name in Shell.MODES and name not in ("ascii", "tcl", "insert", "qbox"):
            set_.append(("mode", name))
        elif name in ("header", "headers", "noheader"):
            set_.append(("header", name != "noheader"))
        elif name in ("separator", "nullvalue"):
            set_.append((name, value(name)))
        elif name == "cmd":
            first.append(value(name))
        elif name == "init":
            init = value(name)
        elif name in db:
            db[name] = True
        elif name == "version":
            import sqlite3

            print(sqlite3.sqlite_version)
            return 0
        elif name not in ("batch", "interactive"):
            raise Usage(f"unsupported option '{a}'", 1)
    shell = Shell(path or ":memory:", **db)
    for name, setting in set_:
        shell.mode_as(setting) if name == "mode" else setattr(shell, name, setting)
    try:
        for line in first:
            shell.argument(line)
        if init:
            shell.source(init)
        if given:
            for text in given:
                shell.argument(text)
            return shell.status
        if not os.isatty(0):
            sys.stdin.reconfigure(errors="surrogateescape")
            shell.lines(sys.stdin)
            return shell.status
        shell.typed()
    except Leave as e:
        return e.code
    finally:
        shell.close()
    return shell.status


class Leave(Exception):
    def __init__(self, code):
        self.code = code


class Shell:
    """What the sqlite3 command puts around the engine: how rows are written, and the commands with a dot.

    A value that Python would write its own way — b'\\x00', 1e+21, a comma that ends the CSV field it is in —
    is written as the real one writes it, until 23 December it was not."""

    MODES = ("ascii", "box", "column", "csv", "html", "insert", "json", "line", "list", "markdown", "qbox", "quote", "table", "tabs", "tcl")
    HELP = """.backup FILE            The database, copied to FILE; .save too
.databases              Which file is open
.dump [TABLE]...        SQL that makes it again
.exit [CODE], .quit     Leave
.headers on|off         Column names above the rows
.import [--csv] [--skip N] FILE TABLE
.indexes [TABLE]        Names of indexes
.mode MODE              box column csv html insert json line list markdown quote table tabs
.nullvalue TEXT         For NULL
.once FILE              What the next statement says goes to FILE
.open FILE              Another database
.output [FILE]          Everything to FILE, or back here
.print TEXT...
.read FILE              Do what FILE says
.restore FILE           The database, from FILE
.schema [PATTERN]       CREATE statements
.separator COL [ROW]
.tables [PATTERN]       Names of tables and views"""

    def __init__(self, path, readonly, bail):
        self.readonly, self.bail = readonly, bail
        self.header, self.mode, self.separator, self.row, self.nullvalue, self.table = None, "list", "|", "\n", "", "table"
        self.status, self.left = 0, None
        self.out, self.once = sys.stdout.buffer, False
        self.open(path)

    def open(self, path):
        import sqlite3

        self.path, self.sqlite = path, sqlite3
        if self.readonly:
            from urllib.parse import quote

            self.db = sqlite3.connect(f"file:{quote(path)}?mode=ro", uri=True, isolation_level=None)
        else:
            self.db = sqlite3.connect(path, isolation_level=None)
        self.db.text_factory = lambda raw: raw.decode("utf-8", "surrogateescape")

    def close(self):
        self.to(None)
        self.db.close()

    # -------------------------------------------------------- what is asked

    def argument(self, text):
        """One of the command line's: the first that fails ends it, with the engine's own number for why."""
        if text.lstrip().startswith("."):
            if not self.dot(text.strip()):
                raise Leave(1)
            return
        for statement in self.statements([text]):
            code = self.run(statement)
            if code:
                raise Leave(code)

    def lines(self, stream):
        """A file of them, which goes on past an error unless .bail."""
        for statement in self.statements(stream):
            if self.dot(statement) if statement.startswith(".") else not self.run(statement):
                continue
            self.status = 1
            if self.bail:
                raise Leave(1)

    def source(self, name):
        try:
            with open(name, encoding="utf-8", errors="surrogateescape") as f:
                self.lines(f)
        except OSError as e:
            complain("sqlite3", f'cannot open "{name}": {e.strerror}')
            return False
        return True

    def typed(self):
        print(f"SQLite {self.sqlite.sqlite_version} — end each statement with ; and leave with .quit")

        def ask():
            while True:
                try:
                    yield input("   ...> " if self.left else "sqlite> ") + "\n"
                except EOFError:
                    print()
                    return
        self.lines(ask())
        self.status = 0

    # What a ; does not end a statement in, and the ; that does.
    PART = re.compile(r"""'(?:[^']|'')*'|"(?:[^"]|"")*"|\[[^\]]*\]|`[^`]*`|--[^\n]*\n|/\*.*?\*/|;|[^'"\[`/;-]+|[-/]""", re.S)

    def statements(self, stream):
        """The statements of a file, each whole, and its dot commands. Each character is looked at once: asking
        the engine whether a statement had ended, at every line of it, took a minute for 20,000 rows of VALUES."""
        text, at = "", 0
        for line in stream:
            if not text.strip() and line.lstrip()[:1] in (".", "#"):
                text = ""
                if line.lstrip()[0] == ".":
                    yield line.strip()
                continue
            text += line
            while m := self.PART.match(text, at):
                at = m.end()
                # A trigger has statements of its own in it, up to END.
                if m[0] == ";" and (not re.match(r"\s*create\s+(temp\w*\s+)?trigger\b", text, re.I) or self.sqlite.complete_statement(text[:at])):
                    yield text[:at]
                    text, at = text[at:], 0
            self.left = text.strip()
        if text.strip():
            yield text

    def run(self, statement):
        """One statement. What went wrong, as the engine numbers it, or 0."""
        import csv

        try:
            rows = self.db.execute(statement)
            if rows.description:
                self.write([column[0] for column in rows.description], rows)
        except (self.sqlite.Error, self.sqlite.Warning, csv.Error) as e:
            self.out.flush()
            complain("Error", str(e))
            return (getattr(e, "sqlite_errorcode", 1) & 255) or 1
        finally:
            self.out.flush()
            if self.once:
                self.to(None)
        return 0

    # -------------------------------------------------------- how it is said

    @staticmethod
    def real(value, digits=15):
        """A number with a point, as SQLite writes one: always with a point, and past 15 digits cut and not rounded."""
        import decimal

        text = f"{value:.{digits}g}"
        if digits > 15 and value and abs(value) < float("inf"):
            cut = decimal.Context(prec=digits, rounding=decimal.ROUND_DOWN).create_decimal(value).normalize()
            power = cut.adjusted()
            text = f"{cut:f}" if -5 < power < 20 else f"{cut.scaleb(-power):f}e{power:+03d}"
        if text.strip("-") in ("inf", "nan"):
            return text.replace("inf", "Inf")
        if "." not in text:
            text = text.replace("e", ".0e") if "e" in text else text + ".0"
        return "0.0" if text == "-0.0" else text

    def plain(self, value):
        if value is None:
            return self.nullvalue
        if isinstance(value, float):
            return self.real(value)
        if isinstance(value, bytes):
            value = value.decode("utf-8", "surrogateescape")
        return str(value).split("\0")[0]

    def quoted(self, value, script=False):
        """As SQL has it; for a script, with its line breaks written out."""
        if value is None:
            return "NULL"
        if isinstance(value, bytes):
            return f"X'{value.hex()}'"
        if isinstance(value, float):
            return self.real(value, 18)
        if isinstance(value, int):
            return str(value)
        text = "'" + value.replace("'", "''") + "'"
        for char, name, code in (("\n", "\\n", 10), ("\r", "\\r", 13)):
            if script and char in value:
                name = next(n for n in (name, "\\\\" + name[1:], *(f"({name}{k})" for k in range(99))) if n not in value)
                text = f"replace({text.replace(char, name)},'{name}',char({code}))"
        return text

    @staticmethod
    def name(text):
        return text if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", text) and text.upper() not in ("TABLE", "SELECT", "ORDER", "GROUP", "INDEX", "WHERE", "FROM", "VALUES") else '"' + text.replace('"', '""') + '"'

    def field(self, text):
        """One of CSV's: in quotes if it is empty, or holds a comma, a space or anything out of the ordinary."""
        if text == "" or self.separator in text or re.search("[\\x00-\\x20\"'\\x7f-\\U0010ffff]", text):
            return '"' + text.replace('"', '""') + '"'
        return text

    def say(self, text):
        self.out.write(text.encode("utf-8", "surrogateescape"))

    def write(self, names, rows):
        mode, sep, header = self.mode, self.separator, self.header
        if mode in ("box", "table", "markdown", "column"):
            return self.columns(names, [["" if v is None and not self.nullvalue else self.plain(v) for v in row] for row in rows])
        if mode == "json":
            import json

            start = "["
            for row in rows:
                fields = (f"{json.dumps(n, ensure_ascii=False)}:" + (
                    "null" if v is None else self.real(v, 18) if isinstance(v, float) else str(v) if isinstance(v, int)
                    else json.dumps(v if isinstance(v, str) else v.decode("latin-1"), ensure_ascii=False)) for n, v in zip(names, row))
                self.say(f"{start}{{{','.join(fields)}}}")
                start = ",\n"
            return self.say("]\n" if start != "[" else "")
        if mode == "line":
            wide, between = max(5, *map(len, names)), ""
            for row in rows:
                self.say(between + "".join(f"{n:>{wide}} = {self.plain(v)}\n" for n, v in zip(names, row)))
                between = "\n"
            return
        if mode == "insert":
            into = f"INSERT INTO {self.name(self.table)}" + (f"({','.join(map(self.name, names))})" if header else "")
            for row in rows:
                self.say(f"{into} VALUES({','.join(self.quoted(v, True) for v in row)});\n")
            return
        if mode == "html":
            import html

            line = lambda tag, cells: "<TR>" + "\n".join(f"<{tag}>{html.escape(c)}</{tag}>" for c in cells) + "\n</TR>\n"
            self.say(line("TH", names) if header else "")
            for row in rows:
                self.say(line("TD", map(self.plain, row)))
            return
        if mode == "quote":
            sep, title, cell = ",", self.quoted, self.quoted
        elif mode == "csv":
            title, cell = self.field, lambda v: self.nullvalue if v is None else self.field(self.plain(v))
        else:
            title, cell = str, self.plain
        if header:
            self.say(sep.join(map(title, names)) + self.row)
        for row in rows:
            self.say(sep.join(map(cell, row)) + self.row)

    def columns(self, names, rows):
        """box, table, markdown and column: as wide as the widest of each, a cell of several lines on several."""
        if not rows:
            return
        cells = [[cell.split("\n") for cell in row] for row in rows]
        wide = [max(len(name), *(len(line) for row in cells for line in row[n])) for n, name in enumerate(names)]
        tall = any(len(cell) > 1 for row in cells for cell in row)
        if self.mode == "column":
            left, gap, right, ruled = "", "  ", "", "\n" if tall else ""
            if self.header:
                self.say(gap.join(n.ljust(w) for n, w in zip(names, wide)) + "\n" + gap.join("-" * w for w in wide) + "\n")
        else:
            box = self.mode == "box"
            bar = "│" if box else "|"
            left, gap, right = f"{bar} ", f" {bar} ", f" {bar}"
            rule = lambda a, b, c: a + b.join(("─" if box else "-") * (w + 2) for w in wide) + c + "\n"
            if self.mode != "markdown":
                self.say(rule(*("┌┬┐" if box else "+++")))
            self.say(left + gap.join(" " * ((w - len(n)) // 2) + n + " " * ((w - len(n) + 1) // 2) for n, w in zip(names, wide)) + right + "\n")
            middle = rule(*("├┼┤" if box else "|||" if self.mode == "markdown" else "+++"))
            self.say(middle)
            ruled = middle if tall and self.mode != "markdown" else ""
        for k, row in enumerate(cells):
            for line in range(max(map(len, row))):
                self.say(left + gap.join((cell[line] if line < len(cell) else "").ljust(w) for cell, w in zip(row, wide)) + right + "\n")
            if k < len(cells) - 1 or self.mode == "column":
                self.say(ruled if k < len(cells) - 1 else "")
        if self.mode in ("box", "table"):
            self.say(rule(*("└┴┘" if box else "+++")))

    # ------------------------------------------------- commands with a dot

    def dot(self, line):
        """One of them. False if it could not be done; one that is the real one's and not here ends everything, as
        what comes after it may be counting on it."""
        words = []
        for m in re.finditer(r"""'([^']*)'?|"((?:[^"\\]|\\.)*)"?|(\S+)""", line[1:]):
            words.append(m[1] if m[1] is not None else m[3] if m[3] is not None else re.sub(r"\\(.)", lambda c: {"n": "\n", "t": "\t", "r": "\r"}.get(c[1], c[1]), m[2]))
        word, args = (words[0], words[1:]) if words else ("", [])
        known = {"header": "headers", "indices": "indexes", "save": "backup", "exit": "quit"}
        called = getattr(self, "dot_" + known.get(word, word), None)
        try:
            if called:
                return called(args) is not False
        except (self.sqlite.Error, OSError) as e:
            complain("Error", str(e))
            return False
        finally:
            self.out.flush()
        complain("sqlite3", f".{word} is not here. .help says which are")
        if word in ("archive", "auth", "cd", "changes", "clone", "crlf", "dbconfig", "dbinfo", "echo", "eqp", "excel", "expert", "explain", "filectrl", "fullschema", "import", "limit", "lint",
                    "load", "log", "nonce", "parameter", "progress", "recover", "scanstats", "selftest", "session", "sha3sum", "shell", "show", "stats", "system", "timeout", "timer", "trace",
                    "vfsinfo", "vfslist", "vfsname", "width"):
            raise Leave(1)
        return False

    def usage(self, text):
        complain("Usage", text)
        return False

    def dot_help(self, args):
        self.say(self.HELP + "\n")

    def dot_quit(self, args):
        raise Leave(int(args[0]) if args and args[0].isdigit() else 0)

    def dot_bail(self, args):
        self.bail = args[:1] in (["on"], ["1"], ["yes"])

    def dot_print(self, args):
        self.say(" ".join(args) + "\n")

    def dot_headers(self, args):
        if len(args) != 1:
            return self.usage(".headers on|off")
        self.header = args[0].lower() in ("on", "yes", "1", "true")

    def dot_nullvalue(self, args):
        if len(args) != 1:
            return self.usage(".nullvalue STRING")
        self.nullvalue = args[0]

    def dot_separator(self, args):
        if not 1 <= len(args) <= 2:
            return self.usage(".separator COL ?ROW?")
        self.separator = args[0]
        self.row = args[1] if len(args) > 1 else self.row

    def dot_mode(self, args):
        if not args:
            return self.say(f"current output mode: {self.mode}\n")
        found = [mode for mode in self.MODES if mode.startswith(args[0].rstrip("s") if args[0] in ("columns", "lines") else args[0])]
        if not found:
            return self.usage(f".mode MODE: one of {' '.join(self.MODES)}")
        if found[0] in ("ascii", "qbox", "tcl") or args[1:2] and args[1].startswith("-"):
            complain("sqlite3", f".mode {' '.join(args)} is not here")
            raise Leave(1)
        self.mode_as(found[0], typed=True)
        self.table = args[1] if len(args) > 1 else "table"

    def mode_as(self, mode, typed=False):
        """A mode, and the separators it brings. Asked for with a dot, CSV's lines end as CSV's do, and columns have names."""
        self.mode, self.row = mode, "\r\n" if mode == "csv" and typed else "\n"
        self.separator = {"csv": ",", "tabs": "\t", "list": "|"}.get(mode, self.separator)
        if mode == "column" and typed and self.header is None:
            self.header = True

    def to(self, name):
        if self.out is not sys.stdout.buffer:
            self.out.close()
        self.out, self.once = sys.stdout.buffer, False
        if name and name != "stdout":
            self.out = open(name, "wb")

    def dot_output(self, args):
        if args and args[0].startswith(("|", "-")):
            complain("sqlite3", f".output {args[0]} is not here")
            raise Leave(1)
        self.to(args[0] if args else None)

    def dot_once(self, args):
        if not args:
            return self.usage(".once FILE")
        self.dot_output(args)
        self.once = True

    def dot_read(self, args):
        return self.source(args[0]) if args else self.usage(".read FILE")

    def dot_open(self, args):
        self.db.close()
        self.open(args[-1] if args else ":memory:")

    def dot_databases(self, args):
        for _, name, path in self.db.execute("pragma database_list"):
            mode = "r/o" if self.readonly else "r/w"
            self.say(f'{name}: {path or chr(34) * 2} {mode}\n')

    def dot_backup(self, args):
        if not args:
            return self.usage(".backup FILE")
        with self.sqlite.connect(args[-1]) as other:
            self.db.backup(other)
        other.close()

    def dot_restore(self, args):
        if not args or not os.path.isfile(args[-1]):
            complain("Error", f'cannot open "{args[-1] if args else ""}"')
            return False
        other = self.sqlite.connect(args[-1])
        other.backup(self.db)
        other.close()

    def dot_tables(self, args):
        rows = self.db.execute("select name from sqlite_master where type in ('table','view') and name not like 'sqlite__%' escape '_' and name like ? order by 1", (args[0] if args else "%",))
        names = [name for name, in rows]
        wide = max(map(len, names), default=0)
        across = max(1, 80 // (wide + 2))
        down = -(-len(names) // across)
        for k in range(down):
            self.say("  ".join(name.ljust(wide) for name in names[k::down]) + "\n")

    def dot_indexes(self, args):
        for name, in self.db.execute("select name from sqlite_master where type = 'index' and tbl_name like ? order by 1", (args[0] if args else "%",)):
            self.say(name + "\n")

    @staticmethod
    def made(sql):
        """A table whose name is in quotes is made only if it is not there, as the real one writes it."""
        return re.sub(r"^CREATE TABLE (?=['\"])", "CREATE TABLE IF NOT EXISTS ", sql)

    def dot_schema(self, args):
        args = [a for a in args if not a.startswith("-")]
        for kind, name, sql in self.db.execute("select type, name, sql from sqlite_master where sql is not null and tbl_name like ? order by rowid", (args[0] if args else "%",)).fetchall():
            about = ""
            if kind == "view":
                about = f"\n/* {self.name(name)}({','.join(self.name(row[1]) for row in self.db.execute(f'pragma table_info({self.quoted(name)})'))}) */"
            self.say(self.made(sql) + about + ";\n")

    def dot_dump(self, args):
        self.say("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n")
        wanted = [name for name in args if not name.startswith("-")] or ["%"]
        which = "(" + " or ".join(["name like ?"] * len(wanted)) + ")"
        for name, sql in self.db.execute(f"select name, sql from sqlite_master where type = 'table' and {which} order by tbl_name = 'sqlite_sequence', rowid", wanted).fetchall():
            if name == "sqlite_sequence":
                self.say("DELETE FROM sqlite_sequence;\n")
            elif name.startswith("sqlite_stat"):
                self.say("ANALYZE sqlite_schema;\n")
            else:
                self.say(self.made(sql) + ";\n")
            for row in self.db.execute(f'select * from "{name.replace(chr(34), chr(34) * 2)}"'):
                self.say(f"INSERT INTO {self.name(name)} VALUES({','.join(self.quoted(v, True) for v in row)});\n")
        for sql, in self.db.execute(f"select sql from sqlite_master where sql is not null and type in ('index','trigger','view') and {which} order by type collate nocase desc", wanted):
            self.say(sql + ";\n")
        self.say("COMMIT;\n")

    def dot_import(self, args):
        import csv

        sep, skip, names = self.separator, 0, []
        args = iter(args)
        for a in args:
            if a in ("--csv", "-csv"):
                sep = ","
            elif a in ("--skip", "-skip"):
                skip = int(next(args, "0"))
            elif a.startswith(("-", "|")):
                complain("sqlite3", f".import {a} is not here")
                raise Leave(1)
            else:
                names.append(a)
        if len(names) != 2:
            return self.usage(".import [--csv] [--skip N] FILE TABLE")
        if len(sep) != 1:
            complain("Error", "the separator of what is imported has to be one character")
            return False
        path, table = names
        csv.field_size_limit(2 ** 31 - 1)
        into = '"' + table.replace('"', '""') + '"'
        with open(path, newline="", encoding="utf-8", errors="surrogateescape") as f:
            rows = csv.reader(f, delimiter=sep)
            for _ in range(skip):
                next(rows, None)
            there = [row[1] for row in self.db.execute(f"pragma table_info({self.quoted(table)})")]
            if not there:
                first = next(rows, None)
                if first is None:
                    complain("Error", f"{path} is empty")
                    return False
                same = lambda name: sum(other.lower() == name.lower() for other in first)
                there = [f"{name or '?'}_{n + 1}" if same(name) > 1 or not name else name for n, name in enumerate(first)]
                columns = ", ".join(f'"{name.replace(chr(34), chr(34) * 2)}" TEXT' for name in there)
                self.db.execute(f"CREATE TABLE {into}(\n{columns})")
            begun = not self.db.in_transaction
            if begun:
                self.db.execute("begin")
            for row in rows:
                if not row:
                    row = [""]
                if len(row) != len(there):
                    complain(path, f"line {rows.line_num}: expected {len(there)} columns but found {len(row)} - " + ("extras ignored" if len(row) > len(there) else "filling the rest with NULL"))
                    row = (row + [None] * len(there))[:len(there)]
                self.db.execute(f"insert into {into} values({','.join('?' * len(there))})", row)
            if begun:
                self.db.execute("commit")
        if self.row == "\r\n":
            self.row = "\n"    # as the real one leaves it


COMMANDS = {
    "rm": cmd_rm, "cp": cmd_cp, "mv": cmd_mv, "tar": cmd_tar, "dd": cmd_dd, "install": cmd_install,
    "chmod": cmd_chmod, "chown": cmd_chown, "chgrp": cmd_chgrp,
    "whoami": cmd_whoami, "logname": cmd_whoami, "groups": cmd_whoami, "id": cmd_id, "hostname": cmd_hostname,
    "timeout": cmd_timeout, "watch": cmd_watch,
    "file": cmd_file, "strings": cmd_strings, "column": cmd_column, "envsubst": cmd_envsubst,
    "shasum": cmd_shasum, "gunzip": cmd_gunzip, "uuidgen": cmd_uuidgen, "iconv": cmd_iconv,
    "dos2unix": cmd_dos2unix, "unix2dos": cmd_unix2dos,
    "tput": cmd_tput, "stty": cmd_stty, "bc": cmd_bc, "sqlite3": cmd_sqlite3,
}


def main(name, argv, commands=COMMANDS):
    try:
        code = commands[name](argv) or 0
        sys.stdout.flush()
    except Usage as e:
        complain(name, str(e))
        code = e.code
    except BrokenPipeError:
        # `| head`: box.py's main says why.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        code = 0
    raise SystemExit(code)
