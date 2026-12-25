#!/usr/bin/env node
// Pack the pad's own make, git, vim, less and perl, a package each, fetched
// when a line first names one (src/toolchains.ts).
//
// The registry has none of them that will do: its git is 85 MB, and there is
// no make, vim, less or perl. runtime/programs.sh builds them from source; run
// it first. They need the pad's own runtime (runtime/README.md).
//
// What comes out, in pad/public/packages beside the mirror, for each:
//
//   ajar-<name>-<hash>.webc  the package (with .zst and .gz)
//   own.json                 the registry's answer for ajar/<name>, added to
//                            the others'
//
//   node pad/scripts/build-programs.mjs [name...]
//
// Needs zstd and gzip, and Rust for webc-pack.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const run = promisify(execFile);

const ROOT = new URL("../../", import.meta.url).pathname;
const BUILT = `${process.env.RUNTIME_WORK ?? `${ROOT}target/runtime`}/programs/`;
const SCRATCH = `${ROOT}target/programs/`;
const OUT = process.env.PACKAGES_DIR ?? `${ROOT}pad/public/packages/`;
// Not a host anyone can reach: only the service worker answers for it.
const HOST = "https://packages.ajar.invalid/";

// The commands are the names it is run by, and it goes by that name: `view` is
// vim reading, `more` is less, and `git-upload-pack` is how git asks another
// folder's repository for its commits. `mount` is where <name>/ goes.
const PROGRAMS = {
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
};

async function sh(cmd, args) {
  try {
    return (await run(cmd, args, { maxBuffer: 64 << 20 })).stdout.trim();
  } catch (e) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${e.stderr || e.message}`);
  }
}

const sources = await readFile(new URL("./runtime/programs.env", import.meta.url), "utf8");
// A package's version has three parts, and less's one: 668 is 668.0.0.
const versionOf = (name) => {
  const parts = new RegExp(`^${name} (\\S+) `, "m").exec(sources)[1].split(".");
  while (parts.length < 3) parts.push("0");
  return parts.join(".");
};

const TOOLS = `${ROOT}target/webc-trim/`;
await sh("cargo", ["build", "--release", "--locked", "-q", "--manifest-path", new URL("./webc-trim/Cargo.toml", import.meta.url).pathname, "--target-dir", TOOLS]);
await mkdir(`${SCRATCH}metadata`, { recursive: true });

for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(PROGRAMS)) {
  const { commands, mount, license, repository } = PROGRAMS[name];
  const version = versionOf(name);
  const wasm = `${BUILT}${name}.wasm`;
  if (!existsSync(wasm)) throw new Error(`no ${wasm}: run pad/scripts/runtime/programs.sh first`);
  const signature = `sha256:${createHash("sha256").update(await readFile(wasm)).digest("base64")}`;
  const manifest = {
    package: {
      wapm: { name: `ajar/${name}`, version, description: `${name} ${version}, for the pad's own runtime`, license, repository },
      ...(mount && { fs: [{ from: null, volume_name: `/${name}`, mount_path: mount }] }),
    },
    atoms: { [name]: { kind: "https://webc.org/kind/wasm", signature } },
    commands: Object.fromEntries(
      commands.map((c) => [c, { runner: "https://webc.org/runner/wasi", annotations: { atom: { name }, wasi: { atom: name } } }]),
    ),
    entrypoint: commands[0],
  };
  await writeFile(`${SCRATCH}${name}.json`, JSON.stringify(manifest, null, 2));
  const packed = `${SCRATCH}${name}.webc`;
  await sh(`${TOOLS}release/webc-pack`, [
    `${SCRATCH}${name}.json`, packed, "--atom", `${name}=${wasm}`,
    ...(mount ? ["--volume", `/${name}=${BUILT}${name}`] : []), "--volume", `metadata=${SCRATCH}metadata`,
  ]);

  // Into the mirror, named by content so the immutable cache header is safe.
  const bytes = await readFile(packed);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = `ajar-${name}-${sha256.slice(0, 16)}.webc`;
  for (const old of await readdir(OUT)) {
    if (old.startsWith(`ajar-${name}-`) && !old.startsWith(file)) await rm(`${OUT}${old}`);
  }
  await writeFile(`${OUT}${file}`, bytes);
  for (const [tool, args, ext] of [["zstd", ["-19", "-q", "-f", "--keep"], ".zst"], ["gzip", ["-9", "-f", "--keep"], ".gz"]]) {
    if (!existsSync(`${OUT}${file}${ext}`)) await sh(tool, [...args, `${OUT}${file}`]);
  }

  // The registry's answer; each package replaces only its own.
  const url = `${HOST}${sha256}.webc`;
  const pirita = { piritaDownloadUrl: url, piritaSha256Hash: sha256, webcManifest: JSON.stringify(manifest) };
  const own = existsSync(`${OUT}own.json`) ? JSON.parse(await readFile(`${OUT}own.json`, "utf8")) : {};
  own.answers = {
    ...own.answers,
    [`ajar/${name}`]: {
      data: {
        getPackage: { packageName: name, namespace: "ajar", versions: [{ version, isArchived: false, v2: pirita, v3: pirita }] },
        // The SDK refuses an answer without it.
        info: { defaultFrontend: "https://wasmer.io/" },
      },
    },
  };
  own.files = Object.fromEntries(Object.entries(own.files ?? {}).filter(([, to]) => !to.startsWith(`/packages/ajar-${name}-`)));
  own.files[url] = `/packages/${file}`;
  await writeFile(`${OUT}own.json`, JSON.stringify(own, null, 1));
  const mb = (n) => (n / 1048576).toFixed(1);
  console.log(`  ajar/${name}@=${version}: ${mb(bytes.length)} MB, ${mb((await stat(`${OUT}${file}.zst`)).size)} MB zstd`);
}
