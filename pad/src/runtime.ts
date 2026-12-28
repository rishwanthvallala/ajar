/**
 * The WASIX runtime: one sandbox per session, and a way to run things in it.
 *
 * ## Where the files are
 *
 * The JavaScript filesystem view and the process filesystem view are *not the
 * same namespace*, and nothing in the API says so. Measured:
 *
 * ```text
 *   JS  rt.fs.readDir("/")        ->  transform.py  data.txt
 *   py  os.getcwd()               ->  /workspace
 *   py  os.listdir(".")           ->  transform.py  data.txt
 * ```
 *
 * So **the JS root is the process's working directory**. A file JS writes to
 * `/out.csv` is `out.csv` to the program, and a file the program writes in its
 * cwd is readable at `/out.csv`. Paths the JS side invents that look absolute
 * to a process — `/app/thing.py` — land at `/workspace/app/thing.py` instead,
 * which is how the first version of this file spent an afternoon watching
 * Python report `[Errno 44]` for a file `readDir` could plainly see.
 *
 * The convention, therefore: **every path in this application is relative to
 * the folder, and every command is given a bare relative path.**
 *
 * That was SDK 0.11. From 0.18 the JS view takes the process's own absolute
 * paths, and only ones inside `/workspace` — anything else is refused with
 * "sandbox filesystem paths must be inside `/workspace`". So the convention
 * stands and `at()` turns a folder path into the guest's: every call into
 * `box.fs` goes through it.
 *
 * ## Why the SDK is vendored
 *
 * `@wasmer/sdk` resolves its worker at runtime with `new URL(…,
 * import.meta.url)`, and that worker statically imports two siblings. Bundling
 * flattens the layout, the siblings 404, and every command hangs forever with
 * nothing thrown. See `vendor-wasmer-sdk` in vite.config.ts.
 *
 * ## Browser only
 *
 * The same package fails to compile under Node with `Validate("Unknown
 * validation error")`. The browser is the target, so this is not a problem to
 * solve — but it does mean the checks have to drive a real browser.
 */
import type { CommandRef, Sandbox, SandboxOptions, Wasmer as WasmerClass } from "@wasmer/sdk";

declare const __SDK_URL__: string;

/** The folder, as a process in the sandbox sees it. */
export const ROOT = "/workspace";

/** A path in the folder — `src/app.py`, or "" for the folder itself — as the sandbox's filesystem takes it. */
export function at(path: string): string {
  return path ? `${ROOT}/${path}` : ROOT;
}

/**
 * The binary set, pinned.
 *
 * Which versions are available is part of the product rather than an
 * implementation detail — a folder that ran last week has to run this week.
 *
 * `=` is what pins. A bare version is a range: `wasmer/coreutils@1.0.25`
 * resolves to 1.0.27, the newest 1.x, which is how every one of these used to
 * float — measured on 28 September by asking for 1.0.25 and watching 1.0.27
 * arrive. They only matched because each was still its package's newest.
 *
 * A dependency one of these brings in is not named here, and naming it does
 * not help: bash's coreutils is resolved from bash's own range whatever else
 * is installed. That pin is in `public/sw.js`.
 *
 * Every one of these is a version the registry actually publishes. An invented
 * one fails at sandbox construction with a registry error, which is a long way
 * from the line that guessed it.
 */
export const PACKAGES = {
  // Our own build of bash 5.1.16, with job control (scripts/runtime/). The
  // registry's wasmer/bash 1.0.25, here from September to December, has none,
  // and does not know the jobs and groups this engine does.
  shell: "ajar/bash@=5.1.16",
  // No coreutils of our own. bash depends on wasmer/coreutils (^1.0.19, held
  // to 1.0.27 in public/sw.js), and pinning sharrattj/coreutils as well meant
  // every first visit downloaded both: 1.2 MB for a second copy of the same
  // uutils 0.0.7 build, missing the same commands. The commands now come from
  // bash's.
  python: "python/python@=3.13.20",
  // The text-processing three. They live under `wasmer/`, not `sharrattj/`,
  // which is why an earlier search concluded they did not exist at all — the
  // registry's own search returns nothing for any query, including `python`,
  // so a namespace guess is the only way to find anything.
  grep: "wasmer/grep@=3.12.0",
  sed: "wasmer/sed@=4.9.0",
  find: "wasmer/find@=4.10.0",
  // Five more, 8.7 MB raw between them against a 71 MB baseline. Each was
  // installed and exercised against its documented behaviour before being
  // added — see the probe catalogue. The heavy ones that also work (node at
  // 74 MB, php at 82, git at 85, clang at 104) are each a first-load decision
  // of their own and are deliberately not here.
  jq: "syrusakbary/jq@=0.1.0",
  gzip: "wasmer/gzip@=1.14.0",
  tar: "wasmer/tar@=1.35.0",
  // ps, top, free, uptime, pgrep, pkill, pidof and vmstat, ours, 0.25 MB. Not
  // fetched when first typed, as the rest of ours are: that takes a new shell,
  // and what `ps` was asked about would have ended with the old one.
  procps: "ajar/procps@=4.0.5",
  // sqlite/sqlite, the `sqlite3` command, was dropped on 25 September: 1.1 MB
  // on every first visit for a second copy of an engine python already
  // carries. `import sqlite3` still works; the command line does not.
  quickjs: "saghul/quickjs@=0.0.3",
} as const;

/** Extension to the command that runs it. Anything absent is not runnable. */
export const INTERPRETERS: Record<string, string> = {
  py: "python",
};

export function interpreterFor(path: string): string | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return INTERPRETERS[ext] ?? null;
}

/**
 * For a shell, as it opens: what `Runtime.leftBy` could not put in its place. A shell
 * has a /tmp of its own, so nobody else can.
 */
export const TAKE_LEFT = "cp -r /workspace/.ajar/left/tmp/. /tmp; rm -rf /workspace/.ajar/left";

/** Versions of a file kept while a command runs (`Runtime.recordVersions`). */
const VERSIONS_KEPT = 64;

let loading: Promise<{ Wasmer: typeof WasmerClass }> | null = null;

export function sdk() {
  // `@vite-ignore` keeps the bundler out of this path so the browser resolves
  // it against the vendored copy, where the SDK's own relative imports line up.
  loading ??= (import(/* @vite-ignore */ `${__SDK_URL__}/dist/index.js`) as Promise<{
    Wasmer: typeof WasmerClass;
  }>).catch((e: unknown) => {
    // Forgotten, so a failed fetch is tried again by the next caller.
    loading = null;
    throw e;
  });
  return loading;
}

/**
 * Serve the pinned packages from this origin.
 *
 * Registered before anything asks for a package. The SDK has no registry
 * override and its browser build cannot decode in-memory WEBC —
 * `packages.load(bytes)` fails with `FeatureNotEnabled { "authoring" }` — so
 * rewriting the request in a service worker is the available interception
 * point, and the only one that also covers the workers the SDK downloads in.
 *
 * Failure here is not fatal: without the worker the packages come from
 * Wasmer's CDN, uncompressed and slower, which is worse but not broken.
 */
export async function mirrorPackages(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    // Not for ever: installing it reads three files, and one that hangs held
    // the first Run for as long as it hung.
    await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 10_000))]);
    // A worker that is registered but not yet controlling this page would let
    // the first — and largest — download slip past it. After a Shift-reload
    // none is, and none would be: it is asked (sw.js, "claim").
    if (!navigator.serviceWorker.controller && reg.active) {
      const worker = reg.active;
      await new Promise<void>((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
          once: true,
        });
        worker.postMessage("claim");
        setTimeout(resolve, 2000);
      });
    }
    return navigator.serviceWorker.controller !== null;
  } catch {
    return false;
  }
}

/**
 * Start fetching the runtime without waiting for it.
 *
 */
export function prefetch(): void {
  void sdk();
}

/** What a sandbox starts with besides the shell (`Runtime.start`). */
const START_PACKAGES = [
  PACKAGES.python,
  PACKAGES.grep,
  PACKAGES.sed,
  PACKAGES.find,
  PACKAGES.jq,
  PACKAGES.gzip,
  PACKAGES.tar,
  PACKAGES.procps,
  PACKAGES.quickjs,
];

/**
 * The files of this origin's mirror a runtime's start downloads: the shell
 * and `START_PACKAGES` at their pins, and what they use. Read off our own
 * packages' answers, the registry's as recorded, and the mirror's manifest, as
 * the service worker serves them (sw.js), which hold one version of each
 * package used.
 */
async function startFiles(): Promise<string[]> {
  const [recorded, mirror, own] = await Promise.all([
    fetch("/packages/registry.json").then((r) => r.json()),
    fetch("/packages/manifest.json").then((r) => r.json()),
    fetch("/packages/own.json").then((r) => (r.ok ? r.json() : {})),
  ]) as [Record<string, unknown>, Record<string, string>, { answers?: object; files?: Record<string, string> }];
  const manifest = { ...mirror, ...own.files };
  type Version = { version: string; v3?: { piritaDownloadUrl?: string | null; webcManifest?: string | null } };
  const answers = { ...((recorded as { answers?: object }).answers ?? recorded), ...own.answers } as Record<string, { data?: { getPackage?: { versions?: Version[] } } }>;
  const files = new Set<string>();
  const seen = new Set<string>();
  const add = (spec: string) => {
    const at = spec.lastIndexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    const pin = at > 0 && spec.slice(at + 1).startsWith("=") ? spec.slice(at + 2) : null;
    if (seen.has(name)) return;
    seen.add(name);
    const versions = answers[name]?.data?.getPackage?.versions ?? [];
    const mirrored = (v: Version) => manifest[v.v3?.piritaDownloadUrl ?? ""];
    // The pinned version; for what a package uses, by a range, the one
    // version the mirror has.
    const version = versions.find((v) => (pin === null || v.version === pin) && mirrored(v));
    const file = version && mirrored(version);
    if (!version || !file) return;
    files.add(file);
    try {
      const uses = (JSON.parse(version.v3?.webcManifest ?? "{}") as { use?: Record<string, string> }).use ?? {};
      for (const dep of Object.values(uses)) add(dep);
    } catch {
      // A manifest that does not parse: its own file is still fetched.
    }
  };
  for (const spec of [PACKAGES.shell, ...START_PACKAGES]) add(spec);
  return [...files];
}

let fetching: Promise<boolean> | null = null;

/**
 * Fetch what a runtime's start will download — the SDK's wasm and the
 * packages — into the browser's cache, and start nothing: no module run, no
 * wasm compiled, no sandbox. One file at a time and at low priority, so that
 * whatever the page asks for meanwhile goes first; each body read through and
 * let go, not kept. When the runtime does start, all of it comes from the
 * cache. See `App.prefetchSoon`. Whether all of it came: with no mirror on
 * this origin — a build without the packages, as CI's — none does, and the
 * runtime fetches its packages from Wasmer's CDN when it starts.
 */
export function prefetchBytes(): Promise<boolean> {
  fetching ??= (async () => {
    const urls = [`${__SDK_URL__}/pkg/wasmer_sdk_js_bg.wasm`, ...(await startFiles())];
    if (urls.length === 1) return false;
    for (const url of urls) {
      const res = await fetch(url, { priority: "low" } as RequestInit);
      if (!res.ok) return false;
      const reader = res.body?.getReader();
      if (reader) for (;;) if ((await reader.read()).done) break;
    }
    return true;
  })().catch(() => {
    // Not kept: the runtime fetches whatever is missing when it starts.
    fetching = null;
    return false;
  });
  return fetching;
}

/** Megabits a second below which the runtime is not fetched unasked. */
export const SPARE_MBPS = 5;

/**
 * Whether a connection can spare the runtime's 15 MB without being asked: not
 * in data saver, not a slow link — by the browser's own estimate where it
 * gives one (Chromium's `navigator.connection`), and where it does not
 * (Safari, Firefox) by how fast `loaded`, this page's own larger downloads,
 * came. A page whose downloads all came from the cache is a returning
 * visitor's, whose runtime is in the cache too: it spares them.
 */
export function spareConnection(
  connection: { saveData?: boolean; effectiveType?: string; downlink?: number } | undefined,
  loaded: { transferSize: number; duration: number }[],
): boolean {
  if (connection?.saveData) return false;
  if (connection?.effectiveType && connection.effectiveType !== "4g") return false;
  if (typeof connection?.downlink === "number") return connection.downlink >= SPARE_MBPS;
  const big = loaded.filter((e) => e.transferSize > 200_000 && e.duration > 0);
  if (big.length === 0) return true;
  const bits = big.reduce((sum, e) => sum + e.transferSize, 0) * 8;
  const seconds = big.reduce((sum, e) => sum + e.duration, 0) / 1000;
  return bits / seconds / 1e6 >= SPARE_MBPS;
}

export interface Ran {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface Entry {
  path: string;
  size: number;
  /** A directory with nothing in it, when the listing was asked for those. */
  emptyDir?: boolean;
}

export class Runtime {
  private constructor(
    private readonly box: Sandbox,
    private readonly bash: CommandRef,
  ) {}

  /**
   * The text the page last put in each file, and the writes still on their
   * way. A command's changes are what differs from these: a file still
   * holding what the page wrote is one the command did not touch, however
   * far the live document has moved on since — and reading it back as the
   * command's work put that older text over whatever somebody had typed
   * meanwhile, a character or a paste at a time.
   */
  private readonly written = new Map<string, string>();
  private inFlight = new Set<Promise<unknown>>();

  /**
   * Add a package to the running sandbox, by registry name: its commands are
   * there for the next one run.
   */
  async install(pkg: string): Promise<void> {
    await this.box.installPackage(pkg);
    this.installed.add(pkg);
  }

  /** The packages `install` has added, by the name it was given. */
  readonly installed = new Set<string>();

  /** What the page last wrote to `path`, if it was text and is still there. */
  wrote(path: string): string | undefined {
    return this.written.get(path);
  }

  /** What `path` holds now, read back after a command: the next one's base. */
  saw(path: string, contents: string): void {
    this.written.set(path, contents);
  }

  /**
   * Every version the page wrote to each file while a command ran, from the
   * one it held when the command started. Somebody typing elsewhere is
   * written in as they type, so a command that read a file and then wrote it
   * read one of these, and which is not known: `sed -i` read `abcdef`, the
   * page wrote `abcdefg`, sed wrote its change to `abcdef`, and measured
   * from the last write that change took the `g` out. See `App.publish`.
   */
  private versions: Map<string, string[]> | null = null;

  /**
   * A command is starting: keep what is written to each file until it is read back.
   *
   * Kept going if already under way. With two terminals, a command started in
   * one while the other's runs would otherwise throw away the versions the
   * first may have read, and its change would be measured from the wrong one.
   */
  recordVersions(): void {
    this.versions ??= new Map([...this.written].map(([path, text]) => [path, [text]]));
  }

  /**
   * What a program changed that ran before the sandbox was there (first/), put into it
   * as a command's own doing: not as something the page wrote. `from` is the text of
   * each file it was given, which is what it may have read. Returns the names of any it
   * could not put there: the sandbox is of use without them.
   */
  async leftBy(changed: [string, Uint8Array][], gone: string[], from: Map<string, string>): Promise<string[]> {
    this.recordVersions();
    const refused: string[] = [];
    for (const [path, bytes] of changed) {
      try {
        const text = from.get(path);
        if (text !== undefined) this.versions!.set(path, [text, ...(this.versions!.get(path) ?? [])]);
        // The page reaches only the pad's folder. What goes elsewhere is taken there from it (`TAKE_LEFT`).
        const to = at(path.startsWith("/") ? `.ajar/left${path}` : path);
        await this.box.fs.mkdir(to.slice(0, to.lastIndexOf("/")), { recursive: true });
        if (!path.endsWith("/")) await this.box.fs.writeFile(to, bytes);
      } catch {
        refused.push(path);
      }
    }
    for (const path of gone) {
      // Typed in since: that is not what the program took away.
      const now = this.written.get(path);
      if (now === undefined || now === from.get(path)) await this.box.fs.remove(at(path)).catch(() => {});
    }
    return refused;
  }

  /** What was kept since `recordVersions`, and keep nothing more. */
  takeVersions(): Map<string, string[]> {
    const kept = this.versions ?? new Map([...this.written].map(([path, text]) => [path, [text]]));
    this.versions = null;
    return kept;
  }

  /** Once every write already asked for has landed. */
  async settled(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work)).catch(() => {});
    return work;
  }

  /**
   * `files` keys are root-relative JS paths: `"main.py"`, not `"/app/main.py"`.
   *
   * `install` overrides the shipped package set. Only the package probe passes
   * it — the product always wants the pinned list, and a caller that could
   * choose silently would be a way for the two to drift.
   */
  static async start(
    files: Record<string, string | Uint8Array> = {},
    install?: { shell?: string; packages?: string[]; network?: SandboxOptions["network"] },
  ): Promise<Runtime> {
    const { Wasmer } = await sdk();
    const wasmer = new Wasmer();

    // By registry name, with the service worker quietly serving our mirror.
    // Loaded as an object rather than a string because more than one installed
    // package exports a command called `bash` — the python package ships one
    // too — and a bare name is refused as ambiguous.
    const shellPkg = await wasmer.packages.load(install?.shell ?? PACKAGES.shell);
    const bash = shellPkg.command("bash");

    const box = await wasmer.sandboxes.create({
      packages: [
        shellPkg,
        ...(install?.packages ?? START_PACKAGES),
      ],
      shell: bash,
      // Omitted by default, which the SDK reads as `disabled` — that is why a
      // socket in the sandbox answers ENOTSUP. See docs/dev/networking.md.
      ...(install?.network ? { network: install.network } : {}),
      files: Object.fromEntries(Object.entries(files).map(([p, c]) => [at(p), c])),
    });
    const runtime = new Runtime(box, bash);
    // What it starts with is written by the page too.
    for (const [path, contents] of Object.entries(files)) {
      if (typeof contents === "string") runtime.written.set(path, contents);
    }
    return runtime;
  }

  /**
   * Run a command. A non-zero exit is a result, not an exception — a failing
   * script is the normal case here and the output is the point.
   */
  async run(program: string, args: string[]): Promise<Ran> {
    const out = await this.box.command(program, args).run({ check: false });
    return { exitCode: out.exitCode, stdout: out.stdout.text(), stderr: out.stderr.text() };
  }

  /** The raw sandbox, for its files, and the ports the preview listens for. */
  sandbox(): Sandbox {
    return this.box;
  }

  read(path: string): Promise<string> {
    return this.box.fs.readText(at(path));
  }

  /** A file as it is, for the files that are not text. */
  readBytes(path: string): Promise<Uint8Array> {
    return this.box.fs.readFile(at(path));
  }

  writeBytes(path: string, bytes: Uint8Array): Promise<void> {
    this.written.delete(path);
    return this.track((async () => {
      const slash = path.lastIndexOf("/");
      if (slash > 0) {
        await this.box.fs.mkdir(at(path.slice(0, slash)), { recursive: true });
      }
      await this.box.fs.writeFile(at(path), bytes);
    })());
  }

  write(path: string, contents: string): Promise<void> {
    // Recorded as it is asked for, in order: the last asked for is the one
    // the file ends up holding.
    this.written.set(path, contents);
    if (this.versions) {
      const kept = this.versions.get(path) ?? [];
      kept.push(contents);
      // The first, and a keystroke's worth of the latest: a long command in a
      // file being typed in is a version a keystroke.
      if (kept.length > VERSIONS_KEPT) kept.splice(1, kept.length - VERSIONS_KEPT);
      this.versions.set(path, kept);
    }
    return this.track((async () => {
      const slash = path.lastIndexOf("/");
      if (slash > 0) {
        await this.box.fs.mkdir(at(path.slice(0, slash)), { recursive: true });
      }
      await this.box.fs.writeText(at(path), contents);
    })());
  }

  remove(path: string): Promise<void> {
    this.written.delete(path);
    return this.track(this.box.fs.remove(at(path)));
  }

  /** A directory and everything in it. */
  removeTree(path: string): Promise<void> {
    for (const p of [...this.written.keys()]) if (p.startsWith(`${path}/`)) this.written.delete(p);
    return this.track(this.box.fs.remove(at(path), { recursive: true }));
  }

  /**
   * A file that went elsewhere, and the folders it leaves empty. Folders are
   * the pad's only when something — a file, or an empty folder's marker —
   * implies them, so one emptied by somebody else's move or deletion goes
   * here too; left behind, the next command would publish it back.
   */
  async removeAndPrune(path: string): Promise<void> {
    await this.remove(path).catch(() => {});
    for (let dir = path.slice(0, Math.max(0, path.lastIndexOf("/"))); dir; dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/")))) {
      const inside = await this.box.fs.readDir(at(dir)).catch(() => null);
      if (!inside || inside.length > 0) return;
      await this.box.fs.remove(at(dir)).catch(() => {});
    }
  }

  /**
   * Every file in the sandbox, recursively.
   *
   * `FileStat` carries `kind` and `size` and nothing else — no mtime, no hash —
   * so a caller comparing this against a previous listing can only use size as
   * a first filter and must read anything it cannot rule out. That is
   * affordable because the folder is capped; it would not be otherwise.
   */
  async list(dir = "", emptyDirs = false): Promise<Entry[]> {
    const out: Entry[] = [];
    for (const entry of await this.box.fs.readDir(at(dir))) {
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.kind === "directory") {
        const inner = await this.list(path, emptyDirs);
        // With empty directories reported, nothing inside means nothing at all.
        if (emptyDirs && inner.length === 0) out.push({ path, size: 0, emptyDir: true });
        else out.push(...inner);
      } else {
        out.push({ path, size: entry.size });
      }
    }
    return out;
  }

  /**
   * A long-lived interactive shell with a terminal attached.
   *
   * One of these per session, not one per command — the whole point of Run
   * typing into a shell rather than executing on its own is that there is a
   * single environment, and a fresh process per command would be several.
   */
  spawnShell(columns: number, rows: number) {
    // Only `terminal`. The SDK's own docs say it implies piped stdio, and
    // naming the three explicitly alongside it silently replaces the pty with
    // plain pipes — bash then sees no tty, prints no prompt, echoes nothing,
    // and the terminal can only ever be written to. That cost this project a
    // wrong conclusion in a design note: interactive shells are fine here.
    return this.box.command(this.bash, ["-i"]).spawn({ terminal: { columns, rows } });
  }

  close(): Promise<void> {
    return this.box.close();
  }
}
