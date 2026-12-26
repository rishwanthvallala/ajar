"""That what is backed up can be brought back: the real relay and the real
Litestream, with litestream.yml as the box has it, against a stand-in for R2
(fake_r2.py). Under a minute, no network. Run by check.sh.

    check.py <ajar-relay> <litestream>
"""
import base64
import gzip
import http.server
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from fake_r2 import R2  # noqa: E402

RELAY, LITESTREAM = (str(Path(p).resolve()) for p in sys.argv[1:3])
DAY = 86400
failed = False


def ok(what, good, but=""):
    global failed
    failed |= not good
    print(("ok    " if good else "FAIL  ") + what + ("" if good else ": %s" % (but,)), flush=True)


def until(what, good, seconds=40):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if good():
                return
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(0.2)
    sys.exit("FAIL  %s, not in %d seconds" % (what, seconds))


# The locks setup-r2.sh asks for, read from it, so that this is a check of them.
setup = (HERE / "setup-r2.sh").read_text()
LOCKS = [(p, 28 * DAY) for p in re.search(r'^LOCKED="([^"]+)"', setup, re.M)[1].split()]
r2 = R2("key", "secret", "backups", LOCKS)

told = []


class Told(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        told.append((self.path, self.rfile.read(int(self.headers["content-length"])).decode()))
        self.send_response(200)
        self.end_headers()

    log_message = lambda *a: None


mail = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Told)
threading.Thread(target=mail.serve_forever, daemon=True).start()

scratch = tempfile.TemporaryDirectory()
root = Path(scratch.name)
data = root / "data"
(root / "web").mkdir()
(data / "pads").mkdir(parents=True)
env = {
    **os.environ,
    "AJAR_DATA": str(data),
    "STATE_DIRECTORY": str(root / "state"),
    "LITESTREAM": LITESTREAM,
    "LITESTREAM_SOCKET": str(root / "litestream.sock"),
    "AJAR_BACKUP_ENDPOINT": r2.endpoint,
    "AJAR_BACKUP_BUCKET": "backups",
    "AJAR_BACKUP_KEY_ID": "key",
    "AJAR_BACKUP_SECRET": "secret",
    "AJAR_BACKUP_PATIENCE": "0.01",
    "AJAR_WATCH_BACKUP_URL": "http://127.0.0.1:%d/ping" % mail.server_port,
}
running = []


def relay(where, port):
    log = open(root / ("relay-%d.log" % port), "w")
    running.append(subprocess.Popen(
        [RELAY, "--bind", "127.0.0.1:%d" % port, "--web", str(root / "web"), "--pad-dir", str(where / "pads"),
         "--accounts-db", str(where / "accounts.db")], stdout=log, stderr=log))
    until("the relay answers", lambda: urllib.request.urlopen("http://127.0.0.1:%d/healthz" % port).status == 200)
    return port


def file(port, pad, path, body=None):
    asked = urllib.request.Request("http://127.0.0.1:%d/api/pad/%s/files/%s" % (port, pad, path), body, method="PUT" if body is not None else "GET")
    try:
        with urllib.request.urlopen(asked) as answer:
            return answer.read()
    except urllib.error.HTTPError as e:
        return e.code


def backup(*words, **more):
    """backup.py, as its units run it. With `days`, at a time that far on."""
    ran = subprocess.run([sys.executable, str(HERE / "backup.py"), *map(str, words)], env={**env, **more}, capture_output=True, text=True)
    ran.said = ran.stdout + ran.stderr
    return ran


def litestream(where):
    log = open(root / "litestream.log", "a")
    running.append(subprocess.Popen([LITESTREAM, "replicate", "-config", str(HERE / "litestream.yml")], env={**env, "AJAR_DATA": str(where)}, stdout=log, stderr=log))
    until("litestream answers", lambda: os.path.exists(env["LITESTREAM_SOCKET"]))
    return running[-1]


def level(where=data):
    """Everything written until now is in the bucket."""
    for name in ("accounts.db", "pads/store.db"):
        ran = subprocess.run([LITESTREAM, "sync", "-socket", env["LITESTREAM_SOCKET"], "-wait", str(where / name)], capture_output=True, text=True)
        if ran.returncode:
            sys.exit("FAIL  litestream sync: " + ran.stdout + ran.stderr)


def blobs():
    return {k for k in r2.objects if k.startswith("blobs/")}


try:
    live = relay(data, 18787)
    picture = bytes(range(256)) * 40
    file(live, "first-pad", "notes.txt", "as it was, 1 — ✓\n".encode())
    file(live, "first-pad", "picture.png", picture)
    file(live, "second-pad", "main.py", b"print('kept')\n")
    copying = litestream(data)
    until("litestream copies both databases", lambda: {k.split("/")[1] for k in r2.objects if k.startswith("db/")} == {"accounts", "store"})
    level()

    ran = backup("copy")
    ok("the first copy sends every file and says all is well", len(blobs()) == 3 and told[-1:] == [("/ping", "all is well")], (ran.said, told))
    ran = backup("test")
    ok("and the test brings it back", ran.returncode == 0 and "2 pads and the 3 files" in ran.said, ran.said)
    sent = r2.class_a.get("PutObject", 0)
    os.remove(root / "state" / "sent.db")
    backup("copy")
    ok("a box that forgot what it sent does not send it again", not [k for m, k in r2.refused if k.startswith("blobs/")], r2.refused)
    backup("test")

    counts = [k for k in r2.objects if k.startswith("counts/")]
    held = json.loads(gzip.decompress(r2.objects[counts[0]][0])) if counts else {}
    ok("the usage counts are copied without the day's hashes or their key", set(held) == {"counts", "online"}, list(held))

    then = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 1))
    time.sleep(2)
    file(live, "first-pad", "notes.txt", b"as it was, 2\n")
    file(live, "third-pad", "new.txt", b"new\n")
    backup("copy")
    # And something typed between the last copy of the files and the end.
    file(live, "first-pad", "notes.txt", b"typed last\n")
    file(live, "third-pad", "last.txt", b"never copied\n")
    level()

    # ---- the disk is gone
    ran = backup("restore", root / "back")
    if ran.returncode:
        sys.exit("FAIL  the restore: " + ran.said)
    back = relay(root / "back", 18788)
    ok("restored, a relay opens it: text, bytes, and a pad made since",
       file(back, "first-pad", "picture.png") == picture and file(back, "second-pad", "main.py") == b"print('kept')\n" and file(back, "third-pad", "new.txt") == b"new\n",
       [file(back, "second-pad", "main.py"), file(back, "third-pad", "new.txt")])
    was = file(back, "first-pad", "notes.txt")
    ok("a file whose last words were not copied is as the version before, and named",
       was in (b"as it was, 2\n", "as it was, 1 — ✓\n".encode()) and "notes.txt in first-pad" in ran.said, (was, ran.said))
    ok("one that was never copied is not there, is named, and does not keep its pad shut",
       file(back, "third-pad", "last.txt") == 404 and "last.txt in third-pad" in ran.said, (file(back, "third-pad", "last.txt"), ran.said))
    ok("and it can be written in", isinstance(file(back, "first-pad", "notes.txt", b"on it goes\n"), bytes) and file(back, "first-pad", "notes.txt") == b"on it goes\n")

    # ---- and is copied from then on, into the same locked bucket
    copying.terminate()
    copying.wait()
    copying = litestream(root / "back")
    file(back, "second-pad", "main.py", b"print('after')\n")
    time.sleep(1)
    level(root / "back")
    ran = backup("copy", AJAR_DATA=str(root / "back"), STATE_DIRECTORY=str(root / "state-back"))
    ok("what is written after a restore is copied too", told[-1][1] == "all is well" and "ot being copied" not in ran.said, (ran.said, told[-1]))
    ran = backup("restore", root / "again", AJAR_DATA=str(root / "back"))
    if ran.returncode:
        ok("and comes back", False, ran.said)
    else:
        second = relay(root / "again", 18790)
        ok("and comes back", file(second, "second-pad", "main.py") == b"print('after')\n" and file(second, "first-pad", "notes.txt") == b"on it goes\n", (file(second, "second-pad", "main.py"), ran.said))
    copying.terminate()
    copying.wait()
    copying = litestream(data)
    time.sleep(1)
    level()

    # ---- a mistake, undone
    ran = backup("restore", root / "then", "--at", then)
    if ran.returncode:
        ok("as it was at a moment", False, ran.said)
    else:
        past = relay(root / "then", 18789)
        ok("as it was at a moment: the text of then, and no pad made after",
           file(past, "first-pad", "notes.txt") == "as it was, 1 — ✓\n".encode() and file(past, "third-pad", "new.txt") == 404, file(past, "first-pad", "notes.txt"))
    ran = backup("restore", root / "back")
    ok("a restore does not write over what is there", ran.returncode != 0 and "not empty" in ran.said, ran.said)

    # ---- who has the box has the key
    sys.argv[1:] = []
    os.environ.update({k: v for k, v in env.items() if k.startswith("AJAR_BACKUP")})
    import backup as tool

    bucket = tool.Bucket()
    before = dict(r2.objects)
    refused = 0
    for key in [k for k in before if "/0000/" not in k]:
        for method in ("DELETE", "PUT"):
            try:
                bucket.ask(method, key, body=b"" if method == "DELETE" else b"gone")
            except tool.Refused as e:
                refused += e.code == "ObjectLockedByBucketPolicy"
    kept = [k for k in before if "/0000/" not in k]
    ok("with the box's own key nothing copied can be deleted or written over", kept and refused == 2 * len(kept) and all(r2.objects.get(k) == before[k] for k in kept), refused)
    bucket.secret = "guessed"
    try:
        bucket.ask("GET", kept[0])
        ok("and with another there is no reading it", False)
    except tool.Refused as e:
        ok("and with another there is no reading it", e.status == 403, e)

    # ---- the months after
    backup("copy")
    backup("copy", LITESTREAM_SOCKET=str(root / "nobody"), AJAR_BACKUP_SKEW="60")
    backup("copy", LITESTREAM_SOCKET=str(root / "nobody"), AJAR_BACKUP_SKEW="700")
    ok("litestream not running is a mail after ten minutes, not at once",
       told[-2][1] == "all is well" and told[-1][0] == "/ping/fail" and "litestream does not answer" in told[-1][1], told[-2:])
    was = {k: r2.objects[k][1] for k in blobs()}
    r2.skew = 27 * DAY
    backup("copy", AJAR_BACKUP_SKEW=str(27 * DAY))
    same = {k: r2.objects[k][1] for k in blobs()} == was
    r2.skew = 29 * DAY
    backup("copy", AJAR_BACKUP_SKEW=str(29 * DAY))
    here = {"blobs/%s/%s" % (p.name[:2], p.name) for p in (data / "pads" / "blobs").glob("*/*")}
    again = {k for k in was if r2.objects[k][1] != was[k]}
    ok("a file still in use is sent again once its lock has run out, and no other", same and again == here & set(was) and again != set(was), (same, len(again), len(here), len(was)))
    r2.skew = 0

    # ---- being told
    told.clear()
    # Its own hours: ten minutes on, with the last test as fresh as it was.
    r2.down = True
    (data / "pads" / "blobs" / "ab").mkdir(exist_ok=True)
    (data / "pads" / "blobs" / "ab" / ("ab" * 32)).write_text('"one more"')
    backup("copy", AJAR_BACKUP_SKEW=str(29 * DAY + 60))
    backup("copy", AJAR_BACKUP_SKEW=str(29 * DAY + 900))
    r2.down = False
    ok("a bucket that does not answer is a mail after ten minutes, not at once",
       "pads' files are not being copied" not in told[0][1] and told[1][0] == "/ping/fail" and "pads' files are not being copied" in told[1][1], told)
    ok("and tests that stopped are one too", "not been tested for two days" in told[1][1], told)
    backup("test")
    os.remove(data / "pads" / "blobs" / "ab" / ("ab" * 32))
    key = next(k for k in here if k in r2.objects)
    data_, *rest = r2.objects[key]
    r2.objects[key] = (b'"' + b"x" * (len(data_) - 2) + b'"', *rest)
    ran = backup("test")
    backup("copy")
    ok("a copy that is not what it was fails the test, and is one", ran.returncode != 0 and "not what it was" in told[-1][1], (ran.said, told[-1]))
    del r2.objects[key]
    for p in (data / "pads" / "blobs").glob("*/*"):
        os.utime(p, (time.time() - 3600,) * 2)
    ran = backup("test")
    ok("so does one that is missing", ran.returncode != 0 and "not in the bucket" in ran.said, ran.said)

    errors = [l for l in (root / "litestream.log").read_text().splitlines() if "level=ERROR" in l or "level=WARN" in l]
    # While the bucket was down it said so, which is right.
    errors = [l for l in errors if "503" not in l and "ServiceUnavailable" not in l]
    ok("litestream had nothing to say against its settings", not errors, "\n".join(errors[:5]))
finally:
    for process in running:
        process.terminate()
    for process in running:
        process.wait()
sys.exit(failed)
