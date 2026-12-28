/**
 * What Python asks of the machine under it, answered in one thread and without
 * the engine: files in memory, a clock, a terminal. For a first Run that
 * waits for neither (docs/dev/first-result.md).
 *
 * It is the whole of what it can do. What it cannot — a socket, a thread, a
 * program started, a compiled extension — is not refused, which a program would
 * take for an answer: it throws `Beyond`, and the Run is given to the engine.
 *
 * The build runs Python on it too, to make the copy a Run starts from
 * (scripts/first/build.mjs), so what that copy remembers of its files and its
 * terminal is what a Run finds. Nothing here is the browser's or Node's: both
 * give it an `Io`.
 */

/** A call this cannot answer. */
export class Beyond extends Error {
  call: string;
  constructor(call: string) {
    super(`python asked for ${call}`);
    this.call = call;
  }
}

/** The program ended. */
export class Exit extends Error {
  code: number;
  signal: number;
  constructor(code: number, signal = 0) {
    super(`exit ${code}`);
    this.code = code;
    this.signal = signal;
  }
}

export interface Tty {
  cols: number;
  rows: number;
  echo: boolean;
  lines: boolean;
}

export interface Io {
  write(bytes: Uint8Array): void;
  /** Up to `max` bytes typed: none is the end of input, null is a ctrl-c instead. Waits. */
  read(max: number): Uint8Array | null;
  /** Whether a read would not wait. */
  readable(): boolean;
  /** Up to so long, or until a key or a ctrl-c: whether there was a ctrl-c. */
  wait(ms: number): boolean;
  /** A file of the library, whose contents are not here yet. */
  load(path: string): Uint8Array;
  tty(): Tty;
  setTty(tty: Tty): void;
}

const DIR = 3;
const FILE = 4;
const CHAR = 2;
const LINK = 7;

export interface Node {
  kind: number;
  ino: number;
  /** In nanoseconds. */
  mtime: bigint;
  size: number;
  /** A file's bytes, the first `size` of them; none yet for one of the library's. */
  data?: Uint8Array;
  children?: Map<string, Node>;
  target?: string;
  /** Of the image: read-only, as a package's files are in the engine. */
  fixed?: boolean;
}

const EBADF = 8, EEXIST = 20, EINTR = 27, EINVAL = 28, EISDIR = 31, ELOOP = 32, ENOENT = 44, ENOTDIR = 54, ENOTEMPTY = 55, EPERM = 63, ESPIPE = 70, ERANGE = 68, EROFS = 69, EXDEV = 75;

class Failed extends Error {
  errno: number;
  constructor(errno: number) {
    super(`errno ${errno}`);
    this.errno = errno;
  }
}

export class Files {
  private inodes = 1;
  readonly root: Node = this.folder(0n);
  now: () => bigint = () => BigInt(Date.now()) * 1_000_000n;

  private folder(mtime: bigint): Node {
    return { kind: DIR, ino: this.inodes++, mtime, size: 0, children: new Map() };
  }

  /** The node at an absolute path, following links; `last` whether the last one is. */
  find(path: string, last = true, depth = 0): Node | null {
    if (depth > 20) throw new Failed(ELOOP);
    let node = this.root;
    const parts = path.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      if (node.kind !== DIR) throw new Failed(ENOTDIR);
      const next = node.children!.get(parts[i]!);
      if (!next) return null;
      if (next.kind === LINK && (last || i < parts.length - 1)) {
        const to = clean(next.target!, `/${parts.slice(0, i).join("/")}`);
        return this.find([to, ...parts.slice(i + 1)].join("/"), last, depth + 1);
      }
      node = next;
    }
    return node;
  }

  /** The folder a path is in, and its name there. */
  parent(path: string): [Node, string] {
    const at = path.lastIndexOf("/");
    const dir = this.find(path.slice(0, at));
    if (!dir) throw new Failed(ENOENT);
    if (dir.kind !== DIR) throw new Failed(ENOTDIR);
    return [dir, path.slice(at + 1)];
  }

  touch(dir: Node): void {
    if (dir.fixed) throw new Failed(EROFS);
    dir.mtime = this.now();
  }

  mkdir(path: string): Node {
    const [dir, name] = this.parent(path);
    if (!name || dir.children!.has(name)) throw new Failed(EEXIST);
    this.touch(dir);
    const made = this.folder(this.now());
    dir.children!.set(name, made);
    return made;
  }

  create(path: string): Node {
    const [dir, name] = this.parent(path);
    this.touch(dir);
    const made: Node = { kind: FILE, ino: this.inodes++, mtime: this.now(), size: 0, data: new Uint8Array(0) };
    dir.children!.set(name, made);
    return made;
  }

  /** Put there by the page, with the folders it needs. `data` null: the library's, fetched when read. */
  put(path: string, data: Uint8Array | null, more: { mtime?: bigint; size?: number; fixed?: boolean } = {}): Node {
    let dir = this.root;
    const parts = path.split("/").filter(Boolean);
    const name = parts.pop()!;
    for (const part of parts) {
      let next = dir.children!.get(part);
      if (!next) {
        next = this.folder(more.mtime ?? this.now());
        if (more.fixed) next.fixed = true;
        dir.children!.set(part, next);
      }
      dir = next;
    }
    const node: Node = { kind: FILE, ino: this.inodes++, mtime: more.mtime ?? this.now(), size: data?.length ?? more.size ?? 0 };
    if (data) node.data = data;
    if (more.fixed) node.fixed = true;
    dir.children!.set(name, node);
    return node;
  }

  putDir(path: string, fixed = false, mtime = this.now()): Node {
    let dir = this.root;
    for (const part of path.split("/").filter(Boolean)) {
      let next = dir.children!.get(part);
      if (!next) {
        next = this.folder(mtime);
        if (fixed) next.fixed = true;
        dir.children!.set(part, next);
      }
      dir = next;
    }
    return dir;
  }

  /** Every file and empty folder under a folder, by its path from there. */
  *under(path: string): Generator<[string, Node]> {
    const from = this.find(path);
    if (!from) return;
    const walk = function* (dir: Node, at: string): Generator<[string, Node]> {
      for (const [name, node] of dir.children!) {
        const here = at ? `${at}/${name}` : name;
        if (node.kind === DIR && node.children!.size) yield* walk(node, here);
        else yield [here, node];
      }
    };
    yield* walk(from, "");
  }
}

/** An absolute path without `.`, `..` and doubled slashes. */
export function clean(path: string, from = "/"): string {
  const out: string[] = [];
  for (const part of (path.startsWith("/") ? path : `${from}/${path}`).split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return `/${out.join("/")}`;
}

interface Fd {
  /** The terminal, or a file or folder. */
  tty?: boolean;
  node?: Node;
  path: string;
  /** Shared by the numbers `dup` gives. */
  at: { pos: number };
  append: boolean;
  flags: number;
  ext: number;
  rights: bigint;
  pre?: string;
}

const READ = 1n << 1n;
const WRITE = 1n << 6n;
const ALL = 0x1fffffffn, SEEK = 1n << 2n, TELL = 1n << 5n;

/** The open files of a saved copy, for the one started from it. */
export type SavedFds = { fd: number; tty: boolean; path: string; pos: number; rights: string; flags: number; ext: number; pre?: string }[];

export class Host {
  memory: WebAssembly.Memory;
  readonly files: Files;
  readonly io: Io;
  args: string[] = [];
  env: string[] = [];
  cwd = "/";
  /** Whether anything outside has seen this program run: until then it can be left for another. */
  seen = false;
  /** What a function in the table takes and gives (`reflect_signature`): two lists of the format's type bytes. */
  signature: (index: number) => [number[], number[]] | null = () => null;
  /** Python's own answer to a signal it raises on itself. */
  signal: (n: number) => void = () => {};
  private fds = new Map<number, Fd>();
  private view!: DataView;
  private bytes!: Uint8Array;
  private readonly text = new TextDecoder();
  private readonly encode = new TextEncoder();

  constructor(memory: WebAssembly.Memory, files: Files, io: Io) {
    this.memory = memory;
    this.files = files;
    this.io = io;
    // Without a place in it to go to, which is how the C library tells a terminal.
    for (const fd of [0, 1, 2]) this.fds.set(fd, { tty: true, path: "/dev/tty", at: { pos: 0 }, append: false, flags: 0, ext: 0, rights: ALL & ~(SEEK | TELL) });
    this.fds.set(3, { node: files.root, path: "/", at: { pos: 0 }, append: false, flags: 0, ext: 0, rights: ALL, pre: "/" });
    this.grown();
  }

  savedFds(): SavedFds {
    return [...this.fds].map(([fd, f]) => ({ fd, tty: f.tty ?? false, path: f.path, pos: f.at.pos, rights: String(f.rights), flags: f.flags, ext: f.ext, ...(f.pre ? { pre: f.pre } : {}) }));
  }

  restoreFds(saved: SavedFds): void {
    this.fds.clear();
    for (const s of saved) {
      const node = s.tty ? undefined : this.files.find(s.path) ?? undefined;
      this.fds.set(s.fd, { ...(s.tty ? { tty: true } : {}), ...(node ? { node } : {}), path: s.path, at: { pos: s.pos }, append: (s.flags & 1) !== 0, flags: s.flags, ext: s.ext, rights: BigInt(s.rights), ...(s.pre ? { pre: s.pre } : {}) });
    }
  }

  // ------------------------------------------------------------- memory

  /** The memory has another buffer once it has grown, and the old one does not see the new part. */
  private grown(): void {
    this.view = new DataView(this.memory.buffer);
    this.bytes = new Uint8Array(this.memory.buffer);
  }
  private get d(): DataView {
    if (this.view.buffer !== this.memory.buffer) this.grown();
    return this.view;
  }
  private get u8(): Uint8Array {
    if (this.view.buffer !== this.memory.buffer) this.grown();
    return this.bytes;
  }
  private str(at: number, length: number): string {
    // A copy: a decoder does not read shared memory.
    return this.text.decode(this.u8.slice(at >>> 0, (at >>> 0) + length));
  }
  private u32(at: number, value: number): void {
    this.d.setUint32(at >>> 0, value, true);
  }
  private u64(at: number, value: bigint): void {
    this.d.setBigUint64(at >>> 0, value, true);
  }

  // ------------------------------------------------------------- files

  private fd(n: number): Fd {
    const f = this.fds.get(n);
    if (!f) throw new Failed(EBADF);
    return f;
  }
  private file(n: number): Fd & { node: Node } {
    const f = this.fd(n);
    if (!f.node) throw new Failed(ESPIPE);
    if (f.node.kind === DIR) throw new Failed(EISDIR);
    return f as Fd & { node: Node };
  }
  private free(from = 0): number {
    let n = from;
    while (this.fds.has(n)) n++;
    return n;
  }
  /** The absolute path a call means: relative to the folder that is open, and to the working one where that is the root. */
  private where(fd: number, at: number, length: number): string {
    const path = this.str(at, length);
    if (path.startsWith("/")) return clean(path);
    const f = this.fd(fd);
    if (f.node?.kind !== DIR) throw new Failed(ENOTDIR);
    return clean(path, f.pre ? this.cwd : f.path);
  }
  private data(node: Node, path: string): Uint8Array {
    node.data ??= this.io.load(path);
    return node.data;
  }
  private stat(node: Node, at: number): void {
    const { d } = this;
    at >>>= 0;
    d.setBigUint64(at, 1n, true);
    d.setBigUint64(at + 8, BigInt(node.ino), true);
    d.setBigUint64(at + 16, 0n, true);
    d.setUint8(at + 16, node.kind);
    d.setBigUint64(at + 24, 1n, true);
    d.setBigUint64(at + 32, BigInt(node.size), true);
    for (const k of [40, 48, 56]) d.setBigUint64(at + k, node.mtime, true);
  }
  private resize(node: Node, size: number, path: string): void {
    const had = this.data(node, path);
    if (size > had.length) {
      const more = new Uint8Array(Math.max(size, had.length * 2, 256));
      more.set(had.subarray(0, node.size));
      node.data = more;
    } else if (size < node.size) had.fill(0, size, node.size);
    node.size = size;
    node.mtime = this.files.now();
  }

  private open(path: string, slash: boolean, follow: boolean, how: number, rights: bigint, flags: number, ext: number, out: number): number {
    let node = this.files.find(path, follow);
    const writes = (rights & WRITE) !== 0n;
    if (node && (how & 5) === 5) return EEXIST;
    if (!node) {
      if (!(how & 1)) return ENOENT;
      if (slash) return EISDIR;
      node = this.files.create(path);
    } else if (node.kind === LINK) return ELOOP;
    else if (node.kind === DIR ? writes || (how & 8) !== 0 : false) return EISDIR;
    else if (node.kind !== DIR && ((how & 2) !== 0 || slash)) return ENOTDIR;
    else if (node.fixed && node.kind === FILE && (writes || (how & 8) !== 0)) return EROFS;
    if (how & 8) this.resize(node, 0, path);
    const fd = this.free(4);
    this.fds.set(fd, { node, path, at: { pos: 0 }, append: (flags & 1) !== 0, flags, ext, rights });
    this.u32(out, fd);
    return 0;
  }

  private readAt(f: Fd & { node: Node }, vecs: number, count: number, from: number): number {
    if (!(f.rights & READ)) throw new Failed(EBADF);
    const data = this.data(f.node, f.path);
    let pos = from;
    for (let i = 0; i < count; i++) {
      const at = this.d.getUint32((vecs >>> 0) + 8 * i, true), length = this.d.getUint32((vecs >>> 0) + 8 * i + 4, true);
      const part = data.subarray(Math.min(pos, f.node.size), Math.min(pos + length, f.node.size));
      this.u8.set(part, at);
      pos += part.length;
      if (part.length < length) break;
    }
    return pos - from;
  }
  private writeAt(f: Fd & { node: Node }, vecs: number, count: number, from: number): number {
    if (!(f.rights & WRITE)) throw new Failed(EBADF);
    let pos = from;
    for (let i = 0; i < count; i++) {
      const at = this.d.getUint32((vecs >>> 0) + 8 * i, true), length = this.d.getUint32((vecs >>> 0) + 8 * i + 4, true);
      if (!length) continue;
      if (pos + length > f.node.size) this.resize(f.node, pos + length, f.path);
      f.node.data!.set(this.u8.subarray(at, at + length), pos);
      pos += length;
    }
    f.node.mtime = this.files.now();
    return pos - from;
  }

  /** Waits, in turns, so that a ctrl-c is noticed. */
  private sleep(ms: number): number {
    const until = performance.now() + ms;
    for (;;) {
      const left = until - performance.now();
      if (left <= 0) return 0;
      this.seen = true;
      if (this.io.wait(left)) return EINTR;
    }
  }

  private list(items: string[]) {
    const all = items.map((x) => this.encode.encode(`${x}\0`));
    return {
      sizes: (n: number, s: number) => {
        this.u32(n, all.length);
        this.u32(s, all.reduce((sum, x) => sum + x.length, 0));
        return 0;
      },
      get: (list: number, at: number) => {
        for (const x of all) {
          this.u32(list, at >>> 0);
          this.u8.set(x, at >>> 0);
          list += 4;
          at += x.length;
        }
        return 0;
      },
    };
  }

  /** The imports, by name. What is not here is `Beyond`. */
  readonly calls: Record<string, (...args: never[]) => unknown> = {
    args_sizes_get: (n: number, s: number) => this.list(this.args).sizes(n, s),
    args_get: (l: number, at: number) => this.list(this.args).get(l, at),
    environ_sizes_get: (n: number, s: number) => this.list(this.env).sizes(n, s),
    environ_get: (l: number, at: number) => this.list(this.env).get(l, at),
    clock_res_get: (_id: number, out: number) => (this.u64(out, 1_000_000n), 0),
    clock_time_get: (id: number, _precision: bigint, out: number) => {
      const ms = id === 0 ? performance.timeOrigin + performance.now() : performance.now();
      this.u64(out, BigInt(Math.round(ms * 1000)) * 1000n);
      return 0;
    },
    random_get: (at: number, length: number) => {
      for (let i = 0; i < length; i += 65536) {
        const part = crypto.getRandomValues(new Uint8Array(Math.min(65536, length - i)));
        this.u8.set(part, (at >>> 0) + i);
      }
      return 0;
    },
    sched_yield: () => 0,
    getcwd: (at: number, length: number) => {
      const cwd = this.encode.encode(this.cwd);
      const most = this.d.getUint32(length >>> 0, true);
      this.u32(length, cwd.length);
      if (cwd.length > most) return ERANGE;
      if (!at || !most) return EINVAL;
      this.u8.set(cwd, at >>> 0);
      // Its end, as the engine writes it: without, what was in the memory before was the rest of the folder's name.
      if (cwd.length < most) this.d.setUint8((at >>> 0) + cwd.length, 0);
      return 0;
    },
    chdir: (at: number, length: number) => {
      const to = clean(this.str(at, length), this.cwd);
      const node = this.files.find(to);
      if (!node) return ENOENT;
      if (node.kind !== DIR) return ENOTDIR;
      this.cwd = to;
      return 0;
    },

    fd_close: (fd: number) => (this.fds.delete(fd) ? 0 : EBADF),
    fd_sync: (fd: number) => (this.fd(fd), 0),
    fd_datasync: (fd: number) => (this.fd(fd), 0),
    fd_advise: (fd: number) => (this.fd(fd), 0),
    fd_dup: (fd: number, out: number) => {
      const f = this.fd(fd), n = this.free();
      this.fds.set(n, { ...f });
      this.u32(out, n);
      return 0;
    },
    fd_dup2: (fd: number, least: number, ext: number, out: number) => {
      const f = this.fd(fd), n = this.free(least);
      this.fds.set(n, { ...f, ext });
      this.u32(out, n);
      return 0;
    },
    fd_renumber: (from: number, to: number) => {
      const f = this.fd(from);
      if (from !== to) {
        this.fds.set(to, f);
        this.fds.delete(from);
      }
      return 0;
    },
    fd_fdstat_get: (fd: number, at: number) => {
      const f = this.fd(fd), { d } = this;
      at >>>= 0;
      d.setBigUint64(at, 0n, true);
      d.setUint8(at, f.tty ? CHAR : f.node!.kind);
      d.setUint16(at + 2, f.flags, true);
      d.setBigUint64(at + 8, f.rights, true);
      d.setBigUint64(at + 16, ALL, true);
      return 0;
    },
    fd_fdstat_set_flags: (fd: number, flags: number) => {
      const f = this.fd(fd);
      f.flags = flags;
      f.append = (flags & 1) !== 0;
      return 0;
    },
    fd_fdflags_get: (fd: number, out: number) => (this.d.setUint16(out >>> 0, this.fd(fd).ext, true), 0),
    fd_fdflags_set: (fd: number, ext: number) => ((this.fd(fd).ext = ext), 0),
    fd_prestat_get: (fd: number, at: number) => {
      const f = this.fds.get(fd);
      if (!f?.pre) return EBADF;
      this.u32(at, 0);
      this.u32(at + 4, f.pre.length);
      return 0;
    },
    fd_prestat_dir_name: (fd: number, at: number, length: number) => {
      this.u8.set(this.encode.encode(this.fd(fd).pre ?? "").subarray(0, length), at >>> 0);
      return 0;
    },
    fd_filestat_get: (fd: number, at: number) => {
      const f = this.fd(fd);
      if (f.node) this.stat(f.node, at);
      else {
        this.u8.fill(0, at >>> 0, (at >>> 0) + 64);
        this.d.setUint8((at >>> 0) + 16, CHAR);
      }
      return 0;
    },
    fd_filestat_set_size: (fd: number, size: bigint) => {
      const f = this.file(fd);
      if (!(f.rights & WRITE)) return EINVAL;
      this.resize(f.node, Number(size), f.path);
      return 0;
    },
    fd_allocate: (fd: number, from: bigint, length: bigint) => {
      const f = this.file(fd);
      if (Number(from + length) > f.node.size) this.resize(f.node, Number(from + length), f.path);
      return 0;
    },
    fd_filestat_set_times: (fd: number, _atime: bigint, mtime: bigint, which: number) => {
      const f = this.fd(fd);
      if (f.node) this.times(f.node, mtime, which);
      return 0;
    },
    fd_read: (fd: number, vecs: number, count: number, out: number) => {
      const f = this.fd(fd);
      if (!f.tty) {
        const file = this.file(fd);
        const n = this.readAt(file, vecs, count, f.at.pos);
        f.at.pos += n;
        this.u32(out, n);
        return 0;
      }
      for (let i = 0; i < count; i++) {
        const at = this.d.getUint32((vecs >>> 0) + 8 * i, true), length = this.d.getUint32((vecs >>> 0) + 8 * i + 4, true);
        if (!length) continue;
        this.seen = true;
        const typed = this.io.read(length);
        if (!typed) return EINTR;
        this.u8.set(typed, at);
        this.u32(out, typed.length);
        return 0;
      }
      this.u32(out, 0);
      return 0;
    },
    fd_pread: (fd: number, vecs: number, count: number, at: bigint, out: number) => (this.u32(out, this.readAt(this.file(fd), vecs, count, Number(at))), 0),
    fd_pwrite: (fd: number, vecs: number, count: number, at: bigint, out: number) => (this.u32(out, this.writeAt(this.file(fd), vecs, count, Number(at))), 0),
    fd_write: (fd: number, vecs: number, count: number, out: number) => {
      const f = this.fd(fd);
      if (!f.tty) {
        const file = this.file(fd);
        if (f.append) f.at.pos = file.node.size;
        const n = this.writeAt(file, vecs, count, f.at.pos);
        f.at.pos += n;
        this.u32(out, n);
        return 0;
      }
      let n = 0;
      for (let i = 0; i < count; i++) {
        const at = this.d.getUint32((vecs >>> 0) + 8 * i, true), length = this.d.getUint32((vecs >>> 0) + 8 * i + 4, true);
        if (!length) continue;
        this.seen = true;
        this.io.write(this.u8.slice(at, at + length));
        n += length;
      }
      this.u32(out, n);
      return 0;
    },
    fd_seek: (fd: number, by: bigint, whence: number, out: number) => {
      const f = this.fd(fd);
      if (!f.node) return ESPIPE;
      const from = whence === 0 ? 0 : whence === 1 ? f.at.pos : f.node.size;
      const to = from + Number(by);
      if (to < 0) return EINVAL;
      f.at.pos = to;
      this.u64(out, BigInt(to));
      return 0;
    },
    fd_tell: (fd: number, out: number) => {
      const f = this.fd(fd);
      if (!f.node) return ESPIPE;
      this.u64(out, BigInt(f.at.pos));
      return 0;
    },
    fd_readdir: (fd: number, at: number, length: number, cookie: bigint, out: number) => {
      const f = this.fd(fd);
      if (f.node?.kind !== DIR) return ENOTDIR;
      const entries: [string, Node][] = [[".", f.node], ["..", this.files.find(clean("..", f.path)) ?? f.node], ...f.node.children!];
      let to = at >>> 0;
      const end = to + length;
      for (let i = Number(cookie); i < entries.length && to < end; i++) {
        const [name, node] = entries[i]!;
        const text = this.encode.encode(name);
        const entry = new Uint8Array(24 + text.length), d = new DataView(entry.buffer);
        d.setBigUint64(0, BigInt(i + 1), true);
        d.setBigUint64(8, BigInt(node.ino), true);
        d.setUint32(16, text.length, true);
        d.setUint8(20, node.kind);
        entry.set(text, 24);
        const part = entry.subarray(0, end - to);
        this.u8.set(part, to);
        to += part.length;
      }
      this.u32(out, to - (at >>> 0));
      return 0;
    },

    path_open: (fd: number, look: number, at: number, length: number, how: number, rights: bigint, _more: bigint, flags: number, out: number) =>
      this.open(this.where(fd, at, length), this.u8[(at >>> 0) + length - 1] === 47, (look & 1) !== 0, how, rights, flags, 0, out),
    path_open2: (fd: number, look: number, at: number, length: number, how: number, rights: bigint, _more: bigint, flags: number, ext: number, out: number) =>
      this.open(this.where(fd, at, length), this.u8[(at >>> 0) + length - 1] === 47, (look & 1) !== 0, how, rights, flags, ext, out),
    path_filestat_get: (fd: number, look: number, at: number, length: number, out: number) => {
      const node = this.files.find(this.where(fd, at, length), (look & 1) !== 0);
      if (!node) return ENOENT;
      if (node.kind !== DIR && this.u8[(at >>> 0) + length - 1] === 47) return ENOTDIR;
      this.stat(node, out);
      return 0;
    },
    path_filestat_set_times: (fd: number, look: number, at: number, length: number, _atime: bigint, mtime: bigint, which: number) => {
      const node = this.files.find(this.where(fd, at, length), (look & 1) !== 0);
      if (!node) return ENOENT;
      this.times(node, mtime, which);
      return 0;
    },
    path_create_directory: (fd: number, at: number, length: number) => {
      const path = this.where(fd, at, length);
      if (path === "/") return EEXIST;
      this.files.mkdir(path);
      return 0;
    },
    path_unlink_file: (fd: number, at: number, length: number) => {
      const path = this.where(fd, at, length);
      const node = this.files.find(path, false);
      if (!node) return ENOENT;
      if (node.kind === DIR) return EISDIR;
      const [dir, name] = this.files.parent(path);
      this.files.touch(dir);
      dir.children!.delete(name);
      return 0;
    },
    path_remove_directory: (fd: number, at: number, length: number) => {
      const path = this.where(fd, at, length);
      const node = this.files.find(path, false);
      if (!node) return ENOENT;
      if (node.kind !== DIR) return ENOTDIR;
      if (node.children!.size) return ENOTEMPTY;
      const [dir, name] = this.files.parent(path);
      this.files.touch(dir);
      dir.children!.delete(name);
      return 0;
    },
    path_rename: (fd: number, at: number, length: number, toFd: number, toAt: number, toLength: number) => {
      const from = this.where(fd, at, length), to = this.where(toFd, toAt, toLength);
      const node = this.files.find(from, false);
      if (!node) return ENOENT;
      if (from === to) return 0;
      if (to.startsWith(`${from}/`)) return EINVAL;
      const [fromDir, fromName] = this.files.parent(from), [toDir, toName] = this.files.parent(to);
      const there = toDir.children!.get(toName);
      if (there?.kind === DIR) {
        if (node.kind !== DIR) return EISDIR;
        if (there.children!.size) return ENOTEMPTY;
      } else if (there && node.kind === DIR) return ENOTDIR;
      if (fromDir.fixed !== toDir.fixed) return EXDEV;
      this.files.touch(fromDir);
      this.files.touch(toDir);
      fromDir.children!.delete(fromName);
      toDir.children!.set(toName, node);
      return 0;
    },
    path_symlink: (target: number, targetLength: number, fd: number, at: number, length: number) => {
      const path = this.where(fd, at, length);
      if (this.files.find(path, false)) return EEXIST;
      const node = this.files.create(path);
      node.kind = LINK;
      node.target = this.str(target, targetLength);
      node.size = node.target.length;
      return 0;
    },
    path_readlink: (fd: number, at: number, length: number, to: number, most: number, out: number) => {
      const node = this.files.find(this.where(fd, at, length), false);
      if (!node) return ENOENT;
      if (node.kind !== LINK) return EINVAL;
      const text = this.encode.encode(node.target!).subarray(0, most);
      this.u8.set(text, to >>> 0);
      this.u32(out, text.length);
      return 0;
    },

    tty_get: (at: number) => {
      const { d } = this, tty = this.io.tty();
      at >>>= 0;
      for (const [i, n] of [tty.cols, tty.rows, 800, 600].entries()) d.setUint32(at + 4 * i, n, true);
      for (const [i, on] of [true, true, true, tty.echo, tty.lines].entries()) d.setUint8(at + 16 + i, on ? 1 : 0);
      return 0;
    },
    tty_set: (at: number) => {
      const { d } = this;
      at >>>= 0;
      this.io.setTty({ cols: d.getUint32(at, true), rows: d.getUint32(at + 4, true), echo: d.getUint8(at + 19) !== 0, lines: d.getUint8(at + 20) !== 0 });
      return 0;
    },

    poll_oneoff: (subs: number, events: number, count: number, out: number) => {
      subs >>>= 0;
      events >>>= 0;
      const waits: { user: bigint; until: number }[] = [], reads: bigint[] = [], ready: [bigint, number][] = [];
      const now = performance.now();
      for (let i = 0; i < count; i++) {
        const at = subs + 48 * i, user = this.d.getBigUint64(at, true), tag = this.d.getUint8(at + 8);
        if (tag === 0) {
          const ns = Number(this.d.getBigUint64(at + 24, true)), absolute = (this.d.getUint16(at + 40, true) & 1) !== 0;
          const clock = this.d.getUint32(at + 16, true);
          waits.push({ user, until: absolute ? ns / 1e6 - (clock === 0 ? performance.timeOrigin : 0) : now + ns / 1e6 });
        } else if (tag === 1 && this.fd(this.d.getUint32(at + 16, true)).tty) reads.push(user);
        else ready.push([user, tag]);
      }
      while (!ready.length) {
        if (reads.length && this.io.readable()) ready.push(...reads.map((user): [bigint, number] => [user, 1]));
        const at = performance.now();
        for (const w of waits) if (w.until <= at) ready.push([w.user, 0]);
        if (ready.length) break;
        this.seen = true;
        if (this.io.wait(Math.min(...waits.map((w) => w.until - at), 60_000))) {
          // A sleep has no word for it in the C library, which says "not supported"
          // of any error: it is over, and Python then finds the ctrl-c.
          if (waits.length < count) return EINTR;
          ready.push([waits[0]!.user, 0]);
        }
      }
      for (const [i, [user, tag]] of ready.entries()) {
        const at = events + 32 * i;
        this.u8.fill(0, at, at + 32);
        this.u64(at, user);
        this.d.setUint8(at + 10, tag);
        if (tag) this.u64(at + 16, 1n);
      }
      this.u32(out, ready.length);
      return 0;
    },
    thread_sleep: (ns: bigint) => this.sleep(Number(ns) / 1e6),
    thread_id: (out: number) => (this.u32(out, 1), 0),
    thread_parallelism: (out: number) => (this.u32(out, 2), 0),
    proc_id: (out: number) => (this.u32(out, 4), 0),
    proc_parent: (_pid: number, out: number) => (this.u32(out, 1), 0),
    proc_signals_sizes_get: (out: number) => (this.u32(out, 0), 0),
    proc_signals_get: () => 0,
    callback_signal: () => {},
    // Python's end by a signal nobody took: a ctrl-c's, once it has said so.
    thread_signal: (_id: number, n: number) => {
      if (n) throw new Exit(128 + n, n);
      return 0;
    },
    proc_raise: (n: number) => (this.signal(n), 0),
    proc_signal: (pid: number, n: number) => {
      if (pid !== 4 && pid !== 0) throw new Beyond("proc_signal");
      if (n) this.signal(n);
      return 0;
    },
    // One thread, so nobody will wake it: a time that runs out is all that can come.
    futex_wait: (at: number, expected: number, timeout: number, out: number) => {
      this.d.setUint8(out >>> 0, 0);
      if (Atomics.load(new Int32Array(this.memory.buffer), (at >>> 0) >> 2) !== expected) return 0;
      if (this.d.getUint8(timeout >>> 0) !== 1) throw new Beyond("futex_wait, for ever");
      return this.sleep(Number(this.d.getBigUint64((timeout >>> 0) + 8, true)) / 1e6);
    },
    futex_wake: (_at: number, out: number) => (this.d.setUint8(out >>> 0, 0), 0),
    futex_wake_all: (_at: number, out: number) => (this.d.setUint8(out >>> 0, 0), 0),
    reflect_signature: (index: number, takes: number, takesMost: number, gives: number, givesMost: number, out: number) => {
      const { d } = this, found = this.signature(index);
      out >>>= 0;
      d.setUint8(out, found ? 1 : 0);
      d.setUint8(out + 1, 0);
      d.setUint32(out + 2, 0, true);
      if (!found) return EINVAL;
      const [t, g] = found;
      d.setUint16(out + 2, t.length, true);
      d.setUint16(out + 4, g.length, true);
      if (t.length > takesMost || g.length > givesMost) return 61;
      t.forEach((x, i) => d.setUint8((takes >>> 0) + i, 0x7f - x));
      g.forEach((x, i) => d.setUint8((gives >>> 0) + i, 0x7f - x));
      return 0;
    },
    __cxa_thread_atexit_impl: () => 0,
    proc_exit: (code: number) => {
      throw new Exit(code);
    },
    proc_exit2: (code: number) => {
      throw new Exit(code);
    },
  };

  private times(node: Node, mtime: bigint, which: number): void {
    if (node.fixed) throw new Failed(EPERM);
    if (which & 4) node.mtime = mtime;
    else if (which & 8) node.mtime = this.files.now();
  }

  /** One of the module's imports. */
  import(name: string): (...args: unknown[]) => unknown {
    const call = this.calls[name] as ((...args: unknown[]) => unknown) | undefined;
    if (!call) {
      return () => {
        throw new Beyond(name);
      };
    }
    return (...args) => {
      try {
        return call(...args);
      } catch (e) {
        if (e instanceof Failed) return e.errno;
        throw e;
      }
    };
  }
}
