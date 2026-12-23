#!/usr/bin/env python3
"""The commands the pad adds to its shell, held to what the real ones do.

    python3 pad/scripts/tools-check.py             every line, in some seconds
    python3 pad/scripts/tools-check.py tar 'cp -r'  one section, and the lines with that in them
    python3 pad/scripts/tools-check.py --record    ask the real tools again (podman, or CONTAINER=docker)

tools-check.txt is a list of shell lines, as a person types them, each run in a
folder of its own by bash with pad/src/tools first on PATH. What the real tool
does with the same line — its status, what it prints, what it leaves in the
folder — is in tools-check.json, recorded from a Debian container, so this
needs neither one, nor a browser, nor the network: Python 3.12 or later and
bash. `curl` and `wget` ask a server here, in place of the page.

It began on 23 December 2026, when a review ran a thousand lines through both
and found `cp -r src/. dst` making `dst/src`, `curl -f -o` emptying a file at a
404 and `dos2unix *` breaking pictures, each with nothing said. A line that
goes wrong belongs here before it is mended.

What a tool says on stderr is only held to being something or nothing: the
words are the pad's own. What the sandbox alone can show — a pipe, a device, a
script on PATH — is in shell-check.mjs.
"""

import bz2
import gzip
import hashlib
import io
import json
import lzma
import os
import pty
import re
import select
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.join(HERE, "..", "src", "tools")
CASES, RECORD = os.path.join(HERE, "tools-check.txt"), os.path.join(HERE, "tools-check.json")
IMAGE = os.environ.get("IMAGE", "docker.io/library/debian:13-slim")
PACKAGES = "python3 procps zip unzip sqlite3 tree bc bsdextrautils xxd ncal gettext-base dos2unix less curl wget file binutils xz-utils bzip2 patch nano libdigest-sha-perl jq nodejs php-cli gawk"
MANY = min(12, (os.cpu_count() or 4))


# ------------------------------------------------------------- the lines


class Case:
    """A line, and what tools-check.txt says of it: how it is written is there."""

    def __init__(self, section, setup, line):
        self.section, self.setup, self.loose, self.line = section, setup, (), line
        if line.startswith("~"):
            said, self.line = line[1:].split(" ", 1)
            self.loose = said.split(",")
        self.said, self.status = None, 0    # for one of the pad's own: what it says, and its status
        self.key = f"{setup} ;; {self.line}" if setup else self.line


def cases():
    found, section, setup = [], "", ""
    with open(CASES, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if not line or line.startswith("#"):
                continue
            if line.startswith("== "):
                section, setup = line[3:], ""
            elif line.startswith("@ "):
                setup = line[2:]
            elif line.startswith(">"):
                found[-1].said = (found[-1].said or "") + line[2:] + "\n"
            elif line.startswith("? "):
                found[-1].said, found[-1].status = found[-1].said or "", int(line[2:])
            else:
                found.append(Case(section, setup, line))
    return found


# -------------------------------------------------- what is in the folder


def content(data):
    """A file as what is in it: an archive's bytes differ from tool to tool."""
    if data[:4] in (b"PK\x03\x04", b"PK\x05\x06"):
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                return ["zip", sorted([i.filename if i.flag_bits & 0x800 else i.filename.encode("cp437").decode("utf-8", "replace"), "" if i.flag_bits & 1 else content(z.read(i))] for i in z.infolist())]
        except (zipfile.BadZipFile, OSError):
            pass
    for kind, start, undo in (("gz", b"\x1f\x8b", gzip.decompress), ("bz2", b"BZh", bz2.decompress), ("xz", b"\xfd7zXZ", lzma.decompress)):
        if data.startswith(start):
            try:
                return [kind, content(undo(data))]
            except (OSError, EOFError, ValueError, lzma.LZMAError):
                break
    if data[257:262] == b"ustar":
        try:
            with tarfile.open(fileobj=io.BytesIO(data)) as t:
                return ["tar", sorted([m.name + "/" * m.isdir(), f"-> {m.linkname}" if m.issym() else content(t.extractfile(m).read()) if m.isfile() or m.islnk() else ""] for m in t)]
        except tarfile.TarError:
            pass
    if data.startswith(b"SQLite format 3\0"):
        with tempfile.NamedTemporaryFile() as f:
            f.write(data)
            f.flush()
            db = sqlite3.connect(f.name)
            db.text_factory = bytes
            quoted = lambda name: '"' + name.decode().replace('"', '""') + '"'
            said = [sql.decode() for sql, in db.execute("select sql from sqlite_master where sql is not null order by rowid")]
            said += [f"{name.decode()}: {row!r}" for name, in db.execute("select name from sqlite_master where type = 'table' order by rowid") for row in db.execute(f"select * from {quoted(name)}")]
            db.close()
            return ["sqlite", said]
    text = data.decode("utf-8", "surrogateescape")
    return text if len(text) < 1500 else f"{len(data)} bytes, {hashlib.sha256(data).hexdigest()[:16]}"


def folder(top):
    found = {}
    for path, folders, files in os.walk(top):
        for name in folders + files:
            full = os.path.join(path, name)
            rel = os.path.relpath(full, top)
            if os.path.islink(full):
                found[rel] = f"-> {os.readlink(full)}"
            elif os.path.isdir(full):
                found[rel] = "a folder"
            elif os.path.isfile(full):
                with open(full, "rb") as f:
                    found[rel] = content(f.read())
    return found


# ---------------------------------------------------------- running one


class Site(BaseHTTPRequestHandler):
    """What `curl` and `wget` ask, at $U."""

    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def answer(self, status, body, **headers):
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        sent = self.rfile.read(length)
        if path.startswith("/404"):
            self.answer(404, b"not here\n")
        elif path.startswith("/503"):
            self.answer(503, b"busy\n")
        elif path.startswith("/latest"):
            self.answer(302, b"", Location="/blob/abc123")
        elif path.startswith("/named"):
            self.answer(200, b"named\n", Content_Disposition='attachment; filename="given.txt"')
        elif path.startswith("/login"):
            self.answer(200, b"in\n", Set_Cookie="sid=42; Path=/")
        elif path.startswith("/echo"):
            kind = re.sub(r"boundary=.*", "boundary=B", self.headers.get("Content-Type") or "")
            asked = [f"{n}: {self.headers[n]}" for n in ("X-A", "Cookie", "Range", "Authorization") if self.headers[n]]
            sent = re.sub(rb"-{6,}\w+", b"--B", sent)
            self.answer(200, "\n".join([f"{self.command} {self.path}", kind if sent else "", *asked, ""]).encode() + sent + b"\n")
        else:
            self.answer(200, f"body of {self.path}\n".encode(), Content_Type="text/plain", X_One="1")

    do_POST = do_PUT = do_HEAD = do_DELETE = do_PATCH = do_GET


STAND_IN = '''"""The page's half of _padfetch, for want of a page: Python's own http."""
import urllib.error, urllib.request


class Unanswered(Exception):
    pass


class Failed(Exception):
    def __init__(self, message, code=7):
        super().__init__(message)
        self.code = code


class Answer:
    pass


class Stay(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


def fetch(url, method="GET", headers=(), body=None, timeout=None, follow=True):
    ask = urllib.request.Request(url, data=body, method=method)
    for name, value in headers:
        ask.add_header(name, value)
    if body is not None and not ask.has_header("Content-type"):
        ask.add_header("Content-type", "")
    try:
        got = urllib.request.build_opener(*([] if follow else [Stay()])).open(ask, timeout=timeout or 20)
    except urllib.error.HTTPError as e:
        got = e
    except TimeoutError as e:
        raise Failed(str(e), 28)
    except OSError as e:
        raise Failed(str(e), 7)
    answer = Answer()
    answer.status, answer.reason, answer.url = got.status, got.reason, got.url
    answer.redirected, answer.headers, answer.dropped, answer.body = got.url != url, list(got.headers.items()), [], got.read()
    return answer
'''


# In place of the runtime, which hands a program its arguments as lines.
SPLIT = """#!/bin/bash -p
args=()
for a; do while [[ $a == *$'\\n'* ]]; do args+=("${a%%$'\\n'*}"); a=${a#*$'\\n'}; done; args+=("$a"); done
set -- "${args[@]}"
"""
# And of `terminals`, a program for the sandbox.
TERMINALS = """#!/bin/sh
r=0
[ -c /dev/stdin ] && r=1
[ -c /dev/stdout ] && r=$((r + 2))
[ -c /dev/stderr ] && r=$((r + 4))
exit $r
"""


class Shell:
    """commands.ts's own functions and scripts, taken from it as they are."""

    def __init__(self, lib):
        self.lib = lib
        with open(os.path.join(TOOLS, "..", "commands.ts"), encoding="utf-8") as f:
            self.source = f.read()

    def text(self, found, name=""):
        """A template literal, with what it is given here in it."""
        said = found[1].replace("${LIB}", self.lib).replace("${NOT_FOUND}", "").replace("${name}", name)
        said = re.sub(r'\$\{name === "(\w+)" \? "" : 1\}', lambda m: "" if m[1] == name else "1", said)
        return re.sub(r"\\(.)", r"\1", said)

    def functions(self):
        return self.text(re.search(r"const FUNCTIONS = `(.*?)\n`;", self.source, re.S)) + "\n"

    def names(self):
        return re.search(r"for __n in ([^;]*);", self.source)[1].split()

    def scripts(self):
        script = {"sudo": r"\n  sudo: `(.*?)`,\n", "bash": r'\["bash", "sh"\]\.map\(\(name\) => \[name, `(.*?)`\]'}
        found = {name: self.text(re.search(asked, self.source, re.S)) for name, asked in script.items()}
        gzip_ = re.search(r'SCRIPTS\[name\] = `(.*?)`;\n', self.source, re.S)
        return {**found, "sh": found["bash"], **{name: self.text(gzip_, name) for name in ("gzip", "gunzip", "zcat")}}


class Bench:
    """The commands on a PATH, and a folder for each line. `real`: the machine's own commands."""

    def __init__(self, real=False):
        self.real = real
        self.top = os.path.realpath(tempfile.mkdtemp(prefix="tools-check-"))
        self.lib, self.bin = os.path.join(self.top, "lib"), os.path.join(self.top, "bin")
        server = ThreadingHTTPServer(("127.0.0.1", 0), Site)
        server.handle_error = lambda *_: None    # a curl that has what it wanted hangs up
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.host = f"127.0.0.1:{server.server_port}"
        self.path = "/usr/bin:/bin"
        if not real:
            shutil.copytree(TOOLS, self.lib, ignore=shutil.ignore_patterns("__pycache__"))
            self.shell()
            with open(os.path.join(self.lib, "_padfetch.py"), "w") as f:
                f.write(STAND_IN)
            os.mkdir(self.bin)
            os.mkdir(os.path.join(self.top, "site"))
            shutil.move(os.path.join(self.lib, "sitecustomize.py"), os.path.join(self.top, "site"))
            for name in self.commands():
                file = os.path.join(self.bin, name)
                with open(file, "w") as f:
                    f.write(f'#!/bin/sh\nexec "{sys.executable}" "{self.lib}/run.py" "$0" "$@"\n')
                os.chmod(file, 0o755)
            self.path = f"{self.bin}:{self.path}"
            for name in ("find", "sort", "tail", "curl", "mv", "edit"):  # compiled once, before many ask at once
                subprocess.run([os.path.join(self.bin, name), "--help"], capture_output=True, stdin=subprocess.DEVNULL)
        self.count = 0

    def write(self, path, text):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(path, 0o755)

    def shell(self):
        """What a bash of the pad's is given, with programs that take their arguments as the sandbox's do."""
        shell = Shell(self.lib)
        for name in ("lines.sh", "sitecustomize.py", "cxx.py"):
            path = os.path.join(self.lib, name)
            with open(path, encoding="utf-8") as f:
                text = f.read()
            self.write(path, text.replace("/tmp/.pad", f"{self.top}/pad").replace("/ajar/lib", self.lib).replace("/tmp/.cxx", f"{self.top}/cxx").replace("/usr/bin/rm", "/bin/rm"))
        os.mkdir(os.path.join(self.top, "pad"))
        self.write(f"{self.top}/cxx/uncaught.o", "")    # or it would be made first
        self.write(f"{self.lib}/functions.sh", shell.functions())
        self.write(f"{self.lib}/terminals", TERMINALS)
        split = f"{self.top}/split"
        for name, text in shell.scripts().items():
            text = text.replace("/usr/bin/python3", sys.executable).replace("/usr/bin/", f"{split}/").replace("/bin/bash ", f"{split}/bash ")
            self.write(f"{self.top}/sh/{name}", f"{SPLIT}{text}\n")
        for name in shell.names() + ["gzip", "gunzip", "zcat"]:
            program = sys.executable if name in ("python", "python3") else shutil.which(name, path="/usr/bin:/bin") or shutil.which(name)
            if name in self.commands():
                program = f'{sys.executable} {self.lib}/run.py {name}'
            if program:
                self.write(f"{split}/{name}", f'{SPLIT}exec {program} "$@"\n')

    @staticmethod
    def commands():
        """commands.ts's own list, and `cp` and `rm`, which its wrappers send here when it matters."""
        with open(os.path.join(TOOLS, "..", "commands.ts"), encoding="utf-8") as f:
            listed = re.search(r"PYTHON_COMMANDS = \[(.*?)\] as const", f.read(), re.S)[1]
        return ["cp", "rm", "g++", *re.findall(r'"([^"]+)"', re.sub(r"//[^\n]*", "", listed))]

    def close(self):
        shutil.rmtree(self.top, ignore_errors=True)

    def place(self, setup, section=""):
        self.count += 1
        top = os.path.join(self.top, f"w{self.count}")
        where = os.path.join(top, "w")
        os.makedirs(where)
        env = {"PATH": "/usr/bin:/bin", "HOME": top, "LANG": "C.UTF-8", "TZ": "UTC", "TERM": "xterm-256color", "U": f"http://{self.host}", "LC_ALL": "C.UTF-8",
               "SITE": os.path.join(self.top, "site") + ":" + self.lib, "PY": sys.executable, "PYTHONDONTWRITEBYTECODE": "1" if self.real else "", "COPYFILE_DISABLE": "1",
               "XDEBUG_MODE": "off"}   # a PHP with Xdebug on, as GitHub's machines have, prints var_dump its own way
        if setup:
            subprocess.run(["bash", "-c", setup], cwd=where, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=30)
        env["PATH"] = self.path
        if section == "shell" and not self.real:
            env.update(PATH=f"{self.top}/sh:{self.top}/split:/usr/bin:/bin", BASH_ENV=f"{self.lib}/functions.sh", PYTHONPATH=env["SITE"])
        return where, env

    def run(self, setup, line, section=""):
        where, env = self.place(setup, section)
        before = folder(where)
        child = subprocess.Popen(["bash", "-c", line], cwd=where, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            out, err = child.communicate(timeout=30)
            status = child.returncode
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            out, err = child.communicate()
            status = "did not end"
        after = folder(where)
        shutil.rmtree(os.path.dirname(where), ignore_errors=True)

        def plain(value):
            return json.loads(json.dumps(value).replace(where, "/W").replace(self.host, "HOST"))

        said = content(out)
        return plain({
            "status": status,
            "out": said,
            "err": bool(err.strip()),
            "files": {k: after.get(k) for k in sorted({*before, *after}) if before.get(k) != after.get(k)},
        }), err.decode("utf-8", "replace")


# ------------------------------------------------------------------ nano

CTRL = {f"^{c}": bytes([ord(c) - 64]) for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ"}
KEYS = {"<right>": b"\x1b[C", "<down>": b"\x1b[B", "<up>": b"\x1b[A", "<end>": b"\x1b[F", "<home>": b"\x1b[H", "<c-right>": b"\x1b[1;5C", "<c-left>": b"\x1b[1;5D",
        "<s-right>": b"\x1b[1;2C", "<f5>": b"\x1b[15~", "<del>": b"\x1b[3~", "<enter>": b"\r", "<tab>": b"\t", "<bs>": b"\x7f", **CTRL}


def nano(bench, setup, line):
    """`nano t.txt` on a terminal: `keys | keys`, what they left in the file, and whether it ended."""
    args, typed = line.split(" :: ")
    where, env = bench.place(setup)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(where)
        os.execvpe("nano", ["nano", *args.split()], env)
    import fcntl
    import struct
    import termios

    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    screen = b""

    def read(quiet, most):
        """Until nothing has come for `quiet`; whether it has gone."""
        nonlocal screen
        until, last = time.time() + most, time.time()
        while time.time() < until and time.time() - last < quiet:
            if select.select([fd], [], [], 0.02)[0]:
                try:
                    got = os.read(fd, 65536)
                except OSError:
                    return True
                if not got:
                    return True
                screen, last = screen + got, time.time()
        return False

    begun = time.time()
    while not re.search(rb"\x1b\[\?1049h", screen) and time.time() - begun < 20:
        if read(0.05, 0.5):
            break
    gone = read(0.3, 3)
    for key in re.findall(r"<[a-z0-9-]+>|\^[A-Z]|.", typed):
        if gone:
            break
        os.write(fd, KEYS.get(key, key.encode()))
        gone = read(0.06, 1)
    gone = gone or read(1, 3)
    ended = os.waitpid(pid, os.WNOHANG)[0] != 0
    if not ended and gone:
        os.waitpid(pid, 0)
        ended = True
    if not ended:
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
    os.close(fd)
    left = {k: v for k, v in folder(where).items() if not k.endswith(("~", ".save", ".swp"))}
    shutil.rmtree(os.path.dirname(where), ignore_errors=True)
    return {"ended": ended, "files": left}, screen.decode("utf-8", "replace")


# ------------------------------------------------------------------- main


def ask(bench, wanted):
    def one(case):
        return nano(bench, case.setup, case.line) if case.section == "nano" else bench.run(case.setup, case.line, case.section)

    with ThreadPoolExecutor(MANY) as pool:
        yield from zip(wanted, pool.map(one, wanted))


def record():
    engine = os.environ.get("CONTAINER", "podman")
    repo = os.path.realpath(os.path.join(HERE, "..", ".."))
    script = f"apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends {PACKAGES} >/dev/null 2>&1; python3 /repo/pad/scripts/tools-check.py --real"
    said = subprocess.run([engine, "run", "--rm", "-v", f"{repo}:/repo:ro", IMAGE, "sh", "-c", script], stdout=subprocess.PIPE, check=True).stdout
    keep(said)


def keep(said):
    answers = json.loads(said)
    with open(RECORD, "w", encoding="utf-8") as f:
        f.write("{\n" + ",\n".join(f"{json.dumps(k)}: {json.dumps(v, sort_keys=True)}" for k, v in answers.items()) + "\n}\n")
    print(f"  {len(answers)} lines recorded")


def main(argv):
    os.umask(0o022)   # the recording's: `tree -p` and `tar tv` print what a file was made with
    if argv == ["--record"]:
        return record()
    if argv == ["--keep"]:
        return keep(sys.stdin.read())
    everything = list(cases())
    if argv == ["--real"]:
        bench = Bench(real=True)
        answers = {case.key: got for case, (got, _) in ask(bench, [c for c in everything if c.said is None])}
        bench.close()
        json.dump(answers, sys.stdout)
        return 0
    with open(RECORD, encoding="utf-8") as f:
        real = json.load(f)
    named = {c.section for c in everything}
    wanted = [c for c in everything if not argv or any(a == c.section if a in named else a in c.line for a in argv)]
    # These three are not on every machine, and the rest of `shell` does not need them.
    lacking = {name for name in ("jq", "node", "php") if not shutil.which(name)}
    skipped = [c for c in wanted if c.section == "shell" and lacking.intersection(re.findall(r"\w+", c.line)) or "linux" in c.loose and sys.platform != "linux"]
    wanted = [c for c in wanted if c not in skipped]
    bench = Bench()
    failed = 0
    try:
        for case, (got, err) in ask(bench, wanted):
            want = real.get(case.key)
            wrong = []
            if case.said is not None and case.section == "nano":
                want = {"ended": True, "files": json.loads(case.said)}
            elif case.said is not None:
                want = {"status": case.status, "out": case.said}
                got = {"status": got["status"], "out": got["out"] + err}
            if want is None:
                wrong = ["it is not in tools-check.json: --record"]
            else:
                for what in want:
                    if what not in case.loose and got.get(what) != want[what]:
                        wrong.append(f"{what}: {json.dumps(got.get(what))[:700]}\n       real: {json.dumps(want[what])[:700]}")
            if "Traceback (most recent call last)" in err and "Traceback" not in (case.said or ""):
                wrong.append("a traceback")
            if wrong:
                failed += 1
                print(f"  FAIL [{case.section}] {case.line}" + (f"\n       after: {case.setup}" if case.setup else ""))
                for w in wrong:
                    print(f"       {w}")
                if err.strip() and case.section != "nano":
                    print("       stderr: " + err.strip()[-400:].replace("\n", "\n               "))
    finally:
        bench.close()
    if skipped:
        print(f"  {len(skipped)} lines are left out, for what is not here: {', '.join(sorted(lacking) + ['Linux'] * (sys.platform != 'linux'))}")
    print(f"\n  {failed} of {len(wanted)} lines are not as the real tools have them" if failed else f"  the pad's commands do what the real ones do, on {len(wanted)} lines")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
