/**
 * A first Run, if the program is one for it: docs/dev/first-result.md. In a chunk of
 * its own with the list of what each module opens, and asked for before Run is pressed.
 */
import first from "virtual:first";
import { canRunFirst, FirstRun, type FirstOptions, wanted } from "./first-run";

export type { FirstEnded, FirstRun } from "./first-run";

/** More than this, and copying the pad's files is the wait. */
const MOST = 20 * 1024 * 1024;

export function begin(files: [string, Uint8Array][], read: (path: string) => string | undefined, options: Omit<FirstOptions, "from" | "files" | "ahead">): FirstRun | null {
  if (!first || !canRunFirst() || files.reduce((n, [, bytes]) => n + bytes.length, 0) > MOST) return null;
  const ahead = wanted(options.program, read, first.ahead);
  return ahead && new FirstRun({ ...options, from: first.from, files, ahead });
}

let coming: Promise<boolean> | null = null;

/** What every first Run starts from, into the browser's cache. Whether all of it is there. */
export function fetchFirst(priority: RequestPriority = "auto"): Promise<boolean> {
  if (!first || !canRunFirst()) return Promise.resolve(true);
  const { from } = first;
  const get = (name: string) => fetch(from + name, { priority }).then(async (r) => r.ok && (await r.arrayBuffer()).byteLength > 0);
  return (coming ??= Promise.all(["first.wasm", "first.mem"].map(get)).then((all) => all.every(Boolean), () => false));
}
