"""curl, made by the browser: `curl` and `wget` in commands.ts.

No curl is published for this runtime, and the sandbox's own network reaches
PyPI and nothing else. This one hands each request to the page, which makes
it with fetch (_padfetch.py), so it reaches any site that lets a web page read
it — most APIs do — and the browser's rules are its rules:

- https only, from an https page; a site that does not allow web pages
  (CORS) is refused, which is said in words, not as a hang
- except localhost, which is the folder's own servers — a Flask app running in
  another terminal — reached through the preview, as a program and not a page:
  plain http, no CORS, every header the server sends, and a redirect followed
  only with -L, as curl does. With no scheme given, a localhost address is
  http://, as curl assumes, and anything else https://
- redirects are always followed, as with -L, except from localhost (below)
- the browser sets some headers itself (Host, Cookie, Referer, User-Agent...)
  and drops ones given for them; -v says which
- a response shows only the headers the site lets a page see

The common options are here. One that would change nothing in what comes back —
which HTTP or TLS to speak, how to connect, when to flush, which are the
browser's to choose — is taken and does nothing; any other is refused by name.
"""

import base64
import itertools
import os
import re
import sys
import time
import urllib.parse

import _padfetch

USAGE = """Usage: curl [options] <url>...
 -X, --request METHOD     the method (default GET, or POST with data)
 -H, --header 'K: V'      a request header; repeatable
 -d, --data DATA          a body, form-encoded; @file reads a file, @- stdin
     --data-raw DATA      the same, with no @ meaning
     --data-binary DATA   the same, sent exactly as given
     --data-urlencode D   name=value, its value url-encoded
     --json DATA          a JSON body, with its Content-Type and Accept
 -F, --form name=value    a multipart form field; name=@file sends a file,
                          name=<file its text; ;type= and ;filename= after it
     --form-string N=V    the same, with no @, < or ; meaning
 -G, --get                put the data in the URL instead, as a GET
 -T, --upload-file FILE   PUT the file
 -u, --user USER:PASS     basic authentication
     --oauth2-bearer T    Authorization: Bearer T
 -b, --cookie DATA|FILE   cookies to send, and
 -c, --cookie-jar FILE    a file for those set: with localhost only, since the
                          browser keeps a site's to itself
 -r, --range 0-99         a part of it
 -A, --user-agent NAME    (the browser keeps its own)
 -o, --output FILE        write the body to FILE; one for each URL
 -O, --remote-name        write it to a file named as the URL's last part
 -J, --remote-header-name with -O, named as the server says
     --output-dir DIR     into DIR;  --create-dirs  making it
 -D, --dump-header FILE   the response's headers, to FILE
 -i, --include            the response's headers, then its body
 -I, --head               HEAD: the headers alone
 -f, --fail               no body and exit 22 for a status of 400 or over
 -s, --silent             no errors;  -S, --show-error  errors even then
 -v, --verbose            what was sent and received, on stderr
 -w, --write-out FORMAT   %{http_code} %{url_effective} %{content_type}
                          %{size_download} %{time_total} and \\n
 -m, --max-time SECONDS   give up after this long
 -L, --location           follow redirects: from localhost only when asked,
                          from a site always, since the browser does
 -g, --globoff            {a,b} and [1-3] in a URL as they are, not as several
     --next               another request, with options of its own
 -k, -N, -4, --compressed, --http1.1, --tlsv1.2, --retry and their like
                          accepted: the browser sees to those
Made by the browser: https only, and only sites that let a web page read
them (CORS). See `curl --manual` for why."""

MANUAL = __doc__


class Usage(Exception):
    def __init__(self, message, code=2):
        super().__init__(message)
        self.code = code


def fail(code, message, quiet, show):
    if not quiet or show:
        print(f"curl: ({code}) {message}", file=sys.stderr)
    return code


def contents(name):
    """A file an option names, `-` being stdin."""
    if name == "-":
        return sys.stdin.buffer.read()
    with open(name, "rb") as f:
        return f.read()


def read_data(value, raw=False, binary=False):
    """What -d and its kin send: @file and @- unless raw, newlines kept only for binary."""
    if not raw and value.startswith("@"):
        data = contents(value[1:])
        if not binary:
            data = data.replace(b"\r", b"").replace(b"\n", b"").replace(b"\0", b"")
        return data
    return value.encode("utf-8", "surrogateescape")


def urlencoded(value):
    """--data-urlencode's five forms: text, =text, name=text, @file, name@file."""
    at = value.find("=")
    if at < 0:
        at = value.find("@")
    if at < 0:
        return urllib.parse.quote_plus(value).encode()
    name, text = value[:at], value[at + 1:]
    data = contents(text) if value[at] == "@" else text.encode("utf-8", "surrogateescape")
    return (f"{name}=" if name else "").encode() + urllib.parse.quote_plus(data).encode()


# What a file is said to be when ;type= does not say, as curl has them.
KINDS = {".gif": "image/gif", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml", ".txt": "text/plain",
         ".htm": "text/html", ".html": "text/html", ".pdf": "application/pdf", ".xml": "application/xml"}


def multipart(fields):
    """-F: name=text, name=@file sent as a file, name=<file sent as text, each with ;type= and ;filename= after it."""
    boundary = "----pad" + os.urandom(12).hex()
    out = []
    for field, plain in fields:
        name, eq, value = field.partition("=")
        if not eq:
            raise Usage("Illegally formatted input field")
        said = {}
        if not plain:
            while m := re.search(r";\s*(type|filename|headers|encoder)=(\"(?:[^\"\\]|\\.)*\"|[^;]*)$", value):
                if m[1] in ("headers", "encoder"):
                    raise Usage(f"-F's ;{m[1]}= is not supported here")
                said[m[1]] = m[2][1:-1].replace('\\"', '"') if m[2][:1] == '"' else m[2]
                value = value[:m.start()]
                if said.get("type", "").startswith(("charset", "boundary")):
                    raise Usage("-F's ;type= takes no parameters here")
        path = None
        if not plain and value[:1] in ("@", "<"):
            path = value[1:]
            path = path[1:-1] if len(path) > 1 and path[0] == path[-1] == '"' else path
            data = contents(path)
        else:
            data = value.encode("utf-8", "surrogateescape")
        head = f'Content-Disposition: form-data; name="{name}"'
        if path is not None and value[0] == "@" or "filename" in said:
            shown = said.get("filename", os.path.basename(path) if path is not None else "").replace('"', "%22")
            head += f'; filename="{shown}"'
        kind = said.get("type")
        if kind is None and path is not None and value[0] == "@":
            kind = KINDS.get(os.path.splitext(path)[1].lower(), "application/octet-stream")
        out.append(f"--{boundary}\r\n{head}\r\n".encode() + (f"Content-Type: {kind}\r\n".encode() if kind else b"") + b"\r\n" + data + b"\r\n")
    out.append(f"--{boundary}--\r\n".encode())
    return b"".join(out), f"multipart/form-data; boundary={boundary}"


# Options that take a value, by every name they go by. `taken` is for one the
# browser or this runtime decides, and that changes nothing in what comes back.
VALUED = {
    "-X": "request", "--request": "request",
    "-H": "header", "--header": "header",
    "-d": "data", "--data": "data", "--data-ascii": "data",
    "--data-raw": "data-raw", "--data-binary": "data-binary", "--data-urlencode": "data-urlencode",
    "--json": "json", "--url-query": "url-query",
    "-F": "form", "--form": "form", "--form-string": "form-string",
    "-T": "upload", "--upload-file": "upload",
    "-u": "user", "--user": "user", "--oauth2-bearer": "bearer",
    "-A": "agent", "--user-agent": "agent",
    "-e": "referer", "--referer": "referer",
    "-b": "cookie", "--cookie": "cookie", "-c": "cookie-jar", "--cookie-jar": "cookie-jar",
    "-r": "range", "--range": "range",
    "-o": "output", "--output": "output", "--output-dir": "output-dir", "-D": "dump-header", "--dump-header": "dump-header",
    "-w": "write-out", "--write-out": "write-out",
    "-m": "max-time", "--max-time": "max-time",
    "--url": "url",
    # How long to connect for is the browser's, and not how long all of it may
    # take, which it was read as until 23 December.
    "--connect-timeout": "seconds", "--retry": "seconds", "--retry-delay": "seconds", "--retry-max-time": "seconds", "--keepalive-time": "seconds",
    "--max-redirs": "taken", "--limit-rate": "taken", "--noproxy": "taken", "--parallel-max": "taken",
    "--proto": "taken", "--proto-redir": "taken", "--tls-max": "taken", "--ciphers": "taken", "--cacert": "taken", "--capath": "taken",
}
FLAGS = {
    "-O": "remote-name", "--remote-name": "remote-name", "--remote-name-all": "remote-name-all",
    "-J": "remote-header-name", "--remote-header-name": "remote-header-name",
    "-i": "include", "--include": "include", "--show-headers": "include",
    "-I": "head", "--head": "head",
    "-f": "fail", "--fail": "fail", "--fail-with-body": "fail-with-body", "--fail-early": "fail-early",
    "-s": "silent", "--silent": "silent",
    "-S": "show-error", "--show-error": "show-error",
    "-v": "verbose", "--verbose": "verbose",
    "-G": "get", "--get": "get",
    "-g": "globoff", "--globoff": "globoff",
    "-L": "location", "--location": "location", "--location-trusted": "location",
    **{name: "taken" for name in (
        "-k", "--insecure", "--compressed", "-#", "--progress-bar", "--no-progress-meter", "-N", "--no-buffer", "-4", "--ipv4", "-6", "--ipv6",
        "-0", "--http1.0", "--http1.1", "--http2", "--http2-prior-knowledge", "--http3", "-1", "--tlsv1", "--tlsv1.0", "--tlsv1.1", "--tlsv1.2", "--tlsv1.3",
        "--ssl", "--ssl-reqd", "--ssl-no-revoke", "--ca-native", "--retry-all-errors", "--retry-connrefused", "-Z", "--parallel", "--parallel-immediate",
        "--no-keepalive", "--no-sessionid", "--no-alpn", "--tcp-nodelay", "--tcp-fastopen", "-R", "--remote-time", "-q", "--disable", "--basic", "--styled-output",
        "--no-styled-output", "--path-as-is", "-a", "--append")},
    "--create-dirs": "create-dirs",
    "-h": "help", "--help": "help", "-M": "manual", "--manual": "manual",
    "-V": "version", "--version": "version",
}
# -O's place among the files -o names.
REMOTE = object()


def new_options():
    return {"header": [], "data": [], "form": [], "urls": [], "outputs": [], "cookie": [], "url-query": []}


def parse(argv):
    """The options of each request asked for: one, or as many as --next divides the line into."""
    opts, every = new_options(), []
    i = 0

    def value_of(name):
        nonlocal i
        if i >= len(argv):
            raise Usage(f"option {name}: requires parameter")
        i += 1
        return argv[i - 1]

    while i < len(argv):
        arg = argv[i]
        i += 1
        if arg == "--":
            opts["urls"].extend(argv[i:])
            break
        if arg in ("--next", "-:"):
            if not opts["urls"]:
                raise Usage("missing URL before --next")
            every.append(opts)
            opts = new_options()
        elif arg.startswith("--"):
            name, eq, inline = arg.partition("=")
            if name in VALUED:
                take(opts, VALUED[name], inline if eq else value_of(name), name)
            elif name in FLAGS:
                switch(opts, FLAGS[name])
            else:
                raise Usage(f"option {name}: is not supported here")
        elif arg.startswith("-") and len(arg) > 1:
            # Short options run together, as -sSL or -fsSLo out.
            j = 1
            while j < len(arg):
                short = "-" + arg[j]
                j += 1
                if short in VALUED:
                    take(opts, VALUED[short], arg[j:] if j < len(arg) else value_of(short), short)
                    break
                if short in FLAGS:
                    switch(opts, FLAGS[short])
                else:
                    raise Usage(f"option {short}: is not supported here")
        else:
            opts["urls"].append(arg)
    return [*every, opts]


def switch(opts, key):
    if key == "remote-name":
        opts["outputs"].append(REMOTE)
    elif key != "taken":
        opts[key] = True


def take(opts, key, value, name):
    if key in ("max-time", "seconds"):
        try:
            if float(value) < 0:
                raise ValueError
        except ValueError:
            raise Usage(f"option {name}: expected a proper numerical parameter")
    if key in ("header", "cookie", "url-query"):
        opts[key].append(value)
    elif key in ("data", "data-raw", "data-binary", "data-urlencode", "json"):
        opts["data"].append((key, value))
    elif key in ("form", "form-string"):
        opts["form"].append((value, key == "form-string"))
    elif key == "url":
        opts["urls"].append(value)
    elif key == "output":
        opts["outputs"].append(value)
    elif key not in ("taken", "seconds"):
        opts[key] = value


def globbed(url):
    """The addresses `{a,b}` and `[1-3]`, `[01-10:2]`, `[a-z]` stand for, each with what was put for each."""
    parts, text, i = [], "", 0
    while i < len(url):
        c = url[i]
        if c == "\\" and url[i + 1:i + 2] in ("{", "}", "[", "]"):
            text, i = text + url[i + 1], i + 2
            continue
        if c in "}]":
            raise Usage(f"unmatched close brace/bracket in URL position {i + 1}:\n{url}", 3)
        if c not in "{[":
            text, i = text + c, i + 1
            continue
        end = url.find("}" if c == "{" else "]", i)
        if end < 0:
            raise Usage(f"unmatched brace in URL position {i + 1}:\n{url}" if c == "{" else f"bad range in URL position {i + 2}:\n{url}", 3)
        inside = url[i + 1:end]
        if c == "[" and re.fullmatch(r"[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*(%\w+)?", inside):
            text, i = text + url[i:end + 1], end + 1    # an IPv6 address
            continue
        if c == "{":
            choices = inside.split(",")
            if not inside:
                raise Usage(f"empty string within braces in URL position {i + 2}:\n{url}", 3)
        else:
            m = re.fullmatch(r"(\d+)-(\d+)(?::(\d+))?|([a-zA-Z])-([a-zA-Z])(?::(\d+))?", inside)
            step = int((m[3] or m[6] or 1)) if m else 0
            first, last = ((int(m[1]), int(m[2])) if m[1] else (ord(m[4]), ord(m[5]))) if m else (1, 0)
            if first > last or not step:
                raise Usage(f"bad range in URL position {i + 2}:\n{url}", 3)
            width = len(m[1]) if m[1] and m[1][0] == "0" else 0
            choices = [str(n).zfill(width) if m[1] else chr(n) for n in range(first, last + 1, step)]
        parts += [[text], choices]
        text, i = "", end + 1
    parts.append([text])
    for chosen in itertools.product(*parts):
        yield "".join(chosen), chosen[1::2]


def body_of(opts, url):
    """The request body and the headers it implies, from -d and its kin, -F or -T."""
    if opts["form"]:
        body, kind = multipart(opts["form"])
        return body, [("Content-Type", kind)]
    if opts.get("upload"):
        return contents(opts["upload"]), []
    if not opts["data"]:
        return None, []
    json, body = any(key == "json" for key, _ in opts["data"]), b""
    for n, (key, value) in enumerate(opts["data"]):
        body += b"&" if n and key != "json" else b""
        if key == "data-urlencode":
            body += urlencoded(value)
        else:
            body += read_data(value, raw=key == "data-raw", binary=key in ("data-binary", "json"))
    if json:
        return body, [("Content-Type", "application/json"), ("Accept", "application/json")]
    return body, [("Content-Type", "application/x-www-form-urlencoded")]


def cookies_of(opts, host):
    """-b: `a=1; b=2` as it is, or the file it names, a jar -c wrote or headers -D did."""
    said = []
    for value in opts["cookie"]:
        if "=" in value:
            said.append(value)
            continue
        try:
            lines = contents(value).decode("utf-8", "replace").splitlines() if value else []
        except OSError:
            continue    # no jar yet, as on the first request of a run
        for line in lines:
            fields = line.removeprefix("#HttpOnly_").split("\t")
            if len(fields) == 7 and (fields[0].lstrip(".") == host or host.endswith("." + fields[0].lstrip("."))):
                said.append(f"{fields[5]}={fields[6]}")
            elif line.lower().startswith("set-cookie:"):
                said.append(line.split(":", 1)[1].split(";")[0].strip())
    return "; ".join(said)


def save_cookies(path, opts, answer, host):
    """-c: what the answer set, with what -b had read, in the file every curl writes. Only the
    folder's own servers show their Set-Cookie; another site's the browser keeps to itself."""
    kept = {}
    for value in opts["cookie"]:
        if "=" not in value and os.path.exists(value):
            for line in contents(value).decode("utf-8", "replace").splitlines():
                fields = line.split("\t")
                if len(fields) == 7:
                    kept[fields[0], fields[5]] = line
    for name, value in answer.headers:
        if name.lower() == "set-cookie":
            pair, *rest = value.split(";")
            attributes = {k.strip().lower(): v.strip() for k, _, v in (a.partition("=") for a in rest)}
            key, _, text = pair.strip().partition("=")
            where = ("#HttpOnly_" if "httponly" in attributes else "") + host
            until = str(int(time.time()) + int(attributes["max-age"])) if attributes.get("max-age", "").isdigit() else "0"
            if attributes.get("max-age") == "0":
                kept.pop((where, key), None)
            else:
                kept[where, key] = "\t".join([where, "FALSE", attributes.get("path") or "/", "TRUE" if "secure" in attributes else "FALSE", until, key, text])
    text = "# Netscape HTTP Cookie File\n\n" + "".join(line + "\n" for line in kept.values())
    if path == "-":
        sys.stdout.write(text)
    else:
        with open(path, "w") as f:
            f.write(text)


def write_out(fmt, values):
    """-w's format, to stdout, or to stderr from %{stderr} on."""
    out, to = "", sys.stdout

    def value(m):
        nonlocal out, to
        if m[0] == "%%":
            return "%"
        if m[1] in ("stdout", "stderr"):
            return m[0]
        if m[2]:
            return next((v for k, v in values["headers"] if k.lower() == m[2].lower()), "")
        if m[1] in values and m[1] != "headers":
            return str(values[m[1]])
        print(f"curl: unknown --write-out variable: '{m[1]}'", file=sys.stderr)
        return ""

    text = re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t", "r": "\r"}.get(m[1], m[0]), fmt)
    text = re.sub(r"%%|%\{([^}]*)\}|%header\{([^}]*)\}", value, text)
    for part in re.split(r"(%\{std(?:out|err)\})", text):
        if part in ("%{stdout}", "%{stderr}"):
            to = sys.stdout if "out" in part else sys.stderr
        else:
            to.write(part)
            to.flush()


LOCAL = {"localhost", "127.0.0.1", "0.0.0.0", "::1"}


def address(url):
    if "://" not in url:
        local = urllib.parse.urlsplit("//" + url).hostname in LOCAL
        url = ("http://" if local else "https://") + url
    return url


def one(url, opts, target, number):
    quiet, show = opts.get("silent", False), opts.get("show-error", False)
    url = address(url)
    scheme = url.split("://", 1)[0].lower()
    if scheme not in ("http", "https"):
        return fail(1, f'Protocol "{scheme}" not supported here: the browser makes http and https requests', quiet, show)

    parsed = urllib.parse.urlsplit(url)
    if opts.get("upload") and url.endswith("/") and opts["upload"] != "-":
        url += urllib.parse.quote(os.path.basename(opts["upload"]))
    body, headers = body_of(opts, url)
    query = [urlencoded(q) for q in opts["url-query"]]
    if opts.get("get") and body is not None:
        query.insert(0, body)
        body = None
    if query:
        base, _, rest = url.partition("#")
        url = base + ("&" if "?" in base else "?") + b"&".join(query).decode("utf-8", "replace") + ("#" + rest if rest else "")
    if opts.get("user"):
        user = opts["user"]
        if ":" not in user:
            import getpass

            user += ":" + (getpass.getpass(f"Enter host password for user '{user}':") if sys.stdin.isatty() else "")
        headers.append(("Authorization", f"Basic {base64.b64encode(user.encode('utf-8')).decode()}"))
    if opts.get("bearer"):
        headers.append(("Authorization", f"Bearer {opts['bearer']}"))
    if opts.get("agent"):
        headers.append(("User-Agent", opts["agent"]))
    if opts.get("referer"):
        headers.append(("Referer", opts["referer"]))
    if opts.get("range"):
        headers.append(("Range", f"bytes={opts['range']}"))
    cookies = cookies_of(opts, parsed.hostname or "")
    if cookies:
        headers.append(("Cookie", cookies))
    if not any(k == "Accept" for k, _ in headers):
        headers.append(("Accept", "*/*"))
    # curl's own rules: `K: V` sets it, `K:` takes it away, `K;` sends it empty.
    lines = []
    for line in opts["header"]:
        lines += contents(line[1:]).decode("utf-8", "replace").splitlines() if line.startswith("@") else [line]
    given = []
    for line in lines:
        empty = ":" not in line and line.rstrip().endswith(";")
        name, _, value = line.rstrip().rstrip(";").partition(":") if empty else line.partition(":")
        name = name.strip()
        headers = [(k, v) for k, v in headers if k.lower() != name.lower()]
        if name and (value.strip() or empty):
            given.append((name, value.strip()))
    headers += given

    method = opts.get("request") or ("HEAD" if opts.get("head") else "PUT" if opts.get("upload") else "POST" if body is not None else "GET")
    timeout = float(opts["max-time"]) if opts.get("max-time") else None
    values = {
        "http_code": "000", "response_code": "000", "url_effective": url, "url": url, "content_type": "", "size_download": 0, "size_header": 0,
        "size_upload": len(body or b""), "time_total": "0.000000", "num_redirects": 0, "redirect_url": "", "method": method, "scheme": scheme,
        "exitcode": 0, "errormsg": "", "urlnum": number, "filename_effective": "", "http_version": "1.1", "headers": [], "referer": opts.get("referer", ""),
        # The browser does not say when each part of it was done.
        **{f"time_{part}": "0.000000" for part in ("namelookup", "connect", "appconnect", "pretransfer", "redirect", "starttransfer")},
    }

    def end(code, message=None):
        values["exitcode"], values["errormsg"] = code, message or ""
        if opts.get("write-out"):
            fmt = opts["write-out"]
            write_out(contents(fmt[1:]).decode("utf-8", "replace") if fmt.startswith("@") else fmt, values)
        return fail(code, message, quiet, show) if message else code

    verbose = opts.get("verbose", False)
    if verbose:
        parsed = urllib.parse.urlsplit(url)
        if parsed.hostname in LOCAL:
            print(f"* Through the preview, to the folder's server on port {parsed.port or 80}", file=sys.stderr)
        else:
            print("* Made by the browser, with fetch: it connects, and checks the certificate", file=sys.stderr)
        print(f"> {method} {parsed.path or '/'}{'?' + parsed.query if parsed.query else ''}", file=sys.stderr)
        print(f"> Host: {parsed.netloc}", file=sys.stderr)
        for k, v in headers:
            print(f"> {k}: {v}", file=sys.stderr)
        print(">", file=sys.stderr)

    started = time.monotonic()
    try:
        answer = _padfetch.fetch(url, method, headers, body, timeout, follow=opts.get("location", False))
    except _padfetch.Unanswered:
        return end(7, "the page did not pick the request up: curl works from the pad's terminal and Run")
    except _padfetch.Failed as e:
        return end(e.code, str(e))
    seconds = time.monotonic() - started

    if cookies and not quiet and "cookie" in [d.lower() for d in answer.dropped]:
        print("curl: the browser did not send the cookies: it sends a site only its own", file=sys.stderr)
    if verbose:
        if answer.dropped:
            print(f"* The browser sets these itself, so they were not sent: {', '.join(answer.dropped)}", file=sys.stderr)
        if answer.redirected:
            print(f"* Followed a redirect to {answer.url}", file=sys.stderr)
        print(f"< HTTP/1.1 {answer.status} {answer.reason}".rstrip(), file=sys.stderr)
        for k, v in answer.headers:
            print(f"< {k}: {v}", file=sys.stderr)
        print("<", file=sys.stderr)

    found = {k.lower(): v for k, v in answer.headers}
    head = f"HTTP/1.1 {answer.status} {answer.reason}".rstrip() + "\r\n"
    head += "".join(f"{k}: {v}\r\n" for k, v in answer.headers) + "\r\n"
    values.update(http_code=f"{answer.status:03d}", response_code=f"{answer.status:03d}", url_effective=answer.url, content_type=found.get("content-type", ""),
                  size_download=0 if opts.get("head") else len(answer.body), size_header=len(head), time_total=f"{seconds:.6f}", time_starttransfer=f"{seconds:.6f}",
                  num_redirects=1 if answer.redirected else 0, headers=answer.headers,
                  redirect_url=urllib.parse.urljoin(url, found["location"]) if "location" in found and not opts.get("location") else "")
    if opts.get("dump-header"):
        if opts["dump-header"] == "-":
            sys.stdout.write(head)
            sys.stdout.flush()
        else:
            with open(opts["dump-header"], "a" if number else "w", newline="") as f:
                f.write(head)
    if opts.get("cookie-jar"):
        save_cookies(opts["cookie-jar"], opts, answer, parsed.hostname or "")

    failing = answer.status >= 400 and (opts.get("fail") or opts.get("fail-with-body"))
    refused = f"The requested URL returned error: {answer.status}"
    if failing and not opts.get("fail-with-body"):
        return end(22, refused)    # and the file it would have gone in is left as it was
    out = b""
    if opts.get("include") or opts.get("head"):
        out += head.encode("utf-8")
    if not opts.get("head"):
        out += answer.body

    if target is REMOTE:
        # Named by the address given, and not by one it was sent on to.
        target = parsed.path.rsplit("/", 1)[-1] or "curl_response"
        named = re.search(r'filename="?([^";]+)"?', found.get("content-disposition", ""))
        if opts.get("remote-header-name") and named:
            target = named[1].replace("\\", "/").rsplit("/", 1)[-1] or target
            if os.path.exists(os.path.join(opts.get("output-dir", ""), target)):
                return end(23, f"Failure writing output to destination: {target} exists")
    if target and target != "-":
        target = os.path.join(opts.get("output-dir", ""), target)
        values["filename_effective"] = target
        try:
            if opts.get("create-dirs") and os.path.dirname(target):
                os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as f:
                f.write(out)
        except OSError as e:
            return end(23, f"Failure writing output to destination: {e.strerror}")
    elif out:
        if sys.stdout.isatty() and b"\0" in out[:4096] and target != "-":
            print("Warning: Binary output can mess up your terminal. Use \"--output -\" to tell curl to output it to your terminal anyway, or consider \"--output <FILE>\" to save to a file.", file=sys.stderr)
        else:
            sys.stdout.flush()
            sys.stdout.buffer.write(out)
            sys.stdout.buffer.flush()
    return end(22, refused) if failing else end(0)


def main(argv):
    try:
        every = parse(argv)
        for opts in every:
            if opts.get("help"):
                print(USAGE)
                return 0
            if opts.get("manual"):
                print(MANUAL)
                return 0
            if opts.get("version"):
                print("curl (the pad's, made by the browser with fetch)\nProtocols: http https")
                return 0
        code = number = 0
        for opts in every:
            if not opts["urls"]:
                raise Usage("no URL specified")
            for n, given in enumerate(opts["urls"]):
                # The first -o or -O is for the first address, and so on.
                target = opts["outputs"][n] if n < len(opts["outputs"]) else REMOTE if opts.get("remote-name-all") else None
                try:
                    asked = [(given, ())] if opts.get("globoff") else list(globbed(given))
                except Usage as e:
                    return fail(e.code, str(e), opts.get("silent"), opts.get("show-error"))
                for url, put in asked:
                    into = re.sub(r"#(\d+)", lambda m: put[int(m[1]) - 1] if 0 < int(m[1]) <= len(put) else m[0], target) if put and isinstance(target, str) else target
                    code = one(url, opts, into, number)
                    number += 1
                    if code and opts.get("fail-early"):
                        return code
        return code
    except Usage as e:
        print(f"curl: {e}\ncurl: try 'curl --help' for more information", file=sys.stderr)
        return e.code
    except OSError as e:
        print(f"curl: (26) Failed to open/read local data: {e.strerror}: {e.filename}", file=sys.stderr)
        return 26


WGET = """usage: wget [options] URL...
 -O, --output-document FILE   all of it into FILE, or to stdout for `-`
 -P, --directory-prefix DIR   into DIR
 -q, --quiet;  -nv            nothing said, or less
 -c, --continue;  -N          over the file that is there, not beside it
 -nc, --no-clobber            not at all if the file is there
 -i, --input-file FILE        the addresses in FILE
 -U, --user-agent NAME        (the browser keeps its own)
     --header 'K: V'          a request header; repeatable
     --post-data D, --post-file F, --method M, --body-data D
     --user U, --password P   basic authentication
     --content-disposition, --trust-server-names   the server's name for it
 -S, --server-response        the answer's headers
     --spider                 only whether it is there
A file that is there already is kept, and the new one is NAME.1.
Made by the browser, as curl is: only sites that let a web page read them."""
WGET_LONG = {
    "output-document": "O", "directory-prefix": "P", "quiet": "q", "no-verbose": "nv", "verbose": "v", "continue": "c", "timestamping": "N", "no-clobber": "nc",
    "input-file": "i", "user-agent": "U", "header": "header", "post-data": "post-data", "post-file": "post-file", "method": "method",
    "body-data": "post-data", "body-file": "post-file", "user": "user", "password": "password", "http-user": "user", "http-password": "password",
    "referer": "referer", "content-disposition": "disposition", "trust-server-names": "trust", "server-response": "S", "spider": "spider",
    "output-file": "o", "append-output": "a", "help": "h", "version": "V", "execute": "e", "tries": "t", "timeout": "T", "wait": "w",
    # Asked of the network, which is the browser's here.
    **{name: "taken" for name in ("no-check-certificate", "show-progress", "no-cache", "no-cookies", "no-proxy", "no-dns-cache", "no-hsts", "https-only", "inet4-only", "inet6-only",
                                  "retry-connrefused", "random-wait", "auth-no-challenge", "no-directories", "no-host-directories", "no-use-server-timestamps", "no-netrc", "no-iri", "no-config", "force-progress")},
    **{name: "value" for name in ("progress", "connect-timeout", "read-timeout", "dns-timeout", "waitretry", "limit-rate", "secure-protocol", "ca-certificate", "ca-directory",
                                  "max-redirect", "compression", "prefer-family", "retry-on-http-error")},
}
WGET_VALUED = {"O", "P", "i", "U", "header", "post-data", "post-file", "method", "user", "password", "referer", "o", "a", "e", "t", "T", "w", "Q", "value"}


def wget(argv):
    """`wget URL`, as wget names, numbers and keeps files, its requests made as curl's are."""
    o, urls, i = {"header": []}, [], 0

    def put(key, shown, attached=None):
        nonlocal i
        value = attached
        if key in WGET_VALUED and value is None:
            if i >= len(argv):
                raise Usage(f"option requires an argument -- '{shown}'")
            value = argv[i]
            i += 1
        if key == "e" and value.replace(" ", "") not in ("robots=off", "check_certificate=off"):
            raise Usage(f"-e {value} is not supported here")
        if key == "header":
            o["header"].append(value)
        else:
            o[key] = value if key in WGET_VALUED else True

    try:
        while i < len(argv):
            arg = argv[i]
            i += 1
            if arg == "--":
                urls += argv[i:]
                break
            if arg.startswith("--"):
                name, eq, value = arg[2:].partition("=")
                key = WGET_LONG.get(name)
                if key is None or (eq and key not in WGET_VALUED and key not in ("taken",)):
                    raise Usage(f"{arg}: is not supported here; try curl")
                put(key, name, value if eq else None)
            elif arg.startswith("-") and len(arg) > 1:
                letters = arg[1:]
                while letters:
                    c, letters = letters[0], letters[1:]
                    if c == "n":
                        for n in letters:
                            if n not in "vcdH" or not letters:
                                raise Usage(f"-n{n}: is not supported here; try curl")
                            put("n" + n, n)
                        letters = ""
                    elif c in "OPiUoaetTwQ":
                        put(c, c, letters or None)
                        letters = ""
                    elif c in "qvcNSdhV46":
                        put(c, c)
                    else:
                        raise Usage(f"-{c}: is not supported here; try curl")
            else:
                urls.append(arg)
        if o.get("h"):
            print(WGET)
            return 0
        if o.get("V"):
            print("wget (the pad's, made by the browser with fetch)")
            return 0
        if "i" in o:
            urls += [line for line in contents(o["i"]).decode("utf-8", "replace").split() if line]
            if not urls:
                return 0
        if not urls:
            raise Usage("missing URL\nUsage: wget [OPTION]... [URL]...", 1)
        if "o" in o or "a" in o:
            sys.stderr = open(o.get("a") or o["o"], "a" if "a" in o else "w")
        opts = {**new_options(), "header": o["header"], "show-error": True}
        for key, to in (("U", "agent"), ("referer", "referer")):
            if key in o:
                opts[to] = o[key]
        if "user" in o:
            opts["user"] = f"{o['user']}:{o.get('password', '')}"
        method, body = o.get("method", "").upper() or None, None
        if "post-data" in o or "post-file" in o:
            body = o["post-data"].encode() if "post-data" in o else contents(o["post-file"])
            method = method or "POST"
        code, whole = 0, None
        if "O" in o and o["O"] != "-":
            whole = open(o["O"], "wb")
        for url in urls:
            code = _wget_one(address(url), o, opts, method, body, whole) or code
        if whole:
            whole.close()
        return code
    except Usage as e:
        print(f"wget: {e}", file=sys.stderr)
        return e.code
    except OSError as e:
        print(f"wget: {e.filename}: {e.strerror}", file=sys.stderr)
        return 3


def _wget_one(url, o, opts, method, body, whole):
    loud = "q" not in o
    say = (lambda text: print(text, file=sys.stderr)) if loud else (lambda text: None)

    def name_of(address):
        parts = urllib.parse.urlsplit(address)
        name = (parts.path.rsplit("/", 1)[-1] or "index.html") + (f"?{parts.query}" if parts.query else "")
        return os.path.join(o.get("P", ""), name)

    name = name_of(url)
    if "nc" in o and "O" not in o and os.path.exists(name):
        say(f"File '{name}' already there; not retrieving.")
        return 0
    headers = [("Accept", "*/*")]
    if body is not None:
        headers.append(("Content-Type", "application/x-www-form-urlencoded"))
    if "user" in opts:
        headers.append(("Authorization", f"Basic {base64.b64encode(opts['user'].encode()).decode()}"))
    headers += [(k, v) for k, v in (("User-Agent", opts.get("agent")), ("Referer", opts.get("referer"))) if v]
    for line in o["header"]:
        key, colon, value = line.partition(":")
        if not colon:
            raise Usage(f"--header: Invalid header '{line}'")
        headers = [(k, v) for k, v in headers if k.lower() != key.strip().lower()] + [(key.strip(), value.strip())]
    try:
        answer = _padfetch.fetch(url, method or ("HEAD" if "spider" in o else "GET"), headers, body, None, follow=True)
    except _padfetch.Unanswered:
        say("wget: the page did not pick the request up: wget works from the pad's terminal and Run")
        return 4
    except _padfetch.Failed as e:
        say(f"wget: {url}: {e}")
        return 4
    if "S" in o:
        print(f"  HTTP/1.1 {answer.status} {answer.reason}\n" + "\n".join(f"  {k}: {v}" for k, v in answer.headers), file=sys.stderr)
    if answer.status >= 400:
        say(f"wget: {url}: ERROR {answer.status}: {answer.reason}.")
        return 8
    if "spider" in o:
        say("Remote file exists.")
        return 0
    if o.get("O") == "-":
        sys.stdout.buffer.write(answer.body)
        sys.stdout.buffer.flush()
        return 0
    if whole:
        whole.write(answer.body)
        say(f"saved {o['O']}")
        return 0
    if "trust" in o:
        name = name_of(answer.url)
    named = re.search(r'filename="?([^";]+)"?', next((v for k, v in answer.headers if k.lower() == "content-disposition"), ""))
    if "disposition" in o and named:
        name = os.path.join(o.get("P", ""), named[1].replace("\\", "/").rsplit("/", 1)[-1] or "index.html")
    # One that is there is somebody's: the new one goes beside it, NAME.1.
    if "c" not in o and "N" not in o and os.path.lexists(name):
        name = next(f"{name}.{n}" for n in itertools.count(1) if not os.path.lexists(f"{name}.{n}"))
    if os.path.dirname(name):
        os.makedirs(os.path.dirname(name), exist_ok=True)
    with open(name, "wb") as f:
        f.write(answer.body)
    say(f"saved {name}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--as-wget":
        sys.exit(wget(sys.argv[2:]))
    sys.exit(main(sys.argv[1:]))
