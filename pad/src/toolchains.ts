/**
 * Languages fetched the first time they are used, not on every visit.
 *
 * Each is a package of its own, and every one is heavy: a C compiler is 106 MB
 * as published, Go 273. Shipped with the rest, every first visit would carry
 * them for the few who write C, so each is installed into the sandbox when a
 * line first names one of its commands, or Run is pressed on a file it runs.
 *
 * A package installed into a running sandbox is seen only by processes the
 * sandbox starts afterwards — not the shell already open, not a `bash -c`
 * from it, nothing under /bin (measured on 12 October). So installing one
 * means a fresh shell, opened where the old one was and with what it had
 * exported: see `App.prepare`.
 *
 * The registry has no JVM, no javac, no gcc and no tcc. C is clang; Java and
 * C++ are packages of our own, built by pad/scripts/build-java.mjs and
 * build-cxx.mjs and answered for by the service worker. See docs/dev/pad.md,
 * "Languages on first use", "Java" and "C++".
 */

export interface Toolchain {
  /** What a person calls it. */
  name: string;
  /** The registry package, pinned with `=` as the shipped ones are. */
  pkg: string;
  /** The commands it provides; naming one installs it. */
  commands: readonly string[];
  /** Commands of other toolchains it runs itself, fetched with it. */
  with?: readonly string[];
  /** Roughly what a first use downloads, said before it starts. */
  mb: number;
  /** How Run runs a file of this kind, by extension. */
  runs?: Readonly<Record<string, (file: string) => string>>;
  /** Said once, when it arrives: what would otherwise look like a fault. */
  note?: string;
}

/** Names people type for a C compiler, and what each stands for here. */
export const CLANG_ALIASES = [
  ["gcc", "clang"],
  ["cc", "clang"],
] as const;

/** Names people type for a C++ compiler: each is tools/cxx.py, with ajar/cxx's clang 22. */
export const CXX_COMMANDS = ["clang++", "g++", "c++"] as const;

/** A path as one shell word, nothing in it expanded — `$`, backquotes, spaces. */
export const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const TOOLCHAINS: readonly Toolchain[] = [
  {
    // C. gcc and cc are scripts that run it (commands.ts), as on a Mac — there is no
    // gcc for this sandbox at all. Not C++: linked with wasm-ld's default
    // 64 KiB stack, it ran past it on the C++ standard library's headers.
    name: "C (clang)",
    pkg: "clang/clang@=0.160000.1",
    commands: ["clang", "clang-16", "lld", "wasm-ld", "llvm-ar", "llvm-nm", ...CLANG_ALIASES.map(([alias]) => alias)],
    mb: 106,
    runs: {
      c: (f) => `clang ${quoted(f)} -o /tmp/a.out && /tmp/a.out`,
    },
  },
  {
    // Ours: YoWASP's clang 22, one WASI module with an 8 MiB stack, and
    // wasi-sdk 34's libc++, built with C++ exceptions (build-cxx.mjs). Its
    // steps are run one at a time by tools/cxx.py, which the clang++, g++ and
    // c++ scripts run (commands.ts); what it builds is a WASI program.
    name: "C++ (clang 22)",
    pkg: "ajar/cxx@=1.0.0",
    commands: ["cxx-llvm", ...CXX_COMMANDS],
    mb: 20,
    runs: {
      cpp: (f) => `clang++ ${quoted(f)} -o /tmp/a.out && /tmp/a.out`,
      cc: (f) => `clang++ ${quoted(f)} -o /tmp/a.out && /tmp/a.out`,
      cxx: (f) => `clang++ ${quoted(f)} -o /tmp/a.out && /tmp/a.out`,
    },
  },
  {
    name: "Node.js",
    pkg: "wasmer/edgejs@=0.2.5",
    commands: ["node", "npm", "pnpm", "edgejs"],
    mb: 75,
    runs: {
      js: (f) => `node ${quoted(f)}`,
      mjs: (f) => `node ${quoted(f)}`,
    },
  },
  {
    name: "PHP",
    pkg: "php/php@=8.3.403",
    commands: ["php"],
    mb: 82,
    runs: { php: (f) => `php ${quoted(f)}` },
  },
  {
    name: "Go",
    pkg: "golang/go@=1.25.5-wasix-1",
    commands: ["go", "gofmt"],
    mb: 273,
    runs: { go: (f) => `go run ${quoted(f)}` },
  },
  {
    // Ours, not the registry's: Ristretto, a JVM written in Rust, with Amazon
    // Corretto 25's class library. javac is compiled by the page with javac
    // compiled to WebAssembly (javac/bridge.ts), or where that cannot run, by the
    // JDK's own javac interpreted in the sandbox. A file is run as `java
    // File.java` runs it anywhere, compiled first.
    name: "Java",
    pkg: "ajar/java@=1.0.0",
    commands: ["java", "javac"],
    // The package, 61, and the fast javac with its class library, 4.6.
    mb: 66,
    // Said only when the fast javac is not there (App.prepare).
    note: "javac compiles in the sandbox here, which takes several seconds; a compiled class runs in under one",
    runs: { java: (f) => `java ${quoted(f)}` },
  },
  {
    // Ours too, by the same script. Without a network: what `clone`, `fetch`
    // and `push` reach is another folder here.
    name: "git",
    pkg: "ajar/git@=2.51.2",
    // The last three are how git asks a repository in another folder for its commits.
    commands: ["git", "git-upload-pack", "git-receive-pack", "git-upload-archive"],
    with: ["less"],
    mb: 2,
    // sync.ts leaves `.git` out of the pad: where its history should live is
    // undecided (docs/open-points.md, "git in the pad").
    note: "commits are kept in this tab only, and go when the page is closed or reloaded; the files themselves are the pad's as ever. It has no network: no clone from a site, no push",
  },
  {
    // Ours: GNU make, built with the C library the pad's bash is
    // (scripts/runtime/tools.sh). What a makefile's recipes run is fetched
    // with it (`recipesIn`), as a script's commands are.
    name: "GNU make",
    pkg: "ajar/make@=4.4.1",
    commands: ["make", "gmake"],
    mb: 0.1,
  },
  {
    // GNU less, and `more`, which is less under that name.
    name: "less",
    pkg: "ajar/less@=668.0.0",
    commands: ["less", "more"],
    mb: 0.2,
  },
  {
    // Ours: mandoc, and Debian's pages for the commands here, for C's
    // functions and for git. `man` itself is tools/machine.py, which runs this.
    name: "man, with its pages",
    pkg: "ajar/man@=1.14.6",
    commands: ["man", "apropos", "whatis", "mandoc"],
    with: ["less"],
    mb: 6,
  },
  {
    name: "Lua",
    pkg: "ajar/lua@=5.4.7",
    commands: ["lua", "luac"],
    mb: 0.3,
    runs: { lua: (f) => `lua ${quoted(f)}` },
  },
  {
    name: "zsh",
    pkg: "ajar/zsh@=5.9.0",
    commands: ["zsh"],
    mb: 1,
    runs: { zsh: (f) => `zsh ${quoted(f)}` },
  },
  {
    name: "Perl",
    pkg: "ajar/perl@=5.42.0",
    commands: ["perl"],
    mb: 5,
    runs: { pl: (f) => `perl ${quoted(f)}` },
  },
  {
    name: "Vim",
    pkg: "ajar/vim@=9.1.1900",
    commands: ["vim", "vi", "view", "ex", "vimdiff"],
    mb: 6,
  },
  {
    // Its one command is called `repl`; there is no `clisp`. A file passed to
    // it crashes (exit 11), so Run is not offered for .lisp.
    name: "Common Lisp (clisp)",
    pkg: "selwynsimsek/clisp@=0.1.3",
    commands: ["repl"],
    mb: 4,
  },
];

/** Words that run the word after them: `time go build` uses go. */
const PREFIXES = new Set(["time", "exec", "command", "nohup", "env", "sudo", "nice", "builtin", "then", "do", "else", "if", "while", "until", "!", "{", "timeout", "xargs"]);

/** Their options that are followed by a value, which is not the word they run. */
const VALUED: Readonly<Record<string, RegExp>> = {
  env: /^-[uC]$/, exec: /^-a$/, nice: /^-n$/, sudo: /^-[ugpC]$/, timeout: /^-[ks]$/, xargs: /^-[adEILnPs]$/,
};

/** Where what opens just before `from` is closed: a `$(`'s bracket, past quotes and other brackets, or a backtick. */
function closing(line: string, from: number, tick: boolean): number {
  let depth = 1, quote = "";
  for (let i = from; i < line.length; i++) {
    const c = line[i]!;
    if (c === "\\" && quote !== "'") i++;
    else if (tick) {
      if (c === "`") return i;
    } else if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return line.length;
}

/**
 * The simple commands of a line, each as its words, past any `NAME=value` and
 * the words that only run the next one (with their options: `env -i node`,
 * `timeout -k 1 5 node`). Read as a shell reads it — quotes, backslashes and
 * comments — and into what a shell reads inside double quotes, `$(…)` and
 * backticks, and into the text given to `sh -c`.
 */
function simpleCommands(line: string): string[][] {
  const commands: string[][] = [];
  let within: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    commands.push(...within);
    words = [];
    within = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < line.length) word += line[++i];
      else if (c === "`" || (c === "$" && line[i + 1] === "(")) {
        const from = c === "`" ? i + 1 : i + 2;
        const to = closing(line, from, c === "`");
        within.push(...simpleCommands(line.slice(from, to)));
        i = to;
      } else word += c;
      continue;
    }
    if (c === "\\") {
      if (i + 1 < line.length) word += line[++i];
      inWord = true;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      continue;
    }
    if (c === "#" && !inWord) {
      // A comment, to the end of its line.
      const nl = line.indexOf("\n", i);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (c === "\n") {
      endCommand();
      continue;
    }
    if (/\s/.test(c)) {
      endWord();
      continue;
    }
    if (c === "$" && line[i + 1] === "(") {
      endCommand();
      i++;
      continue;
    }
    // A redirect's `&` — `2>&1`, `&>log` — is not a separator.
    if (c === "&" && (line[i - 1] === ">" || line[i - 1] === "<" || line[i + 1] === ">")) {
      word += c;
      inWord = true;
      continue;
    }
    if ("|&;()`".includes(c)) {
      endCommand();
      continue;
    }
    word += c;
    inWord = true;
  }
  endCommand();
  const out: string[][] = [];
  for (const command of commands) {
    let i = 0;
    for (;;) {
      while (i < command.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(command[i]!)) i++;
      const prefix = command[i];
      if (!prefix || !PREFIXES.has(prefix)) break;
      i++;
      // The prefix's own options: `env -i`, `nice -n10`, `nice -n 10`.
      while (command[i]?.startsWith("-")) i += VALUED[prefix]?.test(command[i]!) ? 2 : 1;
      // And how long, for `timeout`.
      if (prefix === "timeout") i++;
    }
    const rest = command.slice(i);
    if (!rest.length) continue;
    out.push(rest);
    if (SHELL.test(rest[0]!)) {
      const c = rest.findIndex((word, at) => at > 0 && /^-\w*c$/.test(word));
      if (c > 0 && rest[c + 1]) out.push(...simpleCommands(rest[c + 1]!));
    }
  }
  return out;
}

const SHELL = /^(.*\/)?(ba|z)?sh$/;

/**
 * The commands a line runs: the first word of each simple command in it. So
 * `echo 'hello; go run main.go'` runs `echo` and fetches nothing, where
 * splitting at every `;` fetched 273 MB of Go for it; and `"node" app.js` is
 * node (audit R5). Not a whole shell: what a script it runs names is found by
 * `scriptsIn`.
 */
export function commandsIn(line: string): string[] {
  return simpleCommands(line).map((words) => words[0]!.replace(/^.*\//, "")).filter(Boolean);
}

/**
 * A command without the text of its here-documents, which is what a program
 * is given and not what runs: `cat > app.sh <<'EOF'` over a line that says
 * `node app.js` runs `cat`. One given to a shell is kept, since that runs it.
 */
export function withoutHeredocs(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    kept.push(line);
    if (/(^|[\s;|&(])(ba)?sh\s*(-s\s*)?<<(?!<)/.test(line)) continue;
    for (const [, tab, delimiter] of line.matchAll(/(?<!<)<<(?!<)(-?)\s*\\?['"]?([\w.-]+)['"]?/g)) {
      while (++i < lines.length && (tab ? lines[i]!.replace(/^\t+/, "") : lines[i]) !== delimiter);
    }
  }
  return kept.join("\n");
}

/** The makefiles `make` with these words reads: every name it might, as only one is there. */
function makefilesIn(words: readonly string[]): string[] {
  let folder = "";
  const named: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const [, option, value] = /^(-C|-f|--directory=|--file=|--makefile=)(.*)$/.exec(words[i]!) ?? [];
    if (!option) continue;
    const what = value || words[++i];
    if (!what) break;
    if (option === "-C" || option === "--directory=") folder += `${what}/`;
    else named.push(what);
  }
  return (named.length ? named : ["GNUmakefile", "makefile", "Makefile"]).map((f) => (f.startsWith("/") ? f : folder + f));
}

/** Whether a file is one `make` reads, by its name. */
export const isMakefile = (path: string) => /(^|\/)(GNUm|[mM])akefile$|\.mk$/.test(path);

/**
 * What a makefile's recipes run, as lines of shell: `$(CC)` and the like as
 * what they stand for, and the compiler its built-in rules would run when it
 * names an object file and leaves the rest to them.
 */
export function recipesIn(text: string): string {
  const values = new Map([["CC", "cc"], ["CXX", "g++"], ["MAKE", "make"], ["RM", "rm -f"]]);
  const lines = text.replace(/\\\n/g, " ").split("\n");
  for (const line of lines) {
    const [, name, value] = /^\s*(?:export\s+|override\s+)?([\w.-]+)\s*(?:\?|::?|)=\s*(.*?)\s*(?:#.*)?$/.exec(line) ?? [];
    if (name && !line.startsWith("\t")) values.set(name, value!);
  }
  const expand = (s: string, depth = 0): string =>
    depth > 5 ? s : s.replace(/\$[({]([\w.-]+)[)}]/g, (_, name: string) => expand(values.get(name) ?? "", depth + 1)).replace(/\$\$/g, "$");
  const recipes = lines
    .flatMap((line) => (line.startsWith("\t") ? [line] : [/^[^#=]*:[^=;]*;(.*)$/.exec(line)?.[1] ?? ""]))
    .map((line) => expand(line.replace(/^[\s@+-]+/, "")))
    .filter(Boolean);
  if (/\.o\b/.test(text)) {
    if (/\.(cpp|cc|cxx)\b|\bCXX/.test(text)) recipes.push(values.get("CXX")!);
    else recipes.push(values.get("CC")!);
  }
  return recipes.join("\n");
}

/**
 * The files a line runs as shell scripts: `./build.sh`, `bash build.sh`,
 * `source env.sh`. What they in turn run is not on the line, and is as much
 * what it needs — a script that said `node app.js` found no node.
 *
 * Only what is run. A path anywhere on the line was taken until 23 December,
 * and `cat ./README.md`, whose text says `go run main.go`, fetched 273 MB of
 * Go to show it.
 */
export function scriptsIn(line: string): string[] {
  const found: string[] = [];
  for (const [command, ...rest] of simpleCommands(line)) {
    if (command === "make" || command === "gmake") {
      found.push(...makefilesIn(rest));
      continue;
    }
    const shell = SHELL.test(command!);
    if (!shell && command !== "source" && command !== ".") {
      if (command!.includes("/")) found.push(command!);
      continue;
    }
    if (shell && rest.some((word) => /^-\w*c$/.test(word))) continue;
    let i = 0;
    while (/^[-+]/.test(rest[i] ?? "")) i += /^[-+]\w*o$/.test(rest[i]!) ? 2 : 1;
    const file = rest[i] === "<" ? rest[i + 1] : rest[i]?.replace(/^<(?!<)/, "");
    if (file && !/^[<>&]/.test(file)) found.push(file);
  }
  return [...new Set(found)];
}

/** What the `#!` lines in a text have a script run by: zsh, of `#!/usr/bin/env zsh`. */
export function interpretersIn(text: string): string[] {
  return [...text.matchAll(/#![ \t]*([\w./+-]+)(?:[ \t]+(?:-S[ \t]+)?([\w./+-]+))?/g)]
    .map(([, program = "", argument = ""]) => (program.endsWith("/env") ? argument : program).split("/").pop()!)
    .filter(Boolean);
}

/** The toolchains a line needs that are not installed yet, in the order it names them. */
export function neededBy(line: string, installed: ReadonlySet<string>): Toolchain[] {
  const needed: Toolchain[] = [];
  const need = (command: string) => {
    const t = TOOLCHAINS.find((c) => c.commands.includes(command));
    if (!t || needed.includes(t)) return;
    if (!installed.has(t.pkg)) needed.push(t);
    t.with?.forEach(need);
  };
  for (const command of commandsIn(line)) need(command);
  // `git help commit` and `git commit --help` are git's to answer, with `man`.
  if (simpleCommands(line).some(([git, ...rest]) => git === "git" && (/^help .+/.test(rest.join(" ")) || rest.indexOf("--help") > 0))) need("man");
  return needed;
}

/** The toolchain Run uses for a file, and the line it runs it with. */
export function runnerFor(path: string): { toolchain: Toolchain; line: string } | null {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  for (const toolchain of TOOLCHAINS) {
    const run = toolchain.runs?.[ext];
    if (run) return { toolchain, line: run(path) };
  }
  return null;
}
