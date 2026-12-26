"""A stand-in for Cloudflare R2, for check.py: the part of its S3 API that
Litestream and backup.py use, in memory, on loopback.

What it does as R2 does, because the backups lean on it: a request whose
signature is wrong is refused; an object under a bucket lock can be neither
replaced nor deleted, and says so with R2's own 409; a list is a thousand keys
at most. And it counts what R2 bills as Class A and Class B.

`now` is its clock, moved by a test to make objects old.
"""
import datetime
import hashlib
import hmac
import re
import threading
import time
import urllib.parse
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.sax.saxutils import escape


class R2:
    def __init__(self, key, secret, bucket, locks=()):
        self.key, self.secret, self.bucket = key, secret, bucket
        self.locks = list(locks)  # (prefix, seconds)
        self.objects = {}  # key -> (bytes, when, etag, metadata headers)
        self.uploads = {}
        self.class_a, self.class_b, self.refused = {}, {}, []
        self.skew = 0.0
        self.down = False
        self.mutex = threading.RLock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            log_message = lambda *a: None

            def handle_any(self):
                fake.answer(self)

            do_GET = do_PUT = do_POST = do_DELETE = do_HEAD = handle_any

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.endpoint = "http://127.0.0.1:%d" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def now(self):
        return time.time() + self.skew

    def locked(self, key):
        held = self.objects.get(key)
        return held and any(key.startswith(p) and self.now() - held[1] < s for p, s in self.locks)

    # ------------------------------------------------------------ requests

    def answer(self, h):
        length = int(h.headers.get("content-length") or 0)
        body = h.rfile.read(length)
        path, _, query = h.path.partition("?")
        q = dict(urllib.parse.parse_qsl(query, keep_blank_values=True))
        bucket, _, key = urllib.parse.unquote(path).lstrip("/").partition("/")
        if self.down:
            return self.say(h, 503, b"")
        wrong = self.unsigned(h, path, q, body)
        if wrong:
            return self.error(h, 403, "SignatureDoesNotMatch", wrong)
        if bucket != self.bucket:
            return self.error(h, 404, "NoSuchBucket", bucket)
        if "aws-chunked" in (h.headers.get("content-encoding") or "") or "STREAMING" in h.headers.get("x-amz-content-sha256", ""):
            body = dechunk(body)
        with self.mutex:
            self.route(h, h.command, key, q, body)

    def route(self, h, method, key, q, body):
        def bill(table, what):
            table[what] = table.get(what, 0) + 1

        a, b = self.class_a, self.class_b
        if method == "GET" and not key:
            if "location" in q:
                bill(b, "GetBucketLocation")
                return self.say(h, 200, b"<LocationConstraint>auto</LocationConstraint>")
            bill(a, "ListObjects")
            return self.list(h, q)
        if method in ("GET", "HEAD"):
            bill(b, method.title() + "Object")
            if key not in self.objects:
                return self.error(h, 404, "NoSuchKey", key)
            data, when, etag, meta = self.objects[key]
            headers = {"ETag": '"%s"' % etag, "Last-Modified": http_date(when), **meta}
            ranged = re.match(r"bytes=(\d+)-(\d*)", h.headers.get("range") or "")
            if ranged and method == "GET":
                start = int(ranged[1])
                end = min(int(ranged[2] or len(data)), len(data) - 1)
                headers["Content-Range"] = "bytes %d-%d/%d" % (start, end, len(data))
                return self.say(h, 206, data[start : end + 1], headers)
            return self.say(h, 200, data, headers)
        if method == "POST" and "delete" in q:
            out = []
            for item in ET.fromstring(body).iter():
                if not item.tag.endswith("}Key") and item.tag != "Key":
                    continue
                if self.locked(item.text):
                    self.refused.append(("DELETE", item.text))
                    out.append("<Error><Key>%s</Key><Code>ObjectLockedByBucketPolicy</Code><Message>locked</Message></Error>" % escape(item.text))
                else:
                    self.objects.pop(item.text, None)
                    out.append("<Deleted><Key>%s</Key></Deleted>" % escape(item.text))
            return self.say(h, 200, ("<DeleteResult>%s</DeleteResult>" % "".join(out)).encode())
        if method == "DELETE" and "uploadId" in q:
            self.uploads.pop(q["uploadId"], None)
            return self.say(h, 204, b"")
        if method == "DELETE":
            if self.locked(key):
                self.refused.append(("DELETE", key))
                return self.error(h, 409, "ObjectLockedByBucketPolicy", "locked")
            self.objects.pop(key, None)
            return self.say(h, 204, b"")
        if method == "POST" and "uploads" in q:
            bill(a, "CreateMultipartUpload")
            upload = hashlib.md5(("%s%f" % (key, time.time())).encode()).hexdigest()
            self.uploads[upload] = ({}, metadata(h))
            return self.say(h, 200, ("<InitiateMultipartUploadResult><Bucket>%s</Bucket><Key>%s</Key><UploadId>%s</UploadId></InitiateMultipartUploadResult>" % (self.bucket, escape(key), upload)).encode())
        if method == "PUT" and "partNumber" in q:
            bill(a, "UploadPart")
            self.uploads[q["uploadId"]][0][int(q["partNumber"])] = body
            return self.say(h, 200, b"", {"ETag": '"%s"' % hashlib.md5(body).hexdigest()})
        # What is left makes or replaces an object.
        bill(a, "CompleteMultipartUpload" if "uploadId" in q else "PutObject")
        if self.locked(key):
            self.refused.append(("PUT", key))
            return self.error(h, 409, "ObjectLockedByBucketPolicy", "locked")
        meta = metadata(h)
        if "uploadId" in q:
            parts, meta = self.uploads.pop(q["uploadId"])
            body = b"".join(parts[n] for n in sorted(parts))
        etag = hashlib.md5(body).hexdigest()
        self.objects[key] = (body, self.now(), etag, meta)
        done = b"" if "uploadId" not in q else ('<CompleteMultipartUploadResult><Key>%s</Key><ETag>"%s"</ETag></CompleteMultipartUploadResult>' % (escape(key), etag)).encode()
        self.say(h, 200, done, {"ETag": '"%s"' % etag})

    def list(self, h, q):
        prefix, limit = q.get("prefix", ""), min(int(q.get("max-keys") or 1000), 1000)
        after = q.get("continuation-token") or q.get("start-after") or ""
        keys = sorted(k for k in self.objects if k.startswith(prefix) and k > after)
        page, more = keys[:limit], len(keys) > limit
        out = "".join(
            '<Contents><Key>%s</Key><LastModified>%s</LastModified><ETag>"%s"</ETag><Size>%d</Size></Contents>'
            % (escape(k), iso(self.objects[k][1]), self.objects[k][2], len(self.objects[k][0]))
            for k in page
        )
        token = "<NextContinuationToken>%s</NextContinuationToken>" % escape(page[-1]) if more else ""
        self.say(h, 200, ('<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>%s</IsTruncated><KeyCount>%d</KeyCount>%s%s</ListBucketResult>' % (str(more).lower(), len(page), token, out)).encode())

    def error(self, h, status, code, message):
        self.say(h, status, ("<Error><Code>%s</Code><Message>%s</Message></Error>" % (code, escape(message))).encode())

    def say(self, h, status, body, headers={}):
        h.send_response(status)
        for name, value in headers.items():
            h.send_header(name, value)
        h.send_header("Content-Length", str(len(body)))
        h.end_headers()
        if h.command != "HEAD":
            h.wfile.write(body)

    # ----------------------------------------------------------- signatures

    def unsigned(self, h, path, q, body):
        """Why this request is not signed as AWS's version 4 asks, or None.

        Litestream signs with AWS's own library and has to pass here too, which
        is what makes this a check of backup.py's signing and not a copy of it.
        """
        given = re.match(r"AWS4-HMAC-SHA256 Credential=([^/]+)/(\d+)/([^/]+)/s3/aws4_request, ?SignedHeaders=([^,]+), ?Signature=(\w+)", h.headers.get("authorization") or "")
        if not given:
            return "no signature"
        key, day, region, names, signature = given.groups()
        claimed = h.headers.get("x-amz-content-sha256", "")
        if key != self.key:
            return "no such key"
        if re.fullmatch(r"[0-9a-f]{64}", claimed) and claimed != hashlib.sha256(body).hexdigest():
            return "the body is not the one that was signed"
        quote = lambda s: urllib.parse.quote(s, safe="-_.~")
        canonical = "\n".join([
            h.command,
            path,
            "&".join("%s=%s" % (quote(k), quote(v)) for k, v in sorted(q.items())),
            "".join("%s:%s\n" % (n, " ".join((h.headers.get(n) or "").split())) for n in names.split(";")),
            names,
            claimed,
        ])
        scope = "%s/%s/s3/aws4_request" % (day, region)
        to_sign = "\n".join(["AWS4-HMAC-SHA256", h.headers.get("x-amz-date", ""), scope, hashlib.sha256(canonical.encode()).hexdigest()])
        k = ("AWS4" + self.secret).encode()
        for part in (day, region, "s3", "aws4_request"):
            k = hmac.new(k, part.encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(hmac.new(k, to_sign.encode(), hashlib.sha256).hexdigest(), signature):
            return "the signature is not this request's"


def metadata(h):
    return {k: v for k, v in h.headers.items() if k.lower().startswith("x-amz-meta-")}


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def http_date(t):
    return time.strftime("%a, %d %b %Y %H:%M:%S GMT", time.gmtime(t))


def dechunk(body):
    out, at = [], 0
    while True:
        end = body.index(b"\r\n", at)
        size = int(body[at:end].split(b";")[0], 16)
        if not size:
            return b"".join(out)
        out.append(body[end + 2 : end + 2 + size])
        at = end + 2 + size + 2
