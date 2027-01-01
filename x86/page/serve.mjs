#!/usr/bin/env node
// The page, and the images it asks for: node x86/page/serve.mjs [folder, for an image that is one already] [port]
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import http from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetched } from "../host/registry.mjs";

const OUT = fileURLToPath(new URL("../target/page/", import.meta.url));
/** What `node.mjs` reads for an image, and where each file is by what is in it. */
export function image(root) {
  const files = new Map();
  const look = (p) => {
    const s = lstatSync(p), n = { m: s.mode, t: Math.floor(s.mtimeMs / 1000) };
    if (s.isSymbolicLink()) n.l = readlinkSync(p);
    else if (s.isDirectory()) { n.c = {}; for (const x of readdirSync(p)) n.c[x] = look(join(p, x)); }
    else if (s.isFile()) { n.s = s.size; if (s.size) { n.h = createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 32); files.set(n.h, p); } }
    return n;
  };
  return { tree: JSON.stringify(look(root)), files };
}
const TYPES = { ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };
export async function serve(root, port = 0) {
  // BUILT=1: where esbuild is another system's, as in a container
  if (!process.env.BUILT) await (await import("./build.mjs")).make();
  const { tree, files } = root ? image(root) : { tree: "null", files: new Map() };
  const server = http.createServer(async (q, r) => {
    const p = new URL(q.url, "http://x").pathname.slice(1) || "index.html", file = p.startsWith("files/") ? files.get(p.slice(6)) : /^[\w.-]+$/.test(p) && existsSync(OUT + p) ? OUT + p : null;
    const head = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cache-control": p.startsWith("files/") ? "max-age=31536000, immutable" : "no-cache" };
    if (p.startsWith("registry/")) {
      const f = await fetched(p.slice(9)).catch((e) => { console.error(e.message); return 502; }); if (typeof f === "number") { r.writeHead(f, head); return r.end(); }
      r.writeHead(200, { ...head, "content-type": "application/octet-stream" }); return createReadStream(f).pipe(r);
    }
    if (p === "image.json") { r.writeHead(200, { ...head, "content-type": TYPES[".json"] }); return r.end(tree); }
    if (!file) { r.writeHead(404, head); return r.end(); }
    r.writeHead(200, { ...head, "content-type": TYPES[extname(p)] ?? "application/octet-stream" }); createReadStream(file).pipe(r);
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  return { server, url: `http://127.0.0.1:${server.address().port}/`, files: files.size };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) { const { url, files } = await serve(/^\d+$/.test(process.argv[2] ?? "0") ? undefined : process.argv[2], +(process.argv.slice(2).find((x) => /^\d+$/.test(x)) ?? 8300)); console.log(files ? `${url}, ${files} files` : url); }
