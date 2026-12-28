/**
 * What has to be true for any of this to work, asserted in a real browser.
 *
 * Node cannot run these — the python package fails wasm validation there — so
 * this page is driven by `scripts/browser-check.mjs` under headless Chromium.
 */
import { parsePadLink } from "./access";
import { interpreterFor, mirrorPackages, Runtime, SPARE_MBPS, spareConnection } from "./runtime";
import { DelimitedState, tokenizeLine } from "@ajar/workspace-ui/delimited-tokens";
import { applied, carryOver, closest, merge, putBack } from "./carry";
import type * as Monaco from "monaco-editor";
import { asEditorHolds, cssString, DocSession, eolOf, onlyEol, participantId, replaceText, seedId, utf8Of } from "./editing";
import { LIB } from "./commands";
import { RuntimeNotices, Shell } from "./shell";
import { jsonBytes, mintName, type Pad, pick, pieces, plan, Store, StoreError, storedHash } from "./store";
import { DOC_AWARENESS, DOC_NONE, DOC_UPDATE, DOC_WANT, docPayload, MAX_DOC_MESSAGE, Peers, readDoc, streamFor } from "./peers";
import { commandsIn, interpretersIn, neededBy, runnerFor, scriptsIn, TOOLCHAINS, recipesIn } from "./toolchains";
import { JavacBridge } from "./javac/bridge";
import { decodeAnswer, decodeRequest, encodeAnswer, encodeRequest } from "./javac/protocol";
import { seedFiles } from "./seed";
import { Texts } from "./texts";
import { nameProblem, pathFor } from "./files";
import { formatterFor, formatText, problemOf, usesTabs } from "@ajar/workspace-ui/format";
import { starterFor } from "@ajar/workspace-ui/starters";
import { answer, decodeRequest as decodeFetch, encodeAnswer as encodeFetched, headersFor, isLocal, type LocalFetch, vet } from "./fetch-bridge";
import { diff, fromBase64, ignored, knownFrom, textOf, toBase64, unkept, unstorable } from "./sync";
import { crc32, leftOut, makeZip, prepareImport, readZip, ZipError } from "./zip";
import { bytesOfBase64, foldersOf, leftOutOf, sortUpload } from "./upload";
import { DEFAULT_LIMITS, limitsFrom, loadLimits, padLimits } from "./limits";
import { placesIn, problemsIn } from "@ajar/workspace-ui/problems";
import { pipInstalled, requirementLines, requirementName } from "./requirements";

const results: string[] = [];
const el = document.getElementById("log")!;
const report = (line: string) => {
  results.push(line);
  el.textContent = results.join("\n");
  (window as unknown as { __results: string[] }).__results = results;
};
const ok = (m: string) => report(`ok   ${m}`);
const fail = (m: string) => report(`FAIL ${m}`);
const is = (actual: unknown, expected: unknown, m: string) =>
  actual === expected ? ok(m) : fail(`${m} — got ${JSON.stringify(actual)}`);

async function main() {
  is(globalThis.crossOriginIsolated, true, "the document is cross-origin isolated");
  is(typeof SharedArrayBuffer !== "undefined", true, "SharedArrayBuffer is available");
  // The packages from this origin, the way a visitor gets them. Without the
  // worker every run fetched them from Wasmer's CDN instead — python is 62 MB
  // there, uncompressed — and on 2 October that download stalled for minutes
  // at a time from one network, so three runs in a row ran out of time at the
  // runtime's start and never reached anything after it. A package the mirror
  // lacks still comes from the CDN, as it would for a visitor.
  is(await mirrorPackages(), true, "the package mirror's worker controls the page");

  // What the sandbox is seeded with. These run before the runtime because a
  // wrong answer here is invisible afterwards: the sandbox comes up with every
  // filename present and the wrong contents inside, which reads as a working
  // pad that quietly does nothing.
  //
  // Three attempts to catch this through the browser all passed against the
  // broken code — the snapshot is taken during the editor binding, and the race
  // did not land the same way under a driver. See docs/dev/testing.md.
  {
    const model = (text: string) => ({ getValue: () => text });
    const doc = (text: string) => ({ contents: () => text });

    // The bug. The store has the file, the model has not been filled yet.
    is(
      seedFiles(new Map([["a.py", "print(1)\n"]]), new Map([["a.py", model("")]]), new Map())["a.py"],
      "print(1)\n",
      "a file whose model has not loaded yet is seeded from the store",
    );
    // And the reason the store cannot simply win outright.
    is(
      seedFiles(new Map([["a.py", "old\n"]]), new Map([["a.py", model("edited\n")]]), new Map())["a.py"],
      "edited\n",
      "an unsaved edit beats the stored copy",
    );
    // A document, once there is one, is ahead of the model it fills.
    is(
      seedFiles(
        new Map([["a.py", "old\n"]]),
        new Map([["a.py", model("")]]),
        new Map([["a.py", doc("from the room\n")]]),
      )["a.py"],
      "from the room\n",
      "a document beats both the model and the store",
    );
    // Nobody has answered for it, and it is not stored: Run ran an empty program.
    is(
      seedFiles(new Map(), new Map([["a.py", model("print(1)\n")]]), new Map([["a.py", doc("")]]))["a.py"],
      "print(1)\n",
      "a document that is not there yet does not empty its file",
    );
    // Empty is the truth only for a file the store has never heard of.
    is(
      seedFiles(new Map(), new Map([["new.txt", model("")]]), new Map())["new.txt"],
      "",
      "a brand new empty file is still created in the sandbox",
    );
    is(
      Object.keys(seedFiles(new Map([["only-stored.txt", "x\n"]]), new Map(), new Map())).join(),
      "only-stored.txt",
      "a stored file nobody has opened is seeded too",
    );
  }

  // The pad's files as text until the editor needs a model (texts.ts): every
  // file had one from the start until 18 October, 500 for a full pad.
  {
    let made = 0;
    let disposed = 0;
    const texts = new Texts((_path, text: string) => {
      made++;
      // A stand-in that converts line endings, as a Monaco model does.
      const value = text.replace(/\r\n/g, "\n");
      return { getValue: () => value, getValueLength: () => value.length, dispose: () => void disposed++ };
    });
    texts.put("b.csv", "\ufeffa,b\r\nc,d\n");
    texts.put("a.py", "print(1)\n");
    is(made, 0, "a file put in is text, with no model made for it");
    is(seedFiles(new Map(), texts, new Map())["b.csv"], "\ufeffa,b\r\nc,d\n", "and it is seeded byte for byte, mark and line endings and all");
    is(texts.put("a.py", "print(1)\n"), false, "the same text again is no change");
    const model = texts.model("a.py");
    is(made === 1 && texts.model("a.py") === model && texts.existing("b.csv") === undefined, true, "a model is made once, for the file asked for");
    is([...texts.keys()].join(), "b.csv,a.py", "and the files keep the order they came in");
    let refused = false;
    try {
      texts.put("a.py", "print(2)\n");
    } catch {
      refused = true;
    }
    is(refused, true, "a file with a model is not changed behind it");
    texts.delete("a.py");
    texts.delete("b.csv");
    is(disposed === 1 && texts.size === 0 && texts.model("a.py") === undefined, true, "deleting disposes the model it had, and makes none for a file gone");
  }

  // Whether the WISP transport can be loaded and used at all. It has been
  // recorded as the one thing between this sandbox and outbound TCP:
  // `wisp-network.js` imports its client by bare specifier, and until the
  // import map in index.html there was nothing to resolve it — the runtime
  // failed before a sandbox existed.
  //
  // Asserted by starting a sandbox rather than by importing the module here.
  // An `import()` written in this file is resolved by vite at build time, so it
  // passes with the import map deleted and proves nothing about the page; the
  // SDK's own dynamic import is the one that has to work. Removing either the
  // map or the compat substitution fails the check below, each with its own
  // unresolved specifier.
  //
  // It asserts the transport loads, not that traffic flows. Egress also needs a
  // WISP server to point at, which is a decision about whose machine carries
  // somebody's traffic, not a missing import. See docs/dev/networking.md.
  // And whether a sandbox will start with that transport actually selected.
  // This is the measurement the networking doc was missing: before the import
  // map it failed before a sandbox existed, so nothing behind it had ever been
  // tried. Started with the shell and nothing else — the subject is the
  // transport, not the tools — and with no server to point at, because the WISP
  // connection is opened lazily on first egress rather than at startup.
  try {
    const wispStarted = performance.now();
    await Runtime.start({}, { packages: [], network: { mode: "wisp" } });
    ok(`a sandbox starts with the WISP transport selected (${Math.round(performance.now() - wispStarted)}ms)`);
  } catch (e) {
    fail(`a sandbox would not start in wisp mode — ${(e as Error).message}`);
  }

  const started = performance.now();
  const rt = await Runtime.start({
    "transform.py": "print(open('data.txt').read().strip().upper())\n",
    "data.txt": "hello\n",
  });
  ok(`runtime started (${Math.round(performance.now() - started)}ms cold)`);

  // The convention this whole application rests on: the JS filesystem root is
  // the process's working directory, so a bare filename means the same file on
  // both sides.
  const cwd = await rt.run("python", ["-c", "import os;print(os.getcwd())"]);
  is(cwd.stdout.trim(), "/workspace", "the process works in /workspace");

  const ran = await rt.run("python", ["transform.py"]);
  is(ran.exitCode, 0, "a script runs by its bare relative path");
  is(ran.stdout.trim(), "HELLO", "the script read a file the page wrote");

  await rt.run("python", ["-c", "open('out.csv','w').write('n,sq\\n2,4\\n')"]);
  is((await rt.read("out.csv")).trim(), "n,sq\n2,4", "the page reads a file the script wrote");

  await rt.write("nested/deep.txt", "made by the page");
  const nested = await rt.run("python", ["-c", "print(open('nested/deep.txt').read())"]);
  is(nested.stdout.trim(), "made by the page", "nested directories are created on write");

  const listing = await rt.list();
  const paths = listing.map((e) => e.path).sort().join(" ");
  is(paths, "data.txt nested/deep.txt out.csv transform.py", "list() walks the tree recursively");

  // A failing script is the normal case, not an exception.
  const boom = await rt.run("python", ["-c", "raise SystemExit(3)"]);
  is(boom.exitCode, 3, "a non-zero exit is returned rather than thrown");

  is(interpreterFor("a.py"), "python", "a .py file knows its interpreter");
  is(interpreterFor("a.rs"), null, "an unrunnable extension says so");

  const warm = performance.now();
  await rt.run("python", ["-c", "pass"]);
  ok(`a warm run costs ${Math.round(performance.now() - warm)}ms`);

  // ---- what a pad keeps, and what pip install leaves for the next visitor ----
  {
    const said = (line: string) => JSON.stringify(pipInstalled(line));
    is(said("pip install numpy pandas"), '["numpy","pandas"]', "a typed pip install names what goes into requirements.txt");
    is(said("python -m pip install -q --no-cache-dir 'flask>=3' requests==2.32.3"), '["flask>=3","requests==2.32.3"]', "with python -m, options skipped and versions kept");
    is(said("pip3 install -i https://example.com/simple six"), '["six"]', "an option's value is not a package");
    is([said("pip install -r requirements.txt"), said("pip install -e ."), said("pip install ./dist/x.whl"), said("pip install git+https://x/y.git"), said("pip install numpy | tail -2"), said("pip list"), said("pip install")].join(" "), "null null null null null null null", "but a file, a path, an address, a pipeline or no package names nothing");
    is(
      [said("pip install tomli > /tmp/t.log 2>&1"), said("pip install numpy >> log.txt"), said("pip install six &> log"), said("pip install 'flask>=3' 2>/dev/null && tail -2 log")].join(" "),
      '["tomli"] ["numpy"] ["six"] ["flask>=3"]',
      "its output sent to a file, as the guide says to keep clear of a hanging pipe, or something after && — still recorded (review N2)",
    );
    is([said("pip install numpy > log; tail log"), said("pip install numpy || true"), said("pip install $(cat x)"), said("pip install numpy < in")].join(" "), "null null null null", "but not where the line's status is not pip's, nor a substitution or input");
    is(JSON.stringify(requirementLines("# deps\nnumpy>=2  # fast\n\n-i https://x\nPandas\n")), '["numpy>=2","Pandas"]', "requirements.txt read as its requirements, without comments or options");
    is([requirementName("Pandas>=2"), requirementName("scikit_learn[all]"), requirementName("Flask")].join(" "), "pandas scikit-learn flask", "and a package named as pip compares names");
    is(
      [unstorable("ok/file.txt"), unstorable("out\\file.txt"), unstorable("a\tb.txt"), unstorable("line\nbreak"), unstorable("a//b"), unstorable("../x"), unstorable("x".repeat(513))].map((w) => (w === null ? "ok" : "no")).join(" "),
      "ok no no no no no no",
      "a file the store will not keep is known before it is sent: a backslash, a control character, an empty or relative part, a path too long",
    );
    is(
      [unstorable("a\u009bb.txt"), unstorable("invoice\u202efdp.py"), unstorable("a\u2066b"), unstorable(".ajar"), unstorable(".deps"), unstorable("sub/.deps"), unstorable("vendor/.git"), unstorable("naïve ☕ 日本.txt")].map((w) => (w === null ? "ok" : "no")).join(" "),
      "no no no no no ok ok ok",
      "nor a control character past the first 32, one that turns a name around, or a file in the place of the page's own folders; other scripts and signs are kept",
    );
    is(ignored(".deps/numpy/__init__.py") && ignored(".ajar/fetch/x") && ignored("copy/.ajar/home/.aws/credentials") && !ignored("requirements.txt") && !ignored("deps/x.py"), true, "installed packages and the pad's own shims are not the pad's files");
    const seeded = seedFiles(new Map([[".deps/sitecustomize.py", "import os"], ["main.py", "print(1)"]]), new Map(), new Map());
    is(Object.keys(seeded).join(), "main.py", "and never reach the sandbox, even where an old pad stored them");
  }

  // ---- a file that cannot be read is not a file gone (audit R8) ----
  {
    const unreadable = { list: async () => [{ path: "data.txt" }], readBytes: async () => { throw new Error("EIO"); } } as unknown as Runtime;
    const found = await diff(unreadable, new Map([["data.txt", "kept"]]), new Map());
    is(found.changes.length === 0 && found.next.get("data.txt") === "kept", true, "a listed file that cannot be read just now is kept as stored, not published as deleted");
  }

  // ---- where output points into the pad (problems.ts) ----
  // Real output of each, as it prints it here. Links come from `placesIn`,
  // squiggles from `problemsIn`; a frame outside the pad is neither.
  {
    const ours = (p: string) => {
      const q = p.replace(/^\/workspace\//, "").replace(/^\.\//, "");
      return q.startsWith("/") ? null : q;
    };
    const said = (out: string) => problemsIn(out, ours).map((p) => `${p.path}:${p.line}${p.column ? `:${p.column}` : ""} ${p.severity} ${p.message}`).join(" | ");
    is(
      said(['Traceback (most recent call last):', '  File "/workspace/main.py", line 5, in <module>', "    f()", '  File "/workspace/main.py", line 2, in f', "    return json.loads(x)", '  File "/usr/lib/python3.12/json/__init__.py", line 346, in loads', "    return _default_decoder.decode(s)", "json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)"].join("\n")),
      "main.py:2 error json.decoder.JSONDecodeError: Expecting value: line 1 column 1 (char 0)",
      "a Python traceback is placed at the pad's innermost frame, not the library's",
    );
    is(said(['  File "/workspace/main.py", line 2', "    def f(in):", "          ^^", "SyntaxError: invalid syntax"].join("\n")), "main.py:2 error SyntaxError: invalid syntax", "and a SyntaxError, which has no Traceback line");
    is(
      said(["Traceback (most recent call last):", '  File \x1b[35m"/workspace/errs/boom.py"\x1b[0m, line \x1b[35m4\x1b[0m, in \x1b[35mf\x1b[0m', "    return \x1b[1;31mundefined_name\x1b[0m", "\x1b[1;35mNameError\x1b[0m: \x1b[35mname 'undefined_name' is not defined\x1b[0m"].join("\r\n")),
      "errs/boom.py:4 error NameError: name 'undefined_name' is not defined",
      "and one in Python 3.13's colours, which put escapes inside the frame",
    );
    is(said(['Traceback (most recent call last):', '  File "/workspace/app/run.py", line 9, in <module>', "    raise Boom('bad')", "Boom: bad"].join("\n")), "app/run.py:9 error Boom: bad", "and an exception of the program's own, whatever it is called");
    is(said(['Traceback (most recent call last):', '  File "/workspace/main.py", line 3, in <module>', "    while True: pass", "KeyboardInterrupt"].join("\n")), "", "but not Ctrl-C, which is not a fault in the code");
    is(
      said(["main.c:2:1: warning: return type of 'main' is not 'int' [-Wmain-return-type]", "main.c:4:5: error: use of undeclared identifier 'x'", "main.c:1:1: note: previous definition is here", "1 warning and 1 error generated."].join("\n")),
      "main.c:2:1 warning return type of 'main' is not 'int' [-Wmain-return-type] | main.c:4:5 error use of undeclared identifier 'x'",
      "clang's errors and warnings, not its notes",
    );
    is(said("./main.go:5:2: undefined: x"), "main.go:5:2 error undefined: x", "go build's");
    is(said(["panic: runtime error: index out of range [3] with length 1", "", "goroutine 1 [running]:", "main.main()", "\t/workspace/main.go:7 +0x1d", "exit status 2"].join("\n")), "main.go:7 error panic: runtime error: index out of range [3] with length 1", "a Go panic, at its first frame in the pad");
    is(said("Main.java:3: error: ';' expected"), "Main.java:3 error ';' expected", "javac's");
    is(said(['Exception in thread "main" java.lang.RuntimeException: boom', "\tat Main.main(Main.java:5)"].join("\n")), "Main.java:5 error java.lang.RuntimeException: boom", "a Java exception, at its frame");
    is(said(["/workspace/app.js:3", "console.log(x)", "            ^", "", "ReferenceError: x is not defined", "    at Object.<anonymous> (/workspace/app.js:3:13)"].join("\n")), "app.js:3 error ReferenceError: x is not defined", "a Node error, at the line it names first");
    is(said(["/workspace/app.js:1", 'throw new Error("boom")', "", "Error: boom"].join("\n")), "app.js:1 error Error: boom", "even one called just Error");
    is(said("PHP Parse error:  syntax error, unexpected end of file in /workspace/index.php on line 3"), "index.php:3 error syntax error, unexpected end of file", "PHP's");
    {
      // The runtime's Node evaluates the program, so its frames say `<anonymous>`
      // — the line the program's own — and only the command says which file.
      const out = ["ReferenceError: foo is not defined", "    at Object.eval (<anonymous>:5:1)"].join("\n");
      const marked = (ran: string | null) => problemsIn(out, ours, ran).map((p) => `${p.path}:${p.line}:${p.column} ${p.message}`).join(" | ");
      is(marked("app.js"), "app.js:5:1 ReferenceError: foo is not defined", "a Node error in the program it ran, at its line, in the file the command ran");
      is(marked(null), "", "and nothing where no command says which file that is");
    }
    const links = (line: string) => placesIn(line).map((f) => `${f.path}:${f.line}${f.column ? `:${f.column}` : ""}@${f.start}-${f.end}`).join(" ");
    is(links('  File "/workspace/main.py", line 2, in f'), "/workspace/main.py:2@2-35", "a link over a Python frame");
    is(links("    at Object.<anonymous> (/workspace/app.js:3:13)"), "/workspace/app.js:3:13@27-49", "and a stack frame's place, inside its brackets");
    is(links("main.c:4:5: error: x and util/b.c:9"), "main.c:4:5@0-10 util/b.c:9@25-35", "and every place in a line");
    is(links(" * Running on http://127.0.0.1:5000 (Press CTRL+C to quit)"), "", "but not an address, which is not a file");
  }

  // ---- the shell, which the Run design depends on ----
  let printed = "";
  const sh = await Shell.open(rt, { columns: 80, rows: 24 }, (t) => {
    printed += t;
  });

  // What it is on, for browser-check.mjs to name when the page never finishes.
  const run = sh.run.bind(sh);
  sh.run = (command, ...rest) => {
    (window as unknown as { __running: unknown }).__running = { command, since: Date.now() };
    return run(command, ...rest);
  };

  // Recorded rather than asserted: whether bash sees a tty decides whether a
  // prompt or an echo can ever be relied on, and the answer here is no.
  const tty = await sh.run("test -t 0 && echo TTY || echo NOTTY");
  report(`note: stdin is a ${printed.includes("TTY") && !printed.includes("NOTTY") ? "tty" : "pipe"} to bash`);
  is(tty.exitCode, 0, "a command reports its exit status back");

  printed = "";
  const ran2 = await sh.run("python -c 'print(21*2)'");
  is(printed.includes("42"), true, "python runs inside the session shell");
  is(ran2.exitCode, 0, "a successful command reports 0");
  is(printed.includes("\u0001"), false, "the sentinel never reaches the terminal");

  const bad = await sh.run("python -c 'raise SystemExit(7)'");
  is(bad.exitCode, 7, "a failing command reports its real status");

  printed = "";
  await sh.run("python -c \"open('from-shell.txt','w').write('via bash')\"");
  try {
    is(await rt.read("from-shell.txt"), "via bash", "the page sees what the shell wrote");
  } catch (e) {
    fail(`the page could not read what the shell wrote: ${(e as Error).message}`);
  }

  // Sequential commands keep their own output and their own status.
  printed = "";
  await sh.run("echo first");
  const second = await sh.run("echo second");
  is(printed.includes("first") && printed.includes("second"), true, "commands run in sequence");
  is(second.exitCode, 0, "and each reports separately");
  is(sh.busy, false, "the shell reports itself idle once a command has finished");

  // Nothing typed can hide the end of a command. The sentinel rides on the
  // command's own line, so a `#` used to comment it out and an unclosed quote
  // or `if` left bash waiting for the rest — the terminal hung until ctrl-c.
  // Raced against a timeout, so a hang fails here instead of stalling the check.
  const settles = (cmd: string) =>
    Promise.race([sh.run(cmd), new Promise<null>((r) => setTimeout(() => r(null), 10_000))]);
  let wedged = false;
  for (const [cmd, what] of [
    ["# only a comment", "a line that is only a comment"],
    ["echo kept # and a comment", "a command with a trailing comment"],
    ['echo "unclosed', "an unclosed quote"],
    ["if true; then", "an unfinished if"],
  ] as const) {
    printed = "";
    const r = await settles(cmd);
    is(r !== null, true, `${what} still finishes`);
    if (r === null) {
      wedged = true;
      break;
    }
    if (cmd.startsWith("echo kept")) is(printed.includes("kept"), true, "the command before a comment runs");
    if (cmd.startsWith('echo "')) is(r.exitCode !== 0, true, "a syntax error reports failure");
  }
  if (!wedged) {
    // Wrapped in `eval`, so the wrapping has to be invisible: quotes arrive as
    // typed, and `cd` still moves this shell rather than a subshell.
    printed = "";
    await sh.run(`echo 'single' "double" it\\'s`);
    is(printed.trim(), "single double it's", "quotes reach bash as they were typed");
    printed = "";
    await sh.run("mkdir -p .ajar && cd .ajar");
    await sh.run("pwd");
    is(printed.trim().endsWith("/.ajar"), true, "cd moves the shell itself");
    await sh.run("cd ..");
  }

  // ---- a name cannot escape the stylesheet it is written into ----
  //
  // Cursor labels put a participant's chosen name inside a CSS string, and in
  // ajar that name is whatever somebody typed on joining. Stripping double
  // quotes — what this used to do — stops a name breaking *out* of the string,
  // and does nothing about a trailing backslash, which escapes the closing
  // quote so the string runs on and eats whatever rule comes next. A real
  // stylesheet always has a next rule: the labels are written one per person.
  {
    const sheet = document.createElement("style");
    document.head.append(sheet);

    // The label, then a rule that must survive it.
    const survives = (escaped: string) => {
      sheet.textContent =
        `.a::after { content: "${escaped}"; }\n` + `.sentinel { color: rgb(1, 2, 3); }`;
      return [...(sheet.sheet?.cssRules ?? [])].some((r) => r.cssText.includes("sentinel"));
    };
    const naive = (t: string) => t.replace(/"/g, "");
    const trailingSlash = "someone\\";

    is(survives(cssString(trailingSlash)), true, "a name ending in a backslash cannot eat the next rule");
    is(survives(cssString('quote" and brace }')), true, "quotes and braces in a name are harmless");
    is(survives(cssString("line\nbreak")), true, "a newline in a name does not end the rule");
    is(survives(cssString("plain")), true, "and an ordinary name is fine");

    // The check has to be able to fail. This is the exact escaping it
    // replaced, and it must not survive — otherwise the assertions above pass
    // for free and `cssString` could be gutted without anyone noticing.
    is(survives(naive(trailingSlash)), false, "the escaping this replaced would have eaten it");

    sheet.remove();
    is(cssString("plain name"), "plain name", "an ordinary name is left alone");
  }

  // A cursor's id goes into a stylesheet and a class name, and it comes from
  // another browser. Only the relay's integers count as one.
  is(participantId(3), 3, "a participant id is a non-negative integer");
  is(participantId(0), 0, "zero included");
  is(participantId("3 { } body { display: none } .x"), null, "a string is not an id, however it reads");
  is(participantId(-1), null, "nor a negative number");
  is(participantId(1.5), null, "nor a fraction");
  is(participantId(Number.NaN), null, "nor NaN");

  // ---- typing before a document arrives ----
  //
  // Each case as the text it leaves: the document with the carried-over edit
  // applied. What was typed has to survive, where it was typed, and nobody
  // else's work may go with it.
  {
    const after = (shown: string, typed: string, doc: string) => {
      const e = carryOver(shown, typed, doc);
      return e ? doc.slice(0, e.at) + e.insert + doc.slice(e.at + e.remove) : doc;
    };
    is(carryOver("a\nb\n", "a\nb\n", "a\nb\n"), null, "nothing typed, nothing to carry");
    is(after("a\nb\n", "a\nb\nc\n", "a\nb\n"), "a\nb\nc\n", "a line typed at the end is kept");
    is(after("abcdef", "abcXYdef", "abcdef"), "abcXYdef", "and in the middle, in place");
    is(after("hello world", "hello there", "hello world"), "hello there", "and a word replaced");
    is(after("one\ntwo\n", "one\ntwo\nmine\n", "theirs\none\ntwo\n"), "theirs\none\ntwo\nmine\n", "somebody's line above it stays, and it lands after the text it followed");
    is(after("x = 1\ny = 2\n", "x = 1\nz = 0\ny = 2\n", "x = 1\ny = 2\ntheirs\n"), "x = 1\nz = 0\ny = 2\ntheirs\n", "somebody's line below it stays too");
    is(after("keep this", "keep", "keep that"), "keep that", "a deletion over text somebody changed removes none of theirs");
  }

  // What a page signed out under puts back once it is signed in again. It
  // wrote every file it had kept, as it held it, over what collaborators had
  // done meanwhile — and the files not on screen it held as they were when
  // last shown. Only what changed here goes back, onto the pad as it is.
  {
    const kept = new Map<string, { base: string | undefined; mine: string | null }>([
      ["untouched.py", { base: "a\n", mine: "a\n" }],
      ["mine.py", { base: "one\ntwo\n", mine: "one\ntwo\nmine\n" }],
      ["gone.py", { base: "x\n", mine: null }],
      ["new.py", { base: undefined, mine: "fresh\n" }],
    ]);
    const stored = new Map([
      ["untouched.py", "a\ntheirs\n"],
      ["mine.py", "theirs\none\ntwo\n"],
      ["gone.py", "x\n"],
    ]);
    const back = Object.fromEntries(putBack(kept, stored).map((c) => [c.path, c.content]));
    is("untouched.py" in back, false, "a file not changed here is not put back over somebody's newer one");
    is(back["mine.py"], "theirs\none\ntwo\nmine\n", "one changed here goes back onto the pad as it is now, theirs kept");
    is(back["gone.py"], null, "one deleted here is deleted");
    is(back["new.py"], "fresh\n", "and one the pad never had goes in whole");
  }

  // A command read the file across one of the page's writes: its text, and
  // then, where that had ended, the last character of a longer one.
  {
    const one = "x = 1\ny = 2abcdefg\n", two = "x = 1\ny = 2abcdefgh\n", live = "x = 1\ny = 2abcdefghijklmnop\n";
    const after = (result: string) => applied(live, carryOver(closest([one, two], result)!, result, live));
    is(after("x = 42\ny = 2abcdefg\n\n"), "x = 42\ny = 2abcdefghijklmnop\n", "a file read as it was written to again: the command's change, and no line end nobody typed");
    is(after("x = 42\ny = 2abcdefg\n"), "x = 42\ny = 2abcdefghijklmnop\n", "and one read whole, its change alone");
    is(closest([one, two], `${one}\n`), one, "but a command that added a line to the file added it");
    is(closest(["é\n", "éa\n"], "É\n\n"), "é\n\n", "counted in bytes, as a program reads");
  }

  // Emoji are two UTF-16 units, and two from one block share the first. Changed
  // one for the other, the difference began between the halves, and the
  // document, asked to cut a character there, put a replacement character in
  // each half.
  {
    const thumbs = "\ud83d\udc4d";
    const fire = "\ud83d\udd25";
    const e = carryOver(`a${thumbs}b`, `a${fire}b`, `a${thumbs}b`);
    is(e?.at, 1, "a change from one emoji to another starts at the character, not inside it");
    const doc = new DocSession(9, "e.txt", { id: 1, name: "t" }, () => {});
    doc.seed(`a${thumbs}b`);
    doc.replace(`a${fire}b`);
    is(doc.contents(), `a${fire}b`, "and a document changed that way holds the new emoji whole");
    // The same at the other end: two characters sharing their second half.
    const doc2 = new DocSession(10, "f.txt", { id: 1, name: "t" }, () => {});
    doc2.seed("x\ud83d\udc4dz");
    doc2.replace("x\ud83e\udc4dz");
    is(doc2.contents(), "x\ud83e\udc4dz", "and one that differs only in its first half too");
    doc.destroy();
    doc2.destroy();
  }

  // ---- line endings an editor converts ------------------------------------
  // A Monaco model holds one line ending. A document with mixed ones put every
  // offset after a converted one off by a character between the editor and
  // the document: a paste over a value in a CSV left part of the old value
  // in what was saved and in what every other place showed. 9 October.
  {
    is(eolOf("a\nb\r\nc\r\n"), "\r\n", "two CRLF of three: the editor's line ending is CRLF");
    is(eolOf("a\nb\nc\r\n"), "\n", "one CRLF of three: LF");
    is(eolOf("abc"), null, "no line breaks, no line ending");
    is(asEditorHolds("a\r\nb\nc\r\n"), "a\r\nb\r\nc\r\n", "mixed text is held with the one line ending");
    is(asEditorHolds("a\rb\r\n"), "a\r\nb\r\n", "a lone carriage return too");

    const monaco = await import("monaco-editor/esm/vs/editor/editor.api");
    (self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
      getWorker: async () => new (await import("monaco-editor/esm/vs/editor/editor.worker?worker")).default(),
    };
    // A file's size as UTF-8, counted a line at a time: what decides whether it
    // can be edited together live, so it has to be the bytes, not a guess.
    {
      const texts = ["", "plain ascii\nlines\n", "café, naïve\r\nmore\r\n", "漢字かな\n😀 and 👍🏽\n", "end without a newline é", "\n\n\n"];
      const counted = texts.map((t) => {
        const model = monaco.editor.createModel(t, "plaintext");
        const ok = utf8Of(model) === new TextEncoder().encode(model.getValue()).length;
        model.dispose();
        return ok;
      });
      is(counted.every(Boolean), true, `a file's bytes counted a line at a time are its UTF-8 (${counted.join(",")})`);
    }

    // Monaco draws a hover's Markdown through DOMPurify. The copy it ships
    // inside itself is swapped for this page's at build (workspace-ui/build/
    // one-sanitizer.ts) — a newer one than this Monaco was written against:
    // that it still draws with it, and that what it draws is still clean.
    {
      const { renderMarkdown } = await import("monaco-editor/esm/vs/base/browser/markdownRenderer.js");
      const drawn = renderMarkdown({
        value: '**bold** and `code` <img src="x" onerror="self.__ran = 1"> <span onclick="self.__ran = 1">text</span> [a link](javascript:void(1))',
        supportHtml: true,
      });
      is(drawn.element.querySelector("strong")?.textContent, "bold", "Monaco's Markdown is drawn through the page's sanitizer");
      is(drawn.element.querySelector("span")?.textContent, "text", "with the HTML a hover may carry");
      is(drawn.element.querySelectorAll("[onerror], [onclick], [href^='javascript:' i], [data-href^='javascript:' i]").length, 0, "and nothing in it that runs");
      drawn.dispose();

      // One module is still two sanitizers. Monaco takes every hook off the
      // one it uses after each use; the page formats a Markdown file with one
      // of its own making, whose hook is what keeps a code block's language.
      const { renderMarkdown: formatted } = await import("@ajar/workspace-ui/markdown");
      const file = await formatted('```js\nlet a = 1;\n```\n\n<img src="x" onerror="self.__ran = 1">', "notes.md", { image: async () => null, colorize: async () => null });
      is(file.querySelector("code")?.className, "language-js", "a Markdown file formatted after it keeps what the page's own sanitizer keeps");
      is(file.querySelectorAll("[onerror]").length, 0, "and loses what it takes out");
    }

    // Places that hand each other their updates a moment later, as the network would.
    let places: DocSession[] = [];
    const place = (id: number) => {
      const doc = new DocSession(1, "sheet.csv", { id, name: `p${id}` }, (kind, bytes) => {
        if (kind !== "update") return;
        for (const other of places) if (other !== doc) setTimeout(() => other.applyUpdate(bytes), 5);
      });
      places.push(doc);
      return doc;
    };
    const editors: Monaco.editor.IStandaloneCodeEditor[] = [];
    const show = (doc: DocSession) => {
      const host = document.createElement("div");
      host.style.cssText = "width: 400px; height: 120px";
      document.body.append(host);
      const editor = monaco.editor.create(host, {});
      const model = monaco.editor.createModel("", "plaintext");
      editor.setModel(model);
      editors.push(editor);
      doc.bind(monaco, editor, model);
      return model;
    };
    const settle = () => new Promise((r) => setTimeout(r, 150));
    const paste = (model: Monaco.editor.ITextModel, line: number, from: number, to: number, text: string) =>
      model.pushEditOperations([], [{ range: new monaco.Range(line, from, line, to), text }], () => null);
    const sheet = "name,qty\r\nalpha,1\nbeta,2\r\n";

    // Opened from the stored copy, as two places do.
    {
      const a = place(1);
      const b = place(2);
      a.seed(sheet);
      b.seed(sheet);
      const ma = show(a);
      const mb = show(b);
      paste(ma, 3, 6, 7, "1233132");
      await settle();
      is(b.contents(), "name,qty\r\nalpha,1\r\nbeta,1233132\r\n", "a paste over a value in a mixed-ending sheet is exactly what the other place holds");
      is(mb.getValue(), b.contents(), "and what it shows");
      is(ma.getValue(), a.contents(), "and the place that pasted holds what it shows");
    }

    // Mixed text put in by a page from before this, with two places showing it.
    // Both mend at once, and agree.
    {
      places = [];
      const a = place(3);
      const b = place(4);
      const older = place(5);
      const ma = show(a);
      const mb = show(b);
      older.ydoc.transact(() => older.ytext.insert(0, sheet), "local");
      await settle();
      await settle();
      const same = a.contents() === b.contents() && b.contents() === older.contents();
      is(same && !a.contents().includes("\r"), true, `mixed text from elsewhere is mended to LF, the same in every place — ${JSON.stringify([a.contents(), b.contents(), older.contents()])}`);
      is(ma.getValue() === a.contents() && mb.getValue() === b.contents(), true, "and each editor shows its document");
      paste(mb, 3, 6, 7, "1233132");
      await settle();
      is(a.contents(), "name,qty\nalpha,1\nbeta,1233132\n", "then a paste lands where it was made");
      is(ma.getValue(), a.contents(), "and the other place shows it");
    }

    // A document already mixed when a place opens it.
    {
      places = [];
      const older = place(6);
      const a = place(7);
      older.ydoc.transact(() => older.ytext.insert(0, "x\r\ny\nz\r\n"), "local");
      await settle();
      const ma = show(a);
      await settle();
      is(a.contents(), "x\ny\nz\n", "a mixed document is mended when opened");
      is(older.contents(), a.contents(), "for everyone");
      is(ma.getValue(), a.contents(), "and shown as it is");
    }

    // A command's output, written into a document with its own line endings.
    {
      places = [];
      const a = place(8);
      a.seed("one\r\ntwo\r\n");
      a.replace("one\r\ntwo\nthree\n");
      is(a.contents(), "one\r\ntwo\r\nthree\r\n", "a command's output goes in with the document's line ending");
    }

    // A command that changes nothing else: `dos2unix`, or a `sed` of the same.
    // Taken as any other change it was converted straight back (23 December).
    for (const lines of [3, 40_000]) {
      places = [];
      const a = place(8);
      const b = place(9);
      const lf = Array.from({ length: lines }, (_, i) => `line ${i}\n`).join("");
      const crlf = lf.replaceAll("\n", "\r\n");
      is(onlyEol(crlf) === "\r\n" && onlyEol(lf) === "\n" && onlyEol(sheet) === null, true, "a line ending is told from two of them");
      a.seed(crlf);
      b.seed(crlf);
      const ma = show(a);
      const mb = show(b);
      const reading = editors.at(-1)!;
      reading.setPosition({ lineNumber: 3, column: 4 });
      const all = (text: string) => [a.contents(), b.contents(), ma.getValue(), mb.getValue()].every((t) => t === text);
      const from = performance.now();
      a.convert("\n");
      await settle();
      const left = all(lf);
      a.convert("\r\n");
      await settle();
      is(left && all(crlf), true, `${lines} lines lose their carriage returns, and get them back, in both places`);
      is(reading.getPosition()?.lineNumber === 3 && reading.getPosition()?.column === 4, true, "with the cursor where it was in the other");
      paste(mb, 2, 6, 7, "ONE");
      await settle();
      is(all(crlf.replace("line 1\r", "line ONE\r")), true, "and what is typed after lands where it was typed");
      if (lines > 1000) is(performance.now() - from < 3000, true, `and it takes no time to speak of (${Math.round(performance.now() - from)} ms)`);
    }

    // Undo, with somebody else in the file. Monaco's own put back what it
    // remembered at the places it remembered, which other people's text had
    // moved: a teammate's words went, for everyone (23 December 2026).
    {
      const START = "alpha = 1\nbeta = 2\ngamma = 3\n";
      const pair = (text: string) => {
        places = [];
        const a = place(9);
        const b = place(10);
        a.seed(text);
        b.seed(text);
        const ma = show(a);
        const mb = show(b);
        return { a, b, ma, mb, ea: editors.at(-2)!, eb: editors.at(-1)! };
      };
      const at = (editor: Monaco.editor.ICodeEditor, line: number, column: number) => {
        editor.focus();
        editor.setPosition({ lineNumber: line, column });
      };
      const type = (editor: Monaco.editor.ICodeEditor, text: string) => {
        editor.focus();
        for (const ch of text) editor.trigger("keyboard", "type", { text: ch });
      };
      // The key's command, which goes to whichever editor has the keyboard.
      const press = (command: "undo" | "redo") => (editor: Monaco.editor.ICodeEditor) => {
        editor.focus();
        editor.trigger("keyboard", command, null);
      };
      const undo = press("undo");
      const redo = press("redo");

      const one = pair(START);
      at(one.ea, 4, 1);
      type(one.ea, "hello");
      await settle();
      at(one.eb, 1, 1);
      type(one.eb, "import os, sys\n");
      await settle();
      undo(one.ea);
      await settle();
      is(one.a.contents(), `import os, sys\n${START}`, "undo takes out this page's typing, wherever a teammate's line above has moved it");
      is([one.b.contents(), one.ma.getValue(), one.mb.getValue()].every((t) => t === one.a.contents()), true, "the same in both documents and both editors");
      is(JSON.stringify(one.ea.getPosition()), JSON.stringify({ lineNumber: 5, column: 1 }), "with the cursor where the typing was");
      undo(one.ea);
      await settle();
      is(one.a.contents(), `import os, sys\n${START}`, "and once more takes out nothing of the teammate's");
      redo(one.ea);
      await settle();
      is(one.b.contents(), `import os, sys\n${START}hello`, "redo puts it back");
      is(JSON.stringify(one.ea.getPosition()), JSON.stringify({ lineNumber: 5, column: 6 }), "and the cursor after it");

      // On one line, theirs in the middle of ours.
      const two = pair("x = 1\n");
      at(two.ea, 1, 6);
      type(two.ea, "234");
      await settle();
      at(two.eb, 1, 7);
      type(two.eb, "AB");
      await settle();
      is(two.a.contents(), "x = 12AB34\n", "two people typing in one word");
      undo(two.ea);
      await settle();
      is(two.b.contents(), "x = 1AB\n", "undo leaves the other's letters standing");

      // A command's change to the file, and the page's own to requirements.txt.
      const three = pair(START);
      at(three.ea, 4, 1);
      type(three.ea, "hello");
      await settle();
      three.a.edit(0, 0, "import sys\n");
      await settle();
      undo(three.ea);
      await settle();
      is(three.b.contents(), `import sys\n${START}`, "a command's change is neither undone nor in the way");

      // Steps, as Monaco cuts them.
      const steps = pair("");
      at(steps.ea, 1, 1);
      type(steps.ea, "one two");
      steps.ea.trigger("keyboard", "type", { text: "\n" });
      type(steps.ea, "three");
      const plain = monaco.editor.createModel("", "plaintext");
      const host = document.createElement("div");
      host.style.cssText = "width: 400px; height: 120px";
      document.body.append(host);
      const alone = monaco.editor.create(host, { model: plain });
      editors.push(alone);
      at(alone, 1, 1);
      type(alone, "one two");
      alone.trigger("keyboard", "type", { text: "\n" });
      type(alone, "three");
      const back = (editor: Monaco.editor.ICodeEditor) => {
        const seen: string[] = [];
        for (let i = 0; i < 8 && editor.getModel()!.canUndo(); i++) {
          undo(editor);
          seen.push(editor.getValue());
        }
        return JSON.stringify(seen);
      };
      const own = back(alone);
      is(own.length > 8 && own !== '[""]', true, `an editor on its own undoes typing in pieces — ${own}`);
      is(back(steps.ea), own, "and one in a shared file in the same pieces");

      // What a button puts in: a starter over an empty file, a format, Replace all.
      const whole = pair("a  =  1\nb  =  1\n");
      at(whole.ea, 2, 3);
      whole.ea.pushUndoStop();
      whole.ea.executeEdits("pad.format", [{ range: new monaco.Range(1, 1, 2, 8), text: "a = 1\nb = 1" }]);
      whole.ea.pushUndoStop();
      await settle();
      at(whole.eb, 3, 1);
      type(whole.eb, "c = 1");
      await settle();
      undo(whole.ea);
      await settle();
      is(whole.b.contents(), "a  =  1\nb  =  1\nc = 1", "one undo takes a format back, and nothing of what somebody typed since");
      is(JSON.stringify(whole.ea.getPosition()), JSON.stringify({ lineNumber: 2, column: 3 }), "with the cursor back where it was before it");
      whole.ma.pushStackElement();
      whole.ma.pushEditOperations([], [new monaco.Range(1, 1, 1, 2), new monaco.Range(2, 1, 2, 2)].map((range) => ({ range, text: "name" })), () => null);
      whole.ma.pushStackElement();
      undo(whole.ea);
      await settle();
      is(whole.b.contents(), "a  =  1\nb  =  1\nc = 1", "and one undo a Replace in several places");

      // Replace in a file nobody here had on screen, which is opened after.
      places = [];
      const unseen = place(11);
      unseen.seed("cat\ncat\n");
      unseen.editMany([{ at: 0, remove: 3, insert: "dog" }, { at: 4, remove: 3, insert: "dog" }]);
      show(unseen);
      undo(editors.at(-1)!);
      is(unseen.contents(), "cat\ncat\n", "a Replace in a file not open is one undo once it is");

      // No document: Monaco's own, and never at places that have moved.
      at(alone, 1, 1);
      type(alone, "mine");
      undo(alone);
      is(plain.getValue(), "", "with no document bound, undo is the editor's own");
      type(alone, "mine");
      replaceText(monaco, plain, "theirs\nmine");
      undo(alone);
      is(plain.getValue(), "theirs\nmine", "and a text put in from outside is not taken apart by it");
      // Bound, then let go: a page that lost the room keeps its typing's undo.
      const left = pair(START);
      at(left.ea, 4, 1);
      left.a.destroy();
      type(left.ea, "local");
      undo(left.ea);
      is(left.ma.getValue(), START, "and works again once the document is let go");
    }

    for (const editor of editors) {
      editor.getModel()?.dispose();
      editor.dispose();
    }
  }

  // ---- CSV and TSV colours ----
  //
  // Each line as its coloured runs: `c1=` is the second column's colour, `d=`
  // a delimiter. What matters is that a column keeps its colour across quotes,
  // commas inside them, and line breaks inside them.
  {
    const START = new DelimitedState(0, false);
    const runs = (line: string, state = START, delimiter = ",") => {
      const { tokens, endState } = tokenizeLine(line, state, delimiter, "csv");
      const parts = tokens.map((t, i) => {
        const text = line.slice(t.startIndex, tokens[i + 1]?.startIndex ?? line.length);
        return `${t.scopes.startsWith("delimiter") ? "d" : `c${/column(\d+)/.exec(t.scopes)?.[1]}`}=${text}`;
      });
      return { runs: parts.join(" "), endState };
    };
    is(runs('1,"Smith, J",x').runs, 'c0=1 d=, c1="Smith, J" d=, c2=x', "a comma inside quotes is part of the field");
    is(runs('"said ""hi""",b').runs, 'c0="said ""hi""" d=, c1=b', "a doubled quote does not end the field");
    const open = runs('2,"multi');
    is(open.runs, 'c0=2 d=, c1="multi', "a quoted field left open");
    is(open.endState.equals(new DelimitedState(1, true)), true, "carries its column to the next line");
    const closed = runs('line",z', open.endState);
    is(closed.runs, 'c1=line" d=, c2=z', "which continues it in the same colour");
    is(closed.endState.equals(START), true, "and the line after starts at the first column again");
    is(runs("a,,c").runs, "c0=a d=,, c2=c", "an empty field still counts as a column");
    const stray = runs('3,5" screen,y');
    is(stray.runs, 'c0=3 d=, c1=5" screen d=, c2=y', "a quote in the middle of a field is a character");
    is(stray.endState.equals(START), true, "and opens nothing");
    is(runs("a\tb, c", START, "\t").runs, "c0=a d=\t c1=b, c", "TSV splits on tabs, and a comma is text");
    is(runs("a,b,c,d,e,f,g,h,i").runs.split(" ").at(-1), "c0=i", "colours cycle after eight columns");
  }

  // ---- a pasted pad link ----
  // Copy a pad takes whatever someone pastes. Each case is what a person
  // might have in their clipboard; the answer is the name and code, or a
  // reason in words.
  {
    const SITE = "https://code.example.com";
    const CODE = "AbCdEfGhIjKlMnOpQrStUv";
    const said = (text: string) => {
      const r = parsePadLink(text, SITE);
      return "error" in r ? `error: ${r.error}` : `${r.name} ${r.code ?? "-"}`;
    };
    for (const [text, want] of [
      [`https://code.example.com/amber-falcon-river#${CODE}`, `amber-falcon-river ${CODE}`],
      [`code.example.com/amber-falcon-river#${CODE}`, `amber-falcon-river ${CODE}`],
      ["  https://code.example.com/Amber-Falcon-River/  ", "amber-falcon-river -"],
      [`amber-falcon-river#${CODE}`, `amber-falcon-river ${CODE}`],
      ["quiet-ember-4417", "quiet-ember-4417 -"],
      ["https://code.example.com/notes#installation", "notes -"],
      ["https://code.example.com/notes?x=1#" + encodeURIComponent(CODE), `notes ${CODE}`],
      ["https://elsewhere.example/amber", "error: That's a link to elsewhere.example, not to a pad here."],
      ["https://code.example.com/dashboard", "error: That link isn't to a pad."],
      ["https://code.example.com/", "error: That link isn't to a pad."],
      ["https://code.example.com/a/b", "error: That link isn't to a pad."],
      ["", "error: Paste a link to a pad."],
    ] as const) {
      is(said(text), want, `a pasted link: ${JSON.stringify(text.slice(0, 50))}`);
    }
  }

  // ---- the limits the relay holds a pad to ----
  //
  // Asked of the relay (`/api/limits`), so a setting there needs no release
  // here; the defaults until it answers, and when it cannot.
  {
    is(JSON.stringify(limitsFrom({ pad: { bytes: 1048576, files: 7, lease: 1 }, account: {} })), JSON.stringify({ maxFiles: 7, maxBytes: 1048576 }), "the relay's limits are read from its answer");
    is(limitsFrom({ pad: { bytes: "lots", files: 7 } }), null, "and an answer that is not one is not taken");
    is(limitsFrom({ pad: { bytes: 0, files: 7 } }), null, "nor one that would hold nothing");
    is(limitsFrom(null), null, "nor no answer at all");
    is(padLimits().maxBytes, DEFAULT_LIMITS.maxBytes, "until the relay has said, a pad holds the relay's default");
    // check.ts is served with no relay behind it: the defaults stand.
    const heard = await loadLimits();
    is(heard.maxFiles > 0 && heard.maxBytes > 0, true, "and with no relay to ask, the page goes on by them");
  }

  // ---- zips, in and out ----
  //
  // Made here and read here, and — the one that matters — read when made by
  // something else: this fixture is Python's zipfile, deflated, the way a
  // download from anywhere arrives. Wrapped in one folder, with a name in
  // UTF-8, a binary file, a Mac's leftovers and a path that climbs out.
  {
    const limits = { maxFiles: 500, maxBytes: 25 * 1024 * 1024 };
    const bytes = (s: string) => new TextEncoder().encode(s);
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    is(crc32(bytes("123456789")).toString(16), "cbf43926", "the zip CRC is the standard one");

    const ours = [
      { path: "main.py", data: bytes("print('x')\n".repeat(200)) },
      { path: "src/tiny.txt", data: bytes("hi") },
      { path: "naïve/café.md", data: bytes("# é\n") },
    ];
    const back = await readZip(await makeZip(ours), limits);
    is(back.map((e) => `${e.path}=${text(e.data).length}`).join(","), ours.map((e) => `${e.path}=${text(e.data).length}`).join(","), "a zip made here reads back the same, deflated and stored entries both");
    is(text(back[0]!.data), text(ours[0]!.data), "with the same bytes");

    const foreign = Uint8Array.from(atob("UEsDBBQAAAAAAAAAIQAAAAAAAAAAAAAAAAAKAAAAcHJvai1tYWluL1BLAwQUAAAACAAddERdEMg0FCEAAAAIAgAAEQAAAHByb2otbWFpbi9tYWluLnB5KyjKzCvRUM9IzcnJV0grys9VSFSoyixQ1+QqGJUZQTIAUEsDBBQAAAAIAB10RF1ltxlmFgAAABYAAAAVAAAAcHJvai1tYWluL3NyYy91dGlsLnB5S0lNU0jT0LTiUgCCotSS0qI8BUMuAFBLAwQUAAAICAAddERd0uxEiQgAAAAGAAAAFAAAAHByb2otbWFpbi9uYcOvdmUudHh0S05MO7ySCwBQSwMEFAAAAAgAHXREXWUe/38KAAAACAAAABIAAABwcm9qLW1haW4vbG9nby5wbmfrDPBzZ2BkYgYAUEsDBBQAAAAIAB10RF2DPXOlBgAAAAQAAAAcAAAAX19NQUNPU1gvcHJvai1tYWluLy5fbWFpbi5weWNgFWMHAFBLAwQUAAAACAAddERdTWIqawoAAAAIAAAAEwAAAHByb2otbWFpbi8uRFNfU3RvcmVjYGBgdCpNMQQAUEsDBBQAAAAIAB10RF1abPMNFAAAABIAAAAVAAAAcHJvai1tYWluLy4uL2V2aWwudHh0K87IL81JUchLLUstUshJzEvhAgBQSwECFAMUAAAAAAAAACEAAAAAAAAAAAAAAAAACgAAAAAAAAAAAAAAgAEAAAAAcHJvai1tYWluL1BLAQIUAxQAAAAIAB10RF0QyDQUIQAAAAgCAAARAAAAAAAAAAAAAACAASgAAABwcm9qLW1haW4vbWFpbi5weVBLAQIUAxQAAAAIAB10RF1ltxlmFgAAABYAAAAVAAAAAAAAAAAAAACAAXgAAABwcm9qLW1haW4vc3JjL3V0aWwucHlQSwECFAMUAAAICAAddERd0uxEiQgAAAAGAAAAFAAAAAAAAAAAAAAAgAHBAAAAcHJvai1tYWluL25hw692ZS50eHRQSwECFAMUAAAACAAddERdZR7/fwoAAAAIAAAAEgAAAAAAAAAAAAAAgAH7AAAAcHJvai1tYWluL2xvZ28ucG5nUEsBAhQDFAAAAAgAHXREXYM9c6UGAAAABAAAABwAAAAAAAAAAAAAAIABNQEAAF9fTUFDT1NYL3Byb2otbWFpbi8uX21haW4ucHlQSwECFAMUAAAACAAddERdTWIqawoAAAAIAAAAEwAAAAAAAAAAAAAAgAF1AQAAcHJvai1tYWluLy5EU19TdG9yZVBLAQIUAxQAAAAIAB10RF1abPMNFAAAABIAAAAVAAAAAAAAAAAAAACAAbABAABwcm9qLW1haW4vLi4vZXZpbC50eHRQSwUGAAAAAAgACAAKAgAA9wEAAAAA"), (c) => c.charCodeAt(0));
    const read = await readZip(new Blob([foreign]), limits);
    is(read.some((e) => e.path === "proj-main/naïve.txt" && text(e.data) === "café\n"), true, "a zip made by Python's zipfile reads, UTF-8 names and all");
    const prepared = prepareImport(read);
    is(prepared.root, "proj-main", "a zip wrapped in one folder is unwrapped");
    is(prepared.files.map((f) => f.path).sort().join(","), "logo.png,main.py,naïve.txt,src/util.py", "its files come in, binary ones too, and junk is left out");
    is(prepared.binary.join(","), "logo.png", "a binary file is named as one");
    const logo = prepared.files.find((f) => f.path === "logo.png");
    is(logo?.encoding === "base64" && [...fromBase64(logo.content).subarray(0, 4)].join() === "137,80,78,71", true, "and kept as its bytes, in base64");
    is(prepared.left.map((l) => l.path).join(","), "proj-main/../evil.txt", "a path that climbs out of the folder is refused, and only that is spoken of");
    // Directory entries: most zips list every folder, and only an empty one
    // needs keeping — as its marker, an empty `.keep`.
    const dirsIn = prepareImport([
      { path: "a/", data: new Uint8Array() },
      { path: "a/b/", data: new Uint8Array() },
      { path: "a/b/c.txt", data: bytes("c") },
      { path: "empty/", data: new Uint8Array() },
      { path: "empty/inner/", data: new Uint8Array() },
    ]);
    is(dirsIn.files.map((f) => `${f.path}=${JSON.stringify(f.content)}`).sort().join(" "), 'a/b/c.txt="c" empty/inner/.keep=""', "a zip's empty folders come in kept by a marker, and full ones need none");
    // 200 characters, 600 bytes: the relay counts bytes.
    const long = prepareImport([{ path: `${"字".repeat(200)}.txt`, data: bytes("x") }, { path: "ok.txt", data: bytes("y") }]);
    is(long.left.length === 1 && long.files.map((f) => f.path).join() === "ok.txt", true, "a path over the relay's 512 bytes is refused, however few characters");

    // What a pad leaves out, inside a wrapping folder and at the top once it
    // is off, and a name the store refuses: one such file had the whole import
    // refused.
    const project = prepareImport([
      { path: "app/main.py", data: bytes("x") },
      { path: "app/node_modules/dep/i.js", data: bytes("y") },
      { path: "app/.deps/numpy/a.py", data: bytes("z") },
      { path: "app/del\u007f.txt", data: bytes("z") },
      { path: "app/.DS_Store", data: bytes("z") },
    ]);
    is(project.files.map((f) => f.path).join(), "main.py", "what a pad leaves out stays out of an import, wherever the folder it came in put it");
    is(
      leftOut(project),
      "left out app/node_modules/dep/i.js and app/.deps/numpy/a.py (not kept in a pad); app/del\u007f.txt (its name has a tab, a line break or another control character)",
      "and is named, with why",
    );
    // As macOS writes one: a leftover beside every file, and names in UTF-8
    // with nothing to say so.
    const mac = new Uint8Array(await (await makeZip([
      { path: "café/naïve.txt", data: bytes("1") },
      { path: "café/b.txt", data: bytes("2") },
      { path: "__MACOSX/café/._naïve.txt", data: bytes("leftover") },
      { path: "__MACOSX/café/._b.txt", data: bytes("leftover") },
      { path: "café/node_modules/big.js", data: bytes("left out ".repeat(200)) },
    ])).arrayBuffer());
    const macView = new DataView(mac.buffer);
    for (let i = 0; i + 4 < mac.length; i++) if (macView.getUint32(i, true) === 0x02014b50) macView.setUint16(i + 8, macView.getUint16(i + 8, true) & ~0x0800, true);
    const fromMac = prepareImport(await readZip(new Blob([mac]), { maxFiles: 2, maxBytes: 1000 }).catch(() => []));
    is(fromMac.files.map((f) => f.path).join(), "naïve.txt,b.txt", "a Mac's zip is held to the limits by its own files alone, and its names read as they were written");
    // The old code page still is, where the bytes are not UTF-8: é as 0x82.
    const old = new Uint8Array(await (await makeZip([{ path: "caf?.txt", data: bytes("1") }])).arrayBuffer());
    for (let i = 0; i < old.length; i++) if (old[i] === 0x3f) old[i] = 0x82;
    const oldView = new DataView(old.buffer);
    for (let i = 0; i + 4 < old.length; i++) if (oldView.getUint32(i, true) === 0x02014b50) oldView.setUint16(i + 8, 0, true);
    is((await readZip(new Blob([old]), limits)).map((e) => e.path).join(), "café.txt", "and one from the old code page as it always was");
    // Not text is kept as base64, a third bigger, and the limit is on that.
    const third = await makeZip([{ path: "a.bin", data: new Uint8Array(9000) }]);
    is(await readZip(third, { maxFiles: 5, maxBytes: 11_000 }).then(() => "read", (e) => e instanceof ZipError), true, "a zip of what is not text is held to what it takes in a pad");
    is(await readZip(third, { maxFiles: 5, maxBytes: 12_000 }).then((e) => e.length, () => "refused"), 1, "which is a third more, and no more than that");

    // ---- files uploaded as they are: which a pad takes, and where ----------
    // By where each would have to go, never by what it is (upload.ts).
    {
      const brought = (...paths: string[]) => paths.map((path) => ({ path, file: new File(["x"], path.slice(path.lastIndexOf("/") + 1)) }));
      const here = { files: new Set(["main.py", "data/a.csv"]), folders: new Set(["data", "kept"]) };
      const any = sortUpload(brought("report.pdf", "movie.mkv", "a.exe", "noext", ".env", "data.csv"), [], "", here);
      is(any.taking.map((f) => f.path).join() + any.left.length, "report.pdf,movie.mkv,a.exe,noext,.env,data.csv0", "a pad takes a file of any kind: nothing is left out for what it is");
      const inFolder = sortUpload(brought("notes.txt", "proj/src/a.py"), [], "data", here);
      is(inFolder.taking.map((f) => f.path).join(), "data/notes.txt,data/proj/src/a.py", "into the folder it was dropped on, a dragged folder's files under its name");
      const sorted = sortUpload(
        brought("ok.txt", "proj/.DS_Store", "__MACOSX/._a", "Thumbs.db", "proj/__pycache__/a.pyc", "node_modules/dep/i.js", "data", "main.py/x.txt", "back\\slash.txt", "tab\tname"),
        ["proj/empty", "kept", "node_modules/none"],
        "",
        here,
      );
      is(sorted.taking.map((f) => f.path).join(), "ok.txt", "what cannot be where it would go is not taken");
      is(
        sorted.left.map((l) => `${l.path}: ${l.why}`).join(" | "),
        [
          "proj/__pycache__/a.pyc: not kept in a pad",
          "node_modules/dep/i.js: not kept in a pad",
          "data: a folder's name here",
          "main.py/x.txt: main.py is a file here, not a folder",
          "back\\slash.txt: its name has a backslash, which a pad cannot keep — use / between folders",
          "tab\tname: its name has a tab, a line break or another control character",
        ].join(" | "),
        "and each is left out by name, with its reason — a system's litter alone without a word",
      );
      is(sorted.markers.join(), "proj/empty/.keep", "an empty folder brought is kept by its marker, unless it is here already or is one a pad keeps out");
      is(leftOutOf([]), "", "nothing left out is nothing said");
      is(
        leftOutOf([
          { path: "a/node_modules/", why: "not kept in a pad" },
          { path: "b.pyc", why: "not kept in a pad" },
          { path: "c.pyc", why: "not kept in a pad" },
          { path: "d", why: "a folder's name here" },
          { path: "e", why: "one more reason" },
          { path: "f", why: "one more reason" },
        ]),
        "left out a/node_modules/ and b.pyc and 1 more (not kept in a pad); d (a folder's name here); and 2 more",
        "what was left out is named, two to a reason and two reasons, and the rest counted",
      );
      is([...foldersOf(["a/b/c.txt", "d.txt", "a/e.txt"])].sort().join(), "a,a/b", "the folders a set of paths implies");
      is([bytesOfBase64(""), bytesOfBase64("QQ=="), bytesOfBase64("QUI="), bytesOfBase64("QUJD")].join(), "0,1,2,3", "the bytes base64 stands for");
    }

    const refuses = async (blob: Blob, lim: typeof limits, m: string) => {
      try {
        await readZip(blob, lim);
        fail(`${m} — it was read`);
      } catch (e) {
        is(e instanceof ZipError, true, m);
      }
    };
    await refuses(new Blob([foreign]), { maxFiles: 3, maxBytes: limits.maxBytes }, "more files than a pad holds is refused before reading them");
    await refuses(new Blob([foreign]), { maxFiles: 500, maxBytes: 100 }, "more bytes than a pad holds is refused before inflating");
    // A zip that says an entry is small and inflates to much more: the bomb.
    const bomb = new Uint8Array(await (await makeZip([{ path: "z.txt", data: new Uint8Array(100_000).fill(48) }])).arrayBuffer());
    const cd = bomb.length - 22 - (46 + 5);
    new DataView(bomb.buffer).setUint32(cd + 24, 10, true);
    await refuses(new Blob([bomb]), { maxFiles: 500, maxBytes: 1000 }, "a zip that lies about its sizes is stopped while inflating");
    await refuses(new Blob([bytes("not a zip at all")]), limits, "something that is not a zip says so");
    await refuses(new Blob([foreign.slice(0, foreign.length - 40)]), limits, "a zip cut short says so");
  }

  // ---- the text-processing tools ----
  //
  // grep, sed and find are real ports; awk is The One True Awk, built for this
  // runtime by scripts/build-awk.mjs, because no awk is published for it.
  // Checked the same way regardless — what matters is that someone typing
  // them gets what they expect.
  await rt.write("poem.txt", "alpha one 10\nbeta two 20\ngamma three 30\nalpha four 40\n");
  await rt.write("first.awk", "{ print $1 }\n");
  for (const [cmd, want] of [
    ["grep alpha poem.txt", "alpha one 10\nalpha four 40"],
    ["grep -c alpha poem.txt", "2"],
    ["grep -n beta poem.txt", "2:beta two 20"],
    ["grep -iE 'GAMMA|delta' poem.txt", "gamma three 30"],
    ["sed 's/alpha/ALPHA/' poem.txt | head -1", "ALPHA one 10"],
    ["sed -n '2p' poem.txt", "beta two 20"],
    ["cat poem.txt | grep two", "beta two 20"],
    // Every -k key, in order: the shim used only the last (review of 19 October).
    ["sort -k1,1 -k3,3nr poem.txt", "alpha four 40\nalpha one 10\nbeta two 20\ngamma three 30"],
    ["awk '{print $1}' poem.txt | head -1", "alpha"],
    ["awk '$3 > 20 {print $1}' poem.txt", "gamma\nalpha"],
    ["awk '/beta/ {print $2}' poem.txt", "two"],
    ["awk -F' ' '{n += $3} END {print n}' poem.txt", "100"],
    ["awk '{print $1 \"-\" $3}' poem.txt | head -1", "alpha-10"],
    ["awk '$1 !~ /alpha/ {print $1}' poem.txt", "beta\ngamma"],
    // What the python awk it replaced got wrong without a word, and what
    // starts a command: the awk is a WASIX program, and forks.
    ["awk '/beta/,/gamma/ {print $2}' poem.txt", "two\nthree"],
    ["awk 'NR==1 {print length, 2^10}' poem.txt", "12 1024"],
    ["awk -f first.awk poem.txt | tail -n 1", "alpha"],
    ["awk '{print $2 | \"sort -r\"}' poem.txt", "two\nthree\none\nfour"],
    ["awk 'BEGIN {system(\"echo from-system\"); \"echo from-pipe\" | getline x; print x}'", "from-system\nfrom-pipe"],
    // Far more than `head` reads: each is still writing when the pipe closes,
    // and says nothing about it, as a real tool says nothing.
    ["python -c 'print(*range(100000), sep=chr(10))' > many.txt && awk '{print $1}' many.txt | head -1", "0"],
    ["sort -n many.txt | head -1", "0"],
    ["tail -n 100000 many.txt | head -1", "0"],
  ] as const) {
    printed = "";
    const r = await sh.run(cmd);
    // The runtime's own word when `head` closes the pipe first — on a slow
    // machine, CI's Mac, the command is still writing and the runtime ends it
    // there and says so — is the shell's to leave out now (RuntimeNotices),
    // so it is not taken out here.
    const said = printed.trim();
    if (said === want) ok(cmd);
    else fail(`${cmd} — wanted ${JSON.stringify(want)}, got ${JSON.stringify(printed.trim())} (exit ${r.exitCode})`);
  }

  // What the review of 28 October found the tools getting wrong. Two archives
  // as other tools make them: café.txt named in UTF-8 without the flag that
  // says so, as Info-ZIP on Linux writes it, and a.txt encrypted with the
  // password "pw" by Info-ZIP's zip -P.
  const unbase = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  await rt.writeBytes("names.zip", unbase("UEsDBBQAAAAAAABgXF2Fw9zvAgAAAAIAAAAJAAAAY2Fmw6kudHh0YwpQSwECFAMUAAAAAAAAYFxdhcPc7wIAAAACAAAACQAAAAAAAAAAAAAAgAEAAAAAY2Fmw6kudHh0UEsFBgAAAAABAAEANwAAACkAAAAAAA=="));
  await rt.writeBytes("enc.zip", unbase("UEsDBAoACQAAAFGlXF1sW1L1EgAAAAYAAAAFAAAAYS50eHQGCe2dgpAcTiWCIEbU2ChTCydQSwcIbFtS9RIAAAAGAAAAUEsBAh4DCgAJAAAAUaVcXWxbUvUSAAAABgAAAAUAAAAAAAAAAQAAAKSBAAAAAGEudHh0UEsFBgAAAAABAAEAMwAAAEUAAAAAAA=="));
  await rt.write("rename/old.txt", "kept\n");
  await rt.write("rename/move.diff", "diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n");
  for (const [cmd, want] of [
    // A negative number through %u, %x and %o wraps, as in every other awk;
    // WebAssembly's plain conversion made it 0.
    ["awk 'BEGIN { printf \"%u %x %o\\n\", -1, -1, -8 }'", "18446744073709551615 ffffffffffffffff 1777777777777777777770"],
    ["mkdir -p unz && cd unz && unzip -q ../names.zip && cat café.txt; cd .. && rm -rf unz", "c"],
    ["unzip -P pw -p enc.zip", "top a"],
    // No password and no terminal to ask on: skipped, as Info-ZIP skips it,
    // where it was a Python traceback; and a file it would replace is kept.
    ["echo mine > a.txt; unzip -o enc.zip < /dev/null > /dev/null 2>&1; echo rc=$?; cat a.txt; rm a.txt", "rc=5\nmine"],
    // `zip -` is the archive on stdout, not a file called -.zip.
    ["zip -q - poem.txt > out.zip; unzip -p out.zip | head -1; test -e -.zip && echo made -.zip; rm out.zip", "alpha one 10"],
    // A git rename, as GNU patch applies it: refused, it had left the files
    // before it in the patch changed and the ones after it not.
    ["cd rename && patch -p1 < move.diff && cat new.txt && test ! -e old.txt && echo moved; cd ..; rm -rf rename", "patching file new.txt (renamed from old.txt)\nkept\nmoved"],
  ] as const) {
    printed = "";
    const r = await sh.run(cmd);
    const said = printed.trim();
    if (said === want) ok(cmd);
    else fail(`${cmd} — wanted ${JSON.stringify(want)}, got ${JSON.stringify(said)} (exit ${r.exitCode})`);
  }
  await sh.run("rm -f names.zip enc.zip");

  // The boxed tools run box.py imported, through run.py, so that Python
  // compiles its 300 KB once and keeps it in __pycache__ beside it: run
  // as a script it was compiled on every command (review of 28 October).
  printed = "";
  await sh.run(`rev < /dev/null; ls ${LIB}/__pycache__ 2>/dev/null | grep -c '^box\\.'`);
  is(printed.trim(), "1", "box.py is kept compiled, not compiled for every command");
  const timed = async (cmd: string) => {
    const from = performance.now();
    for (let i = 0; i < 3; i++) await sh.run(cmd);
    return Math.round((performance.now() - from) / 3);
  };
  const imported = await timed("rev < /dev/null");
  const script = await timed(`python ${LIB}/box.py rev < /dev/null`);
  ok(`a boxed tool, warm, costs ${imported}ms; box.py run as a script, ${script}ms`);

  // Werkzeug's reloader starts the program again and gives it its socket by
  // number, which this python had no way to: sitecustomize.py has. A file
  // here, as this page has no network; user-check.mjs runs Flask.
  await rt.write("fake/given.py", [
    "import os, subprocess, sys, threading",
    "if len(sys.argv) > 1:",
    "    n = int(sys.argv[1]); os.lseek(n, 0, 0); print(os.read(n, 99).decode())",
    "else:",
    "    f = open('fake/given.txt', 'w+'); f.write('GIVEN 7411'); f.flush(); os.set_inheritable(f.fileno(), True)",
    "    run = lambda **how: subprocess.run([sys.executable, __file__, str(f.fileno())], **how)",
    "    t = threading.Thread(target=run, kwargs={'close_fds': False}); t.start(); t.join(); os.set_inheritable(f.fileno(), False); run(pass_fds=[f.fileno()])",
    "",
  ].join("\n"));
  printed = "";
  await sh.run("python fake/given.py");
  is(printed.trim(), "GIVEN 7411\nGIVEN 7411", "a program started from a thread is given a file by its number, one marked for it and one passed to it");
  printed = "";
  await sh.run("flask; echo NOCACHE=$PIP_NO_CACHE_DIR");
  is(/flask: not installed in this pad. pip install flask/.test(printed) && /NOCACHE=1/.test(printed), true, "`flask` with no Flask installed says how to get it, and pip keeps no cache");
  await sh.run("rm -rf fake");

  // find is ours now. The shipped binary did the work and then exited 1,
  // unable to restore its working directory under WASIX, and `-exec` produced
  // nothing at all because it cannot spawn — both invisible until something is
  // chained onto a search, at which point a correct result looks like a failed
  // one. The exit code is asserted here precisely because it used to be wrong.
  printed = "";
  const found = await sh.run("find . -name 'poem*'");
  is(printed.trim(), "./poem.txt", "find locates the file");
  is(found.exitCode, 0, "find exits 0 when it succeeds");

  printed = "";
  await sh.run("find . -name 'poem*' -exec wc -l {} \\;");
  is(printed.trim().split(/\s+/)[0], "4", "find -exec runs the command");

  printed = "";
  await sh.run("find . -name 'poem*' -exec cat {} +");
  is(printed.includes("alpha"), true, "find -exec ... + batches its matches");

  printed = "";
  await sh.run("find . -type f -name 'poem*' -o -name 'nothing*'");
  is(printed.trim(), "./poem.txt", "find understands -o");

  // Counted rather than asserted absent: a negative assertion on scrollback
  // this shell shares with every other check is one of the ways this suite has
  // fooled itself before.
  printed = "";
  await sh.run("find . -name '*.py' | grep -c '\\.ajar' | sed 's/^/AJARCOUNT=/'");
  is(printed.trim(), "AJARCOUNT=0", "find does not list the shims it is one of");

  printed = "";
  await sh.run("mkdir -p .ajar; echo x > .ajar/named.py; find .ajar -name 'named.py' | sed 's/^/NAMED=/'; rm .ajar/named.py");
  is(printed.trim(), "NAMED=.ajar/named.py", "but naming the directory still reaches them");

  // The example in docs/use/pad.md, run verbatim. A user doc that promises a
  // command should be a check, not a hope.
  printed = "";
  await sh.run("find . -name '*.py' -exec wc -l {} +");
  is(printed.includes("transform.py"), true, "the -exec example from the user docs works");

  printed = "";
  const chained = await sh.run("find . -name 'poem*' && echo CHAINED");
  is(printed.includes("CHAINED"), true, "a search can be chained onto");
  is(chained.exitCode, 0, "and the chain succeeds");

  // ---- the diff, which decides what anyone else ever sees ----
  let known = knownFrom({});
  // Earlier checks left gzip and tar output in the sandbox: binary, carried
  // between runs like the text is.
  let bins = new Map<string, string>();
  const first = await diff(rt, known, bins);
  is(
    first.changes.some((c) => c.path === "from-shell.txt"),
    true,
    "a file the shell made shows up as a change",
  );
  known = first.next;
  bins = first.nextBinaries;

  const quiet = await diff(rt, known, bins);
  is(quiet.changes.length, 0, "running the diff again finds nothing to send");

  await sh.run("python -c \"open('note.txt','w').write('hello')\"");
  const added = await diff(rt, known, bins);
  is(
    added.changes.filter((c) => c.path === "note.txt").length,
    1,
    "a new file is one change",
  );
  known = added.next;

  // The case size alone cannot catch, and the reason this reads every file.
  await sh.run("python -c \"open('note.txt','w').write('HELLO')\"");
  const rewritten = await diff(rt, known, bins);
  is(
    rewritten.changes.find((c) => c.path === "note.txt")?.content,
    "HELLO",
    "a same-length rewrite is still detected",
  );
  known = rewritten.next;

  await sh.run("rm note.txt");
  const removed = await diff(rt, known, bins);
  is(
    removed.changes.find((c) => c.path === "note.txt")?.content,
    null,
    "a deleted file is sent as a removal",
  );
  known = removed.next;

  // A binary file a command makes goes as its bytes, base64. It used to be
  // read as text, which replaced what was not UTF-8, and everyone else got a
  // garbled copy.
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe];
  await sh.run(`printf '${PNG.map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("")}' > pic.png`);
  const madeBinary = await diff(rt, known, bins);
  const pic = madeBinary.changes.find((c) => c.path === "pic.png");
  is(pic?.encoding, "base64", "a binary file a command makes is sent as base64");
  is(pic?.content ? [...fromBase64(pic.content)].join() : "", PNG.join(), "with its bytes exactly");
  is(madeBinary.next.has("pic.png"), false, "and is not remembered as text");
  known = madeBinary.next;
  bins = madeBinary.nextBinaries;
  is((await diff(rt, known, bins)).changes.length, 0, "running the diff again finds nothing to send");
  // A file that changes kind is one change, not a removal and an addition.
  await sh.run("printf 'now text\\n' > pic.png");
  const toText = await diff(rt, known, bins);
  is(JSON.stringify(toText.changes.filter((c) => c.path === "pic.png")), JSON.stringify([{ path: "pic.png", content: "now text\n" }]), "a binary file rewritten as text is one text change");
  known = toText.next;
  bins = toText.nextBinaries;
  await sh.run("rm pic.png");
  const binaryGone = await diff(rt, known, bins);
  is(binaryGone.changes.find((c) => c.path === "pic.png")?.content, null, "and removing it is a removal");
  known = binaryGone.next;
  bins = binaryGone.nextBinaries;
  const all = Uint8Array.from({ length: 256 * 3 }, (_, i) => i % 256);
  is([...fromBase64(toBase64(all))].join() === [...all].join(), true, "base64 goes there and back, every byte value");
  // A megabyte or so at a time since 15 December (sync.ts): the same text
  // as the browser's own for the whole, and the same bytes back, at sizes on
  // either side of a step and with each kind of ending.
  {
    const step = 3 * 256 * 1024;
    const sizes = [0, 1, 2, 3, step - 1, step, step + 1, step + 2, 2 * step + 1];
    const wrong = sizes.filter((n) => {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8)) % 256);
      let binary = "";
      for (let i = 0; i < n; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const text = toBase64(bytes);
      const back = fromBase64(text);
      return text !== btoa(binary) || back.length !== n || back.some((v, i) => v !== bytes[i]);
    });
    is(wrong.join(), "", "base64 in steps is the browser's own base64, and comes back the same bytes, at every size around a step");
  }
  is(textOf(new TextEncoder().encode("naïve ✓")), "naïve ✓", "UTF-8 text reads as text");
  is(textOf(Uint8Array.of(0x61, 0x00, 0x62)), null, "a NUL makes it binary");
  is(textOf(Uint8Array.of(0xff, 0xfe)), null, "and so do bytes that are not UTF-8");

  // Tool droppings stay out of the shared folder.
  await rt.write("__pycache__/x.pyc", "bytecode");
  const noise = await diff(rt, known, bins);
  is(noise.changes.length, 0, "generated files are not published");
  is(ignored("a/__pycache__/m.pyc"), true, "the ignore rule matches nested paths");
  // A `~` that was never expanded: pip kept its cache there, in the folder.
  await rt.write("~/.cache/pip/http-v2/a/b.body", "cached download");
  const home = await diff(rt, known, bins);
  is(home.changes.length, 0, "what a tool keeps in a home directory, written as `~/`, is not published");
  is([".venv/bin/python", "a/venv/pyvenv.cfg", "x/site-packages/six.py", "venv.py", "src/venvs/a"].map(ignored).join(), "true,true,true,false,false", "a python environment is not the pad's files, and what is only named like one is");
  is(ignored("notes/~draft.txt") || ignored("a/~/b"), false, "only a `~` folder at the top is, not a name with a ~ in it");
  const stored = new Map(known);
  stored.set("~/.cache/pip/http-v2/old.body", "stored before the rule");
  stored.set("node_modules/dep/index.js", "put there through the pad's API");
  const heldBins = new Map(bins).set("node_modules/dep/icon.png", "iVBORw==");
  const cleared = await diff(rt, stored, heldBins);
  is(cleared.changes.length, 0, "and a file the pad already holds at such a path is not deleted by a command that never touched it");
  is([cleared.next.has("node_modules/dep/index.js"), cleared.nextBinaries.has("node_modules/dep/icon.png")].join(), "true,true", "it is still known, so the next command does not either");

  // ---- languages on first use ----
  // What a line runs decides what is fetched before it does.
  {
    is(commandsIn("FOO=1 time go build ./... && ./app | grep x; sudo node a.js").join(","), "go,app,grep,node", "the commands a line runs, past assignments and the words that run the next");
    is(commandsIn("echo $(php -v) `clang --version`").join(","), "echo,php,clang", "including inside $( ) and backticks");
    is(commandsIn("echo 'hello; go run main.go' \"and; node app.js\" # go run x").join(","), "echo", "but not what is quoted, or a comment (audit R5)");
    is(commandsIn('"node" app.js; env -i FOO=1 go run m.go; e\\cho hi').join(","), "node,go,echo", "and a quoted command, a prefix with its options, an escaped one");
    is(commandsIn('echo "$(node --version) and `php -v` and $(echo ")" "$(go version)")"').join(","), "echo,node,php,echo,go", "and inside $( ) and backticks in double quotes");
    is(commandsIn("bash -c 'node a.js && php b.php'").join(","), "bash,node,php", "and what sh -c is given");
    is(scriptsIn("python ./a.py; cat ./README.md; wc -l ./game.py /workspace/x.sh; echo ./no.sh # ./nor.sh").join(","), "", "a path a command reads is not a script it runs");
    is(scriptsIn("cd x && ./build; FOO=1 time ./b.sh a; bash -eo pipefail c.sh; . d.env; source 'e f.sh'; $(./g.sh)").join(","), "./build,./b.sh,c.sh,d.env,e f.sh,./g.sh", "what it runs is, as a command or a shell's file");
    is(scriptsIn("sh -c './h.sh now' arg; bash < i.sh").join(","), "./h.sh,i.sh", "and inside sh -c, or read from its input");
    const none = new Set<string>();
    is(neededBy("go run m.go | node x.js && go vet", none).map((t) => t.name).join(","), "Go,Node.js", "a line needs each language it names, once, in order");
    is(neededBy("timeout -k 1 5 node a.js; xargs -n 1 php < f; nice -n 10 go run m.go; { clang a.c; }", none).map((t) => t.name).join(","), "Node.js,PHP,Go,C (clang)", "past the words that take a value before it, too");
    is(neededBy("ls -la; python x.py && clangs", none).length, 0, "and none for commands already here, or ones only like a language's");
    const go = TOOLCHAINS.find((t) => t.name === "Go")!;
    is(neededBy("go version", new Set([go.pkg])).length, 0, "nor one already fetched");
    is(["git help commit", "git commit --help", "git help", "git --help"].map((line) => neededBy(line, none).some((t) => t.commands.includes("man"))).join(), "true,true,false,false", "git's help on a command fetches man, which it is shown with");
    is(interpretersIn("printf '#!/usr/bin/env zsh\\necho a' > a; printf '#!/bin/bash -e\\n' > b; echo '#!/usr/bin/env -S node --x' > c; echo '#! no'").join(","), "zsh,bash,node,no", "what a script's first line has it run by, in a line that writes one too");
    is(neededBy("zsh -c 'node a.js'", none).map((t) => t.name).join(","), "zsh,Node.js", "and what zsh is given to run is looked at as sh's is");
    is(runnerFor("src/main.c")?.line, "clang 'src/main.c' -o /tmp/a.out && /tmp/a.out", "Run compiles a C file and runs it");
    is(runnerFor("it's.go")?.line, "go run 'it'\\''s.go'", "a name with a quote in it is quoted");
    is(runnerFor("app.js")?.toolchain.name, "Node.js", "a .js file runs with node");
    const cpp = runnerFor("hello.cpp")?.line ?? "";
    is(cpp, "clang++ 'hello.cpp' -o /tmp/a.out && /tmp/a.out", "a .cpp file compiles with clang++ and runs");
    is([neededBy("g++ x.cpp", none)[0]?.pkg, neededBy("c++ x.cpp", none)[0]?.pkg, runnerFor("hello.cpp")?.toolchain.pkg].join(" "), "ajar/cxx@=1.0.0 ajar/cxx@=1.0.0 ajar/cxx@=1.0.0", "and g++, c++ and Run on it fetch C++, ours, not C's clang");
    is(neededBy("gcc hi.c && ./a.out", none)[0]?.pkg, runnerFor("hi.c")?.toolchain.pkg, "and gcc is clang's, so typing it fetches C");
    is(runnerFor("notes.txt"), null, "and nothing runs what no language does");
    // What `make` will run is fetched before it starts, as a script's commands are.
    const makes = (text: string) => neededBy(recipesIn(text), none).map((t) => t.name).join(", ");
    is([makes("all: a.o\n\t@$(CC) -o p $^\n"), makes("CC := clang\np: p.c\n\t-${CC} p.c\n"), makes("CXX = g++\np: p.o q.o\n"), makes("x: ; go build\n"), makes("a b:\n\tnode $@.js && \\\n\t  python t.py\n"), makes("# gcc\nt:\n\techo gcc\n")].join(" | "),
      "C (clang) | C (clang) | C++ (clang 22) | Go | Node.js | ", "a makefile's recipes name what they need: by a variable, after a semicolon, across lines, or by a built-in rule");
    is([scriptsIn("make -C src -j4 all"), scriptsIn("make -f build.mk")].map(String).join(" "), "src/GNUmakefile,src/makefile,src/Makefile build.mk", "and make's makefile is the one it will read");
    is(neededBy("git log", none).map((t) => t.name).join(), "git,less", "git brings its pager");
    is(neededBy("javac Main.java && java Main", none).map((t) => t.name).join(","), "Java", "javac and java are one language, fetched once");
    is(runnerFor("src/Main.java")?.line, "java 'src/Main.java'", "and Run runs a .java file as a source file");
    // The fast javac's files: what the sandbox sends and gets back, intact.
    const bytes = Uint8Array.of(0xca, 0xfe, 0, 255);
    const request = decodeRequest(encodeRequest({ cwd: "/workspace/é", args: ["-d", "out dir", "A.java"], classPath: null, files: [{ path: "/workspace/A.java", modified: 1760000000123, data: bytes }] }));
    is(JSON.stringify([request.cwd, request.args, request.classPath, request.files[0]?.path, request.files[0]?.modified, [...(request.files[0]?.data ?? [])]]), JSON.stringify(["/workspace/é", ["-d", "out dir", "A.java"], null, "/workspace/A.java", 1760000000123, [0xca, 0xfe, 0, 255]]), "a javac request reads back as it was written");
    const answer = decodeAnswer(encodeAnswer({ exit: 1, stdout: "", stderr: "A.java:1: error: ';' expected\n", written: [{ path: "/workspace/out/A.class", data: bytes }] }));
    is(JSON.stringify([answer.exit, answer.stderr, answer.written.map((w) => [w.path, [...w.data]])]), JSON.stringify([1, "A.java:1: error: ';' expected\n", [["/workspace/out/A.class", [0xca, 0xfe, 0, 255]]]]), "and so does its answer");
    is(decodeAnswer(encodeAnswer({ exit: -1, stdout: "", stderr: "", written: [] })).exit, -1, "including the one that says to compile it in the sandbox");
  }

  // ---- a fast javac that dies ----
  // What it had been given was never answered, and `javac` waited for good.
  {
    const files = new Map<string, Uint8Array>([["1.req", new Uint8Array(1)]]);
    const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
    const box = { fs: {
      mkdir: async () => {},
      readDir: async () => [...files.keys()].map((n) => ({ name: n })),
      readFile: async (path: string) => files.get(name(path)),
      writeFile: async (path: string, data: Uint8Array) => void files.set(name(path), data),
      rename: async (from: string, to: string) => void files.set(name(to), files.get(name(from))!),
    } };
    let made = 0;
    class Dies {
      onmessage?: (e: unknown) => void;
      onerror?: (e: unknown) => void;
      constructor() { made++; }
      terminate() {}
      postMessage(m: { kind: string }) {
        setTimeout(() => (m.kind === "load" ? this.onmessage?.({ data: { kind: "ready" } }) : this.onerror?.({ message: "out of memory", preventDefault() {} })));
      }
    }
    const real = { Worker: window.Worker, fetch: window.fetch };
    window.Worker = Dies as unknown as typeof Worker;
    window.fetch = async () => new Response('{"javac":{}}');
    try {
      const said: string[] = [];
      const bridge = new JavacBridge(async () => box as never, (line) => said.push(line));
      await bridge.load();
      bridge.busy(true);
      for (let i = 0; i < 100 && !files.has("1.ans"); i++) await new Promise((r) => setTimeout(r, 20));
      const answered = files.get("1.ans");
      is(answered && decodeAnswer(answered).exit, -1, "a fast javac that dies tells the javac waiting for it to compile it itself");
      bridge.busy(false);
      bridge.busy(true);
      is(`${made} ${said.length}`, "2 1", "and is started again at the next command, having said so once");
      bridge.busy(false);
    } finally {
      Object.assign(window, real);
    }
  }

  // ---- a name typed into the tree ----
  {
    const taken = { files: new Set(["main.py", "src/util.py"]), folders: new Set(["src", "docs"]) };
    is(pathFor("notes.py", "src"), "src/notes.py", "a name is in the folder it is typed in");
    is(pathFor("/notes.py", "src"), "notes.py", "and from the top with a / in front");
    is(pathFor(" a/b.py/ ", ""), "a/b.py", "a slash within makes folders on the way; one at the end, and spaces around, go");
    is(nameProblem("src/util.py", taken), "there is already a file called src/util.py", "a file that is there is said, not replaced");
    is(nameProblem("docs", taken), "there is already a folder called docs", "and a folder");
    is(nameProblem("main.py/x.py", taken), "main.py is a file, not a folder", "a file cannot hold another");
    is(nameProblem("a/../b", taken), "a/../b is not a path a pad can hold", "nor a path that climbs");
    is(nameProblem("a\\b", taken) !== null && nameProblem("a /b", taken) !== null, true, "nor a backslash, nor spaces at the end of a folder's name");
    is(nameProblem("src/util.py", taken, { path: "src/util.py", folder: false }), null, "renamed to itself, it is no change rather than a clash");
    is(nameProblem("src/deep", taken, { path: "src", folder: true }), "a folder cannot go inside itself", "a folder cannot be renamed into itself");
    is(nameProblem("café/naïve 1.txt", taken), null, "any other name will do");
    is([nameProblem("n".repeat(255), taken), nameProblem(`src/${"é".repeat(128)}`, taken)].join("|"), "|that name is too long", "one longer than a disk holds is said to be, by its bytes");
    // And for the pad: what would not stay in it.
    is([".git/config", "node_modules/a.js", ".deps/x.py", ".ajar/x", "~/notes.txt", "del\u007f.txt"].filter((p) => unkept(p) === null).join(), "", "nor will one the pad would refuse to keep, or leave out");
    is([unkept(".git", true) === null, unkept("node_modules", true) === null, unkept(".gitignore"), unkept("src/deps", true)].join(), "false,false,,", "nor a folder of that kind; one that only looks like it will do");
  }

  // ---- what an empty file can start as ----
  {
    is(starterFor("Hello.java", "    ")?.text.startsWith("public class Hello {\n    public static void main"), true, "a Java starter is a class named for its file, indented as set");
    is(starterFor("my-prog.java", "  ")?.text.startsWith("class Main {\n  public"), true, "and not public where the file's name cannot be a class's, so javac takes it too");
    is(starterFor("class.java", "  ")?.text.startsWith("class Main"), true, "nor where it is a keyword");
    is(starterFor("x/main.go", "  ")?.text.includes("\n\tname := "), true, "Go's is indented with a tab whatever the indent");
    const cpp = starterFor("a.cpp", "    ")?.text ?? "";
    is(cpp.includes("#include <iostream>") && cpp.includes("std::vector<int>") && cpp.includes("\n    std::cout"), true, "C++'s uses the standard library, which compiles here since C++ is ours, indented as asked");
    is(starterFor("notes.txt", "    ") === null && starterFor("Makefile", "    ") === null && starterFor(".py", "    ") === null, true, "a kind with nothing to offer offers nothing");
    is(starterFor("a.YAML", "  ")?.text.includes("\n  - pad\n"), true, "an extension in capitals is the same kind");
  }

  // ---- formatting ----
  {
    is(formatterFor("a/b.py")?.name, "Ruff", "Python is formatted by Ruff");
    is(formatterFor("Main.java")?.name, "clang-format", "Java by clang-format");
    is(formatterFor("notes.txt"), null, "and a kind nothing formats has no Format");
    is(usesTabs("main.go") && usesTabs("Makefile") && !usesTabs("main.py"), true, "Go and Makefiles are tabs whatever the indent");
    is(await formatText("main.py", "def f(a,b):\n  return {'x':a}\n", 4), "def f(a, b):\n    return {\"x\": a}\n", "Python, with 4 spaces");
    is(await formatText("main.py", "def f():\n    return 1\n", 2), "def f():\n  return 1\n", "and with 2");
    is(await formatText("Main.java", "class Main{void f(){int x=1;}}", 4), "class Main {\n    void f() {\n        int x = 1;\n    }\n}", "Java");
    is(await formatText("a.json", '{"n":1.0,"big":12345678901234567890,"a":[1]}', 2), '{\n  "n": 1.0,\n  "big": 12345678901234567890,\n  "a": [\n    1\n  ]\n}', "JSON expanded, every number as it was written");
    is(await formatText("a.go", "package main\nfunc main(){\nprintln(1)}\n", 2), "package main\n\nfunc main() {\n\tprintln(1)\n}\n", "Go with gofmt's tabs");
    is(await formatText("a.ts", "const a:number=1", 4), "const a: number = 1;\n", "TypeScript");
    const bad = await formatText("bad.py", "x = 1\ndef f(:\n", 4).then(() => "", (e) => problemOf(e, "x = 1\ndef f(:\n"));
    is(/on line 2$/.test(bad), true, `a file that will not parse says where, by line (${bad})`);
  }

  // ---- http through the browser ----
  {
    const https = new URL("https://code.example/pad");
    const ours = ["https://preview.example"];
    const refusal = (raw: string, page = https) => { const v = vet(raw, page, ours); return "error" in v ? v.code : 0; };
    is(refusal("https://api.example/x?y=1"), 0, "an https site is fetched from an https page");
    is(refusal("http://api.example/x"), 1, "plain http is not, which the browser would refuse as mixed content");
    is(refusal("http://127.0.0.1:5299/x", new URL("http://127.0.0.1:5199/")), 0, "but it is from a page that is itself http, as the checks are");
    is(refusal("https://code.example/api/pads"), 7, "the pad's own site is never fetched from inside a pad");
    is(refusal("https://preview.example/"), 7, "nor the preview's");
    is([refusal("https://code.example./api/pads"), refusal("https://preview.example./"), refusal("https://ajar.rishwanth.dev/api/pads"), refusal("https://user@AJAR.rishwanth.dev./")].join(), "7,7,7,7", "with a dot after the name, or by the relay's other name, it is the same site");
    is(["localhost", "app.localhost", "localhost.", "127.0.0.2", "0.0.0.0", "[::1]", "[::]", "[::ffff:127.0.0.1]", "2130706433"].filter((h) => !isLocal(new URL(`http://${h}/`).hostname)).join(), "", "every name for this machine is one");
    is(["localhost.example", "notlocalhost", "128.0.0.1", "127.example", "[::2]", "[::ffff:10.0.0.1]"].filter((h) => isLocal(new URL(`http://${h}/`).hostname)).join(), "", "and a name that only looks like one is not");
    is(refusal("ftp://files.example/a"), 1, "nor anything that is not http");
    is(refusal("not a url"), 3, "and a URL that is not one says so");
    const vetted = vet("https://ada:s3cret@api.example/x", https, ours);
    is("url" in vetted && vetted.url.href === "https://api.example/x" && vetted.authorization === `Basic ${btoa("ada:s3cret")}`, true, "user:pass in a URL goes as a header, which fetch takes where it refuses the URL");
    const awkward = vet("https://ad%C3%A9:100%@api.example/x", https, ours);
    is("url" in awkward && awkward.authorization, `Basic ${btoa("ad\u00c3\u00a9:100%")}`, "in UTF-8, and with a % that escapes nothing");
    const stopped = new AbortController();
    const waiting = answer({ url: "https://api.example/", method: "GET", headers: [], body: null, timeout: null, follow: true }, https, ours, null, stopped);
    stopped.abort();
    is(JSON.parse(new TextDecoder().decode(await waiting).split("\n")[0]!).code, 42, "one that is stopped says so, rather than leaving a program to wait");
    const { headers, dropped } = headersFor([["Accept", "*/*"], ["X-Token", "t"], ["Host", "elsewhere"], ["Cookie", "a=b"], ["User-Agent", "curl"], ["Sec-Fetch-Mode", "x"]]);
    is(headers.get("x-token") === "t" && headers.get("accept") === "*/*" && !headers.has("host"), true, "a page's own headers go");
    is(JSON.stringify(dropped), JSON.stringify(["Host", "Cookie", "User-Agent", "Sec-Fetch-Mode"]), "and the browser's are named rather than dropped without a word");
    const asked = new TextEncoder().encode(`${JSON.stringify({ url: "https://api.example/", method: "POST", headers: [["A", "b"]], body: true, timeout: 5 })}\n\u0000\n{"x":1}`);
    const request = decodeFetch(asked);
    is(JSON.stringify([request.url, request.method, request.headers, [...(request.body ?? [])], request.timeout]), JSON.stringify(["https://api.example/", "POST", [["A", "b"]], [0, 10, 123, 34, 120, 34, 58, 49, 125], 5]), "a request reads back with its body's bytes as they were, newlines and all");
    is(decodeFetch(new TextEncoder().encode(`${JSON.stringify({ url: "https://a.example/", body: false })}\n`)).body, null, "and one with no body has none, not an empty one");
    const told = encodeFetched({ ok: true, status: 200, statusText: "", url: "https://a.example/", redirected: false, headers: [], dropped: [] }, new Uint8Array([1, 2, 10, 3]));
    const cut = told.indexOf(10);
    is(JSON.parse(new TextDecoder().decode(told.subarray(0, cut))).status === 200 && [...told.subarray(cut + 1)].join() === "1,2,10,3", true, "an answer is a line of JSON and the body's bytes after it");
    const refused = new TextDecoder().decode(await answer({ url: `${location.origin}/api/pad/x`, method: "GET", headers: [], body: null, timeout: null, follow: true }, new URL(location.href), []));
    is(JSON.parse(refused.split("\n")[0]!).code, 7, "a request for the page's own site is answered with a refusal, and never made");
    const withBody = new TextDecoder().decode(await answer({ url: "https://api.example/", method: "GET", headers: [], body: new Uint8Array([1]), timeout: null, follow: true }, https, []));
    is(/no body with GET/.test(withBody), true, "and a GET with a body says what to do instead");
    const asks: string[] = [];
    const local: LocalFetch = async (request, url) => {
      asks.push(`${request.method} ${url.host}${url.pathname}`);
      return { answer: { ok: true, status: 201, statusText: "Created", url: url.href, redirected: false, headers: [["set-cookie", "sid=1"]], dropped: [] }, body: new TextEncoder().encode("made") };
    };
    const toLocal = new TextDecoder().decode(await answer({ url: "http://localhost:5000/api", method: "POST", headers: [], body: new Uint8Array([1]), timeout: null, follow: true }, https, ours, local));
    const toLocalHead = JSON.parse(toLocal.split("\n")[0]!);
    is(JSON.stringify(asks) === JSON.stringify(["POST localhost:5000/api"]) && toLocalHead.status === 201 && toLocalHead.headers[0][1] === "sid=1" && toLocal.endsWith("\nmade"), true, "localhost is the folder's own servers: plain http from an https page, to the port asked, every header back");
    const noPreview = new TextDecoder().decode(await answer({ url: "http://127.0.0.1:5000/", method: "GET", headers: [], body: null, timeout: null, follow: true }, https, ours, null));
    is(JSON.parse(noPreview.split("\n")[0]!).code, 7, "and with no preview to reach them through, it says so rather than asking this computer");
    const ownLocal = new TextDecoder().decode(await answer({ url: "http://127.0.0.1:5199/api/pad/x", method: "GET", headers: [], body: null, timeout: null, follow: true }, new URL("http://127.0.0.1:5199/"), [], local));
    is(JSON.parse(ownLocal.split("\n")[0]!).code === 7 && asks.length === 1, true, "but a page served from localhost, as the checks are, still never asks its own address");
  }

  // ---- the runtime's word when a pipe's reader leaves ----
  // A real tool dies of SIGPIPE without a word; the runtime said so on the
  // terminal, and then aborted, on a slow machine. Those lines go, and only
  // those: an abort with no broken pipe before it is the program's own.
  {
    const PIPE = "Program recieved termination signal: Broken pipe";
    const ABORT = "Program recieved fatal signal: Aborted";
    const n = new RuntimeNotices();
    is(n.push(`alpha\r\n${PIPE}\r\n${ABORT}\r\n${ABORT}\r\n`), "alpha\r\n", "the broken pipe notice and the aborts after it are left out, the output kept");
    n.end();
    is(n.push(`${ABORT}\r\n`), "Program received fatal signal: Aborted\r\n", "an abort with no broken pipe before it, in its own command, is shown — spelled right");
    n.end();
    is(n.push("Program rec"), "", "the start of a notice is held");
    is(n.push(`ieved termination signal: Broken pipe\r\n$ `), "$ ", "and dropped once its line is whole, with what follows shown");
    is(n.push("$ "), "$ ", "a prompt with no line end is shown at once");
    is(n.push("Progress 10%"), "Progress 10%", "and so is anything that cannot be a notice");
    is(n.push("Pro") + n.flush(), "Pro", "what was held is shown when let go");
    is(n.push(`say ${PIPE}\r\n`), `say ${PIPE}\r\n`, "a line that only mentions it is kept");
  }

  // ---- a Node error, as Node would print it ----
  // The runtime's node wraps a program's error in its loader's line and a
  // dozen frames of its own and the browser's (review M4).
  {
    const n = new RuntimeNotices();
    const at = (fn: string, line: number, col: number) => `    at ${fn} (eval at wasmer_napi_compile_function (http://x/vendor/wasmer/pkg/snippets/wasmer-napi-1/inline0.js:354:10), <anonymous>:${line}:${col})`;
    const out = n.push([
      "before",
      "Failed to execute builtin 'internal/main/run_main_module':",
      "ReferenceError: undefinedThing is not defined",
      at("f", 5, 3),
      at("Object.eval", 8, 1),
      at("Module._compile", 1807, 14),
      "    at http://x/vendor/wasmer/pkg/wasmer_sdk_js_bg.wasm:wasm-function[6457]:0x3f462c",
      "    at real (http://x/vendor/wasmer/pkg/wasmer_sdk_js.js:2871:20)",
      "Node.js v24.13.2",
      "",
    ].join("\r\n"));
    is(out, ["before", "ReferenceError: undefinedThing is not defined", "    at f (<anonymous>:2:3)", "    at Object.eval (<anonymous>:5:1)", "Node.js v24.13.2", ""].join("\r\n"), "a Node error keeps the program's frames at their own lines, and loses the runtime's");
    n.end();
    is(n.push("    at nothing.special (main.py:3)\r\n"), "    at nothing.special (main.py:3)\r\n", "and a frame that is not the runtime's is left alone");
    n.end();
    // A syntax error: a line past where it is, and the parser's fields after
    // it (review of 18 October, N3), arriving in two pieces.
    const parserAt = "    at pp$4.raise (http://x/vendor/wasmer/pkg/snippets/wasmer-napi-4dc4/acorn.mjs:3807:13)";
    const syntax = n.push(`SyntaxError: Unexpected token (3:8) {\r\n${parserAt}\r\n${parserAt}\r\n  pos: 69,\r\n  loc: Posi`) + n.push("tion { line: 3, column: 8 },\r\n  raisedAt: 70\r\n}\r\nNode.js v24.13.2\r\n");
    is(syntax, "SyntaxError: Unexpected token (2:8)\r\nNode.js v24.13.2\r\n", "a Node syntax error is said at its own line, without the parser's fields");
    const marked = problemsIn("SyntaxError: Unexpected token (2:8)\nNode.js v24.13.2\n", (p) => p, "app.js").map((p) => `${p.path}:${p.line}:${p.column} ${p.message}`).join(" | ");
    is(marked, "app.js:2:9 SyntaxError: Unexpected token", "and marked there, in the file node ran");
    // Only the runtime's: a tool that says one of its own has the right line,
    // and what follows it is its own too (review of 22 December).
    n.end();
    const babel = "SyntaxError: Unexpected token (12:4)\r\n    at Parser._raise (/workspace/node_modules/@babel/parser/lib/index.js:1:2)\r\n  12 | let b = ;\r\n}\r\n";
    is(n.push(babel), babel, "a syntax error a program prints itself keeps its line, and what is under it");
    is(n.push("SyntaxError: Unexpected token (12:4)\r\n") + n.flush(), "SyntaxError: Unexpected token (12:4)\r\n", "and one with nothing under it is shown, as it is");
    n.end();
    n.push(`SyntaxError: Unexpected token (3:8) {\r\n${parserAt}\r\n  pos: 69,\r\n`);
    n.end();
    is(n.push("}\r\n"), "}\r\n", "one cut off by ctrl-c takes nothing from the next command");
    const java = "Exception in thread \"main\" java.lang.RuntimeException\r\n\tat Module.run(Module.java:3)\r\n\tat Main.main(Main.java:5)\r\n";
    is(n.push(java), java, "a Java class called Module keeps its frames");
  }

  // ---- a document message too big for the relay ----
  // One over the relay's frame limit does not close the socket: the relay
  // stops reading it, and everything sent after goes nowhere. So it is never
  // sent, and the caller is told.
  {
    const peers = new Peers("ws://127.0.0.1:9/", "nowhere", { onMoved: () => {}, onPresence: () => {}, onDoc: () => {} });
    const before = peers.counts.docOut;
    is(peers.doc(1, DOC_UPDATE, new Uint8Array(MAX_DOC_MESSAGE)), false, "a document message over the relay's limit is not sent");
    is(peers.counts.docOut, before, "and is not counted as sent");
    is(peers.doc(1, DOC_UPDATE, new Uint8Array(1024)), true, "an ordinary one is");
    peers.close();
  }

  // ---- names ----
  is(/^[a-z]+-[a-z]+-[2-9a-hjkmnp-tv-z]{6}$/.test(mintName()), true, "a minted name fits the server's rule, and has none of the characters misread for another");
  is(mintName() !== mintName(), true, "two minted names differ");
  {
    // What keeps a pad nobody owns is that its name cannot be guessed. Every
    // character is among those drawn, at every place: 30^6, about 39 bits with
    // the words. In 2,000 names, one missing from a place by chance is one in
    // a billion billion billion.
    const tails = Array.from({ length: 2000 }, () => mintName().split("-")[2]!);
    is([0, 1, 2, 3, 4, 5].map((i) => new Set(tails.map((t) => t[i])).size).join(), "30,30,30,30,30,30", "each of a name's six characters is any of thirty");
    // 2^32 is sixteen over a multiple of 30: those are drawn again, or the
    // first sixteen characters would come up more than the rest.
    const draws = [2 ** 32 - 1, 2 ** 32 - 16, 29];
    is(pick("23456789abcdefghjkmnpqrstvwxyz", () => draws.shift()!), "z", "and no character more likely than another");
  }

  // ---- the store, over real http ----
  // A request the server never answers fails in time. It used to wait for
  // good, and every save and publish behind it in the page's queue with it.
  {
    const impatient = new Store("", () => null, 400);
    const began = performance.now();
    const err = await impatient.read("never-answers").then(() => null, (e: unknown) => e);
    is(
      err instanceof StoreError && /did not answer in time/.test(err.message) && performance.now() - began < 3000,
      true,
      `a store request the server never answers fails in time (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  {
    const impatient = new Store("", () => null, 400);
    const began = performance.now();
    const err = await impatient.read("stalls-its-body").then(() => null, (e: unknown) => e);
    is(
      err instanceof StoreError && /did not answer in time/.test(err.message) && performance.now() - began < 3000,
      true,
      `and so does one that answers and then stops sending (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const store = new Store();
  const name = mintName();
  const fresh = await store.read(name);
  is(fresh.exists, false, "a name nobody holds reads as free rather than 404");

  const seq1 = await store.write(name, [{ path: "main.py", content: "print(1)" }]);
  is(seq1, 1, "the first write is sequence 1");
  const loaded = await store.read(name);
  is(loaded.files["main.py"]?.content, "print(1)", "what was written comes back");
  is(loaded.exists, true, "and the pad now exists");

  const seq2 = await store.write(name, [{ path: "main.py", content: null }]);
  is(seq2, 2, "the sequence advances on every accepted write");
  is(Object.keys((await store.read(name)).files).length, 0, "a null content deletes");

  try {
    await store.write("api", [{ path: "x", content: "y" }]);
    fail("a reserved name was accepted");
  } catch (e) {
    is(e instanceof StoreError && e.status === 400, true, "a reserved name is refused");
  }

  // A read of the pad this page opened, after somebody else saved, brings
  // what they changed and not the rest — and comes out whole all the same.
  // Every save sent the whole pad to everybody else in the room.
  {
    const pad = mintName();
    const reader = new Store();
    const writer = new Store();
    const big = "x".repeat(200_000);
    await writer.write(pad, [{ path: "big.txt", content: big }, { path: "a.txt", content: "one" }, { path: "gone.txt", content: "bye" }]);
    const opened = await reader.read(pad, true);
    await writer.write(pad, [{ path: "a.txt", content: "two" }, { path: "gone.txt", content: null }, { path: "new.bin", content: btoa("\u0000\u0001"), encoding: "base64" }]);
    const sent: { since: string | null; bytes: number; kept: unknown }[] = [];
    const realFetch = window.fetch;
    window.fetch = async (input, init) => {
      const res = await realFetch(input, init);
      if (!init?.method && String(input).endsWith(`/api/pad/${pad}`)) {
        const text = await res.clone().text();
        sent.push({ since: new Headers(init?.headers).get("x-pad-since"), bytes: text.length, kept: (JSON.parse(text) as Pad).kept });
      }
      return res;
    };
    let again: Pad;
    try {
      again = await reader.read(pad, false, opened.seq);
    } finally {
      window.fetch = realFetch;
    }
    is(sent[0]?.since, `${opened.seq}.${opened.created_ms}`, "the reader says how far it has the pad, and which pad");
    is(JSON.stringify(sent[0]?.kept), JSON.stringify(["big.txt"]), "and is sent the names of what did not change");
    is((sent[0]?.bytes ?? Infinity) < 2_000, true, `and not the big file again (${sent[0]?.bytes} bytes)`);
    is(Object.keys(again.files).sort().join(","), "a.txt,big.txt,new.bin", "what was removed is gone, what was added is there");
    is(again.files["big.txt"]?.content === big && again.files["a.txt"]?.content === "two", true, "and every file reads as the pad holds it");
    is(again.files["new.bin"]?.encoding, "base64", "a binary one too");
    is("kept" in again || "since" in again, false, "with nothing to say it came in pieces");
    const whole = await new Store().read(pad);
    is(JSON.stringify(Object.entries(again.files).sort()), JSON.stringify(Object.entries(whole.files).sort()), "the same as a read of all of it");
  }

  // A save of a large file as what changed in it, against the text the relay
  // holds, named by its hash. Anything else it holds by then, it refuses.
  {
    const big = `${"line of text\n".repeat(2000)}end\n`;
    await store.write(name, [{ path: "big.txt", content: big }]);
    is(store.editsWork, true, "the relay says it takes edits");
    const base = await storedHash(big);
    await store.write(name, [{ path: "big.txt", content: null, base, edits: [{ at: 0, remove: 4, insert: "LINE" }] }]);
    const after = (await store.read(name)).files["big.txt"];
    is(after?.content, `LINE${big.slice(4)}`, "an edit against the stored text changes it, and only where it says");
    is(after?.hash, await storedHash(`LINE${big.slice(4)}`), "and the relay's hash is the one a browser works out");
    let stale = false;
    try {
      await store.write(name, [{ path: "big.txt", content: null, base, edits: [{ at: 0, remove: 4, insert: "XXXX" }] }]);
    } catch (e) {
      stale = e instanceof StoreError && e.stale;
    }
    is(stale, true, "an edit against a version the relay no longer holds is refused as stale");
    is((await store.read(name)).files["big.txt"]?.content.startsWith("LINE"), true, "and changes nothing");
  }

  // ---- a write too big for one request ----
  // A pad holds 200 MiB and a request carries 24, so an upload, a copy or a
  // large file goes in parts. Sizes are counted as the bytes JSON.stringify
  // writes, which is what the relay's limit counts.
  {
    const samples = ["", "plain", 'quote " back \\ slash', "tab\tnl\nctl\u0001\u001f", "é漢😀", "lone \ud800 high", "lone \udc00 low", "😀".repeat(50)];
    is(
      samples.every((t) => jsonBytes(t) === new TextEncoder().encode(JSON.stringify(t)).length),
      true,
      "a string's size as JSON is counted as JSON.stringify writes it",
    );
    const text = "ab\"é漢😀\n".repeat(500);
    const cut = pieces(text, 200);
    is(cut.join(""), text, "pieces put back together are the text");
    is(cut.every((p) => jsonBytes(p) <= 200), true, "and none is over its size");
    is(cut.every((p) => !/^[\udc00-\udfff]/.test(p)), true, "and none starts inside a character");
    // A file that is not text is base64, and is cut only between whole
    // groups of four: what has gone in so far is then always a file's first
    // bytes, which a reader can decode, and never text that `atob` refuses.
    const bytes = Uint8Array.from({ length: 2999 }, (_, i) => (i * 7 + 3) % 256);
    const b64 = toBase64(bytes);
    const quads = pieces(b64, 200, 4);
    is(quads.join("") === b64 && quads.length > 10 && quads.slice(0, -1).every((p) => p.length % 4 === 0 && jsonBytes(p) <= 200), true, "base64 is cut between whole groups of four");
    const sofar = quads.slice(0, 5).join("");
    is(fromBase64(sofar).every((v, i) => v === bytes[i]) && fromBase64(sofar).length === (sofar.length / 4) * 3, true, "so the parts so far decode to the file's first bytes");
    const binary = plan([{ path: "clip.bin", content: toBase64(Uint8Array.from({ length: 6000 }, (_, i) => i % 251)), encoding: "base64" }], 2048).filter((st) => st.changes[0]?.path === "clip.bin");
    is(
      binary.length > 3 && binary.slice(0, -1).every((st) => (st.changes[0]?.content ?? st.changes[0]?.edits?.[0]?.insert ?? "").length % 4 === 0),
      true,
      "and a file that is not text goes to the store in such parts",
    );

    const steps = plan(
      [
        { path: "a.txt", content: "a".repeat(100) },
        { path: "b.txt", content: "b".repeat(100) },
        { path: "big.txt", content: "c".repeat(5000) },
        { path: "z.txt", content: "z" },
      ],
      2048,
    );
    is(steps[0]?.changes.map((c) => c.path).join(","), "a.txt,b.txt", "small changes go together");
    const parts = steps.filter((st) => st.changes[0]?.path === "big.txt");
    is(parts.length > 1 && parts.slice(1).every((st) => st.follows), true, "a large file goes as a first part and parts that follow it");
    is(
      parts.slice(1).map((st) => st.changes[0]?.edits?.[0]?.at).join(","),
      parts.slice(0, -1).reduce<number[]>((ats, st, i) => [...ats, (ats[i - 1] ?? 0) + (st.changes[0]?.content ?? st.changes[0]?.edits?.[0]?.insert ?? "").length], []).join(","),
      "each part goes at the end of the ones before it",
    );
    is(steps.at(-1)?.changes[0]?.path, "z.txt", "and what comes after it, after it");

    // Against the relay, with requests made small enough that it all splits.
    const small = new Store();
    small.requestBytes = 16 * 1024;
    const puts: number[] = [];
    const realFetch = window.fetch;
    window.fetch = (input, init) => {
      if (init?.method === "PUT") puts.push(String(init.body).length);
      return realFetch(input, init);
    };
    try {
      const pad = mintName();
      const huge = `${"line \"quoted\" é 漢 😀 \\ tab\t\n".repeat(6000)}end`;
      const many = Array.from({ length: 30 }, (_, i) => ({ path: `many/${i}.txt`, content: `${i}`.repeat(2000) }));
      const binary = btoa("\u0000\u00ff".repeat(20000));
      await small.write(pad, [...many, { path: "huge.txt", content: huge }, { path: "logo.bin", content: binary, encoding: "base64" }]);
      const got = (await small.read(pad)).files;
      is(got["huge.txt"]?.content, huge, `a file bigger than a request arrives whole (${puts.length} requests)`);
      is(got["huge.txt"]?.hash, await storedHash(huge), "and the relay's hash is the whole file's");
      is(got["logo.bin"]?.content === binary && got["logo.bin"]?.encoding === "base64", true, "a binary file too");
      is(many.every((m) => got[m.path]?.content === m.content), true, "and every small file beside them");
      is(puts.every((n) => n <= 16 * 1024), true, `no request was over its size (largest ${Math.max(...puts)})`);
      // A paste bigger than a request, into a file the relay already has.
      const pasted = "pasted 😀 text\n".repeat(4000);
      puts.length = 0;
      await small.write(pad, [
        { path: "huge.txt", content: null, base: await storedHash(huge), edits: [{ at: 4, remove: 1, insert: pasted }] },
      ]);
      const after = `${huge.slice(0, 4)}${pasted}${huge.slice(5)}`;
      is((await small.read(pad)).files["huge.txt"]?.content, after, `a paste bigger than a request lands where it was made (${puts.length} requests)`);
    } finally {
      window.fetch = realFetch;
    }
  }

  // ---- typing merged with somebody else's work, hunk by hunk ----
  //
  // The typing went in as one replacement, from the first character typed to
  // the last; when somebody else had changed anything in between, the whole
  // of it went in beside theirs, original lines and all (audit of 17
  // October, DC-06). Each case as the text it leaves, through the edit
  // `carryOver` returns, which has to make the document exactly the merge.
  {
    const after = (shown: string, typed: string, doc: string) => applied(doc, carryOver(shown, typed, doc));
    is(after("A\nB\nC\n", "a\nB\nc\n", "A\nB!\nC\n"), "a\nB!\nc\n", "the audit's case: the first and last lines typed over, the middle changed by somebody else, all three kept, nothing twice");
    is(after("a\nb\nc\n", "a0\nb\nc\n", "a\nb\nc1\n"), "a0\nb\nc1\n", "an edit at the start here and one at the end there are both kept");
    is(after("a\nb\nc\n", "a\nb\nc1\n", "a0\nb\nc\n"), "a0\nb\nc1\n", "and the other way round");
    is(after("A B C", "a B c", "A B! C"), "a B! c", "a file of one line is merged by character");
    is(after("B\n", "Bx\n", "yB\n"), "yBx\n", "two edits to one line that do not meet are both kept");
    const deleted = after("1\n2\n3\n4\n", "1\n2\nx\n3\n4\n", "1\n4\n");
    is(deleted, "1\nx\n4\n", "a line typed inside lines somebody deleted is kept, and their deletion too");
    is(/[23]/.test(deleted), false, "and none of what they deleted comes back");
    is(carryOver("a\nb\n", "a\nB\n", "a\nB\n"), null, "the same change on both sides leaves nothing to do");
    is(after("a\nb\n", "a\nB\nmine\n", "x\na\nB\n"), "x\na\nB\nmine\n", "the same change and more on one side goes in once, with the more");
    is(after("ab", "aXb", "aXbY"), "aXbY", "the same character typed at one place on both sides goes in once");
    is(after("x = 1\n", "x = 2\n", "x = 3\n"), "x = 32\n", "two changes of the same character keep theirs, then what was typed — the original not at all");
    is(merge("keep this", "keep", "keep that"), "keep that", "a deletion over a word somebody changed removes none of theirs");

    // Far apart in a long file: the one edit spans them, and what lies
    // between is the document's, untouched.
    const rows = Array.from({ length: 20_000 }, (_, i) => `row ${i}\n`);
    const swap = (at: Record<number, string>) => rows.map((r, i) => at[i] ?? r).join("");
    is(
      after(rows.join(""), swap({ 3: "mine 3\n", 19_990: "mine 19990\n" }), swap({ 10_000: "theirs 10000\n" })),
      swap({ 3: "mine 3\n", 10_000: "theirs 10000\n", 19_990: "mine 19990\n" }),
      "edits 20,000 lines apart here, and one between them there, are all kept",
    );
    // Too many changes for the shortest-path comparison: half of 4,000
    // lines. The unchanged ones, each unique, hold the two sides together.
    const many = Array.from({ length: 4000 }, (_, i) => `line ${i}\n`);
    const half = many.map((l, i) => (i % 2 ? `changed ${i}\n` : l)).join("");
    is(
      merge(many.join(""), half, many.map((l, i) => (i === 2000 ? "theirs\n" : l)).join("")),
      many.map((l, i) => (i === 2000 ? "theirs\n" : i % 2 ? `changed ${i}\n` : l)).join(""),
      "a change to every other line of 4,000 here, and one line there, are both kept",
    );
    // An emoji changed on one side and a letter added on the other: no half
    // of one anywhere.
    is(merge("a👍b", "a🔥b", "a👍bc"), "a🔥bc", "an emoji changed here and a letter added there are both kept, the emoji whole");
    // A teammate's page saved the shared document with a line of this page's
    // half typed, and this page's save, refused as stale, merged its whole
    // line onto that: the line and its start, both (review of 28 October, N1).
    const N1 = "import time\n\ndef main():\n    x = 1\n    y = 2\n";
    const typedHere = "abcimport time\n\ndef main():\n    # other note\n    x = 1\n    y = 2\n";
    is(merge(N1, typedHere, "abcimport time\n\ndef main():\n    # oth    x = 1\n    y = 2\n"), typedHere, "a line half typed in a teammate's save goes in once, whole");
    is(merge(N1, "import time\n\ndef main():\n    # oth    x = 1\n    y = 2\n", typedHere.replace("abc", "")), typedHere.replace("abc", ""), "and the other way round, the store further on");
    is(merge("hello world\n", "hello wor\n", "hello w\n"), "hello w\n", "a deletion caught part way: the further one");
    is(merge("x = 1\n", "## opened\nx = 1\n", "def f():\n    return 42\nx = 1\n"), "def f():\n    return 42\n## opened\nx = 1\n", "two blocks put in at one place keep their line breaks");
    is(merge("a\nb\nc\n", "a\nNEW\nb\nc\n", "a\nB!\nc\n"), "a\nNEW\nB!\nc\n", "a line put in before a line somebody changed: both");
    // Two people each adding a line, one short enough for its letters to be
    // found in the other's in order: until 23 December that one was dropped.
    const both = (base: string, mine: string, theirs: string, label: string) => {
      const out = merge(base, base + mine, base + theirs);
      const lines = out.split("\n");
      is(lines.includes(mine.trimEnd()) && lines.includes(theirs.trimEnd()), true, `${label} — ${JSON.stringify(out)}`);
    };
    both("- milk\n", "- bread and butter\n", "- beer\n", "a line whose letters are all in the other's is kept beside it");
    both("a = 1\n", "x = 2\n", "max = 2\n", "and one that is the other's end");
    is(merge("a = 1\n", "a = 1\nprint(total)\n", "a = 1\nprint()\n"), "a = 1\nprint(total)\n", "but a line caught between its brackets goes in once");
    // What putBack writes when the pad already has the change: nothing.
    is(putBack(new Map([["p.txt", { base: "a\n", mine: "b\n" }]]), new Map([["p.txt", "b\n"]])).length, 0, "a file the pad already holds the change in is not written again");
  }

  // ---- two paths, one stream ----
  //
  // A frame has 32 bits to say which document it is, and the page filled them
  // with a hash of the path; these two names share one. The second file
  // opened took the first's place, and an update to either went into the
  // second (audit of 17 October, DC-09). Each message names its path now,
  // after the bytes, where a page from before never reads.
  {
    const one = "file-1ezsubx.txt";
    const other = "file-6yp6oj.txt";
    const stream = streamFor(one);
    is(streamFor(other), stream, "the audit's two names share a stream — the frame's 32 bits cannot tell them apart");
    const bytes = new Uint8Array([1, 2, 3, 0]);
    const read = readDoc(stream, docPayload(DOC_UPDATE, bytes, one));
    is(read?.path, one, "a message names its file");
    is(read?.kind === DOC_UPDATE && read.bytes.join() === bytes.join(), true, "with its kind and bytes as they were");
    is(readDoc(stream, docPayload(DOC_UPDATE, bytes, other))?.path, other, "and the other file's names the other, on the same stream");
    is(readDoc(stream, docPayload(DOC_UPDATE, bytes, "main.py")), null, "a message naming a file not on its stream is dropped");
    const unnamed = readDoc(stream, docPayload(DOC_WANT, bytes));
    is(unnamed?.path === null && unnamed.bytes.join() === bytes.join(), true, "one from a page that names nothing reads as it always did");
    is(readDoc(stream, docPayload(DOC_NONE, new Uint8Array(), one))?.path, one, "an empty answer names its file too");
    const overlong = docPayload(DOC_UPDATE, bytes, one);
    overlong[overlong.length - 3] = 200;
    is(readDoc(stream, overlong), null, "and one whose name does not fit is dropped");
    is(readDoc(streamFor("é.txt"), docPayload(DOC_UPDATE, bytes, "é.txt"))?.path, "é.txt", "a name beyond ASCII arrives whole");

    // A page from before reads Yjs's own encoding from the front and stops
    // where it ends; the name after it must change nothing there.
    const sent: [string, Uint8Array][] = [];
    const a = new DocSession(stream, one, { id: 1, name: "a" }, (kind, b) => sent.push([kind, b]));
    const b = new DocSession(stream, one, { id: 2, name: "b" }, () => {});
    a.seed("same\n");
    b.applyUpdate(docPayload(DOC_UPDATE, a.diffSince(b.stateVector()), one).subarray(1));
    is(b.contents(), "same\n", "an older page applies a named update as if it were not named");
    a.replace("same, typed\n");
    const update = sent.find(([kind]) => kind === "update")?.[1] ?? new Uint8Array();
    b.applyUpdate(docPayload(DOC_UPDATE, update, one).subarray(1));
    is(b.contents(), "same, typed\n", "and a keystroke");
    const vector = b.stateVector();
    is(a.diffSince(docPayload(DOC_WANT, vector, one).subarray(1)).join(), a.diffSince(vector).join(), "answers a named request as it would an unnamed one");
    a.setUser({ id: 1, name: "named" });
    const awareness = sent.filter(([kind]) => kind === "awareness").at(-1)?.[1] ?? new Uint8Array();
    b.applyAwareness(docPayload(DOC_AWARENESS, awareness, one).subarray(1));
    const seen = [...b.awareness.getStates().values()].some((s) => (s as { user?: { name?: string } }).user?.name === "named");
    is(seen, true, "and takes a named cursor's state");

    // What a page back in its room is sent, and asks back for, now that
    // nobody else asks for everything when it arrives (scaling.md, item 2).
    // Typing it did while away shows in its state, so a holder asks for it;
    // deleting does not, so it sends its deletions itself.
    is(b.behind(a.stateVector()), false, "a document in step is behind nothing");
    a.replace("same, typed, and typed away\n");
    is(b.behind(a.stateVector()), true, "one that missed typing sees it in the typist's state");
    b.applyUpdate(a.diffSince(b.stateVector()));
    is(b.behind(a.stateVector()) || b.contents() !== a.contents(), false, "and is in step once it asked");
    a.replace("same\n");
    is(b.behind(a.stateVector()), false, "a deletion missed shows in no state");
    b.applyUpdate(a.deletions());
    is(b.contents(), "same\n", "and comes with the deletions the page sends as it arrives");
    a.destroy();
    b.destroy();

    const peers = new Peers("ws://127.0.0.1:9/", "nowhere", { onMoved: () => {}, onPresence: () => {}, onDoc: () => {} });
    is(peers.doc(1, DOC_UPDATE, new Uint8Array(MAX_DOC_MESSAGE - 8), "a-long-enough-name.txt"), false, "a name counts toward the relay's limit");
    peers.close();
  }

  // ---- whether the runtime's bytes are fetched unasked ----
  //
  // Most people only edit, and the runtime is 15 of a first visit's 16.5 MB:
  // it comes by itself only on a connection that can spare it (App.prefetchSoon).
  {
    const fast = [{ transferSize: 600_000, duration: 300 }]; // 16 Mbit/s
    const slow = [{ transferSize: 600_000, duration: 2_400 }]; // 2 Mbit/s
    is(spareConnection({ saveData: true, effectiveType: "4g", downlink: 10 }, fast), false, "data saver on: never, however fast");
    is(spareConnection({ effectiveType: "3g", downlink: 10 }, fast), false, "a link the browser calls 3g: no");
    is(spareConnection({ effectiveType: "4g", downlink: SPARE_MBPS }, slow), true, "the browser's own estimate, when it has one, over this page's");
    is(spareConnection({ effectiveType: "4g", downlink: 1.5 }, fast), false, "and below the bar it says no");
    is(spareConnection(undefined, fast), true, "with no estimate (Safari, Firefox), a page that came fast: yes");
    is(spareConnection(undefined, slow), false, "and one that came slowly: no");
    is(spareConnection(undefined, [{ transferSize: 0, duration: 5 }]), true, "a page all from the cache is a return visit, whose runtime is cached too");
  }

  // ---- the seed's client id ----
  //
  // The 32-bit FNV-1a gave the audit's two names one id as contents: two
  // documents seeded from different text shared a client, exchanged updates
  // and stayed different, and nothing noticed (audit of 17 October, DC-09).
  {
    const one = "file-1ezsubx.txt";
    const other = "file-6yp6oj.txt";
    is(seedId(one) !== seedId(other), true, "two texts the 32-bit hash could not tell apart seed under different ids");
    is([one, other, ""].every((t) => Number.isSafeInteger(seedId(t)) && seedId(t) > 0), true, "an id is a positive whole number a JavaScript number holds exactly");
    // 64-bit FNV-1a of the UTF-16 units, done by BigInt, folded to 53 bits.
    const fnv = (text: string) => {
      let h = 0xcbf29ce484222325n;
      for (let i = 0; i < text.length; i++) h = ((h ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n) & 0xffffffffffffffffn;
      return h;
    };
    is(fnv("a"), 0xaf63dc4c8601ec8cn, "the reference gives FNV-1a 64's published value for \"a\"");
    const folded = (text: string) => Number((fnv(text) >> 53n) ^ (fnv(text) & ((1n << 53n) - 1n))) || 1;
    const texts = ["", "a", "foobar", one, other, "x = 1\né漢😀\r\n".repeat(50)];
    is(texts.every((t) => seedId(t) === folded(t)), true, "and the id is that hash, worked in 16-bit pieces");
    const a = new DocSession(1, "x.txt", { id: 1, name: "a" }, () => {});
    const b = new DocSession(1, "x.txt", { id: 2, name: "b" }, () => {});
    a.seed(one);
    b.seed(other);
    is(a.rootClient !== b.rootClient, true, "documents seeded with the two texts have different first inserts");
    is(a.foreignRoot(b.diffSince(new Uint8Array([0]))) !== null, true, "so one sees the other's as a second history, which it rejoins from");
    const c = new DocSession(1, "x.txt", { id: 3, name: "c" }, () => {});
    c.seed(one);
    a.applyUpdate(c.diffSince(new Uint8Array([0])));
    is(a.contents(), one, "and the same text seeded twice is still one insert");
    a.destroy();
    b.destroy();
    c.destroy();
  }

  await sh.close();

  await rt.close();
  report("DONE");
}

main().catch((e) => {
  fail(`${e?.message ?? e} | ${e?.cause?.message ?? ""}`);
  report("DONE");
});
