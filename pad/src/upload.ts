/**
 * Files brought from somebody's own computer — picked, or dropped on the
 * page — sorted into what this pad takes and what it does not, before any of
 * them is read or sent.
 *
 * A pad takes a file of any kind. Text goes to the editor; anything else is
 * kept as its bytes, shown in the tree, there for a program to read, seen if
 * it is a picture, and downloaded again as it came. What it does not take is
 * decided by where the file would have to go, never by what it is: a path
 * the store cannot hold, a name that is a folder's here, a place under what
 * is a file here — and what the pad keeps out of every folder (`ignored`:
 * `node_modules`, `.git`, `__pycache__`), which a dragged project is full of.
 * Each of those is said, with its reason. Only a system's litter — a
 * `.DS_Store` in every folder a Mac has shown — is left out without a word.
 *
 * Pure, so `check.ts` can hold it to all of that without a browser's drop.
 */
import type { Brought } from "@ajar/workspace-ui/uploads";
import { ignored, litter, MARKER, unstorable } from "./sync";

/** Why a file under `node_modules` and the like is left out, of an upload or a zip. */
export const NOT_KEPT = "not kept in a pad";

export interface Sorted {
  /** What goes in, each at the path it will have in the pad. */
  taking: Brought[];
  /** Folders brought with nothing in them, as the markers that keep them. */
  markers: string[];
  /** What does not go in, at the path it would have had, and why. */
  left: { path: string; why: string }[];
}

/** What is in the pad already, for whether a path is free to be a file. */
export interface Here {
  files: ReadonlySet<string>;
  folders: ReadonlySet<string>;
}

/** Every folder a set of file paths implies. */
export function foldersOf(paths: Iterable<string>): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    for (let cut = path.lastIndexOf("/"); cut > 0; cut = path.lastIndexOf("/", cut - 1)) folders.add(path.slice(0, cut));
  }
  return folders;
}

/**
 * `brought`, to go into `folder` ("" is the top of the pad): which of it the
 * pad takes, and at what path.
 */
export function sortUpload(brought: Brought[], empty: string[], folder: string, here: Here): Sorted {
  const into = (rel: string) => (folder ? `${folder}/${rel}` : rel);
  const sorted: Sorted = { taking: [], markers: [], left: [] };
  const problem = (path: string): string | null => {
    const bad = unstorable(path);
    if (bad) return bad;
    if (ignored(path)) return NOT_KEPT;
    if (here.folders.has(path)) return "a folder's name here";
    for (let cut = path.lastIndexOf("/"); cut > 0; cut = path.lastIndexOf("/", cut - 1)) {
      const above = path.slice(0, cut);
      if (here.files.has(above)) return `${above} is a file here, not a folder`;
    }
    return null;
  };
  for (const { path: rel, file } of brought) {
    if (litter(rel)) continue;
    // As it is named: a backslash in a dropped file's name is part of the
    // name, not a folder as it is in a zip made on Windows, and is refused
    // by name rather than turned into one.
    const path = into(rel);
    const why = problem(path);
    if (why) sorted.left.push({ path, why });
    else sorted.taking.push({ path, file });
  }
  for (const rel of empty) {
    const dir = into(rel);
    const marker = `${dir}/${MARKER}`;
    if (litter(dir) || here.folders.has(dir) || here.files.has(dir) || problem(marker)) continue;
    sorted.markers.push(marker);
  }
  return sorted;
}

/**
 * What was left out, in words: by name, with why — the first two of each
 * reason and the first two reasons, and the rest counted. Hundreds of files
 * have one reason between them and are one clause.
 */
export function leftOutOf(left: Sorted["left"]): string {
  if (!left.length) return "";
  const reasons = new Map<string, string[]>();
  for (const { path, why } of left) reasons.set(why, [...(reasons.get(why) ?? []), path]);
  const said = [...reasons].slice(0, 2).map(([why, paths]) => `${paths.slice(0, 2).join(" and ")}${paths.length > 2 ? ` and ${paths.length - 2} more` : ""} (${why})`);
  const more = [...reasons].slice(2).reduce((n, [, paths]) => n + paths.length, 0);
  return `left out ${said.join("; ")}${more ? `; and ${more} more` : ""}`;
}

/** What `bytes` that are not text take in a pad, where they are kept as base64: a third more. */
export function storedAsBase64(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/** The bytes base64 text stands for. */
export function bytesOfBase64(text: string): number {
  return Math.floor((text.length * 3) / 4) - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);
}
