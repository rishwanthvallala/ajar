#!/usr/bin/env node
// An npm command that changes package-lock.json, run so that the lockfile
// still installs on every platform afterwards.
//
//   node scripts/relock.mjs update vite                       # any npm arguments
//   node scripts/relock.mjs update --before=2026-11-21 ws     # nothing published after that day
//   node scripts/relock.mjs install vite@8.3.8 -w ajar-web
//
// npm, asked to change the lockfile on one machine, leaves out of it the
// packages of some dependencies that are built for other machines: on a Mac,
// lightningcss's eleven become one, and the next `npm ci` on Linux installs a
// tree with no CSS minifier in it (docs/dev/dependencies.md, "Changing what
// the lockfile holds"). It does so even with `--package-lock-only`, and worse
// with a `node_modules` beside it. So the command runs in a copy that has the
// manifests and the lockfile and nothing else, and what it left out is put
// back: as it was, where the version asked for has not changed, and from the
// registry's own record of that version where it has.
//
// It changes package-lock.json and whatever package.json npm rewrote. `npm ci`
// afterwards, as ever; `node scripts/check-deps.mjs` says whether every
// platform is still there.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (!args.length) {
  console.error("usage: node scripts/relock.mjs <npm arguments>, as in: update --before=2026-11-21 vite");
  process.exit(2);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

// Every manifest npm reads: the root's and each workspace's.
const manifests = ["package.json"];
for (const pattern of read(join(root, "package.json")).workspaces ?? []) {
  const dirs = pattern.endsWith("/*")
    ? readdirSync(join(root, pattern.slice(0, -2)), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${pattern.slice(0, -2)}/${entry.name}`)
    : [pattern];
  for (const dir of dirs) if (existsSync(join(root, dir, "package.json"))) manifests.push(`${dir}/package.json`);
}

const work = mkdtempSync(join(tmpdir(), "ajar-relock-"));
try {
  for (const file of [...manifests, "package-lock.json"]) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    cpSync(join(root, file), join(work, file));
  }
  const npm = spawnSync("npm", [...args, "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: work,
    stdio: "inherit",
  });
  if (npm.status !== 0) {
    rmSync(work, { recursive: true, force: true }); // exit() does not come by the finally
    process.exit(npm.status ?? 1);
  }

  const before = read(join(root, "package-lock.json")).packages;
  const lock = read(join(work, "package-lock.json"));
  const after = lock.packages;

  // What npm left out: an optional dependency of a package still in the
  // lockfile, asked for at one exact version, with no entry of its own.
  const back = [];
  for (const [path, entry] of Object.entries(after)) {
    for (const [name, wanted] of Object.entries(entry.optionalDependencies ?? {})) {
      if (!/^\d+\.\d+\.\d+/.test(wanted)) continue; // a range: npm keeps those, or has its reasons
      const key = `node_modules/${name}`;
      if (after[key] || after[`${path}/${key}`]) continue;
      if (before[key]?.version === wanted) {
        after[key] = before[key];
      } else {
        const res = await fetch(`https://registry.npmjs.org/${name}/${wanted}`);
        if (!res.ok) throw new Error(`${name}@${wanted}: the registry answered ${res.status}`);
        const m = await res.json();
        after[key] = {
          version: m.version,
          resolved: m.dist.tarball,
          integrity: m.dist.integrity,
          ...(m.cpu ? { cpu: m.cpu } : {}),
          ...(entry.dev ? { dev: true } : {}),
          ...(m.libc ? { libc: m.libc } : {}),
          ...(m.license ? { license: m.license } : {}),
          optional: true,
          ...(m.os ? { os: m.os } : {}),
          ...(m.engines ? { engines: m.engines } : {}),
          ...(m.funding ? { funding: m.funding } : {}),
        };
      }
      back.push(`${name}@${wanted}`);
    }
  }
  // In npm's order, so the next change to the file is the size of the change.
  lock.packages = Object.fromEntries(Object.entries(after).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  writeFileSync(join(root, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  for (const file of manifests) {
    const now = readFileSync(join(work, file), "utf8");
    if (now !== readFileSync(join(root, file), "utf8")) {
      writeFileSync(join(root, file), now);
      console.log(`  ${file} rewritten by npm`);
    }
  }

  let changed = 0;
  for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const was = before[path]?.version;
    const is = after[path]?.version;
    if (was === is) continue;
    changed++;
    console.log(`  ${path.replace(/^.*node_modules\//, "")}  ${was ?? "—"} → ${is ?? "gone"}${path.includes("/node_modules/") && !path.startsWith("node_modules/") ? `  (${path.split("/node_modules/")[0]})` : ""}`);
  }
  console.log(`${changed} ${changed === 1 ? "version" : "versions"} changed${back.length ? `; ${back.length} put back that npm left out, for other platforms` : ""}`);
  console.log("now: npm ci && node scripts/check-deps.mjs");
} finally {
  rmSync(work, { recursive: true, force: true });
}
