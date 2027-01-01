#!/usr/bin/env node
// What the pad runs that is built here and not in git: the engine, bash and
// the programs. built.json says which files they are, by what is in them, and
// is in git; the files themselves are in pad/public/packages, as Java and C++
// are.
//
//   node pad/scripts/runtime/built.mjs     fetch whichever are not here
//
// Every build of the pad does the same first (vite.config.ts), so a clone or a
// CI job that never built one still has them all: from the site, which serves
// what has been sent there (deploy.sh --runtime), each held to its hash.
// PAD_RUNTIME_FROM names another place that has them.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LIST = new URL("./built.json", import.meta.url);
/** Where the mirror is. */
export const PACKAGES = process.env.PACKAGES_DIR ?? `${ROOT}pad/public/packages/`;
const FROM = process.env.PAD_RUNTIME_FROM ?? "https://code.rishwanth.dev/packages/";
// Not a host anyone can reach: only the service worker answers for it.
const HOST = "https://packages.ajar.invalid/";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const list = async () => (existsSync(LIST) ? JSON.parse(await readFile(LIST, "utf8")) : {});

/** Written whole or not at all: two builds may be at it at once. */
async function put(path, bytes) {
  const part = `${path}.${process.pid}.part`;
  await writeFile(part, bytes);
  await rename(part, path);
}

/** The copies the server sends in a file's place; nginx's is brotli-packages.mjs's. */
async function compress(path) {
  for (const [tool, args, ext] of [["zstd", ["-19", "-q", "-f", "--keep"], ".zst"], ["gzip", ["-9", "-f", "--keep"], ".gz"]]) {
    if (!existsSync(path + ext)) await run(tool, [...args, path]);
  }
}

/**
 * Take a newly built file into the mirror and into built.json, in place of the
 * one before. `answer` is a package's version and manifest; the engine has none.
 */
export async function add(name, ext, bytes, answer = {}) {
  const hash = sha256(bytes);
  // Named by content, so the header that says to keep it for good is safe.
  const file = `ajar-${name}-${hash.slice(0, 16)}.${ext}`;
  await mkdir(PACKAGES, { recursive: true });
  for (const old of await readdir(PACKAGES)) {
    if (new RegExp(`^ajar-${name}-[0-9a-f]{16}\\.`).test(old) && !old.startsWith(file)) await rm(PACKAGES + old);
  }
  await put(PACKAGES + file, bytes);
  if (ext === "webc") await compress(PACKAGES + file);
  // Several are added at once (pack.mjs), and these two files are of them all.
  await (writing = writing.then(async () => {
    const built = await list();
    built[name] = { file, sha256: hash, size: bytes.length, ...answer };
    await put(fileURLToPath(LIST), `${JSON.stringify(Object.fromEntries(Object.entries(built).sort()), null, 1)}\n`);
    await answers(built);
  }));
  return PACKAGES + file;
}
let writing = Promise.resolve();

/**
 * Packages of the registry's that others there depend on, and ours answers for
 * under their name, at a version they take: python wants `wasmer/bash`, and a
 * script, `sh -c` and a `bash` typed all ran that one, not the pad's.
 */
const STANDS_FOR = { bash: { name: "wasmer/bash", version: "1.0.25" } };

/** The registry's answers for the packages, in own.json beside Java's and C++'s. */
async function answers(built) {
  const path = `${PACKAGES}own.json`;
  const before = existsSync(path) ? await readFile(path, "utf8") : "{}";
  const own = JSON.parse(before);
  own.answers ??= {};
  own.files ??= {};
  for (const [name, { file, sha256: hash, version, manifest }] of Object.entries(built)) {
    if (!manifest) continue;
    const url = `${HOST}${hash}.webc`;
    const pirita = { piritaDownloadUrl: url, piritaSha256Hash: hash, webcManifest: JSON.stringify(manifest) };
    for (const as of [{ name: `ajar/${name}`, version }, STANDS_FOR[name]]) {
      if (!as) continue;
      const [namespace, packageName] = as.name.split("/");
      own.answers[as.name] = {
        data: {
          getPackage: { packageName, namespace, versions: [{ version: as.version, isArchived: false, v2: pirita, v3: pirita }] },
          // The SDK refuses an answer without it.
          info: { defaultFrontend: "https://wasmer.io/" },
        },
      };
    }
    for (const [from, to] of Object.entries(own.files)) {
      if (new RegExp(`^/packages/ajar-${name}-[0-9a-f]{16}\\.`).test(to)) delete own.files[from];
    }
    own.files[url] = `/packages/${file}`;
  }
  const after = JSON.stringify(own, null, 1);
  if (after !== before) await put(path, after);
}

/** Where the mirror is, and which file in it is the registry's python. */
export async function mirrored() {
  const [recorded, files] = await Promise.all(["registry.json", "manifest.json"].map(async (n) => JSON.parse(await readFile(PACKAGES + n, "utf8"))));
  for (const { v3 } of recorded["python/python"].data.getPackage.versions) {
    const file = files[v3?.piritaDownloadUrl];
    if (file) return { packages: PACKAGES, python: file.slice("/packages/".length) };
  }
  throw new Error("the mirror has no python: run pad/scripts/fetch-packages.mjs");
}

/**
 * An archive of `add`'s, unpacked once under target/: the folder it is in. `.whole` says
 * that all of it is there: CI's cache of target/ leaves the folders and takes the files,
 * and for a day the build took an empty folder for a Python (1 January).
 */
async function unpacked(name, { file, sha256: hash }) {
  const to = `${ROOT}target/pad-${name}/${hash.slice(0, 16)}`;
  if (!existsSync(`${to}/.whole`)) {
    const [part, old] = [`${to}.${process.pid}`, `${to}.${process.pid}.old`];
    await mkdir(part, { recursive: true });
    await run("tar", ["-xzf", PACKAGES + file, "-C", part]);
    await writeFile(`${part}/.whole`, "");
    await rename(to, old).catch(() => {});
    // Another build may have been first; its copy is the same.
    await rename(part, to).catch(() => rm(part, { recursive: true, force: true }));
    await rm(old, { recursive: true, force: true });
  }
  return pathToFileURL(`${to}/`);
}

/**
 * What is at `url` if it is what its hash says, or else what came instead. Asked again
 * after a moment unless it is not there, or one connection that breaks is a failed build.
 */
export async function get(url, hash, say = () => {}, waits = [2000, 8000, 20000]) {
  for (let n = 0; ; n++) {
    let status;
    try {
      const res = await fetch(url);
      if (res.ok) {
        const bytes = Buffer.from(await res.arrayBuffer());
        if (sha256(bytes) === hash) return { bytes };
        status = "is not the file built.json names";
      } else {
        status = `answered ${res.status}`;
        await res.body?.cancel();
        if (res.status === 404) return { status };
      }
    } catch (e) {
      status = `did not come: ${e.cause?.code ?? e.message}`;
    }
    if (n === waits.length) return { status };
    say(`  ${url} ${status}; again in ${waits[n] / 1000} s`);
    await new Promise((r) => setTimeout(r, waits[n]));
  }
}

/** Every built file in the mirror, fetched if it is not; returns the folders of the engine and of a first Run's Python. */
export async function runtime(say = () => {}) {
  const built = await list();
  await mkdir(PACKAGES, { recursive: true });
  await Promise.all(
    Object.entries(built).map(async ([name, { file, sha256: hash }]) => {
      const path = PACKAGES + file;
      if (existsSync(path)) return;
      const url = FROM + file;
      const { bytes, status } = await get(url, hash, say);
      if (!bytes) {
        throw new Error(
          `the pad's ${name} is not here, and ${url} ${status}.\n` +
            `Build it (pad/scripts/runtime/build.sh ${name}), or, where it was built, send it: deploy/deploy.sh ajar-relay --runtime`,
        );
      }
      await put(path, bytes);
      say(`  ${name}: ${file}, ${(bytes.length / 1048576).toFixed(1)} MB`);
    }),
  );
  await answers(built);

  // A first Run and the ones after it are the same Python, or a program could change
  // its mind between them. CI has no mirror to ask.
  if (built.first && existsSync(`${PACKAGES}registry.json`) && existsSync(`${PACKAGES}manifest.json`)) {
    const { python } = await mirrored();
    if (python !== built.first.python) {
      throw new Error(`a first Run's Python was made from ${built.first.python}, and the mirror has ${python}: node pad/scripts/runtime/pack.mjs first`);
    }
  }

  const [engine, first] = await Promise.all([unpacked("engine", built.engine), built.first ? unpacked("first", built.first) : null]);
  return { engine, first };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await runtime(console.log).catch((e) => {
    console.error(`  ${e.message}`);
    process.exit(1);
  });
}
