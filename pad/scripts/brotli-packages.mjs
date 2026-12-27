#!/usr/bin/env node
// A brotli copy beside every package in the mirror, for nginx's
// `brotli_static` to send in place of the file (deploy/nginx/sites.conf), and
// the gzip one where it is missing.
//
//   node pad/scripts/brotli-packages.mjs [dir]      # default pad/public/packages
//
// Since 14 November nginx is the front, and Ubuntu's nginx has no zstd: the
// `.zst` copies Caddy sent go unused. Brotli at its highest setting, with a
// 16 MB window, comes out a little smaller than zstd -19 — 9.3 MB against
// 10.0 for a 46 MB package, and gzip -9's 13.7 — and costs about a minute
// and a half for each 46 MB, once: a copy already there is left as it is.
// Files are done several at once, one a CPU.
//
// Run by deploy.sh before every build, not by fetch-packages.mjs: CI deploys
// only while that script is unchanged since the last deploy (deploy/from-ci.sh),
// and the copies are made from the mirror, not fetched. fetch-packages.mjs
// drops what its manifest does not name, these among them; the next deploy
// makes them again.
//
// What is built here and fetched by its hash (runtime/built.mjs) comes with no
// copies. Only files with a gzip copy were done, so from 25 to 27 December
// bash, git and eight more went out as they are: 2.4 MB more on every first Run.
import { createReadStream, createWriteStream, existsSync, realpathSync } from "node:fs";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { cpus } from "node:os";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants, createBrotliCompress, createGzip } from "node:zlib";

const DIR = process.argv[2] ?? fileURLToPath(new URL("../public/packages/", import.meta.url));
const dir = DIR.endsWith("/") ? DIR : `${DIR}/`;

const COPIES = {
  ".gz": () => createGzip({ level: 9 }),
  ".br": (size) =>
    createBrotliCompress({
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_LGWIN]: 24,
        [constants.BROTLI_PARAM_SIZE_HINT]: size,
      },
    }),
};

/** `file.br` or `file.gz` beside `file`, written whole or not at all. */
async function copy(file, ext) {
  const out = `${file}${ext}`;
  if (existsSync(out)) return;
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    await pipeline(createReadStream(file), COPIES[ext]((await stat(file)).size), createWriteStream(tmp));
    await rename(tmp, out);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

/** Every package, and whatever else in `where` was given a gzip copy as worth it, given both. */
export async function brotliAll(where = dir) {
  const names = new Set(await readdir(where));
  const lacking = [...names].filter(
    (n) => (n.endsWith(".webc") || names.has(`${n}.gz`)) && Object.keys(COPIES).some((ext) => !names.has(n + ext)),
  );
  // The largest first, or it is left to be done alone at the end.
  const sizes = new Map(await Promise.all(lacking.map(async (n) => [n, (await stat(where + n)).size])));
  const todo = lacking.sort((a, b) => sizes.get(b) - sizes.get(a));
  let made = 0;
  let next = 0;
  const work = async () => {
    while (next < todo.length) {
      const name = todo[next++];
      const started = Date.now();
      for (const ext of Object.keys(COPIES)) await copy(where + name, ext);
      made++;
      const br = (await stat(`${where}${name}.br`)).size;
      console.log(`  ${name}: ${(sizes.get(name) / 1048576).toFixed(1)} MB → ${(br / 1048576).toFixed(1)} MB brotli, ${((Date.now() - started) / 1000).toFixed(0)} s`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(cpus().length, 8)) }, work));
  return made;
}

// By the file itself: a space in the path, or a link on the way to it, made
// the two differ, and this did nothing and said nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const made = await brotliAll();
  console.log(made ? `  ${made} packages given their compressed copies` : "  every package has its compressed copies");
}
