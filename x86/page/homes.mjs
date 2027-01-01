// What was written in an image, kept by the browser for the next visit: one file for each name
// somebody asked for, in this origin's own folder (`navigator.storage`), called by the digest of
// the image it lies on. So a name that means a newer image by now goes on with the one it began with,
// until it is begun anew. What is in the file is keep.mjs's.
import { named } from "../host/image.mjs";

export const ALL = "x86-files";
const all = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(ALL, { create: true });
const key = (name) => { const { host, repo, ref } = named(name); return encodeURIComponent(`${host}/${repo}:${ref}`); };
/** {digest, size} of what there is for `name`, or null. */
export async function home(name) {
  try { for await (const [f, h] of (await (await all()).getDirectoryHandle(key(name))).entries()) return { digest: f.replace("-", ":"), size: (await h.getFile()).size }; } catch (e) { if (e.name !== "NotFoundError") throw e; }
  return null;
}
/** What start.js opens it by. */
export const place = (name, digest) => [key(name), digest.replace(":", "-")];
/** Whether it is this tab's now: {done()} until then, or null if another has it. A tab that is closed has let go. */
export const mine = (name) => new Promise((ok) => { navigator.locks.request(`${ALL}/${key(name)}`, { ifAvailable: true }, (l) => l ? new Promise((done) => ok({ done })) : ok(null)).catch(() => ok({ done() {} })); });
/** All of it is gone. A worker that was just ended may hold it for two seconds more. */
export async function forget(name) {
  for (const t = performance.now(); ;) try { return await (await all()).removeEntry(key(name), { recursive: true }); } catch (e) { if (e.name === "NotFoundError") return; if (performance.now() - t > 5000) throw e; await new Promise((r) => setTimeout(r, 100)); }
}
