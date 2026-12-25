/**
 * Working out what a command changed, and telling the server.
 *
 * ## Why this reads every file
 *
 * The plan was to walk metadata and read only what differs. The runtime does
 * not allow it: `FileStat` carries `kind` and `size` and nothing else — no
 * modification time, no hash. A script that rewrites a file to the same length
 * is ordinary (a counter, a date, a reordered column), so equal size proves
 * nothing and every candidate has to be read to be ruled out.
 *
 * That is affordable only because a pad is capped, at 2,000 files and 200 MB
 * on the paid plan and less on the free one (deploy/limits.env). It would not
 * be at any size where the caps stopped mattering, and if they rise much
 * further this is the first thing that breaks.
 *
 * ## When
 *
 * On the exit of a command, which is a real transaction boundary — it either
 * ran or it did not, and a half-written file is never published. A process
 * that never exits therefore never syncs, which is a known and deliberate gap:
 * fine for paste-run-look, wrong for a dev server.
 */
import type { Runtime } from "./runtime";
import type { Change, StoredFile } from "./store";

/** What the server is believed to hold, by path: the text files. */
export type Known = Map<string, string>;

/** The binary files the server holds, by path, as the base64 it keeps them in. */
export type Binaries = Map<string, string>;

/**
 * An empty folder, as the store keeps it: an empty `.keep` inside it, as git
 * users do. Paths are all the store has, so a folder with nothing in it had
 * nothing to imply it and was lost on reload; the marker implies it. It is
 * never shown in the tree — the folder is — and a sandbox may hold it as a
 * real file or just as the empty directory.
 */
export const MARKER = ".keep";

export function isMarker(path: string, content: string | null | undefined): boolean {
  return content === "" && path.endsWith(`/${MARKER}`);
}

/** The folder a marker keeps. */
export function markedFolder(path: string): string {
  return path.slice(0, -(MARKER.length + 1));
}

export function knownFrom(files: Record<string, StoredFile>): Known {
  const known: Known = new Map();
  for (const [path, file] of Object.entries(files)) {
    if (file.encoding === "utf8") known.set(path, file.content);
  }
  return known;
}

export function binariesFrom(files: Record<string, StoredFile>): Binaries {
  const binaries: Binaries = new Map();
  for (const [path, file] of Object.entries(files)) {
    if (file.encoding === "base64") binaries.set(path, file.content);
  }
  return binaries;
}

// `ignoreBOM` keeps a byte-order mark in the text rather than dropping it:
// dropped, every command read a file saved with one as changed — a file the
// page had written with the mark came back without it — and published it so,
// for everyone. Until 9 October.
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A file's bytes as text, or null when they are not text: not UTF-8, or with
 * a NUL in them, which text does not have and nearly every binary format does.
 * The same rule a zip's files are sorted by.
 */
export function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return strict.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * A megabyte or so at a time, both ways, and each a whole number of base64's
 * groups: three bytes, four characters.
 *
 * A file that is not text is base64 in the store and bytes in the sandbox,
 * and until 15 December each way made the whole of it at once, several times
 * over: `Uint8Array.from(atob(text), …)` walks a string of every byte as an
 * iterable, a value at a time, and for a 116 MB zip that was the tab — it
 * went in, the store had it, and the page that put it there crashed. A pad
 * holds 200 MB; what turns a file over has to cost about the file.
 */
const BASE64_STEP = 3 * 256 * 1024;

export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_STEP) {
    const piece = bytes.subarray(i, i + BASE64_STEP);
    let binary = "";
    // In pieces: one call per byte is slow, and one call for all of them can
    // pass more arguments than a function may take.
    for (let j = 0; j < piece.length; j += 0x8000) binary += String.fromCharCode(...piece.subarray(j, j + 0x8000));
    parts.push(btoa(binary));
  }
  return parts.join("");
}

export function fromBase64(text: string): Uint8Array {
  // Not in whole groups: not what this page or the store writes. Decoded as
  // one, as it always was, and refused by `atob` if it is not base64 at all.
  if (text.length % 4 !== 0) return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  const step = (BASE64_STEP / 3) * 4;
  let at = 0;
  for (let i = 0; i < text.length; i += step) {
    const binary = atob(text.slice(i, i + step));
    for (let j = 0; j < binary.length; j++) out[at++] = binary.charCodeAt(j);
  }
  return out;
}

/**
 * Files the page should not publish.
 *
 * A pad is what someone pasted in, not what a tool left behind. Without this a
 * single `python` run adds every `__pycache__` entry to the shared folder and
 * to everyone else's screen.
 */
const IGNORED = [
  /(^|\/)__pycache__\//,
  /\.pyc$/,
  /(^|\/)\.git\//,
  /(^|\/)node_modules\//,
  // The page's notes to the sandbox, and the sandbox's `~` — what
  // `aws configure` was told among it (commands.ts). At any depth, since a
  // copy of the folder is as private.
  /(^|\/)\.ajar\//,
  // A home directory, which the sandbox did not have until 18 October (HOME
  // is in .ajar since): `~` was not expanded, so what a tool kept
  // under it landed in the folder as a directory called `~`. pip kept its
  // whole download cache there — fifty files for one `pip install flask` —
  // until 16 October, saved in the pad for everyone.
  /^~\//,
  // What pip installs. numpy alone is 1,336 files and 32 MB, pandas with it
  // 4,332 — past the 500 files a pad holds, and a batch the store refused
  // whole took every other file a command made with it (18 October). The pad
  // keeps `requirements.txt` instead, which `pip install` adds to and Run
  // installs from (App.recordInstalled, App.installRequirements): each
  // visitor's own sandbox fetches the packages, in seconds.
  /^\.deps\//,
  // And in a virtual environment. One by another name than these is known by
  // what it holds (`environments`).
  /(^|\/)\.?venv\//,
  /(^|\/)site-packages\//,
];

/** The folders of a listing that `python -m venv` made, each ending in `/`. */
function environments(paths: readonly string[]): string[] {
  return paths.filter((path) => path.endsWith("/pyvenv.cfg")).map((path) => path.slice(0, -"pyvenv.cfg".length));
}

export function ignored(path: string): boolean {
  return IGNORED.some((re) => re.test(path));
}

/** What a system leaves in every folder it shows: nobody's file, and nothing anybody meant to bring. */
export function litter(path: string): boolean {
  const parts = path.split("/");
  return parts[0] === "__MACOSX" || parts.some((p) => p === ".DS_Store" || p === "Thumbs.db" || p === "desktop.ini" || p.startsWith("._"));
}

/**
 * Why the store will not keep a file at `path` — its `check_path` and its
 * `check_storable`, but for the folders `ignored` leaves out — or null when it
 * will. Asked before a save, so that one such file is left out and named
 * rather than sent with the rest, which the store would then refuse whole.
 */
export function unstorable(path: string): string | null {
  if (!path) return "it has no name";
  if (new TextEncoder().encode(path).length > 512) return "its path is longer than a pad keeps";
  if (path.includes("\\")) return "its name has a backslash, which a pad cannot keep — use / between folders";
  if (/[\u0000-\u001f\u007f-\u009f]/.test(path)) return "its name has a tab, a line break or another control character";
  if (/[\u202a-\u202e\u2066-\u2069]/.test(path)) return "its name has a character in it that shows the rest of it backwards";
  if (path === ".ajar" || path === ".deps") return "the page keeps a folder of that name for itself";
  if (path.startsWith("/") || path.split("/").some((p) => !p || p === "." || p === "..")) return "its path has an empty or relative part";
  return null;
}

/**
 * Why a file or folder made here would not stay in the pad, or null when it
 * will: what the store refuses, and what the page leaves out of it. Until 23
 * December such a name was taken. A file under `.git/` was refused by the
 * store with everything saved beside it, for as long as the page was open;
 * one under `~/` was saved, and deleted for everyone by the next command.
 */
export function unkept(path: string, folder = false): string | null {
  return unstorable(path) ?? (ignored(folder ? `${path}/${MARKER}` : path) ? "a pad leaves out node_modules, .git, __pycache__ and the like, so that would not be kept" : null);
}

export interface Diff {
  changes: Change[];
  /** The new state to remember, applied only once the server accepts. */
  next: Known;
  nextBinaries: Binaries;
}

/**
 * Compare the sandbox against what the server holds.
 *
 * Returns an empty change list when nothing moved, which is the common case —
 * most commands read rather than write, and an empty PUT would still bump the
 * sequence number and wake every other browser for nothing.
 */
export async function diff(rt: Runtime, known: Known, binaries: Binaries = new Map()): Promise<Diff> {
  const changes: Change[] = [];
  const next: Known = new Map();
  const nextBinaries: Binaries = new Map();

  const listed = await rt.list("", true);
  const made = environments(listed.map((entry) => entry.path));
  for (const entry of listed) {
    if (ignored(entry.path) || made.some((folder) => `${entry.path}/`.startsWith(folder))) continue;
    // An empty directory — `mkdir` in the terminal, or New folder — goes as
    // its marker, which the sandbox need not hold as a file.
    if (entry.emptyDir) {
      const marker = `${entry.path}/${MARKER}`;
      if (ignored(marker)) continue;
      next.set(marker, "");
      if (known.get(marker) !== "") changes.push({ path: marker, content: "" });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await rt.readBytes(entry.path);
    } catch {
      // Listed, and not readable just now: kept as the store has it, not
      // published as deleted — a read that failed is not a file gone (audit
      // R8). Gone between the listing and the read, the next command's
      // listing will not have it, and it goes then.
      if (known.has(entry.path)) next.set(entry.path, known.get(entry.path)!);
      if (binaries.has(entry.path)) nextBinaries.set(entry.path, binaries.get(entry.path)!);
      continue;
    }
    // Read as bytes and sorted here. It used to be read as text, which does
    // not refuse a binary: it replaces what is not UTF-8, so an image a
    // command made was published as garbled text, to everyone and to the
    // store, until 5 October.
    const text = textOf(bytes);
    if (text !== null) {
      next.set(entry.path, text);
      if (known.get(entry.path) !== text) changes.push({ path: entry.path, content: text });
    } else {
      const base64 = toBase64(bytes);
      nextBinaries.set(entry.path, base64);
      if (binaries.get(entry.path) !== base64) changes.push({ path: entry.path, content: base64, encoding: "base64" });
    }
  }

  // Gone, as text or as binary — a file that only changed kind is not. Nor
  // is one the listing above passed over: a program puts files into a pad
  // through its API (docs/use/pad-api.md), and those under `node_modules/`
  // went for everyone at the first command anybody ran (23 December).
  for (const [held, into] of [[known, next], [binaries, nextBinaries]] as const) {
    for (const [path, content] of held) {
      if (ignored(path)) into.set(path, content);
      else if (!next.has(path) && !nextBinaries.has(path)) changes.push({ path, content: null });
    }
  }

  return { changes, next, nextBinaries };
}
