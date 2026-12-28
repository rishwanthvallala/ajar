// Python on the small host (src/first/host.ts), started as `python <file>` starts it.
import { Exit, Files, Host } from '../../src/first/host.ts';

export const STACK = 8 * 1048576, BASE = 1024 + STACK, TABLE = 1, PAGE = 65536;
const global = (value, mutable = true) => new WebAssembly.Global({ value: 'i32', mutable }, value);

/** The module's imports over a host. `more` for what a piece of it adds. */
export function imports(module, host, { sp, table, more = {} }) {
  const made = {
    env: {
      memory: host.memory, __indirect_function_table: table, __stack_pointer: sp, __memory_base: global(BASE, false), __table_base: global(TABLE, false),
      __c_longjmp: new WebAssembly.Tag({ parameters: ['i32'] }), __cpp_exception: new WebAssembly.Tag({ parameters: ['i32'] }), __cxa_thread_atexit_impl: () => 0,
    },
    'GOT.mem': { __stack_high: global(BASE), __stack_low: global(1024) },
    'GOT.func': { _ZTH5errno: global(0), __cxa_thread_atexit_impl: global(0) },
    ...more,
  };
  for (const i of WebAssembly.Module.imports(module)) if (i.kind === 'function') { const m = (made[i.module] ??= {}); m[i.name] ??= host.import(i.name); }
  return made;
}

export function cstr(x, host, text) {
  const y = Buffer.from(text + '\0'), at = x.malloc(y.length);
  new Uint8Array(host.memory.buffer).set(y, at);
  return at;
}

/** What `main` does before `Py_RunMain`: the settings from the command line, and Python started with them. */
export function start(x, host, argv) {
  const view = () => new DataView(host.memory.buffer);
  const config = x.calloc(1, 4096), status = x.calloc(1, 64), list = x.calloc(argv.length + 1, 4);
  argv.forEach((a, i) => view().setUint32(list + 4 * i, cstr(x, host, a), true));
  const check = (what) => { if (view().getInt32(status, true) !== 0) throw Error(`${what}: status ${view().getInt32(status, true)}`); };
  x.PyConfig_InitPythonConfig(config);
  x.PyConfig_SetBytesArgv(status, config, argv.length, list); check('the arguments');
  x.Py_InitializeFromConfig(status, config); check('starting');
  x.PyConfig_Clear(config);
}
export { Exit, Files, Host };
