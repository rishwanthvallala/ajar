#!/usr/bin/env node
// The pieces a first Run starts from (docs/dev/first-result.md): the pad's own Python
// started once and saved, with the functions programs use; and the rest of it, for a
// program that uses more.
//
//   node scripts/first/build.mjs <python, extracted by webc-pack> <out>    (runtime/pack.mjs first, which runs it)
//
// programs/*.py, others.txt and ordinary.txt say what is used. A program that uses
// something else is slower by one fetch, and no different otherwise. unseen.txt has no
// part in the choice, and says how often that is: it was written with ordinary.txt, by
// somebody who had not seen this, and every other one was put there. Nothing is to be
// added here for the sake of a program in it. PROGRAMS=<folder> tries that folder's too.
// What a program of those is typed is its first line, `# stdin: "…"`.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const FLAGS = ['--experimental-wasm-exnref', '--no-warnings'];
if (!FLAGS.every((f) => process.execArgv.includes(f))) process.exit(spawnSync(process.execPath, [...FLAGS, ...process.argv.slice(1)], { stdio: 'inherit' }).status ?? 1);

const { BASE, Exit, Files, Host, STACK, TABLE, cstr, imports, start } = await import('./python.mjs');
const { Reader, leb, parse, rewrite, section, sleb, str, vec, walk } = await import('./wasm.mjs');
const here = import.meta.dirname, [pkg, out] = process.argv.slice(2);
const say = (...a) => console.log(' ', ...a), T = () => performance.now();
// FAST: a quicker compressor, for trying things: a tenth larger than what ships.
const br = (b, q = process.env.FAST ? 5 : 11) => zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: q, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: b.length } }).length;
const kb = (n) => `${Math.round(n / 1024)} KB`;

// ---------------------------------------------------------------- the module
const wasm = fs.readFileSync(path.join(pkg, 'atoms/python')), m = parse(wasm);
const by = {}; for (const e of m.exports) if (e.kind === 0) by[e.name] = e.index; for (const k in m.names) by[m.names[k]] ??= +k;
/** Its changeable globals: set as it starts, and never after. */
const STATE = m.globals.flatMap((g, i) => (g.mut && !g.import ? [i] : []));
const setters = {}; m.bodies.forEach((bd, i) => walk(wasm, bd, (op, x) => { if (op === 0x24 && STATE.includes(x)) (setters[x] ??= new Set()).add(m.names[i + m.nf]); }));
for (const g of STATE) for (const f of setters[g]) if (!/^__wasm_(init_tls|init_memory|apply_global_tls_relocs)$|^__wasilibc_set_tls_base$/.test(f)) throw Error(`global ${g} is set by ${f}, so two pieces would each have their own`);
const NEEDED = ['malloc', 'exit', 'Py_RunMain', 'PyRun_SimpleStringFlags', '__wasm_signal'];
const STARTING = ['calloc', '__wasm_apply_data_relocs', '__wasm_apply_tls_relocs', '__wasm_call_ctors', 'PyConfig_InitPythonConfig', 'PyConfig_SetBytesArgv', 'Py_InitializeFromConfig', 'PyConfig_Clear', '_Py_GetConfig', 'PyErr_SetInterruptEx'];
const exportsOf = (names) => [...names.map((name) => { if (by[name] === undefined) throw Error(`python has no ${name}`); return { name, kind: 0, index: by[name] }; }), ...STATE.map((index, i) => ({ name: `g${i}`, kind: 3, index }))];
const signature = (i) => { const f = m.elems[i - TABLE]; return f === undefined ? null : m.types[m.funcType[f]]; };

// ---------------------------------------------------------------- its files
const LIB = path.join(pkg, 'volumes/fs'), STAMP = 1_000_000_000n;
const library = []; { const go = (dir, to) => { for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const f = path.join(dir, e.name), t = `${to}/${e.name}`; if (e.isDirectory()) { library.push([`${t}/`, 0]); go(f, t); } else library.push([t, fs.statSync(f).size]); } }; go(LIB, ''); }
const TOOLS = path.join(here, '../../src/tools');
const SITE = [['sitecustomize.py', '_first.py'], ['_padsite.py', 'sitecustomize.py'], ['_padfetch.py', '_padfetch.py'], ['_padlocks.py', '_padlocks.py'], ['resource.py', 'resource.py']];
const ENV = JSON.parse(fs.readFileSync(path.join(here, 'environment.json')));
const NAME = '\u0001a program\u0001.py';
const FOLDERS = ['/workspace', '/workspace/.ajar/home', '/tmp', '/ajar/bin'], ETC = [['/etc/passwd', 'root:x:0:0:root:/workspace/.ajar/home:/bin/bash\n'], ['/etc/group', 'root:x:0:\n']];
// What programs/ has to import, beside each of them.
const BESIDE = ['beside.py', 'broken.py', 'pack/__init__.py', 'pack/inner.py'].map((f) => [`/workspace/${f}`, fs.readFileSync(path.join(here, 'programs/beside', f))]);
function machine(extra = {}) {
  const files = new Files();
  for (const [p, size] of library) p.endsWith('/') ? files.putDir(p, true, STAMP) : files.put(p, null, { size, mtime: STAMP, fixed: true });
  for (const [name, from] of SITE) files.put(`/ajar/lib/site/${name}`, fs.readFileSync(path.join(TOOLS, from)), { mtime: STAMP });
  for (const d of FOLDERS) files.putDir(d, false, STAMP);
  for (const [p, text] of ETC) files.put(p, Buffer.from(text), { mtime: STAMP });
  for (const [p, text] of BESIDE) files.put(p, text, { mtime: STAMP });
  for (const [p, text] of Object.entries(extra)) files.put(p, Buffer.from(text), { mtime: STAMP });
  return files;
}
const io = (typed = '') => { const said = { out: '', loads: [] }; let input = Buffer.from(typed); return { said, write: (b) => { said.out += Buffer.from(b).toString('latin1'); }, read: (n) => { const p = input.subarray(0, n); input = input.subarray(p.length); return new Uint8Array(p); }, readable: () => true, wait: (ms) => { if (later) { later(ms); return false; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 50)); return false; }, load: (p) => { said.loads.push(p); return new Uint8Array(fs.readFileSync(LIB + p)); }, tty: () => ({ cols: 80, rows: 24, echo: true, lines: true }), setTty() {} }; };

/** Where the clock is a made one (`steady`), what waiting is. */
let later = null;
/** An instance over its own memory, or over a saved one's copy. */
function instance(module, files, term, saved, more = () => ({})) {
  const memory = new WebAssembly.Memory({ initial: saved?.pages ?? 320, maximum: 65536, shared: true });
  const host = new Host(memory, files, term); host.cwd = '/workspace'; host.env = ENV; host.signature = signature;
  const sp = new WebAssembly.Global({ value: 'i32', mutable: true }, saved?.sp ?? BASE), table = new WebAssembly.Table({ initial: m.elems.length + TABLE, element: 'anyfunc' });
  if (saved) for (const [at, data] of saved.chunks) new Uint8Array(memory.buffer).set(data, at);
  const x = new WebAssembly.Instance(module, imports(module, host, { sp, table, more: more({ host, sp, table }) })).exports;
  host.signal = (n) => x.__wasm_signal(n);
  if (saved) { saved.g.forEach((v, i) => { x[`g${i}`].value = v; }); host.restoreFds(saved.fds); }
  return { x, host, sp, table, memory };
}
function save({ x, host, sp, memory }) {
  const u = new Uint8Array(memory.buffer), chunks = [], P = 64;
  u.fill(0, 1024, sp.value);                                  // the stack below where it is now: nothing's
  let from = -1; const w = new BigUint64Array(memory.buffer), n = P / 8;
  for (let at = 0; at <= u.length; at += P) { let zero = true; if (at < u.length) for (let i = at / 8; i < at / 8 + n; i++) if (w[i]) { zero = false; break; } if (!zero && from < 0) from = at; if (zero && from >= 0) { chunks.push([from, Uint8Array.from(u.subarray(from, at))]); from = -1; } }
  return { chunks, pages: u.length / 65536, g: STATE.map((_, i) => x[`g${i}`].value), sp: sp.value, fds: host.savedFds() };
}

// ---------------------------------------------------------------- started, and saved
// Each function says when it is entered, in a byte at the bottom of the stack, which nothing reaches.
const MARKS = 4096, marks = (memory) => new Uint8Array(memory.buffer, MARKS, m.bodies.length);
/** Before the C library frees a block it gave out: its bytes, whose number is in the word before it, are made nought. */
const wiping = Buffer.from([0x20, 0, 0x04, 0x40, 0x20, 0, 0x41, 4, 0x6b, 0x28, 2, 0, 0x41, 2, 0x71, 0x04, 0x40, 0x20, 0, 0x41, 0, 0x20, 0, 0x41, 4, 0x6b, 0x28, 2, 0, 0x41, 0x78, 0x71, 0x41, 4, 0x6b, 0xfc, 11, 0, 0x0b, 0x0b]);
const marked = (i) => { const [a, z] = m.bodies[i], r = new Reader(wasm, a); for (let k = r.u(); k--;) { r.u(); r.p++; } return Buffer.concat([wasm.subarray(a, r.p), Buffer.from([0x41]), sleb(MARKS + i), Buffer.from([0x41, 1, 0x3a, 0, 0]), ...(i + m.nf === by.dlfree ? [wiping] : []), wasm.subarray(r.p, z)]); };
let t = T();
const watching = new WebAssembly.Module(rewrite(m, { exports: exportsOf([...NEEDED, ...STARTING]), bodies: marked }));
const first = instance(watching, machine({ [`/workspace/${NAME}`]: '' }), io());
const unmoved = new Uint32Array(first.memory.buffer).slice();
first.x.__wasm_apply_data_relocs(); first.x.__wasm_apply_tls_relocs();
/** Where in its data the module has an address: the words that setting it up for this place changed. */
const moved = []; { const now = new Uint32Array(first.memory.buffer); for (let i = BASE / 4; i < now.length; i++) if (now[i] !== unmoved[i]) moved.push(i * 4); }
const given = Buffer.from(new Uint8Array(first.memory.buffer).slice(BASE, BASE + m.data.reduce((n, [a, z]) => n + z - a, 0) + 4096));
first.x.__wasm_call_ctors(); start(first.x, first.host, ['python', NAME]);
// The library's compiled files say to be held to their source, which would be fetched only for that: these cannot differ.
first.x.PyRun_SimpleStringFlags(cstr(first.x, first.host, "import _imp\n_imp.check_hash_based_pycs = 'never'\ndel _imp\n"), 0);
if (first.host.io.said.out) throw Error(`it said something as it started: ${first.host.io.said.out}`);
marks(first.memory).fill(0);
// The program's name, in the settings `Py_RunMain` goes by.
const wide = Buffer.concat([...`/workspace/${NAME}`].map((c) => { const b = Buffer.alloc(4); b.writeUInt32LE(c.codePointAt(0)); return b; }));
const all = Buffer.from(new Uint8Array(first.memory.buffer).slice()), config = first.x._Py_GetConfig();
let named = -1; const alone = wide.subarray('/workspace/'.length * 4), arguments_ = [];
// And wherever it is by itself, as an argument: Python makes the first of its paths from that.
for (let at = 1024; (at = all.indexOf(alone, at)) >= 0; at += 4) if (at % 4 === 0 && all.readUInt32LE(at - 4) !== 47) for (let k = 0; k + 4 <= all.length; k += 4) if (all.readUInt32LE(k) === at) arguments_.push(k);
if (!arguments_.length) throw Error("the program's name is in no list of arguments");
for (let at = config; at < config + 1024; at += 4) { const p = all.readUInt32LE(at); if (p && p + wide.length < all.length && all.subarray(p, p + wide.length).equals(wide)) { if (named >= 0) throw Error('two settings hold the name'); named = at; } }
if (named < 0) throw Error("the program's name is not in the settings");

/**
 * What was freed keeps what was in it, and would be sent. The C library's blocks
 * are cleared as they are freed (`wiping`), and Python's own small ones here:
 * inside its pools of 4 KB, past the link each free block has to the next.
 */
function clearFreed({ memory }) {
  const u = Buffer.from(memory.buffer), W = (a) => u.readUInt32LE(a); let n = 0;
  for (let p = Math.ceil((BASE + given.length) / 4096) * 4096; p + 4096 <= u.length; p += 4096) {
    const count = W(p), size = (W(p + 20) + 1) * 8, laid = W(p + 24);
    if (size > 512 || W(p + 28) !== 4096 - size || laid < 32 || laid > 4096 || (laid - 32) % size || count > (laid - 32) / size) continue;
    const free = []; for (let f = W(p + 4); f; f = W(f)) { if (f < p + 32 || f >= p + 4096 || (f - p - 32) % size || free.length > 512) { free.length = 0; break; } free.push(f); }
    if (free.length !== (laid - 32) / size - count) continue;
    for (const f of free) { n += size - 4; u.fill(0, f + 4, f + size); }
  }
  say(`cleared ${kb(n)} that Python had freed`);
}
clearFreed(first);
const saved = save(first);
// What a ctrl-c is: the bits Python sets for it, which the page can set in a program that never asks.
const before = new Uint32Array(first.memory.buffer).slice(); first.x.PyErr_SetInterruptEx(2);
const after = new Uint32Array(first.memory.buffer), interrupt = []; const sp0 = first.sp.value;
for (let i = 0; i < before.length; i++) if (before[i] !== after[i] && !(i * 4 >= 1024 && i * 4 < sp0)) interrupt.push([i * 4, before[i] ^ after[i], before[i]]);
if (interrupt.some(([, , was]) => was)) throw Error(`a ctrl-c changes what is already something: ${interrupt}`);
say(`started and saved in ${Math.round(T() - t)} ms: ${kb(saved.chunks.reduce((n, c) => n + c[1].length, 0))} in ${saved.chunks.length} pieces; ctrl-c is ${interrupt.map(([a, b]) => `${a}|=${b}`).join(', ')}`);


// ---------------------------------------------------------------- what programs use
/** Tells a saved Python which program it is, and runs it. */
function run(made, name) {
  const { x, host } = made, put = (bytes) => { const at = x.malloc(bytes.length); new Uint8Array(host.memory.buffer).set(bytes, at); return at; };
  let code;
  try {
    const wide = (text) => put(Buffer.concat([...`${text}\0`].map((c) => { const b = Buffer.alloc(4); b.writeUInt32LE(c.codePointAt(0)); return b; })));
    const set = (at, text) => { const to = wide(text); new DataView(host.memory.buffer).setUint32(at, to, true); };
    set(named, `/workspace/${name}`); for (const at of arguments_) set(at, name);              // one each: Python frees each
    x.PyRun_SimpleStringFlags(put(Buffer.from(`import sys\nsys.argv[0]=sys.orig_argv[1]=bytes([${[...Buffer.from(name)]}]).decode()\ndel sys\0`)), 0);
    code = x.Py_RunMain(); x.exit(code);
  } catch (e) { if (e instanceof Exit) code = e.code; else return { failed: e.call ?? String(e.stack).slice(0, 1500), out: host.io.said.out }; }
  return { code, out: host.io.said.out, files: [...host.files.under('/workspace')].filter(([p]) => !p.startsWith('.')).map(([p, n]) => [p, n.size]).sort().join() };
}
const programs = fs.readdirSync(path.join(here, 'programs')).filter((f) => f.endsWith('.py')).map((f) => [f, fs.readFileSync(path.join(here, 'programs', f), 'utf8')]);
const TYPED = 'Ada\n36\nred\n\nquit\nmore\n';
t = T();
const core = new Set(NEEDED.map((n) => by[n] - m.nf)), whole = {};
for (const [name, text] of programs) {
  const made = instance(watching, machine({ [`/workspace/${name}`]: text }), io(TYPED), saved), did = run(made, name);
  if (did.failed) say(`${name}: ${did.failed}`);
  whole[name] = did; const u = marks(made.memory); let n = 0, fresh = 0; for (let i = 0; i < u.length; i++) if (u[i]) { n++; if (!core.has(i)) fresh++; core.add(i); }
  say(`${name.padEnd(14)} ${did.code} ${String(n).padStart(5)} functions, ${String(fresh).padStart(5)} new; ${made.host.io.said.loads.length} files of the library, ${kb(made.host.io.said.loads.reduce((k, p) => k + fs.statSync(LIB + p).size, 0))}; ${did.out.length} characters`);
  if (process.env.SHOW === name) console.log(did.out);
}
// Those it was made from are every kind; the rest of what an ordinary program uses comes from
// more of them, less those of things few use, which show that asking for the rest is right.
const listed = (file) => fs.readFileSync(path.join(here, file), 'utf8').split(/^#--- (\w+)\n/m).slice(1).reduce((o, x, i) => (i % 2 ? o.at(-1).push(x) : o.push([`${x}.py`]), o), []);
const typing = ([name, text]) => { const typed = /^# stdin: (".*")\s*$/m.exec(text.split('\n', 1)[0]); return [name, text, typed ? JSON.parse(typed[1]) : '']; };
const others = listed('others.txt'), ordinary = listed('ordinary.txt').map(typing);
const RARE = /^(codecs|compress|sqlite|hash|subprocess|sockets|threads|unicode|help|turtle|introspect|unittest|random|html|decimal|statistics)\d/, SHORT = 200;
for (const [name, text] of others) if (!RARE.test(name)) { const made = instance(watching, machine({ [`/workspace/${name}`]: text }), io(TYPED), saved); run(made, name); marks(made.memory).forEach((u, k) => { if (u) core.add(k); }); }
// And of ordinary programs, all but what a few of them want a lot for, SQLite among it.
const size = (i) => m.bodies[i][1] - m.bodies[i][0], A_LOT = 10 << 10;
const used = ordinary.map(([name, text, typed]) => { const made = instance(watching, machine({ [`/workspace/${name}`]: text }), io(typed), saved); run(made, name); const u = marks(made.memory), all = []; for (let i = 0; i < u.length; i++) if (u[i]) all.push(i); return all; });
const lacks = (u) => u.reduce((n, i) => n + (core.has(i) ? 0 : size(i)), 0);
for (const u of used.sort((a, b) => lacks(a) - lacks(b))) if (lacks(u) <= A_LOT) for (const i of u) core.add(i);
// Functions lie as they were linked, a source file's together: where some are used the short ones
// beside them are kept, for the next program is as likely to want `deque.rotate` as `deque.pop`.
// Of Python's own; measured on 200 programs, these three numbers were the best of sixty.
const NEAR = 40, SOME = 0.15, SMALL = 800, own = ['main', 'PyInit__symtable'].map((n) => by[n] - m.nf);
if (!(own[0] >= 0 && own[1] > own[0])) throw Error('python is not linked as it was');
{ const seen = new Set(core); for (let a = own[0]; a < own[1]; a += NEAR) { const w = Array.from({ length: Math.min(NEAR, own[1] - a) }, (_, i) => a + i); if (w.filter((i) => seen.has(i)).length >= SOME * w.length) for (const i of w) if (size(i) <= SMALL) core.add(i); } }
// And what they call that is short: ways out that are taken when something is wrong.
for (const i of [...core]) walk(wasm, m.bodies[i], (op, a) => { if ((op === 0x10 || op === 0x12) && a >= m.nf) { const [x, z] = m.bodies[a - m.nf]; if (z - x <= SHORT) core.add(a - m.nf); } });
// These bring a big table each that few programs want: characters by name, and normalising them.
const HEAVY = ['_getcode', '_getucname', 'nfd_nfkd']; for (const name of HEAVY) if (by[name] !== undefined) core.delete(by[name] - m.nf);
// The one reader of the frozen modules' code, which is 200 KB and mostly not wanted. What is left out of
// memory is nought there, and nought is no size for a stack, so it asks for the rest when it sees that.
const FROZEN = /^_Py_M__/, OFTEN = /^_Py_M__(ntpath|importlib_(util|machinery|_abc))$/, reader = by.unmarshal_frozen_code - m.nf;
say(`${core.size} of ${m.bodies.length} functions are used; found in ${Math.round(T() - t)} ms`);

// ---------------------------------------------------------------- the small module, and the rest
const LOAD = m.bodies.length;                                // the slot that fetches the rest
const type = (ps, rs) => { const i = m.types.findIndex(([a, b]) => `${a}` === `${ps}` && `${b}` === `${rs}`); if (i < 0) throw Error('no such type'); return i; };
const loads = type([0x7f], []), second = Buffer.concat([str('first'), str('rest'), Buffer.from([1, 0x70, 0]), leb(LOAD + 1)]);
const reached = new Set(m.elems.map((f) => f - m.nf));
for (const i of core) walk(wasm, m.bodies[i], (op, a) => { if ((op === 0x10 || op === 0x12 || op === 0xd2) && a >= m.nf) reached.add(a - m.nf); });
const stub = (i) => { const ty = m.funcType[i + m.nf]; const n = sleb(i); return Buffer.concat([Buffer.from([0, 0x41]), n, Buffer.from([0x25, 1, 0xd1, 0x04, 0x40, 0x41]), n, Buffer.from([0x41]), sleb(LOAD), Buffer.from([0x11]), leb(loads), Buffer.from([1, 0x0b]), ...m.types[ty][0].map((_, k) => Buffer.concat([Buffer.from([0x20]), leb(k)])), Buffer.from([0x41]), n, Buffer.from([0x11]), leb(ty), Buffer.from([1, 0x0b])]); };
const prefix = (i) => (i !== reader ? Buffer.alloc(0) : Buffer.concat([Buffer.from([0x20, 0, 0x28, 2, 4, 0x2d, 0, 13, 0x45, 0x04, 0x40, 0x41]), sleb(i), Buffer.from([0x41]), sleb(LOAD), Buffer.from([0x11]), leb(loads), Buffer.from([1, 0x0b])]));
/** A kept function's body, with what goes before it. */
const locals = (i) => { const r = new Reader(wasm, m.bodies[i][0]); for (let k = r.u(); k--;) { r.u(); r.p++; } return r.p; };
const whole1 = (i) => { const [a, z] = m.bodies[i], p = locals(i); return Buffer.concat([wasm.subarray(a, p), prefix(i), wasm.subarray(p, z)]); };
const small = rewrite(m, { exports: exportsOf(NEEDED), imports: [second], start: false, data: false, bodies: (i) => (core.has(i) ? whole1(i) : reached.has(i) ? stub(i) : Buffer.from([0, 0, 0x0b])) });
const everything = rewrite(m, { exports: exportsOf([]), imports: [second], start: false, data: false, elements: section(9, vec([Buffer.concat([Buffer.from([2, 1, 0x41, 0, 0x0b, 0]), leb(m.bodies.length), ...m.bodies.map((_, i) => leb(i + m.nf))])])) });
say(`the small module: ${kb(small.length)}, brotli ${kb(br(small))}, ${[...reached].filter((i) => !core.has(i)).length} functions stand for ones left out`);

// ---------------------------------------------------------------- the data
// What is left out has to be what only left-out functions can reach, since a read of it
// would not stop. So everything is followed from the addresses the small module's code
// names and from those Python holds in memory, along the module's own list of addresses in
// its data; what that comes to stays. A thing is taken to end where the next address
// anything uses is, which may be a place inside it; so CHECK=1 watches every read the
// small module makes, over many more programs than it was made from.
const DATA = [BASE, BASE + given.length], inData = (a) => a >= DATA[0] && a < DATA[1];
/** Every address in the data a function names; and where it keeps where its data is in a variable, any number of its that could be one. */
const refs = (i, guess = true) => {
  const found = [], numbers = []; let base = false, plus = null, varied = false;
  walk(wasm, m.bodies[i], (op, a) => {
    if (plus !== null) { if (op === 0x6a) found.push(BASE + plus); else { varied = true; numbers.push(plus); } plus = null; }
    else if (base && op !== 0x41) varied = true;
    if (op === 0x23) { const g = m.globals[a]; if (g.base === 1) found.push(BASE + g.at); else if (g.value !== undefined) numbers.push(g.value); }
    else if (op === 0x41) { if (base) plus = Number(a); else numbers.push(Number(a)); }
    else if ((op >= 0x28 && op <= 0x3e) || op === 0xfe || op === 0xfd) numbers.push(a ?? 0);
    base = op === 0x23 && a === 1;
  });
  if (varied && guess) for (const n of numbers) if (n >= 1024) found.push(BASE + n);
  return [...new Set(found)].filter(inData);
};
const image = Buffer.alloc(saved.pages * 65536); for (const [at, d] of saved.chunks) image.set(d, at);
const words = new Uint32Array(image.buffer, image.byteOffset, image.length / 4), origin = new Uint32Array(new Uint8Array(given).buffer, 0, given.length >> 2);
const roots = new Set(), marksAt = new Set([DATA[0]]), names = m.exports.flatMap((e) => (e.kind === 3 && !/^__(tls|wasm)_/.test(e.name) && m.globals[e.index].value !== undefined ? [[BASE + m.globals[e.index].value, e.name]] : [])).filter(([a]) => inData(a));
m.bodies.forEach((_, i) => { for (const a of refs(i, false)) marksAt.add(a); if (core.has(i)) for (const a of refs(i)) roots.add(a); });
for (const [a] of names) marksAt.add(a);
const target = moved.map((at) => origin[(at - BASE) / 4]); for (const a of target) if (inData(a)) marksAt.add(a);
// The linker's pool of C strings, first in the data: no address in it, and none of the module's names. One is held to its end.
let pool = Math.min(...[...names.map(([a]) => a), ...moved].filter((a) => a > BASE + 8192));
for (let at = BASE + 8192, odd = 0; at < pool; at++) { const c = given[at - BASE]; odd = c === 0 || (c >= 9 && c < 127) || c >= 0xc2 ? Math.max(0, odd - 1 / 256) : odd + 1; if (odd > 24) pool = at - 4096; }
if (process.env.DEBUG) say('pool to', pool - BASE, JSON.stringify(given.subarray(pool - BASE, pool - BASE + 80).toString('latin1')), 'names', names.filter(([a]) => a > BASE + 8192).sort((a, b) => a[0] - b[0]).slice(0, 6).map(([a, n]) => `${n} ${a - BASE}`));
const POOL = [BASE + 8192, pool], strings = new Set(), guesses = [];
// In memory a number may only look like an address, and most that no code names and nothing points to do.
for (let i = 0; i < words.length; i++) { const at = i * 4; if (!inData(at) || words[i] !== origin[i - BASE / 4]) { if (inData(at)) roots.add(at); if (inData(words[i])) { if (marksAt.has(words[i]) || (words[i] >= POOL[0] && words[i] < POOL[1])) roots.add(words[i]); else guesses.push(words[i]); } } }
const edges = [...marksAt].filter((a) => a < POOL[0] || a >= POOL[1]).concat(POOL).sort((a, b) => a - b), piece = (a) => { let lo = 0, hi = edges.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (edges[mid] <= a) lo = mid + 1; else hi = mid; } return lo - 1; };
const only = new Set(names.filter(([, n]) => FROZEN.test(n) && !OFTEN.test(n)).map(([a]) => a));
const LEAST = 64, held = new Uint8Array(edges.length), queue = []; const hold = (a) => { if (a >= POOL[0] && a < POOL[1]) { strings.add(a); return; } const p = piece(a); if (!held[p]) { held[p] = 1; queue.push(p); } };
const byPiece = new Map(); moved.forEach((at, k) => { if (inData(target[k]) && !only.has(target[k])) { const p = piece(at); (byPiece.get(p) ?? byPiece.set(p, []).get(p)).push(target[k]); } });
for (const a of roots) hold(a);
// One of those may be of a place inside a table, as of one method among a type's: in a table with addresses in it, it counts.
for (const a of guesses) if (a % 4 === 0 && byPiece.has(piece(a))) hold(a);
// And whatever stays for being short, or first, where each thread's own are: what it points at stays too.
for (let p = 0; p < edges.length; p++) if (edges[p] < POOL[0] || (edges[p + 1] ?? DATA[1]) - edges[p] < LEAST && !only.has(edges[p])) hold(edges[p]);
while (queue.length) for (const a of byPiece.get(queue.pop()) ?? []) hold(a);
const blank = new Set(), left = [], leave = (a, z, least) => { a = Math.ceil(a / 4) * 4; z = Math.floor(z / 4) * 4; if (z - a >= least) left.push([a, z]); };
let last = POOL[0]; for (const a of [...strings].sort((x, y) => x - y)) { leave(last, a, 64); let z = a; while (given[z - BASE]) z++; last = Math.max(last, z + 1); } leave(last, POOL[1], 64);
for (let p = 0; p < edges.length; p++) if (!held[p] && edges[p] !== POOL[0]) { const z = edges[p + 1] ?? DATA[1] - 4096; if (only.has(edges[p])) { leave(edges[p] + 4, z, 64); blank.add(edges[p] + 4); } else if (z - edges[p] >= LEAST) leave(edges[p], z, 64); }
left.sort((a, b) => a[0] - b[0]);
say(`strings: ${strings.size} of a pool of ${kb(POOL[1] - POOL[0])}; ${guesses.length} numbers in memory only look like addresses`);
const cut = (list) => { const o = []; for (let [at, d] of list) { for (const [a, z] of left) { if (z <= at || a >= at + d.length) continue; if (a > at) o.push([at, d.subarray(0, a - at)]); d = d.subarray(Math.min(d.length, z - at)); at = z; } if (d.length) o.push([at, d]); } return o; };
const kept = { ...saved, chunks: cut(saved.chunks) }, rest = left.map(([a, z]) => [a, image.subarray(a, z)]);
say(`memory: ${kb(saved.chunks.reduce((n, c) => n + c[1].length, 0))}, of which ${kb(rest.reduce((n, c) => n + c[1].length, 0))} in ${rest.length} pieces is left out; brotli ${kb(br(Buffer.concat(saved.chunks.map((c) => c[1]))))} -> ${kb(br(Buffer.concat(kept.chunks.map((c) => c[1]))))}, left out ${kb(br(Buffer.concat(rest.map((c) => c[1]))))}`);

// ---------------------------------------------------------------- the same, in pieces
/** CHECK=1: the small module, saying of every read where it is. */
const CHECK = !!process.env.CHECK, reads = new Map();
const watched = (i) => {
  const [a, z] = m.bodies[i], o = [], p0 = locals(i); o.push(wasm.subarray(a, p0), prefix(i)); let from = p0; const at2 = (n, ps, rs) => Buffer.concat([Buffer.from([0x41]), sleb(i), Buffer.from([0x41]), sleb(LOAD + n), Buffer.from([0x11]), leb(type(ps, rs)), Buffer.from([1])]);
  walk(wasm, m.bodies[i], (op, x, y, at, end) => {
    if ((op >= 0x28 && op <= 0x35) || (op === 0xfd && (y <= 10 || y === 92 || y === 93))) { o.push(wasm.subarray(from, at), Buffer.from([0x41]), sleb(x | 0), at2(1, [0x7f, 0x7f, 0x7f], [0x7f])); from = at; }
    if (op === 0xfc && y === 10) { o.push(wasm.subarray(from, at), at2(2, [0x7f, 0x7f, 0x7f, 0x7f], [])); from = end; }
  });
  return Buffer.concat([...o, wasm.subarray(from, z)]);
};
const watchedSmall = CHECK && rewrite(m, { exports: exportsOf(NEEDED), imports: [second], start: false, data: false, bodies: (i) => (core.has(i) ? watched(i) : reached.has(i) ? stub(i) : Buffer.from([0, 0, 0x0b])) });
const outside = new Uint8Array(CHECK ? DATA[1] >> 2 : 0); if (CHECK) for (const [a, z] of left) outside.fill(1, a >> 2, z >> 2);
const smallModule = new WebAssembly.Module(CHECK ? watchedSmall : small), restModule = new WebAssembly.Module(everything);
/** Fills the second table's last slot with what fetches the rest. */
const slot = (ps, rs) => new WebAssembly.Module(Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), section(1, vec([Buffer.concat([Buffer.from([0x60]), vec(ps.map((p) => Buffer.from([p]))), vec(rs.map((p) => Buffer.from([p])))])])), section(2, vec([Buffer.concat([str('f'), str('f'), Buffer.from([0, 0])])])), section(7, vec([Buffer.concat([str('f'), Buffer.from([0, 0])])]))]));
const loader = slot([0x7f], []), I = 0x7f;
const into = (t2, n, ps, rs, f) => t2.set(LOAD + n, new WebAssembly.Instance(slot(ps, rs), { f: { f } }).exports.f);
export function pieces(files, term, poison = 0) {
  const want = []; let made;
  const more = ({ host, sp, table }) => { const t2 = new WebAssembly.Table({ initial: LOAD + 3, element: 'anyfunc' });
    if (CHECK) { const see = (a, n, i) => { if (want.length) return; for (let g = a >>> 2; g <= (a + n - 1) >>> 2; g++) if (outside[g]) { const k = `${m.names[i + m.nf] ?? i} at ${a - BASE}`; reads.set(k, (reads.get(k) ?? 0) + 1); return; } };
      into(t2, 1, [I, I, I], [I], (a, off, i) => { see((a >>> 0) + (off >>> 0), 1, i); return a; }); into(t2, 2, [I, I, I, I], [], (d, s, n, i) => { if (n) see(s >>> 0, n >>> 0, i); new Uint8Array(host.memory.buffer).copyWithin(d >>> 0, s >>> 0, (s >>> 0) + (n >>> 0)); }); }
    t2.set(LOAD, new WebAssembly.Instance(loader, { f: { f: (i) => {
    want.push(m.names[i + m.nf] ?? i); for (const [at, d] of rest) new Uint8Array(host.memory.buffer).set(d, at);
    const x = new WebAssembly.Instance(restModule, imports(restModule, host, { sp, table, more: { first: { rest: t2 } } })).exports; kept.g.forEach((v, k) => { x[`g${k}`].value = v; }); } } }).exports.f); return { first: { rest: t2 } }; };
  made = instance(smallModule, files, term, kept, more);
  if (poison) for (const [a, z] of left) new Uint8Array(made.memory.buffer).fill(blank.has(a) ? 0 : poison, a, z);
  return { ...made, want };
}
/**
 * Each program on the whole module and on the pieces, with the same time and the same
 * random numbers for both, so that what they print is the same to the letter.
 */
function steady() {
  let ms = 0, n = 0; later = (n) => { ms += Math.max(0, n); }; performance.now = () => (ms += 0.01); Date.now = () => 1_800_000_000_000 + Math.floor(ms);
  crypto.getRandomValues = (a) => { for (let i = 0; i < a.length; i++) a[i] = (n = (Math.imul(n, 1103515245) + 12345) | 0) >>> 16; return a; };
}
const real = { now: performance.now.bind(performance), date: Date.now, random: crypto.getRandomValues.bind(crypto) }, freed = () => { later = null; performance.now = real.now; Date.now = real.date; crypto.getRandomValues = real.random; };
let wrong = 0; const wants = {};
const allModule = new WebAssembly.Module(rewrite(m, { exports: exportsOf(NEEDED), start: false, data: false }));
const unseen = listed('unseen.txt').map(typing), folder = !process.env.PROGRAMS ? [] : fs.readdirSync(process.env.PROGRAMS).filter((f) => f.endsWith('.py')).sort().map((f) => typing([f, fs.readFileSync(path.join(process.env.PROGRAMS, f), 'utf8')]));
const tried = [...programs, ...(CHECK ? others : []), ...ordinary, ...unseen, ...folder];
for (const [name, text, typed = TYPED] of tried) {
  const files = () => machine({ [`/workspace/${name}`]: text });
  steady(); const full = instance(allModule, files(), io(typed), saved), expected = run(full, name); freed();
  const t = T(); steady(); const made = pieces(files(), io(typed), 0xdb), did = run(made, name); freed();
  // Where an object is differs from run to run of one Python too, by what it had room for.
  const plain = (d) => (d.failed ? `failed: ${d.failed.split('\n')[0]}` : d.out).replace(/0x[0-9a-f]{5,}/g, '0x#');
  const same = did.code === expected.code && did.files === expected.files && plain(did) === plain(expected);
  if (made.want.length) for (const w of made.want) (wants[w] ??= []).push(name.slice(0, -3));
  if (!same) { wrong++; const a = plain(expected), b = plain(did); let k = 0; while (a[k] === b[k] && k < a.length) k++; say(`DIFFERENT ${name} ${expected.code}/${did.code} from ${k}:`, JSON.stringify(a.slice(Math.max(0, k - 60), k + 200)), 'BUT', JSON.stringify(b.slice(Math.max(0, k - 60), k + 200))); }
  else if (!CHECK || expected.failed) say(`same      ${name.padEnd(14)} ${expected.failed ? `both ${expected.failed.split('\n')[0]}` : `done in ${(T() - t).toFixed(0)} ms`}`);
}
say(`${tried.length - wrong} of ${tried.length} the same; ${Object.values(wants).flat().length} asked for the rest, ${unseen.filter(([f]) => Object.values(wants).flat().includes(f.slice(0, -3))).length} of the ${unseen.length} unseen: ${Object.entries(wants).map(([k, v]) => `${k} (${v})`).join(', ')}`);
if (CHECK) { say(reads.size ? `READ WHAT IS LEFT OUT: ${[...reads].slice(0, 40).map(([k, n]) => `${k} (${n})`).join('; ')}` : 'nothing left out was read'); if (reads.size) wrong++; }
if (wrong) process.exitCode = 1;

// ---------------------------------------------------------------- what each module opens
// So that the page can fetch a program's imports at once, and not a file at a time as Python
// comes to them. By a module's full name: the files it opens, and whether it wants the rest.
const ahead = { files: [], modules: {} }, HOME = library.map(([p]) => p).find((p) => /\/python3\.\d+\/os\.py$/.test(p)).slice(0, -5);
if (out && !process.env.TRY) {
  const t = T(), at = new Map();
  // Python's own word for what is its own; and of packages, what is inside them.
  const asked = instance(allModule, machine({ '/workspace/n.py': 'import sys\nprint(*sys.stdlib_module_names)' }), io(), saved), own = new Set(run(asked, 'n.py').out.trim().split(/\s+/));
  const names = [...own].filter((n) => !n.startsWith('_') || n === '__future__');
  for (const [p] of library) if (p.startsWith(HOME) && p.endsWith('.py')) { const parts = p.slice(HOME.length, -3).split('/'); if (parts.at(-1) === '__init__') parts.pop(); if (parts.length > 1 && own.has(parts[0]) && parts.every((x) => /^[a-z]\w*$/i.test(x) && x !== 'test' && x !== 'tests')) names.push(parts.join('.')); }
  for (const name of [...new Set(names)].sort()) {
    if (/^(idlelib|turtledemo|lib2to3|ensurepip|antigravity|this|encodings\.)/.test(name)) continue;
    const made = pieces(machine({ '/workspace/n.py': `import ${name}\n` }), io()), did = run(made, 'n.py');
    if (did.failed || did.code) continue;                    // not to be had here: `fits` sends it to the engine
    ahead.modules[name] = [made.want.length ? 1 : 0, ...new Set(made.host.io.said.loads.map((f) => at.get(f) ?? (at.set(f, ahead.files.push(f.slice(HOME.length)) - 1), at.get(f))))];
  }
  say(`${Object.keys(ahead.modules).length} modules and the ${ahead.files.length} files they open, in ${Math.round(T() - t)} ms: ${kb(br(Buffer.from(JSON.stringify(ahead))))} with brotli`);
}

// ---------------------------------------------------------------- the files
// What a first Run fetches, `first.wasm` and `first.mem`; and the rest, for one that wants more. A memory is a line of JSON, and then its pieces in order.
if (out && !wrong && !process.env.TRY) {
  fs.mkdirSync(out, { recursive: true });
  const lay = (chunks, more = {}) => { let last = 0; const at = chunks.flatMap(([a, d]) => { const x = [a - last, d.length]; last = a + d.length; return x; }); const head = Buffer.from(JSON.stringify({ ...more, at })); const size = Buffer.alloc(4); size.writeUInt32LE(head.length); return Buffer.concat([size, head, ...chunks.map((c) => c[1])]); };
  const { chunks, ...rest1 } = kept, files0 = SITE.map(([name, from]) => [`/ajar/lib/site/${name}`, fs.readFileSync(path.join(TOOLS, from), 'utf8')]);
  const kinds = [...new Set(m.elems.map((f) => m.funcType[f]))], kindOf = new Map(kinds.map((k, i) => [k, String.fromCharCode(0x100 + i)]));
  const state = { ...rest1, types: kinds.map((k) => m.types[k].map((t) => [...t])), kinds: m.elems.map((f) => (f === undefined ? ' ' : kindOf.get(m.funcType[f]))).join(''), base: BASE, table: m.elems.length + TABLE, rest: LOAD + 1, named, arguments: arguments_, interrupt: interrupt.map(([at, bits]) => [at, bits]), env: ENV, library, files: [...files0, ...ETC], folders: FOLDERS, stamp: String(STAMP), home: HOME };
  const files = { 'first.wasm': small, 'first.mem': lay(chunks, state), 'rest.wasm': everything, 'rest.mem': lay(rest), 'ahead.json': Buffer.from(JSON.stringify(ahead)) };
  for (const [name, b] of Object.entries(files)) { fs.writeFileSync(path.join(out, name), b); say(`${name.padEnd(12)} ${kb(b.length)}, brotli ${kb(br(b))}`); }
  // The library, a file at a time as it is wanted: compiled, and the source a traceback shows. What is
  // not here (pip, the certificates) does not come, and the program is then the engine's.
  const shipped = library.filter(([p]) => p.startsWith(HOME) && /\.pyc?$/.test(p) && !/^(site-packages|ensurepip|idlelib|lib2to3|test|config-[^/]*)\//.test(p.slice(HOME.length)));
  fs.rmSync(path.join(out, 'lib'), { recursive: true, force: true });
  for (const [p] of shipped) { const to = path.join(out, 'lib', p.slice(HOME.length)); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(LIB + p, to); }
  say(`lib          ${shipped.length} files, ${kb(shipped.reduce((n, [, size]) => n + size, 0))}`);
}
