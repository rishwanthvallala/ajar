// That the engine's locks ask before they sleep (std.patch, page_wait.rs in
// sdk.patch): the page's own thread may not. Rust builds its library from a patched
// copy only when told to, and an engine without it works, until a key is pressed as a
// program prints. engine.sh runs this on what it has built.
//
//   node pad/scripts/runtime/waits.mjs <wasmer_sdk_js_bg.wasm>
import { readFileSync } from "node:fs";

const wasm = readFileSync(process.argv[2]);
let at = 8;
const number = () => {
  let value = 0, shift = 0, byte;
  do { byte = wasm[at++]; value += (byte & 127) * 2 ** shift; shift += 7; } while (byte & 128);
  return value;
};
const text = () => { const length = number(); at += length; return wasm.toString("utf8", at - length, at); };

let asker = -1;
const bodies = [];
while (at < wasm.length) {
  const section = wasm[at++], size = number(), end = at + size;
  if (section === 7) {
    for (let left = number(); left--;) {
      const name = text(), kind = wasm[at++], index = number();
      if (kind === 0 && name === "__wasm_page_wait") asker = index;
    }
  } else if (section === 10) {
    for (let left = number(); left--;) { const length = number(); bodies.push(wasm.subarray(at, at + length)); at += length; }
  }
  at = end;
}
if (asker < 0) { console.error("  the engine has no __wasm_page_wait: sdk.patch is not in it"); process.exit(1); }

const call = [0x10];
for (let rest = asker; ;) { const byte = rest & 127; rest >>>= 7; call.push(rest ? byte | 128 : byte); if (!rest) break; }
// memory.atomic.wait32, aligned as its four bytes are
const sleeps = bodies.filter((body) => body.includes(Buffer.from([0xfe, 0x01, 0x02])));
const ask = sleeps.filter((body) => body.includes(Buffer.from(call)));
// Mutex, Condvar, Once, and the two ends of RwLock at least. What is left is `sleep`,
// and wasm-bindgen's start and end of a thread.
if (ask.length < 5 || sleeps.length - ask.length > 3) {
  console.error(`  of the engine's ${sleeps.length} functions that sleep, ${ask.length} ask first: std.patch is not in it, or something new sleeps`);
  process.exit(1);
}
console.log(`  the engine's locks ask before they sleep: ${ask.length} of ${sleeps.length}`);
