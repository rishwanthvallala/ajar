// Unpacked layers, kept by the browser: each once, whatever images it is of.
const NAME = "layers-1", all = caches.open(NAME);
export const layers = {
  async get(id) {
    const c = await all, [list, tar] = await Promise.all([c.match(`/x86-layer/${id}.json`), c.match(`/x86-layer/${id}.tar`)]);
    return list && tar ? { list: await list.json(), body: await tar.blob() } : null;
  },
  /** What is small and called by its digest: what an image says of itself. */
  async doc(digest) { return (await (await all).match(`/x86-doc/${digest}`))?.arrayBuffer() ?? null; },
  async keep(digest, b) { await (await all).put(`/x86-doc/${digest}`, new Response(b)).catch(() => {}); },
  /** The list after the rest, so that what was cut short is not there. With no room it is only this page's. */
  async put(id, stream, list) {
    const [keep, use] = stream.tee(), body = new Response(use).blob();
    const kept = all.then((c) => c.put(`/x86-layer/${id}.tar`, new Response(keep)).then(() => c)).catch(async () => { await keep.cancel().catch(() => {}); return null; });
    const b = await body, l = list(); kept.then((c) => c?.put(`/x86-layer/${id}.json`, new Response(JSON.stringify(l)))).catch(() => {});
    return { list: l, body: b };
  },
};
