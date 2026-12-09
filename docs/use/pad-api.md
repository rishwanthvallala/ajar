# The pad's API, for programs

A pad at `https://code.rishwanth.dev/<name>` is a folder of files that
people open in a browser: an editor, a terminal, and whatever is in the
folder. This is how a program — a script, an agent — makes one, puts files
in it, reads them back and changes them, with plain HTTP and no sign-in.
This page is served at `/api/`.

The host below is `https://code.rishwanth.dev`. Answers are JSON where they
say so and plain text when a request is refused: the text says what was
wrong, and is meant to be read.

## In short

```sh
H=https://code.rishwanth.dev
NAME=$(curl -sS -X POST $H/api/pads | jq -r .name)        # a name nobody has: three words
curl -sS -X PUT --data-binary @report.pdf $H/api/pad/$NAME/files/docs/report.pdf
curl -sS -X PUT --data-binary 'print("hi")' $H/api/pad/$NAME/files/main.py
curl -sS $H/api/pad/$NAME/files                           # what is in it
curl -sS $H/api/pad/$NAME/files/main.py                   # one file, as it is
curl -sS -X DELETE $H/api/pad/$NAME/files/main.py
echo "$H/$NAME"                                           # the link to give a person
```

## A pad

- **Its name is its address**: 1 to 64 of `a-z`, `0-9` and `-`. A pad
  exists once something has been written to it; there is nothing to create
  first. `POST /api/pads` only hands back a name that is free —
  `{"name", "url", "files"}` — and you may as well choose your own.
- **Anyone with the name can read and change it**, unless somebody signed
  in owns it and has said otherwise. Treat the name as the secret, and do
  not put secrets in a pad.
- **A pad somebody owns** may need a link's code to read or to change:
  send it as the header `x-pad-code: <code>`, the part after `#` in the
  link they gave you. Without it the answer is `403`, and says which —
  private, or view only.
- **What it holds**: `GET /api/limits?pad=<name>` says, as `pad.files` and
  `pad.bytes`. 500 files and 50 MB when nobody owns it; 1,500 files in a
  pad of an account; more on the paid plan. A pad nobody owns lasts 90
  days after it was last opened or written.

## Files, one at a time

`/api/pad/<name>/files/<path>` is one file, and `<path>` is its path in the
pad, with `/` between folders (`src/app/main.py`). Folders are not made or
removed: a file's path implies them.

| | |
|---|---|
| `PUT` | The body is the file, as it is — any bytes, any type, up to 24 MB. Makes it or replaces it. Answers `{"path", "seq", "hash", "bytes", "text"}` |
| `GET` | The file, as it is. `ETag` is its hash; `x-pad-text: 1` when it is text |
| `DELETE` | Removes it. `404` if it is not there |
| `GET /api/pad/<name>/files` | The listing: `{"exists", "seq", "files": [{"path", "bytes", "text", "hash", "seq"}]}`, no contents |

- **Text or not is decided by the bytes**: valid UTF-8 with no NUL in it is
  text, and opens in the editor; anything else is kept byte for byte, shown
  in the file list, readable by a program run in the pad, and downloaded
  as it came.
- **`bytes`** is what a file takes of the pad's room: its size when it is
  text, and a third more than its size when it is not.
- **To replace only what you read**, send `If-Match: <hash>` with a `PUT`:
  it is refused with `409` if the file has changed since. Without it, the
  last write wins.
- A path the pad cannot keep — empty parts, `..`, a backslash, a control
  character, over 512 bytes — is refused with `400` and the reason.
  `node_modules/`, `.git/`, `__pycache__/` and `.pyc` files are taken, but
  the page does not show them and removes them when somebody next runs a
  command in the pad: do not put them in one.

## Many files at once

`PUT /api/pad/<name>` with JSON takes many changes as one — all of them or
none — which is what to use for a project:

```sh
curl -sS -X PUT -H 'content-type: application/json' -H 'x-pad-notify: 1' \
  --data '{"writes":[
    {"path":"main.py","content":"print(1)\n"},
    {"path":"data/logo.png","content":"iVBORw0KGgo=","encoding":"base64"},
    {"path":"old.txt","content":null}
  ]}' $H/api/pad/$NAME
```

- `content` is the file's text, or its base64 with `"encoding":"base64"`;
  `null` removes the file. The answer is `{"seq", "hashes"}`.
- One request is at most 33 MB of JSON, and at most four changes for every
  file the pad may hold.
- `x-pad-notify: 1` tells whoever has the pad open that it changed (below).
  The one-file routes always do.

`GET /api/pad/<name>` is the whole pad as JSON — every file's content, text
as text and the rest as base64 — for when you want all of it.

## People watching

A pad may be open in somebody's browser while you write to it. They see a
file you add, change or remove within a second or two, without reloading:
the file list updates, and a file they have open takes your change.

Two things follow. **Somebody typing in a file as you replace it** may type
over part of what you wrote: their page merges the two, and their next save
is the result. Use `If-Match` and read again after writing if it matters.
And **nothing you write runs**: a pad's programs run in the browser of
whoever presses Run or types in its terminal. There is no route that runs
code, and no output to fetch but what a person's run last printed
(`GET /api/pad/<name>/run`).

## Refusals

| | |
|---|---|
| `400` | A name or path that will not do; the text says why |
| `403` | The pad is private, or yours to view and not to change |
| `404` | No such file, or no such route |
| `409` | `If-Match` did not match: the file changed |
| `410` | The pad was deleted by its owner |
| `413` | Too big for the pad: more bytes or files than it holds. The text has the numbers |
| `429` | Too much from this address — too many reads at once, or more added today than an address may (256 MB). Wait, and try again |
| `503`, `507` | The server is busy, or out of room: try again later |

## Being a good guest

One pad per piece of work rather than one per file. Send a project as one
`PUT` of many writes rather than hundreds of requests. Do not poll a
listing more than every few seconds: `seq` in it only changes when the pad
does.
