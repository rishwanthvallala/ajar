#!/usr/bin/env python3
# manpages.py <man folder> <out>: the manual pages of the commands a pad has, out
# of Debian's packages. Unpacked, because the package they go in is compressed
# whole; a link is the page that says which other to read.
import gzip
import os
import re
import sys

src, out = sys.argv[1:]
RENAMED = {"original-awk": "awk", "lua5.4": "lua", "luac5.4": "luac", "python3.13": "python3"}
PERL = """perl perlcheat perlclass perldata perldebtut perldebug perldiag perldsc perlfaq perlform perlfunc perlintro
perlipc perllol perlmod perlnumber perlobj perlootut perlop perlopentut perlre perlrebackslash perlrecharclass perlref
perlreftut perlreref perlrequick perlretut perlrun perlsec perlstyle perlsub perlsyn perltie perltrap perlunicode
perluniintro perlvar""".split()
FORMATS = {"group", "hosts", "passwd", "locale", "terminfo", "elf", "nanorc", "proc"}
# Character sets, and what only a Linux kernel does.
NOT_HERE = re.compile(r"iso|latin|koi|cp12|armscii|tis|gitcvs|.*_namespaces|.*keyring|spufs|x25|ddp|netlink|rtnetlink"
                      r"|sock_diag|vsock|bpf|cgroups|cpuset|kernel_|landlock|bootparam")


def wanted(name, section):
    if name.startswith("x86_64-linux-gnu"):
        return False
    if name.startswith("perl"):
        return name in PERL
    if section == "5":
        return name in FORMATS or (name.startswith("git") and not name.startswith(("gitprotocol", "gitweb")))
    return section != "7" or not NOT_HERE.match(name)


def spelled(file):
    found = re.fullmatch(r"(.+)\.(\d)\w*(\.gz)?", file)
    return RENAMED.get(found[1], found[1]), found[2]


for folder in sorted(os.listdir(src)):
    os.makedirs(f"{out}/{folder}")
    # The out folder may be a Mac's, where `NAN.3` and `nan.3` are one file: a
    # page before a link to one, and only the first.
    here, taken = f"{src}/{folder}", set()
    for file in sorted(os.listdir(here), key=lambda f: (os.path.islink(f"{here}/{f}"), f)):
        path, (name, section) = f"{src}/{folder}/{file}", spelled(file)
        to = f"{out}/{folder}/{name}.{section}"
        if not wanted(name, section) or f"{name}.{section}".lower() in taken:
            continue
        if os.path.islink(path):
            other = spelled(os.path.basename(os.readlink(path)))
            if other == (name, section) or not wanted(*other):
                continue
            text = f".so man{other[1]}/{other[0]}.{other[1]}\n".encode()
        else:
            with (gzip.open if file.endswith(".gz") else open)(path, "rb") as page:
                # Debian's sections have letters after the number: `.2const`.
                text = re.sub(rb"^(\.so \S+\.\d)\w*(\.gz)?$", rb"\1", page.read(), flags=re.M)
        taken.add(f"{name}.{section}".lower())
        with open(to, "wb") as page:
            page.write(text)
# One that says to read a page that is not here says nothing.
for folder in os.listdir(out):
    for file in os.listdir(f"{out}/{folder}"):
        with open(f"{out}/{folder}/{file}", "rb") as page:
            other = re.match(rb"\.so (\S+)\n", page.read(300))
        if other and not os.path.exists(f"{out}/{other[1].decode()}"):
            os.remove(f"{out}/{folder}/{file}")
with open(f"{out}/man1/python.1", "w") as page:
    page.write(".so man1/python3.1\n")
