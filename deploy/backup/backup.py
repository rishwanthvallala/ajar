#!/usr/bin/python3
"""The backups beside Litestream's: the pads' files, the usage counts, the test
that all of it can be brought back, and the bringing back.

    backup.py copy              every minute (ajar-backup.timer): what is new, and
                                whether everything is well, told to healthchecks.io
    backup.py test              once a day (ajar-backup-test.timer): restore the
                                databases, and look for every file they name
    backup.py restore <dir>     bring everything back into an empty <dir>, as
        [--at 2026-12-26T09:30:00Z]    it was then, or as it was last

Litestream (litestream.yml) copies the two databases as they change. What a
file in a pad says is not in them but beside them, in blobs/, each named by the
hash of what is in it and never changed, so copying one once is copying it.

The bucket is Cloudflare R2's, with a lock of 28 days on everything here and a
rule that deletes a file 65 days after it was last sent: whoever has this box,
and with it the key, can stop the copies but not take away the last month's. So
a file still in use is sent again when its lock runs out, which starts both
over, and one that is not goes by itself, at least 37 days after it was deleted
here, by when no database that is kept (30 days) names it.

Nothing here but Python's own library, and what is kept is plain: SQLite files,
and the files as the relay stores them. Settings: /etc/ajar/backup.env.
docs/dev/operations.md, "The backups", is how it is set up and used.
"""
import concurrent.futures
import datetime
import gzip
import hashlib
import hmac
import http.client
import json
import os
import random
import re
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

DAY = 86400
LOCKED = 28 * DAY  # the bucket's lock (setup-r2.sh); a file is sent again after it
HERE = Path(__file__).resolve().parent
DATA = Path(os.environ.get("AJAR_DATA", "/var/lib/ajar"))
STATE = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/ajar-backup"))
LITESTREAM = os.environ.get("LITESTREAM", "/usr/local/bin/litestream")
CONFIG = os.environ.get("LITESTREAM_CONFIG", str(HERE / "litestream.yml"))
SOCKET = os.environ.get("LITESTREAM_SOCKET", "/run/ajar-litestream/litestream.sock")
DATABASES = {"accounts": "accounts.db", "store": "pads/store.db"}
# What one run may send of files whose lock ran out: everything was first sent
# on one day, and would otherwise all be sent again on one.
AGAIN_BYTES = 200 << 20
FREE = 10e9  # bytes R2 keeps for nothing


class Wrong(Exception):
    """What a person is told, as it is."""


class Refused(Exception):
    def __init__(self, status, code, what):
        super().__init__("%s: %s %s" % (what, status, code))
        self.status, self.code = status, code


class Bucket:
    """The four requests this needs of S3's API, signed as AWS's version 4."""

    def __init__(self):
        try:
            self.endpoint = urllib.parse.urlsplit(os.environ["AJAR_BACKUP_ENDPOINT"])
            self.name = os.environ["AJAR_BACKUP_BUCKET"]
            self.key = os.environ["AJAR_BACKUP_KEY_ID"]
            self.secret = os.environ["AJAR_BACKUP_SECRET"]
        except KeyError as missing:
            sys.exit("%s is not set: /etc/ajar/backup.env" % missing)

    def ask(self, method, key="", query={}, body=b""):
        for attempt in range(4):
            try:
                status, headers, data = self.once(method, key, query, body)
                if status < 500 and status != 429:
                    break
            except FileNotFoundError:
                raise  # the file to send, not the way there
            except (OSError, http.client.HTTPException) as e:
                if attempt == 3:
                    raise Refused(0, str(e) or type(e).__name__, "%s %s" % (method, key))
            if attempt < 3:
                time.sleep(2**attempt * random.uniform(0.5, 1) * float(os.environ.get("AJAR_BACKUP_PATIENCE", 1)))
        if status >= 300:
            code = re.search(rb"<Code>(\w+)</Code>", data)
            raise Refused(status, code[1].decode() if code else "", "%s %s" % (method, key))
        return headers, data

    def once(self, method, key, query, body):
        """`body` is bytes, or a file's path, which is sent without being held."""
        if isinstance(body, Path):
            with open(body, "rb") as file:
                digest, length = hashlib.file_digest(file, "sha256").hexdigest(), file.tell()
                file.seek(0)
                return self.signed(method, key, query, file, digest, length)
        return self.signed(method, key, query, body or None, hashlib.sha256(body).hexdigest(), len(body))

    def signed(self, method, key, query, body, digest, length):
        quote = lambda s: urllib.parse.quote(str(s), safe="-_.~")
        path = "/%s/%s" % (self.name, urllib.parse.quote(key, safe="/-_.~"))
        asked = "&".join("%s=%s" % (quote(k), quote(v)) for k, v in sorted(query.items()))
        at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        headers = {"host": self.endpoint.netloc, "x-amz-content-sha256": digest, "x-amz-date": at}
        names = ";".join(sorted(headers))
        canonical = "\n".join([method, path, asked, *("%s:%s" % (n, headers[n]) for n in sorted(headers)), "", names, digest])
        scope = "%s/auto/s3/aws4_request" % at[:8]
        signing = ("AWS4" + self.secret).encode()
        for part in scope.split("/"):
            signing = hmac.new(signing, part.encode(), hashlib.sha256).digest()
        to_sign = "\n".join(["AWS4-HMAC-SHA256", at, scope, hashlib.sha256(canonical.encode()).hexdigest()])
        headers["authorization"] = "AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s" % (
            self.key, scope, names, hmac.new(signing, to_sign.encode(), hashlib.sha256).hexdigest())
        if method == "PUT":
            headers["content-length"] = str(length)
        kind = http.client.HTTPSConnection if self.endpoint.scheme == "https" else http.client.HTTPConnection
        connection = kind(self.endpoint.netloc, timeout=60, blocksize=1 << 17)
        try:
            connection.request(method, path + ("?" + asked if asked else ""), body, headers)
            answer = connection.getresponse()
            return answer.status, answer.headers, answer.read()
        finally:
            connection.close()

    def put(self, key, body):
        """Sent, or there already: False when it is there and still locked."""
        try:
            self.ask("PUT", key, body=body)
            return True
        except Refused as e:
            if e.code == "ObjectLockedByBucketPolicy":
                return False
            raise

    def get(self, key):
        return self.ask("GET", key)[1]

    def list(self, prefix):
        """Every (key, bytes, when) under a prefix. A thousand at a time, each
        time a write as R2 bills it: not for every minute."""
        query = {"list-type": 2, "prefix": prefix}
        tag = "{*}"
        while True:
            page = ET.fromstring(self.ask("GET", query=query)[1])
            for item in page.iterfind(tag + "Contents"):
                when = datetime.datetime.fromisoformat(item.findtext(tag + "LastModified").replace("Z", "+00:00"))
                yield item.findtext(tag + "Key"), int(item.findtext(tag + "Size")), when.timestamp()
            if page.findtext(tag + "IsTruncated") != "true":
                return
            query["continuation-token"] = page.findtext(tag + "NextContinuationToken")


def blob_key(name):
    return "blobs/%s/%s" % (name[:2], name)


def reading(path):
    """A database, to read. The relay has it open too and writes to it."""
    return sqlite3.connect("file:%s?mode=ro" % path, uri=True, timeout=10)


def clock():
    """The time, which check.py moves."""
    return time.time() + float(os.environ.get("AJAR_BACKUP_SKEW", 0))


# ---------------------------------------------------------------------- copy


def notes():
    """What was sent and when, and how the last of each job went. Made again
    from the bucket when it is not there, as on a new box."""
    STATE.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(STATE / "sent.db", isolation_level=None)
    db.executescript(
        """PRAGMA journal_mode = WAL;
           CREATE TABLE IF NOT EXISTS sent (name TEXT PRIMARY KEY, at REAL NOT NULL) WITHOUT ROWID;
           CREATE TABLE IF NOT EXISTS notes (what TEXT PRIMARY KEY, at REAL NOT NULL, said TEXT NOT NULL) WITHOUT ROWID;"""
    )
    return db


def note(db, what, said=""):
    db.execute("INSERT OR REPLACE INTO notes VALUES (?, ?, ?)", (what, clock(), said))


def noted(db, what):
    return db.execute("SELECT at, said FROM notes WHERE what = ?", (what,)).fetchone() or (None, "")


def copy_blobs(bucket, db):
    if noted(db, "listed")[0] is None:
        there = [(key.rsplit("/", 1)[1], when) for key, _, when in bucket.list("blobs/")]
        db.executemany("INSERT OR REPLACE INTO sent VALUES (?, ?)", there)
        note(db, "listed")
    sent = dict(db.execute("SELECT name, at FROM sent"))
    here = {}
    for folder in os.scandir(DATA / "pads" / "blobs"):
        if folder.is_dir():
            here.update((f.name, f) for f in os.scandir(folder.path) if re.fullmatch("[0-9a-f]{64}", f.name))
    new = [name for name in here if name not in sent]
    again, room = [], AGAIN_BYTES
    # An hour past the lock: its clock is R2's and this one is ours.
    for at, name in sorted((sent[n], n) for n in here if n in sent and clock() - sent[n] > LOCKED + 3600):
        try:
            room -= here[name].stat().st_size
        except FileNotFoundError:
            continue
        again.append(name)
        if room < 0:
            break

    def send(name):
        started = clock()
        try:
            length = here[name].stat().st_size
            taken = bucket.put(blob_key(name), Path(here[name].path))
        except FileNotFoundError:
            return name, None, 0  # replaced or deleted since it was listed
        if not taken:
            # There from before, and this did not know.
            headers, _ = bucket.ask("HEAD", blob_key(name))
            started = http_time(headers["last-modified"])
        return name, started, length

    count = size = 0
    failure = None
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for job in concurrent.futures.as_completed([pool.submit(send, name) for name in new + again]):
            try:
                name, at, length = job.result()
            except Refused as e:
                failure = failure or e
                continue
            if at is not None:
                db.execute("INSERT OR REPLACE INTO sent VALUES (?, ?)", (name, at))
                count, size = count + 1, size + length
    # Long gone from here, and by now from there.
    db.execute("DELETE FROM sent WHERE at < ?", (clock() - 70 * DAY,))
    if failure:
        raise failure
    return count, size


def http_time(text):
    return datetime.datetime.strptime(text, "%a, %d %b %Y %H:%M:%S GMT").replace(tzinfo=datetime.timezone.utc).timestamp()


def copy_counts(bucket, db):
    """The admin page's counts, once a day, and not as Litestream would copy
    them: a day's hashes of the pads opened, and the key they are made with, are
    deleted when the day is over, which /privacy promises and a copy kept for a
    month would undo. So: the counts alone."""
    if clock() - (noted(db, "counts")[0] or 0) < DAY or not (DATA / "usage.db").exists():
        return
    usage = reading(DATA / "usage.db")
    try:
        tables = {t: usage.execute("SELECT * FROM %s" % t).fetchall() for t in ("counts", "online")}
    finally:
        usage.close()
    day = datetime.datetime.fromtimestamp(clock(), datetime.timezone.utc).date()
    bucket.put("counts/%s.json.gz" % day, gzip.compress(json.dumps(tables).encode(), mtime=0))
    note(db, "counts")


def behind():
    """What Litestream says of itself: when each database was last level with
    its copy, which it is every ten seconds with nothing new to send too."""
    connection = http.client.HTTPConnection("litestream", timeout=10)
    try:
        connection.sock = socket.socket(socket.AF_UNIX)
        connection.sock.settimeout(10)
        connection.sock.connect(SOCKET)
        connection.request("GET", "/list")
        said = {d["path"]: d.get("last_sync_at") for d in json.load(connection.getresponse())["databases"]}
    except (OSError, ValueError, http.client.HTTPException) as e:
        yield "the databases are not being copied: litestream does not answer (%s)" % e
        return
    finally:
        connection.close()
    for file in DATABASES.values():
        at = said.get(str(DATA / file))
        # Nanoseconds, which Python 3.12 reads no further than six places of.
        when = at and datetime.datetime.fromisoformat(re.sub(r"\.\d+", "", at).replace("Z", "+00:00")).timestamp()
        if not when or time.time() - when > 120:
            yield "%s was last copied %s" % (file, at or "never")


def tell(wrong):
    url = os.environ.get("AJAR_WATCH_BACKUP_URL")
    if not url:
        return
    try:
        urllib.request.urlopen(url + ("/fail" if wrong else ""), "\n".join(wrong or ["all is well"]).encode(), timeout=20).close()
    except OSError as e:
        print("could not tell healthchecks.io:", type(e).__name__, file=sys.stderr)


def copy():
    db, bucket, trouble, wrong = notes(), Bucket(), [], []
    try:
        count, size = copy_blobs(bucket, db)
        if count:
            print("%d files sent, %.1f MB" % (count, size / 1e6))
        copy_counts(bucket, db)
    except Refused as e:
        trouble.append("the pads' files are not being copied: %s" % e)
    trouble += behind()
    # A minute's trouble on the way there mends itself and is not worth a
    # mail; ten minutes of it are.
    if not trouble or noted(db, "well")[0] is None:
        note(db, "well")
    elif clock() - noted(db, "well")[0] > 600:
        wrong += trouble
    at, said = noted(db, "tested")
    if said:
        wrong.append("the last test of the backups failed: " + said)
    first = noted(db, "listed")[0]
    if first and clock() - (at or first) > 2 * DAY:
        wrong.append("the backups have not been tested for two days")
    print("\n".join(trouble + wrong), end="\n" if trouble + wrong else "", file=sys.stderr)
    tell(wrong)


# ------------------------------------------------------------------- restore


def restore_databases(into, at=None):
    for name, file in DATABASES.items():
        to = into / file
        to.parent.mkdir(parents=True, exist_ok=True)
        command = [LITESTREAM, "restore", "-config", CONFIG, "-o", str(to)] + (["-timestamp", at] if at else [])
        ran = subprocess.run(command + [str(DATA / file)], capture_output=True, text=True)
        if ran.returncode or not to.exists():
            raise Wrong("%s could not be restored: %s" % (file, (ran.stderr or ran.stdout).strip()[-500:]))
        db = sqlite3.connect(to)
        sound = db.execute("PRAGMA integrity_check").fetchone()[0]
        db.close()
        if sound != "ok":
            raise Wrong("%s came back damaged: %s" % (file, sound))


def named(store):
    """Every blob the store names, and how big it is."""
    return dict(store.execute("SELECT blob, stored FROM files UNION SELECT blob, stored FROM version_files"))


def sound(name, body):
    """Whether a blob is what its name says: `hash_of` in the relay's pad.rs."""
    try:
        text = json.loads(body).encode("utf-8", "surrogatepass")
    except ValueError:
        return False
    return any(hashlib.sha256(kind + text).hexdigest() == name for kind in (b"u", b"b"))


def test():
    db, bucket = notes(), Bucket()
    try:
        with tempfile.TemporaryDirectory(dir=STATE) as scratch:
            into = Path(scratch)
            restore_databases(into)
            live, back = ({n: reading(root / file) for n, file in DATABASES.items()} for root in (DATA, into))
            for name, file in DATABASES.items():
                tables = lambda c: {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_litestream%' ESCAPE '\\'")}
                gone = tables(live[name]) - tables(back[name])
                if gone:
                    raise Wrong("%s came back without %s" % (file, ", ".join(sorted(gone))))
            pads = back["store"].execute("SELECT COUNT(*) FROM pads").fetchone()[0]
            blobs, still = named(back["store"]), named(live["store"])
            for c in (*live.values(), *back.values()):
                c.close()
        there, whole = {}, 0
        for key, size, _ in bucket.list(""):
            whole += size
            if key.startswith("blobs/"):
                there[key.rsplit("/", 1)[1]] = size
        # One made since the last copy, or replaced before it, is not there and
        # not wrong: those the live store still names, and that have been here
        # for a while, have to be.
        missing = [n for n, size in blobs.items() if there.get(n) != size and n in still and old(n)]
        if missing:
            raise Wrong("%d of the %d files the pads name are not in the bucket, %s first" % (len(missing), len(blobs), missing[0]))
        # Not the few that are big: each is held whole, on a box with little room.
        both = sorted(n for n in set(blobs) & set(there) if there[n] < 16 << 20)
        for name in random.sample(both, min(20, len(both))):
            if not sound(name, bucket.get(blob_key(name))):
                raise Wrong("the copy of %s is not what it was" % name)
        if whole > FREE * 0.8:
            raise Wrong("the backups are well, and take %.1f GB of the %d R2 keeps for nothing" % (whole / 1e9, FREE / 1e9))
    except (Wrong, Refused, sqlite3.Error, OSError) as e:
        note(db, "tested", str(e) or type(e).__name__)
        sys.exit("the test failed: %s" % e)
    note(db, "tested")
    print("%d pads and the %d files they name can be restored; %.1f MB in the bucket" % (pads, len(blobs), whole / 1e6))


def old(name):
    try:
        return time.time() - (DATA / "pads" / "blobs" / name[:2] / name).stat().st_mtime > 600
    except FileNotFoundError:
        return False


def restore(into, at=None):
    into = Path(into)
    if into.exists() and any(into.iterdir()):
        sys.exit("%s is not empty: nothing was done" % into)
    into.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.umask(0o077)
    bucket = Bucket()
    print("the databases")
    restore_databases(into, at)
    store = sqlite3.connect(into / "pads" / "store.db", isolation_level=None)
    blobs = named(store)
    print("%d files, %.1f MB" % (len(blobs), sum(blobs.values()) / 1e6))

    def fetch(name):
        try:
            body = bucket.get(blob_key(name))
        except Refused as e:
            if e.status == 404:
                return name
            raise
        if not sound(name, body):
            return name
        to = into / "pads" / "blobs" / name[:2] / name
        to.parent.mkdir(parents=True, exist_ok=True)
        to.write_bytes(body)

    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        missing = {name for name in pool.map(fetch, blobs) if name}
    mend(store, missing)
    counts = [key for key, _, _ in bucket.list("counts/")]
    if counts:
        (into / "counts.json").write_bytes(gzip.decompress(bucket.get(max(counts))))
    print("restored into %s" % into)


def mend(store, missing):
    """A file is copied each minute and a database each ten seconds, so the
    last words typed may be named and not there. A pad with such a file in it
    does not open, so each goes back to the newest of its versions that is
    there, or out of the pad, and is named here either way."""
    if not missing:
        return
    store.execute("CREATE TEMP TABLE missing (blob TEXT PRIMARY KEY)")
    store.executemany("INSERT INTO missing VALUES (?)", [(n,) for n in missing])
    store.execute("BEGIN")
    store.execute("DELETE FROM version_files WHERE blob IN missing")
    lost = store.execute("SELECT pad, path FROM files WHERE blob IN missing").fetchall()
    for pad, path in lost:
        before = store.execute(
            "SELECT blob, encoding, size, stored FROM version_files WHERE pad = ? AND path = ? ORDER BY version DESC LIMIT 1", (pad, path)
        ).fetchone()
        if before:
            store.execute("UPDATE files SET blob = ?, encoding = ?, size = ?, stored = ? WHERE pad = ? AND path = ?", (*before, pad, path))
            print("%s in %s: its last minute was not copied; as the version before it" % (path, pad))
        else:
            store.execute("DELETE FROM files WHERE pad = ? AND path = ?", (pad, path))
            print("%s in %s: not copied in time, and not there" % (path, pad))
    # The relay's own count of who holds each.
    store.execute("DELETE FROM blobs WHERE hash IN missing")
    store.execute(
        """UPDATE blobs SET refs = (SELECT COUNT(*) FROM files WHERE blob = hash)
                                 + (SELECT COUNT(*) FROM version_files WHERE blob = hash)"""
    )
    store.execute("UPDATE pads SET bytes = (SELECT COALESCE(SUM(size), 0) FROM files WHERE pad = name)")
    store.execute(
        """UPDATE versions SET files = (SELECT COUNT(*) FROM version_files WHERE pad = versions.pad AND version = id),
                               bytes = (SELECT COALESCE(SUM(size), 0) FROM version_files WHERE pad = versions.pad AND version = id)"""
    )
    store.execute("COMMIT")


def main(words):
    if words == ["copy"]:
        return copy()
    if words == ["test"]:
        return test()
    if words[:1] == ["restore"] and (len(words) == 2 or len(words) == 4 and words[2] == "--at"):
        return restore(words[1], *words[3:])
    sys.exit(__doc__)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (Wrong, Refused) as e:
        sys.exit(str(e))
