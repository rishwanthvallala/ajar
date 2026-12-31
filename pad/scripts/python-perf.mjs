#!/usr/bin/env node
// How fast the pad's Python is against the one installed here: the benchmarks of
// pyperformance that need nothing else, the same files in both. A measurement,
// not a check; docs/dev/python-speed.md has the numbers it gave.
//
//   npx vite build && node scripts/python-perf.mjs                  # all of them, about 3 minutes
//   node scripts/python-perf.mjs richards deltablue pickle:unpickle # only these
//   PYTHON=/path/to/python3.13 PAD_BROWSER=firefox SECS=1 node scripts/python-perf.mjs
//
// Installed Python has to be 3.13, as the pad's is, or the versions are what is
// compared. pyperf, which the suite is written for, starts a process for every
// value; python-perf/pyperf.py stands in for it and stays in one, in both.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ROOT = join(REPO, "pad/dist/"), HERE = join(REPO, "pad/scripts/python-perf"), WORK = join(REPO, "target/python-perf");
const pw = createRequire(join(REPO, "web/package.json"))("playwright");
const PYTHON = process.env.PYTHON ?? "python3.13", WHICH = process.env.PAD_BROWSER ?? "chromium", SECS = process.env.SECS ?? "1";
const SUITE = {
  url: "https://files.pythonhosted.org/packages/39/fc/793a5bf51635d90151c7a4c5ca8aad3fb5eef910321f7bad307314c4a857/pyperformance-1.14.0-py3-none-any.whl",
  sha256: "94068ac2935b6952ccb5e8a302eb9cebc26e82454494bef6e53822738adf0049",
};
// A name, then what its pyproject.toml has as extra_opts. Left out: what wants a
// package from PyPI, starts programs, or listens on a socket.
const HALVES = [
  "argparse:many_optionals argparse:subparsers async_generators async_tree:none async_tree:io async_tree:memoization async_tree:cpu_io_mixed barnes_hut base64 bpe_tokeniser chaos comprehensions coroutines decimal_factorial decimal_pi deepcopy deltablue fannkuch float gc_collect gc_traversal generators go hexiom json_dumps json_loads",
  "logging mdp meteor_contest nbody nqueens pathlib pickle:pickle pickle:pickle_list pickle:pickle_dict pickle:unpickle pickle:unpickle_list pidigits pprint pyflate raytrace regex_compile regex_dna regex_effbot regex_v8 richards richards_super scimark spectral_norm sqlite_synth telco typing_runtime_protocols unpack_sequence xml_etree",
].map((s) => s.split(" "));
const asked = process.argv.slice(2);
const halves = asked.length ? [asked, []] : HALVES;

const run = promisify(execFile);
const big = { maxBuffer: 1 << 28 };
const version = (await run(PYTHON, ["-c", "import sys; print(sys.version.split()[0])"])).stdout.trim();
if (!version.startsWith("3.13.")) { console.error(`  ${PYTHON} is ${version}; the pad's is 3.13: PYTHON=/path/to/python3.13`); process.exit(2); }

await mkdir(WORK, { recursive: true });
const wheel = join(WORK, "suite.whl");
if (!existsSync(wheel)) await writeFile(wheel, Buffer.from(await (await fetch(SUITE.url)).arrayBuffer()));
if (createHash("sha256").update(await readFile(wheel)).digest("hex") !== SUITE.sha256) { console.error(`  ${wheel} is not the suite its hash names`); process.exit(1); }
// Into one zip with the two files here, for the pad; unpacked, for the other.
const names = [...new Set(halves.flat().map((i) => i.split(":")[0]))].join(",");
await run(PYTHON, ["-I", "-c", `
import sys, zipfile, os, shutil
wheel, here, out, names = sys.argv[1:]
shutil.rmtree(out + "/bench", ignore_errors=True)
src = zipfile.ZipFile(wheel); at = "pyperformance/data-files/benchmarks/"
with zipfile.ZipFile(out + "/bench.zip", "w", zipfile.ZIP_DEFLATED) as z:
    for n in src.namelist():
        if n.startswith(at) and n[len(at):].split("/")[0][3:] in names.split(","): z.writestr(n[len(at):], src.read(n))
    for f in ("pyperf.py", "drive.py"): z.write(here + "/" + f, "drv/" + f)
zipfile.ZipFile(out + "/bench.zip").extractall(out + "/bench")
`, wheel, HERE, WORK, names]);
const files = {
  "bench.b64": { content: (await readFile(join(WORK, "bench.zip"))).toString("base64"), encoding: "utf8", seq: 1 },
  "main.py": { content: "print(1)\n", encoding: "utf8", seq: 1 },
};

const lines = (text) => text.split("\n").filter((l) => l.startsWith("@{")).map((l) => JSON.parse(l.slice(1)));
const installed = async (items) => items.length ? lines((await run(PYTHON, [join(WORK, "bench/drv/drive.py"), join(WORK, "bench"), ...items], { ...big, env: { ...process.env, BENCH_SECS: SECS } })).stdout) : [];

const TYPES = { ".html": "text/html", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm", ".webc": "application/webc", ".js": "text/javascript", ".mjs": "text/javascript" };
const server = createServer(async (req, res) => {
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/^(\.\.[/\\])+/, "");
  if (path.startsWith("/api/pad/")) {
    res.setHeader("Content-Type", "application/json");
    return res.end(JSON.stringify(req.method === "PUT" ? { seq: 2 } : { exists: true, seq: 1, files }));
  }
  if (path === "/sw.js") res.setHeader("Service-Worker-Allowed", "/");
  try {
    const body = await readFile(join(ROOT, path));
    res.setHeader("Content-Type", TYPES[extname(path)] ?? "application/octet-stream");
    res.end(body);
  } catch {
    res.setHeader("Content-Type", "text/html");
    res.end(await readFile(join(ROOT, "index.html")));
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));

async function inThePad(items) {
  if (!items.length) return [];
  const browser = await pw[WHICH].launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/bench-pad-one`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__pad && window.monaco, null, { timeout: 60_000 });
    const type = async (command, ms) => {
      const before = await page.evaluate(() => window.__pad.ran());
      await page.click("#terminal");
      await page.evaluate((t) => {
        const data = new DataTransfer();
        data.setData("text/plain", t);
        document.querySelector("#terminal .xterm-helper-textarea").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      }, command);
      await page.keyboard.press("Enter");
      await page.waitForFunction((n) => window.__pad.ran() > n, before, { timeout: ms });
      await page.waitForTimeout(100);
      return (await page.evaluate(() => window.__pad.lastOutput() ?? "")).replace(/\r|\x1b(\[[?>\d;]*[A-Za-z]|[=>])/g, "");
    };
    await type(`python -c "import base64,io,zipfile;zipfile.ZipFile(io.BytesIO(base64.b64decode(open('bench.b64').read()))).extractall('/tmp/b')"`, 120_000);
    // To a file, and shown once it is over: a terminal being written to takes time of its own.
    const said = await type(`BENCH_SECS=${SECS} python /tmp/b/drv/drive.py /tmp/b ${items.join(" ")} > /tmp/o 2>/tmp/e; tail -3 /tmp/e; grep ^@ /tmp/o`, 900_000);
    const got = lines(said);
    if (got.length !== items.length) console.log(`  note: ${got.length} of ${items.length} answered in the pad: ${said.slice(-300)}`);
    return got;
  } finally { await browser.close(); }
}

// Half here while the other half is in the pad, and then changed over: twice as
// quick, and each has the same company.
const [[here1, pad2], [here2, pad1]] = [
  await Promise.all([installed(halves[0]), inThePad(halves[1])]),
  await Promise.all([installed(halves[1]), inThePad(halves[0])]),
];
server.close();
const all = (parts) => Object.assign({}, ...parts.flat().map((p) => { if (p.err) console.log(`  note: ${p.item}: ${p.err}`); return p.got; }));
const here = all([here1, here2]), pad = all([pad1, pad2]);
const rows = Object.keys(here).filter((k) => pad[k]).map((k) => [pad[k] / here[k], k]).sort((a, b) => a[0] - b[0]);
for (const [x, k] of rows) console.log(`  ${x.toFixed(2).padStart(6)}×  ${k.padEnd(28)} ${(here[k] * 1e3).toFixed(4).padStart(12)} ms ${(pad[k] * 1e3).toFixed(4).padStart(12)} ms`);
if (!rows.length) { console.log("  nothing was timed in both"); process.exit(1); }
console.log(`\n  the pad's Python in ${WHICH} takes ${Math.exp(rows.reduce((n, [x]) => n + Math.log(x), 0) / rows.length).toFixed(2)}× as long as ${version} here: the geometric mean of ${rows.length}\n`);
process.exit(0);
