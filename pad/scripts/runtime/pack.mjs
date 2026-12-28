#!/usr/bin/env node
// Put what was built into the pad: the engine, and bash and each program below
// (PACKAGES) as a package. Into pad/public/packages go
//
//   ajar-engine-<hash>.tgz     the pkg/ folder of @wasmer/sdk, which the
//                              pad's build unpacks and serves as its own
//   ajar-first-<hash>.tgz      what a first Run starts from (scripts/first/build.mjs):
//                              unpacked and served as the engine is
//   ajar-<name>-<hash>.webc    a package (with .zst and .gz)
//   own.json                   the registry's answers for them
//
// and into built.json which files those are: that is in git, and committing it
// is what moves the pad to them (built.mjs).
//
//   node pad/scripts/runtime/pack.mjs [engine|first|bash|<program>...]
//
// build.sh runs it after building. bash and procps are there from the start; the
// others are fetched when a line first names one (src/toolchains.ts). The
// registry has none that will do: its git is 85 MB, and the rest it lacks.
//
// Needs zstd and gzip, and Rust for webc-pack.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { add, mirrored } from "./built.mjs";

const run = promisify(execFile);

const ROOT = new URL("../../../", import.meta.url).pathname;
const WORK = `${process.env.RUNTIME_WORK ?? `${ROOT}target/runtime`}/`;
const SCRATCH = `${ROOT}target/programs/`;

// The commands are the names it is run by, and it goes by that name: `view` is
// vim reading, `more` is less, and `git-upload-pack` is how git asks another
// folder's repository for its commits. `mount` is where <name>/ goes. A package
// of several programs has `programs`: the file in <name>/, and its commands.
const PACKAGES = {
  // What the shell cannot do itself it runs from coreutils, the registry's,
  // whose version public/sw.js pins.
  bash: {
    commands: ["bash", "sh"],
    use: { "wasmer/coreutils": "wasmer/coreutils@^1.0.19" },
    license: "GPL-3.0-or-later",
    repository: "https://github.com/wasix-org/bash",
  },
  make: { commands: ["make", "gmake"], license: "GPL-3.0-or-later", repository: "https://git.savannah.gnu.org/cgit/make.git" },
  git: {
    commands: ["git", "git-upload-pack", "git-receive-pack", "git-upload-archive"],
    mount: "/usr/share/git-core",
    license: "GPL-2.0-only AND Zlib",
    repository: "https://git.kernel.org/pub/scm/git/git.git",
  },
  vim: { commands: ["vim", "vi", "view", "ex", "vimdiff"], mount: "/usr/share/vim/vim91", license: "Vim AND MIT", repository: "https://github.com/vim/vim" },
  less: { commands: ["less", "more"], license: "GPL-3.0-or-later AND MIT", repository: "https://github.com/gwsw/less" },
  perl: {
    commands: ["perl"],
    mount: "/usr/lib/perl5/5.42.0",
    license: "Artistic-1.0-Perl OR GPL-1.0-or-later",
    repository: "https://github.com/Perl/perl5",
  },
  procps: {
    programs: { pscommand: ["ps"], top: ["top"], free: ["free"], uptime: ["uptime"], pgrep: ["pgrep", "pkill"], pidof: ["pidof"], vmstat: ["vmstat"] },
    license: "GPL-2.0-or-later AND LGPL-2.1-or-later AND MIT",
    repository: "https://gitlab.com/procps-ng/procps",
  },
  // The pages are each their own project's, under its licence.
  man: { commands: ["man", "mandoc", "apropos", "whatis"], mount: "/usr/share/man", license: "ISC AND GPL-2.0-or-later AND GFDL-1.3-or-later", repository: "https://mandoc.bsd.lv/" },
  lua: { programs: { lua: ["lua"], luac: ["luac"] }, license: "MIT", repository: "https://www.lua.org/ftp/" },
  zsh: { commands: ["zsh"], mount: "/usr/share/zsh/5.9", license: "MIT-Modern-Variant AND MIT", repository: "https://github.com/zsh-users/zsh" },
};

async function sh(cmd, args) {
  try {
    return (await run(cmd, args, { maxBuffer: 64 << 20 })).stdout.trim();
  } catch (e) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${e.stderr || e.message}`);
  }
}

// A package's version has three parts, and less's one: 668 is 668.0.0.
const sources = await readFile(new URL("./programs.env", import.meta.url), "utf8");
const pins = await readFile(new URL("./pins.env", import.meta.url), "utf8");
const versionOf = (name) => {
  const parts = (name === "bash" ? /^BASH_RELEASE=(\S+)/m.exec(pins) : new RegExp(`^${name} (\\S+) `, "m").exec(sources))[1].split(".");
  while (parts.length < 3) parts.push("0");
  return parts.join(".");
};
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

/** The engine's folder as an archive that is the same for the same files. */
const ARCHIVE = `
import gzip, os, sys, tarfile
root, out, name = sys.argv[1:]
def plain(info):
    info.uid = info.gid = info.mtime = 0
    info.uname = info.gname = ""
    info.mode = 0o755 if info.isdir() else 0o644
    return info
with open(out, "wb") as raw, gzip.GzipFile("", "wb", 9, raw, 0) as packed, tarfile.open(fileobj=packed, mode="w") as tar:
    tar.add(root, name, filter=plain)
`;
async function engine() {
  if (!existsSync(`${WORK}engine/wasmer_sdk_js_bg.wasm`)) throw new Error(`no ${WORK}engine: run pad/scripts/runtime/engine.sh first`);
  await mkdir(SCRATCH, { recursive: true });
  await sh("python3", ["-I", "-c", ARCHIVE, `${WORK}engine`, `${SCRATCH}engine.tgz`, "pkg"]);
  const bytes = await readFile(`${SCRATCH}engine.tgz`);
  await add("engine", "tgz", bytes);
  console.log(`  the engine: ${mb(bytes.length)}`);
}

let packer;
/** webc-pack, built when first wanted. */
const tools = () => (packer ??= (async () => {
  const dir = `${ROOT}target/webc-trim/`;
  await sh("cargo", ["build", "--release", "--locked", "-q", "--manifest-path", new URL("../webc-trim/Cargo.toml", import.meta.url).pathname, "--target-dir", dir]);
  await mkdir(`${SCRATCH}metadata`, { recursive: true });
  return `${dir}release/webc-pack`;
})());

/**
 * A started Python, for a first Run to begin from (docs/dev/first-result.md): made from
 * the mirror's own python, so after `fetch-packages.mjs` has brought another it is made
 * again. The build runs its programs on the pieces and on the whole, and stops where
 * they differ.
 */
async function first() {
  const { packages, python } = await mirrored();
  const from = `${WORK}first/python`, to = `${WORK}first/pieces`;
  await rm(`${WORK}first`, { recursive: true, force: true });
  await mkdir(to, { recursive: true });
  await sh(await tools(), ["--extract", `${packages}${python}`, from]);
  // Its sizes are only said: at a quicker setting.
  await sh("env", ["FAST=1", "node", new URL("../first/build.mjs", import.meta.url).pathname, from, to]);
  await sh("python3", ["-I", "-c", ARCHIVE, to, `${SCRATCH}first.tgz`, "first"]);
  const bytes = await readFile(`${SCRATCH}first.tgz`);
  await add("first", "tgz", bytes, { python });
  console.log(`  a first Run's Python, from ${python}: ${mb(bytes.length)}`);
}

async function packed(name) {
  if (name === "engine") return engine();
  if (name === "first") return first();
  if (!PACKAGES[name]) throw new Error(`no ${name} here: engine, first, ${Object.keys(PACKAGES).join(", ")}`);
  const pack = await tools();
  const { commands, programs, mount, use, license, repository } = PACKAGES[name];
  const version = versionOf(name);
  // The atoms, by name: the file, and the commands that run it.
  const atoms = programs
    ? Object.entries(programs).map(([atom, runBy]) => ({ atom, runBy, wasm: `${WORK}programs/${name}/${atom}.wasm` }))
    : [{ atom: name, runBy: commands, wasm: name === "bash" ? `${WORK}bash.wasm` : `${WORK}programs/${name}.wasm` }];
  const kinds = {};
  for (const { atom, wasm } of atoms) {
    if (!existsSync(wasm)) throw new Error(`no ${wasm}: run pad/scripts/runtime/build.sh ${name} first`);
    const signature = `sha256:${createHash("sha256").update(await readFile(wasm)).digest("base64")}`;
    kinds[atom] = { kind: "https://webc.org/kind/wasm", signature };
  }
  const manifest = {
    package: {
      wapm: { name: `ajar/${name}`, version, description: `${name} ${version}, for the pad's own runtime`, license, repository },
      ...(mount && { fs: [{ from: null, volume_name: `/${name}`, mount_path: mount }] }),
    },
    atoms: kinds,
    commands: Object.fromEntries(
      atoms.flatMap(({ atom, runBy }) =>
        runBy.map((c) => [c, { runner: "https://webc.org/runner/wasi", annotations: { atom: { name: atom }, wasi: { atom } } }]),
      ),
    ),
    entrypoint: atoms[0].runBy[0],
    ...(use && { use }),
  };
  await writeFile(`${SCRATCH}${name}.json`, JSON.stringify(manifest, null, 2));
  const webc = `${SCRATCH}${name}.webc`;
  await sh(pack, [
    `${SCRATCH}${name}.json`, webc, ...atoms.flatMap(({ atom, wasm }) => ["--atom", `${atom}=${wasm}`]),
    ...(mount ? ["--volume", `/${name}=${WORK}programs/${name}`] : []), "--volume", `metadata=${SCRATCH}metadata`,
  ]);

  const bytes = await readFile(webc);
  await add(name, "webc", bytes, { version, manifest });
  console.log(`  ajar/${name}@=${version}: ${mb(bytes.length)}`);
}

// Four at once: most of the time goes on compressing, a processor to each.
const names = process.argv.length > 2 ? process.argv.slice(2) : ["engine", "first", ...Object.keys(PACKAGES)];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let name; (name = names.shift()); ) await packed(name);
}));
