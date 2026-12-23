#!/usr/bin/env node
// Every version this repository locks, asked of OSV.dev — where RustSec's,
// GitHub's and npm's advisories all are: which of them has one published
// against it.
//
//   node scripts/audit.mjs               # exits 1 on an advisory not listed under KNOWN below
//   node scripts/audit.mjs --fresh       # and what the lockfiles moved to, since HEAD, that was published under a week ago
//   node scripts/audit.mjs --fresh 14 --since v0.0.9
//
// Four lockfiles: Cargo.lock (the relay on the box, and the agent on a
// host's machine), package-lock.json (what is bundled into the two pages, and
// what builds them), deploy/wisp/package-lock.json (what the egress server
// runs on, on the box) and pad/scripts/webc-trim/Cargo.lock (what takes the
// packages apart as they are mirrored). What the box's own system holds — nginx, OpenSSL,
// Node, the kernel — is not here and cannot be: docs/dev/dependencies.md,
// "The box's own packages".
//
// Not part of the gate: it needs the network, and an advisory published
// tomorrow says nothing about the commit being checked today. It is run
// before and after an update, and whenever one is wondered about.
//
// `--fresh` is the other half of an update. A release a day old has been
// read by nobody, and a hijacked one is found and withdrawn within days: so
// an update takes the newest release that is a week old, unless a newer one
// is what closes an advisory.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Advisories that are known and stay, each with why. `path` is the entry in
 * the lockfile (npm) or `name` the crate; `id`, when given, the one advisory
 * meant — anything else against the same package still fails.
 */
const KNOWN = [
  {
    lock: "Cargo.lock",
    name: "smallstr",
    id: "RUSTSEC-2026-0215",
    why: "says it has no maintainer, not that it has a flaw; yrs, the agent's CRDT, depends on it up to 0.28.2, its newest",
  },
  {
    lock: "package-lock.json",
    path: "node_modules/monaco-editor/node_modules/dompurify",
    why: "what Monaco 0.55 names; no page is built with it — scripts/check-deps.mjs holds that each has ours alone",
  },
  {
    lock: "package-lock.json",
    path: "web/node_modules/dompurify",
    why: "the same, for Monaco 0.56",
  },
  {
    lock: "pad/scripts/webc-trim/Cargo.lock",
    name: "memmap2",
    id: "RUSTSEC-2026-0186",
    why: "webc names the 0.6 line; the calls it is about are never made, and the trimmer reads packages on the machine that mirrors them",
  },
];

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(name);
  if (at < 0) return null;
  const next = argv[at + 1];
  return next && !next.startsWith("--") ? next : "";
};
const FRESH = option("--fresh") === null ? null : Number(option("--fresh") || 7);
const SINCE = option("--since") || "HEAD";

/** [{ name, version, path }] of a Cargo.lock: what comes from the registry, not this workspace's own. */
function crates(text) {
  return text
    .split("[[package]]")
    .slice(1)
    .filter((block) => block.includes('source = "registry'))
    .map((block) => {
      const name = /^name = "(.+)"/m.exec(block)[1];
      return { name, version: /^version = "(.+)"/m.exec(block)[1], path: name };
    });
}

/** The same of a package-lock.json: every installed package, by where it is installed. */
function packages(text) {
  return Object.entries(JSON.parse(text).packages)
    .filter(([path, entry]) => path.includes("node_modules/") && entry.version && !entry.link)
    .map(([path, entry]) => ({ name: path.split("node_modules/").pop(), version: entry.version, path }));
}

const LOCKS = [
  { file: "Cargo.lock", ecosystem: "crates.io", read: crates },
  { file: "package-lock.json", ecosystem: "npm", read: packages },
  { file: "deploy/wisp/package-lock.json", ecosystem: "npm", read: packages },
  { file: "pad/scripts/webc-trim/Cargo.lock", ecosystem: "crates.io", read: crates },
];

async function json(url, init) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
      if (res.ok) return await res.json();
      if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(`${url}: ${res.status}`), { final: true });
      throw new Error(`${url}: ${res.status}`);
    } catch (err) {
      if (err.final || attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

const advisories = new Map();
const advisory = async (id) => {
  if (!advisories.has(id)) advisories.set(id, await json(`https://api.osv.dev/v1/vulns/${id}`));
  return advisories.get(id);
};

let failed = 0;
for (const { file, ecosystem, read } of LOCKS) {
  const locked = read(readFileSync(file, "utf8"));
  const versions = [...new Map(locked.map((p) => [`${p.name}@${p.version}`, p])).values()];
  const found = new Map(); // name@version → ids
  const asking = versions.map((p) => ({ key: `${p.name}@${p.version}`, query: { package: { name: p.name, ecosystem }, version: p.version } }));
  while (asking.length) {
    const chunk = asking.splice(0, 500);
    const { results } = await json("https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queries: chunk.map((c) => c.query) }),
    });
    chunk.forEach(({ key, query }, n) => {
      const { vulns = [], next_page_token: more } = results[n];
      if (vulns.length) found.set(key, [...(found.get(key) ?? []), ...vulns.map((v) => v.id)]);
      // A long answer comes in pages, the first of which looks like all of it.
      if (more) asking.push({ key, query: { ...query, page_token: more } });
    });
  }

  const lines = [];
  for (const p of locked) {
    const ids = found.get(`${p.name}@${p.version}`);
    if (!ids) continue;
    // One flaw is often there twice, as GitHub's and as RustSec's: once, under every name it has.
    const flaws = new Map();
    for (const id of ids) {
      const a = await advisory(id);
      if (a.withdrawn) continue;
      const names = [id, ...(a.aliases ?? [])];
      const same = [...flaws.values()].find((f) => f.names.some((n) => names.includes(n)));
      const fixed = (a.affected ?? [])
        .filter((x) => x.package?.name === p.name)
        .flatMap((x) => (x.ranges ?? []).flatMap((r) => r.events.map((e) => e.fixed).filter(Boolean)));
      if (same) {
        same.names = [...new Set([...same.names, ...names])];
        same.fixed = [...new Set([...same.fixed, ...fixed])];
        same.severity ||= a.database_specific?.severity;
      } else {
        flaws.set(id, { names, fixed: [...new Set(fixed)], severity: a.database_specific?.severity, summary: (a.summary ?? a.details ?? "").trim().split("\n")[0] });
      }
    }
    const where = `${p.name} ${p.version}${p.path !== p.name && p.path !== `node_modules/${p.name}` ? ` (${p.path})` : ""}`;
    const stays = new Map(); // why → how many
    for (const flaw of flaws.values()) {
      const known = KNOWN.find((k) => k.lock === file && (k.path ?? k.name) === p.path && (!k.id || flaw.names.includes(k.id)));
      if (known) {
        stays.set(known, (stays.get(known) ?? 0) + 1);
        continue;
      }
      failed++;
      lines.push(
        `  ADVISORY  ${where}: ${flaw.summary.slice(0, 110)}`,
        `            ${[...flaw.names.filter((n) => !n.startsWith("CVE-")), flaw.names.find((n) => n.startsWith("CVE-")), flaw.severity?.toLowerCase(), flaw.fixed.length ? `fixed in ${flaw.fixed.join(", ")}` : "no fixed version"].filter(Boolean).join(" · ")}`,
      );
    }
    // What is known is one line each: it has been read, and is here so that it is not forgotten.
    for (const [known, count] of stays) lines.push(`  known     ${where}: ${known.id ?? `${count} ${count === 1 ? "advisory" : "advisories"}`} — ${known.why}`);
  }
  console.log(`${file}: ${versions.length} versions locked${lines.length ? "" : ", none with an advisory"}`);
  for (const line of lines) console.log(line);

  if (FRESH !== null) {
    let before = [];
    try {
      before = read(execFileSync("git", ["show", `${SINCE}:${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 }));
    } catch {
      // Not in that commit: every version in it is new.
    }
    const had = new Set(before.map((p) => `${p.name}@${p.version}`));
    const moved = versions.filter((p) => !had.has(`${p.name}@${p.version}`));
    const young = [];
    for (const p of moved) {
      let at;
      if (ecosystem === "npm") {
        at = (await json(`https://registry.npmjs.org/${p.name.replace("/", "%2f")}`)).time?.[p.version];
      } else {
        // crates.io asks for a name to write to and no more than a request a second.
        at = (await json(`https://crates.io/api/v1/crates/${p.name}/${p.version}`, { headers: { "user-agent": "ajar scripts/audit.mjs (github.com/rishwanthvallala/ajar)" } })).version?.created_at;
        await new Promise((r) => setTimeout(r, 1050));
      }
      const days = (Date.now() - new Date(at).getTime()) / 86_400_000;
      if (!(days >= FRESH)) young.push(`${p.name} ${p.version} (${Number.isFinite(days) ? `${days.toFixed(1)} days` : "no date"})`);
    }
    console.log(`  ${moved.length} moved since ${SINCE}; published in the last ${FRESH} days: ${young.length ? young.join(", ") : "none"}`);
  }
}

console.log(failed ? `\n${failed} to see to` : "\nnothing new against what is locked");
process.exit(failed ? 1 : 0);
