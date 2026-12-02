/**
 * Files from the person's own computer, on their way into a pad or a host's
 * folder: picked in the browser's own dialog, or dragged onto the page — from
 * Downloads, the desktop, the browser's list of what it has downloaded — one
 * file or many, of any kind, or a folder with everything in it.
 *
 * Both products' pages take them the same way and then do their own thing
 * with them: the pad writes them to its store, a session's page sends them
 * to the host. What is here is only the part before that — which is the part
 * a browser makes awkward. A dragged folder arrives as one "file" of a few
 * bytes that cannot be read; what is in it has to be asked for, a hundred
 * entries at a time, through an interface from 2012 that was never finished.
 * And all of it has to be asked for before the drop's handler returns: a
 * moment later the browser has emptied what was dropped.
 */

/** One file brought in, and where it was within what was brought: `notes.txt`, or `proj/src/a.py` from a dragged folder. */
export interface Brought {
  path: string;
  file: File;
}

export interface Dropped {
  files: Brought[];
  /** Folders dragged in with nothing in them: nothing implies them, so they are named. */
  empty: string[];
  /** Names of what could not be read at all — gone since it was picked up, or not the browser's to open. */
  unreadable: string[];
  /** Folders not gone into, because the caller said not to (`skip`). */
  skipped: string[];
  /** There were more than `max` files, and the rest were not looked at. */
  more: boolean;
}

/** Ask for files from this computer: any of them, any number. None when the person thinks better of it. */
export function pickFiles(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    // No `accept`: a dialog given one greys out every file it does not name,
    // which reads as "this cannot be uploaded".
    input.multiple = true;
    input.addEventListener("change", () => resolve([...(input.files ?? [])]), { once: true });
    input.addEventListener("cancel", () => resolve([]), { once: true });
    input.click();
  });
}

/** Whether a drag is of files from outside the page, rather than of something in it. */
export function carriesFiles(e: DragEvent): boolean {
  return [...(e.dataTransfer?.types ?? [])].includes("Files");
}

/**
 * Everything in a drop: its files, and the files of every folder in it, each
 * with its path from where it was picked up. **Call it in the drop's handler,
 * before anything is awaited** — it takes hold of what was dropped at once,
 * and reads it afterwards.
 *
 * It stops at `max` files: a folder dragged in by mistake — a home directory
 * — is a hundred thousand of them, and nothing would have taken them anyway.
 * And it does not go into a folder `skip` names: a project's `node_modules`
 * is most of its files and none of what was meant.
 */
export function droppedFiles(data: DataTransfer, opts: { max?: number; skip?: (folder: string) => boolean } = {}): Promise<Dropped> {
  const max = opts.max ?? 5000;
  const plain = [...data.files];
  const entries = [...data.items].filter((item) => item.kind === "file").map((item) => item.webkitGetAsEntry?.() ?? null);
  const out: Dropped = { files: [], empty: [], unreadable: [], skipped: [], more: false };
  // A browser without the entries, or a drop that has none: its files as
  // they are, and a folder among them as something that could not be read.
  if (!entries.length || entries.some((entry) => entry === null)) {
    return Promise.all(
      plain.map(async (file) => {
        if (await readable(file)) out.files.push({ path: file.name, file });
        else out.unreadable.push(file.name);
      }),
    ).then(() => out);
  }
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (out.more) return;
    const path = entry.fullPath.replace(/^\/+/, "");
    if (entry.isFile) {
      if (out.files.length >= max) return void (out.more = true);
      try {
        const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
        out.files.push({ path, file });
      } catch {
        out.unreadable.push(path);
      }
      return;
    }
    if (opts.skip?.(path)) return void out.skipped.push(path);
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    let any = false;
    for (;;) {
      // A hundred at a time, until it hands back none.
      let batch: FileSystemEntry[];
      try {
        batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      } catch {
        out.unreadable.push(path);
        return;
      }
      if (!batch.length) break;
      any = true;
      for (const child of batch) await walk(child);
      if (out.more) return;
    }
    if (!any) out.empty.push(path);
  };
  return (async () => {
    for (const entry of entries) await walk(entry!);
    out.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return out;
  })();
}

/** Whether a dropped "file" is one: a folder comes as a File too, and fails at its first byte. */
async function readable(file: File): Promise<boolean> {
  try {
    await file.slice(0, 1).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}
