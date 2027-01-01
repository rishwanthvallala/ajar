// What was translated, kept by the browser for the next visit: of each program a module, which the
// browser may keep optimised too, and beside it where its functions are.
import { KNOWN, newKnown } from "../host/shared.mjs";

/** BUILD: of the translator and all that knows what it makes. Another's modules are of no use. */
const NAME = `x86-${BUILD}`, TYPE = { "content-type": "application/wasm" };
const all = (async () => {
  for (const n of await caches.keys()) if (n.startsWith("x86-") && n !== NAME) await caches.delete(n);
  return caches.open(NAME);
})();
const at = async (key) => `/x86-kept/${[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

/** Of `known`, only what is there: [place, number] of each that is not 0. */
function pack(known) {
  let n = 0; for (const x of known) if (x) n++;
  const out = new Int32Array(n * 2); n = 0;
  known.forEach((x, k) => { if (x) { out[n++] = k; out[n++] = x; } });
  return out;
}
const busy = new Map();
export const kept = {
  /** Null if there is none. */
  async load(key) {
    const c = await all, p = await at(key), where = await c.match(`${p}.known`); if (!where) return null;
    const list = new Int32Array(await where.arrayBuffer()), found = await c.match(`${p}-${list[0]}.wasm`); if (!found) return null;
    const known = newKnown(); for (let k = 1; k < list.length; k += 2) known[list[k]] = list[k + 1];
    return { module: await WebAssembly.compileStreaming(found), known };
  },
  /** In the place of the one before; one after another, and of several that wait the last. */
  save(key, bytes, known) {
    const was = busy.get(key); if (was) { was.next = [bytes, known]; return; }
    const job = { next: [bytes, known] }; busy.set(key, job);
    job.done = (async () => {
      while (job.next) {
        const [b, k] = job.next; job.next = null;
        // The module first, under a name of its own: a page closed between the two has what it had
        const c = await all, p = await at(key), old = await c.match(`${p}.known`), n = Date.now() & 0x7fffffff, list = pack(k);
        const last = old && new Int32Array(await old.arrayBuffer())[0];
        await c.put(`${p}-${n}.wasm`, new Response(b, { headers: TYPE }));
        const out = new Int32Array(list.length + 1); out[0] = n; out.set(list, 1);
        await c.put(`${p}.known`, new Response(out));
        if (last && last !== n) await c.delete(`${p}-${last}.wasm`);
      }
    })().catch(() => {}).finally(() => busy.delete(key)); // no room, or none allowed: then not
  },
  /** When nothing waits to be written. */
  async settled() { while (busy.size) await Promise.all([...busy.values()].map((j) => j.done)); },
};
