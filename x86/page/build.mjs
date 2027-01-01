#!/usr/bin/env node
// The page's files, to x86/target/page: node x86/page/build.mjs
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const OUT = here("../target/page/");
/** `node:fs` and the others are node.mjs's here. */
const stand = { name: "node", setup(b) {
  b.onResolve({ filter: /^node:/ }, ({ path }) => ({ path: path.slice(5), namespace: "node" }));
  b.onLoad({ filter: /.*/, namespace: "node" }, ({ path }) => ({ resolveDir: here("."), contents: path === "worker_threads" ? `export { workerData, parentPort } from "./node.mjs"` : `export { ${path} as default } from "./node.mjs"` }));
} };
export async function make() {
  mkdirSync(OUT, { recursive: true });
  const all = { bundle: true, outdir: OUT, target: "es2022", logLevel: "warning", minify: true, keepNames: true };
  await build({ ...all, entryPoints: { linux: here("../host/kernel.mjs"), worker: here("../host/worker.mjs") }, format: "iife", plugins: [stand], inject: [here("globals.mjs")] });
  cpSync(here("index.html"), `${OUT}index.html`); cpSync(fileURLToPath(import.meta.resolve("@xterm/xterm/css/xterm.css")), `${OUT}xterm.css`); cpSync(here("start.js"), `${OUT}kernel.js`);
  cpSync(here("../target/wasm32-unknown-unknown/release/x86.wasm"), `${OUT}x86.wasm`);
  const BUILD = createHash("sha256"); for (const f of ["x86.wasm", "linux.js", "worker.js"]) BUILD.update(readFileSync(OUT + f));
  await build({ ...all, entryPoints: [here("term.mjs")], format: "esm", define: { BUILD: JSON.stringify(BUILD.digest("hex").slice(0, 16)) } });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await make();
