#!/usr/bin/env node
// What the dependency files have to keep true, that nothing else here would
// notice: each of these has gone wrong, or could, with every page still
// working and every other check green.
//
//   node scripts/check-deps.mjs      # after `npm run build`
//
// Whether a version locked has a published advisory is another question, and
// one that needs the network: scripts/audit.mjs.
import { existsSync, readdirSync, readFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
let failed = false;
const say = (ok, what, why = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !why ? "" : ` — ${why}`}`);
  failed ||= !ok;
};

const lock = read("package-lock.json").packages;

// 1. Every platform's packages are in the lockfile. npm on one machine drops
// the others' (docs/dev/dependencies.md, "Changing what the lockfile holds"),
// and the `npm ci` that then fails is on somebody else's machine, or CI's:
// "Cannot find module '../lightningcss.linux-x64-gnu.node'".
const missing = [];
let platform = 0;
for (const [path, entry] of Object.entries(lock)) {
  for (const [name, wanted] of Object.entries(entry.optionalDependencies ?? {})) {
    if (!/^\d+\.\d+\.\d+/.test(wanted)) continue; // a range, not a platform's build of this very version
    platform++;
    const found = lock[`${path}/node_modules/${name}`] ?? lock[`node_modules/${name}`];
    if (found?.version !== wanted) missing.push(`${name}@${wanted}`);
  }
}
say(missing.length === 0, `the lockfile has every platform's package: ${platform} of them`, `without ${missing.join(", ")}; node scripts/relock.mjs puts them back`);

// 2. The egress server's own lockfile, which the box installs from
// (deploy/deploy.sh), names the versions this repository's does — so what
// pad/scripts/wisp-check.mjs runs deploy/wisp-server.mjs on here is what
// runs there.
const wisp = read("deploy/wisp/package-lock.json").packages;
const apart = Object.entries(wisp)
  .filter(([path, entry]) => path && lock[path]?.version !== entry.version)
  .map(([path, entry]) => `${path.replace("node_modules/", "")} ${entry.version} there, ${lock[path]?.version ?? "none"} here`);
say(apart.length === 0, `deploy/wisp installs what is tested here: ${Object.keys(wisp).length - 1} packages`, apart.join("; "));

// 3. Each built page carries one DOMPurify, the one packages/workspace-ui
// pins. Monaco ships a copy inside its own build that no update reaches; the
// builds point Monaco's import at ours (packages/workspace-ui/build/
// one-sanitizer.ts). Lose that — a Monaco that imports it by another path, a
// build config without the alias — and a page sanitizes with whatever its
// Monaco was cut with, and looks the same.
const pinned = read("packages/workspace-ui/package.json").dependencies.dompurify;
// How a build of DOMPurify says which it is: `DOMPurify.version = "3.4.18"`
// beside `DOMPurify.removed = []`, whatever a minifier has named it.
const says = /\.version\s*=\s*["'`](\d+\.\d+\.\d+)["'`]\s*[,;]\s*[\w$]+\.removed\s*=/g;
for (const dist of ["pad/dist", "web/dist"]) {
  if (!existsSync(`${dist}/assets`)) {
    say(false, `${dist} has one DOMPurify, ${pinned}`, "not built: npm run build");
    continue;
  }
  const found = [];
  for (const file of readdirSync(`${dist}/assets`).filter((f) => f.endsWith(".js"))) {
    for (const m of readFileSync(`${dist}/assets/${file}`, "utf8").matchAll(says)) found.push(`${m[1]} in ${file}`);
  }
  say(found.length === 1 && found[0].startsWith(`${pinned} `), `${dist} has one DOMPurify, ${pinned}`, `found ${found.length ? found.join(", ") : "none: has the way it names its version changed?"}`);
}

process.exit(failed ? 1 : 0);
