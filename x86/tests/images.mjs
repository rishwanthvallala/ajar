#!/usr/bin/env node
// Images as they are on Docker Hub, and what programs in them should say. Each is fetched once:
//   node x86/tests/images.mjs [part of a name]        under Node
//   PAGE=1 node x86/tests/images.mjs […]              in a page; BROWSER as check.mjs has it
// Go's takes a minute and a half, and is left out unless it is asked for.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url)), file = (p) => readFileSync(here(`images/${p}`), "utf8"), only = process.argv[2] ?? "", { PAGE } = process.env;
const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const list = [
  ["debian", "debian:13-slim", "id -u; cat /etc/debian_version; su nobody -s /bin/sh -c 'id -un; cat /etc/shadow'; yes | head -1; ls -l /proc/self/exe | grep -c ls", /^0\n13\.\d+\nnobody\ncat: \/etc\/shadow: Permission denied\ny\n1\n$/],
  ["debian's processes", "debian:13-slim", "sleep 9 & readlink /proc/$!/exe; tr '\\0' ' ' < /proc/$!/cmdline; kill $!; wait $!; echo $?; echo a > /dev/stderr; echo b | cat /dev/stdin; mkfifo /tmp/f; (echo c > /tmp/f &); cat /tmp/f", /^\/usr\/bin\/sleep\nsleep 9 143\na\nb\nc\n$/],
  ["alpine", "alpine:3", "cat /etc/alpine-release; ps | grep -c sh; echo 'obase=16; 48879' | bc", /^3\.\d+\.\d+\n\d\nBEEF\n$/],
  ["busybox", "busybox", "echo $((6*7)) | md5sum; hostname", /^50a2fabfdd276f573ff97ace8b11c5f4 {2}-\npad\n$/],
  ["ubuntu", "ubuntu:24.04", ". /etc/os-release; echo $PRETTY_NAME; dpkg -s bash | grep Status; top -bn1 | grep -c ' top$'", /^Ubuntu 24\.04.*\nStatus: install ok installed\n1\n$/],
  ["fedora", "fedora:43", "cat /etc/fedora-release; rpm -q bash | cut -d- -f1", /^Fedora release 43.*\nbash\n$/],
  ["python: sockets, threads, timers, named pipes", "python:3.13-slim", `python3 -c ${q(file("sockets.py"))}`, /^b'300003 xyz' True\nb'300004 xyz' True\nb'300005 xyz' True\n\[Errno 111\] Connection refused\n\[Errno 101\] Network is unreachable\nb'fd' b'through a pipe'\nb'on' b'two!'\nby name\nb'hello \/there'\nticks True\n$/],
  ["python: files by way of memory, and a crash", "python:3.13-slim", `python3 -c ${q(file("mapped.py"))}`, /^b'\.\.hello\.\.'\nb'\.\.0123456789'\n-11\n$/],
  ["python: locks between processes, and SQLite by them", "python:3.13-slim", `python3 -u -c ${q(file("locks.py"))}`, /^held: 11\nlet go\nthen mine\n\(100, 1200\)\n$/],
  ["node", "node:22-slim", "node -e 'const h = require(\"http\").createServer((q, r) => r.end(\"hi \" + q.url)).listen(80, async () => { console.log(await (await fetch(\"http://localhost/x\")).text()); h.close(); process.exit() })'", /^hi \/x\n$/],
  ["ruby", "ruby:3-slim", "ruby -rjson -e 'puts JSON.generate({a: (1..10).sum}), 2**100'", /^\{"a":55\}\n1267650600228229401496703205376\n$/],
  ["perl", "perl:5-slim", "perl -e 'print join(q(,), map { $_ ** 2 } 1..5), qq(\\n)'", /^1,4,9,16,25\n$/],
  ["php", "php:8-cli-alpine", "php -r 'echo array_sum(range(1, 100)), json_encode([\"a\" => 1]), \"\\n\";'", /^5050\{"a":1\}\n$/],
  ["java starts", "eclipse-temurin:21-jre-alpine", "java -version 2>&1 | head -1", /^openjdk version "21\./],
  ["redis, and who asks it", "redis:8-alpine", "redis-server --save '' > /dev/null & until redis-cli ping > /dev/null 2>&1; do sleep .2; done; redis-cli set a 41; redis-cli incr a; redis-cli shutdown nosave; wait; echo down", /^OK\n42\ndown\n$/],
  ["nginx, and who asks it", "nginx:alpine", "nginx 2> /dev/null; until curl -s localhost > /dev/null; do sleep .2; done; curl -s localhost | grep '<title>'; nginx -s quit 2> /dev/null", /<title>Welcome to nginx!<\/title>\n$/],
  // Its server's processes share memory, and here each has its own yet: what one does the others do not see
  // So it is not its server that is asked. Eight programs at once, which is what WebKit has memories for with 12 GB
  ["postgres makes its files, and one process of it", "postgres:17", "echo 'select 6*7 as n, count(*) as c from pg_database' > /tmp/q; su postgres -c 'B=/usr/lib/postgresql/17/bin; $B/initdb -D /tmp/d -A trust > /dev/null && $B/postgres --single -D /tmp/d postgres < /tmp/q 2> /dev/null' > /tmp/o; grep -o '[nc] = \"[0-9]*' /tmp/o", /^n = "42\nc = "3\n$/],
  ["go (slow)", "golang:1.25-alpine", `cd /tmp; echo ${q(file("m.go"))} > m.go; go build -o m m.go && ./m`, /^and=2 bird=1 cat=1 dog=1 the=3 \ncaught: runtime error: index out of range \[7\] with length 3\nsum 122496513\n\{a:0 s:\} \{a:1 s:x\} \{a:2 s:xx\} \n5000050000\ntrue 0\.3333333333333333 1e\+100\n/],
];
let bad = 0;
async function check([name, image, command, want]) {
  const t = performance.now(), argv = PAGE ? [here("../page/check.mjs"), "", "1", `exec 2>&1; ${command}`] : [here("../host/run.mjs"), "/bin/sh", "-c", `exec 2>&1; ${command}`];
  const p = spawn(process.execPath, argv, { env: { ...process.env, IMAGE: image, ...(PAGE && { SHOW: "100000", QUIET: "1" }) }, stdio: ["ignore", "pipe", "pipe"] }); let text = "", said = "";
  p.stdout.on("data", (b) => { text += b; }); p.stderr.on("data", (b) => { said += b; });
  const late = setTimeout(() => p.kill("SIGKILL"), 1000 * +(process.env.SECS ?? (name.includes("slow") ? 240 : 90))); await new Promise((r) => p.on("close", r)); clearTimeout(late);
  // What is said by the host is no part of it
  const out = (PAGE ? text.slice(text.indexOf("\x01") + 1, text.lastIndexOf("\x02")) : text + said).split("\n").filter((l) => !l.startsWith("-- ")).join("\n"), err = out;
  const ok = want.test(err); if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}, ${((performance.now() - t) / 1000).toFixed(1)} s${ok ? "" : `: ${JSON.stringify((out || said || text).slice(-700))}`}`);
}
// Once for all of them: two that build at the same time take it from under each other
if (PAGE && !process.env.BUILT) { await (await import("../page/build.mjs")).make(); process.env.BUILT = "1"; }
const todo = list.filter(([n]) => only ? n.includes(only) : !n.includes("slow"));
await Promise.all(Array.from({ length: +(process.env.AT_ONCE ?? 3) }, async () => { for (let x; (x = todo.shift());) await check(x); }));
process.exit(bad ? 1 : 0);
