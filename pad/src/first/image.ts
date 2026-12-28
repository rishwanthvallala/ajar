/**
 * A Python that has already started, brought back from what the build saved of it
 * (scripts/first/build.mjs), and given a program to run.
 *
 * The page has two files of it first: `first.wasm`, its code less the functions few
 * programs use, and `first.mem`, its memory less what only those could read. A
 * function that is not there asks for the rest (`more`), and goes on.
 */
import { Files, Host, type Io, type SavedFds } from "./host";

export interface State {
  /** Pieces of memory: how far each begins after the last one's end, and how long it is. */
  at: number[];
  pages: number;
  /** Python's own three globals, and its stack. */
  g: number[];
  sp: number;
  fds: SavedFds;
  base: number;
  /** Slots in the table of functions, and in the one of those that are left out: its last asks for the rest. */
  table: number;
  rest: number;
  /** What the functions in the table take and give: each kind there is, and a letter for each slot's, from U+0100. */
  types: [number[], number[]][];
  kinds: string;
  /** Where the settings say which program to run. */
  named: number;
  /** And where its name as it was given is, among the arguments. */
  arguments: number[];
  /** The words of memory that are a ctrl-c, and the bits of each. */
  interrupt: [number, number][];
  env: string[];
  /** The library: a path and its size, a folder's ending in `/`; and small files that are here whole. */
  library: [string, number][];
  files: [string, string][];
  folders: string[];
  stamp: string;
  /** The library's own folder: a file in it is fetched by its name from there. */
  home: string;
}

export interface Image {
  state: State;
  chunks: [number, Uint8Array][];
}

/** A memory as the build lays it out: a line about it, and its pieces one after another. */
export function open(file: Uint8Array): Image {
  const length = new DataView(file.buffer, file.byteOffset).getUint32(0, true);
  const state = JSON.parse(new TextDecoder().decode(file.subarray(4, 4 + length))) as State;
  const chunks: [number, Uint8Array][] = [];
  let from = 4 + length, last = 0;
  for (let i = 0; i < state.at.length; i += 2) {
    const at = last + state.at[i]!, n = state.at[i + 1]!;
    chunks.push([at, file.subarray(from, from + n)]);
    from += n;
    last = at + n;
  }
  return { state, chunks };
}

/** The machine's files as they were when it was saved. */
export function filesOf(state: State): Files {
  const files = new Files(), mtime = BigInt(state.stamp), text = new TextEncoder();
  for (const [path, size] of state.library) {
    if (path.endsWith("/")) files.putDir(path, true, mtime);
    else files.put(path, null, { size, mtime, fixed: true });
  }
  for (const [path, body] of state.files) files.put(path, text.encode(body), { mtime });
  for (const path of state.folders) files.putDir(path, false, mtime);
  return files;
}

type Python = Record<string, (...a: number[]) => number> & Record<`g${number}`, WebAssembly.Global>;

/** Adds what only a module can be given: a JavaScript function in a table of functions. */
const SLOT = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 5, 1, 0x60, 1, 0x7f, 0, 2, 7, 1, 1, 0x66, 1, 0x66, 0, 0, 7, 5, 1, 1, 0x66, 0, 0]);

export interface Started {
  host: Host;
  x: Python;
  table: WebAssembly.Table;
  sp: WebAssembly.Global;
}

/** What a piece of Python is given over this machine: the first, and the rest when it is wanted. */
export function imports(module: WebAssembly.Module, host: Host, state: State, sp: WebAssembly.Global, table: WebAssembly.Table, rest: WebAssembly.Table): WebAssembly.Imports {
  const at = (value: number, mutable: boolean) => new WebAssembly.Global({ value: "i32", mutable }, value);
  // Not in TypeScript's own description of WebAssembly.
  const Tag = (WebAssembly as unknown as { Tag: new (d: { parameters: string[] }) => object }).Tag;
  const made: Record<string, Record<string, unknown>> = {
    env: { memory: host.memory, __indirect_function_table: table, __stack_pointer: sp, __memory_base: at(state.base, false), __table_base: at(1, false), __c_longjmp: new Tag({ parameters: ["i32"] }), __cpp_exception: new Tag({ parameters: ["i32"] }), __cxa_thread_atexit_impl: () => 0 },
    "GOT.mem": { __stack_high: at(state.base, true), __stack_low: at(1024, true) },
    "GOT.func": { _ZTH5errno: at(0, true), __cxa_thread_atexit_impl: at(0, true) },
    first: { rest },
  };
  for (const i of WebAssembly.Module.imports(module)) if (i.kind === "function") (made[i.module] ??= {})[i.name] ??= host.import(i.name);
  return made as WebAssembly.Imports;
}

/** It as it was, in a memory of its own. `more` is called where a function that is not here is. */
export function restore(module: WebAssembly.Module, image: Image, files: Files, io: Io, more: (made: Started, rest: WebAssembly.Table) => void): Started {
  const { state } = image;
  const memory = new WebAssembly.Memory({ initial: state.pages, maximum: 65536, shared: true });
  const u8 = new Uint8Array(memory.buffer);
  for (const [at, bytes] of image.chunks) u8.set(bytes, at);
  const host = new Host(memory, files, io);
  host.cwd = "/workspace";
  host.env = state.env;
  // The table's first slot is nobody's.
  host.signature = (i) => state.types[state.kinds.charCodeAt(i - 1) - 0x100] ?? null;
  const sp = new WebAssembly.Global({ value: "i32", mutable: true }, state.sp);
  const table = new WebAssembly.Table({ initial: state.table, element: "anyfunc" });
  const rest = new WebAssembly.Table({ initial: state.rest, element: "anyfunc" });
  const made = { host, sp, table } as Started;
  rest.set(state.rest - 1, new WebAssembly.Instance(new WebAssembly.Module(SLOT), { f: { f: () => more(made, rest) } }).exports.f);
  made.x = new WebAssembly.Instance(module, imports(module, host, state, sp, table, rest)).exports as unknown as Python;
  state.g.forEach((v, i) => { made.x[`g${i}`]!.value = v; });
  host.signal = (n) => void made.x.__wasm_signal!(n);
  host.restoreFds(state.fds);
  return made;
}

/**
 * The rest, put beside what is running: the memory only it can read, and every
 * function, in the table the stand-ins look in. In the middle of a call, so all
 * of it at once.
 */
export function addRest({ host, sp, table }: Started, state: State, module: WebAssembly.Module, memory: Uint8Array, rest: WebAssembly.Table): void {
  const u8 = new Uint8Array(host.memory.buffer);
  for (const [at, bytes] of open(memory).chunks) u8.set(bytes, at);
  const x = new WebAssembly.Instance(module, imports(module, host, state, sp, table, rest)).exports as unknown as Python;
  state.g.forEach((v, i) => { x[`g${i}`]!.value = v; });
}

/** Runs the program at `path`, given as `name`. It ends by throwing: `Exit`, or `Beyond` for what is not to be had here. */
export function run({ x, host }: Started, state: State, path: string, name: string): never {
  const put = (bytes: Uint8Array) => {
    const at = x.malloc!(bytes.length) >>> 0;
    new Uint8Array(host.memory.buffer).set(bytes, at);
    return at;
  };
  const wide = (words: string) => put(new Uint8Array(new Uint32Array([...words, "\0"].map((c) => c.codePointAt(0)!)).buffer));
  const set = (at: number, words: string) => {
    const to = wide(words);
    new DataView(host.memory.buffer).setUint32(at, to, true);
  };
  set(state.named, path);
  // One each: Python frees each.
  for (const at of state.arguments) set(at, name);
  const text = new TextEncoder();
  x.PyRun_SimpleStringFlags!(put(text.encode(`import sys\nsys.argv[0]=sys.orig_argv[1]=bytes([${[...text.encode(name)]}]).decode()\ndel sys\0`)), 0);
  x.exit!(x.Py_RunMain!());
  throw new Error("python did not end");
}
