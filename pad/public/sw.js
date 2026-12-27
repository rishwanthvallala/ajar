// Serves the pinned wasm packages from this origin instead of Wasmer's CDN.
//
// The SDK has no registry override and cannot decode in-memory WEBC in the
// browser — `packages.load(bytes)` fails with `FeatureNotEnabled {
// "authoring" }`. So the packages are fetched by registry name as usual, and
// this rewrites the requests on their way out.
//
// A service worker rather than a patched `fetch`, because the SDK does its
// downloading inside workers, which have their own globals. This is the one
// interception point that covers the page and everything it spawns.
//
// What it buys: Wasmer's CDN sends `.webc` with no content encoding at all, so
// python is 58.9 MB on the wire. The same file from here, behind zstd, is
// roughly a quarter of that — and immutable caching makes any later visit free.
//
// Anything not in the manifest passes straight through. A package we forgot to
// mirror still works, just slowly, which is the right way round.
//
// The registry is answered from here too. The runtime asks registry.wasmer.io
// where each package is, eleven times on every start, one after another — and
// when that failed, as it did from one network in three runs of eight on 2
// October, the terminal said so and Run never answered. fetch-packages.mjs
// records the answers with the bytes; a package it did not record still asks.

const MANIFEST = "/packages/manifest.json";
const ANSWERS = "/packages/registry.json";
// Packages of our own, which no registry has: Java (build-java.mjs), C++
// (build-cxx.mjs), and bash and the programs built here (runtime/build.sh).
// Their answers and files, from one file, under a host nothing else answers
// for. Our bash is there under the registry's name for its own too, which
// python depends on, so this file is asked before what was recorded.
const OWN = "/packages/own.json";
const OWN_HOST = "https://packages.ajar.invalid/";

// Each read once. One that fails is read again by whatever asks next: kept
// as nothing, a 429 or a dropped connection on the first visit meant packages
// from the CDN, and no Java or C++ at all, for as long as this worker lived.
// One that is not there — a build with no mirror — is an answer.
const read = new Map();
function json(path) {
  if (!read.has(path)) {
    const reading = soon(async (signal) => {
      const r = await fetch(path, { signal });
      if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`);
      return r.ok ? r.json() : {};
    });
    read.set(path, reading);
    reading.catch(() => read.delete(path));
  }
  return read.get(path).catch(() => ({}));
}
const map = () => json(MANIFEST);
const recorded = () => json(ANSWERS);
const ours = () => json(OWN);

self.addEventListener("install", (event) => {
  // Active immediately rather than after the next navigation: the page that
  // registers this is the page about to download 60 MB.
  event.waitUntil(Promise.all([map(), recorded(), ours()]).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/**
 * The one version a dependency may resolve to.
 *
 * A package names what it depends on as a range — bash asks for
 * `wasmer/coreutils@^1.0.19` — and the SDK takes the newest version the
 * registry lists in it. So when Wasmer published coreutils 1.0.26 and 1.0.27,
 * every visitor moved to 1.0.27 without a deploy, from Wasmer's CDN because
 * the mirror had never seen it. The next release would have done the same.
 *
 * The packages the page asks for are pinned in runtime.ts with `=`. A
 * dependency cannot be pinned there — bash resolves its own range whatever
 * else is installed — so it is pinned here, where the SDK asks the registry
 * which versions exist: the answer lists only this one. Changing a version
 * here means running fetch-packages.mjs, which records through this worker.
 *
 * 1.0.27 and not the 1.0.25 it replaced, though that was 1.2 MB on the wire
 * against 2.8. Measured on 28 September: with 1.0.25 the browser check hung
 * on a python command near its end in 11 runs out of 11; with 1.0.27, and the
 * same worker passing every answer through, it finished in all 7.
 */
const PINS = {
  "wasmer/coreutils": "1.0.27",
};
const REGISTRY = "https://registry.wasmer.io/graphql";

/** The package a registry lookup asks about, or null for any other query. */
async function packageOf(request) {
  try {
    return /getPackage\(name: "([^"]+)"\)/.exec(JSON.parse(await request.clone().text()).query)?.[1] ?? null;
  } catch {
    // Not a query this knows how to read; pass it through untouched.
    return null;
  }
}

/** The recorded answer for a lookup, or the registry's, pinned. */
async function lookup(request) {
  const name = await packageOf(request);
  const known = name && ((await ours()).answers?.[name] ?? (await recorded())[name]);
  if (known) {
    answered += 1;
    return new Response(JSON.stringify(known), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return pinned(request, name);
}

/** The registry's answer, with a pinned package's other versions left out. */
async function pinned(request, name) {
  const res = await fetch(request);
  const version = name && PINS[name];
  if (!version || !res.ok) return res;
  const body = await res.clone().json().catch(() => null);
  const versions = body?.data?.getPackage?.versions;
  if (!Array.isArray(versions)) return res;
  const kept = versions.filter((v) => v.version === version);
  // A pin the registry no longer has would leave nothing to resolve. Floating
  // is worse than pinned and better than broken, and app-check says so.
  if (kept.length === 0) return res;
  body.data.getPackage.versions = kept;
  pinnedCount += 1;
  return new Response(JSON.stringify(body), {
    status: res.status,
    statusText: res.statusText,
    headers: { "Content-Type": "application/json" },
  });
}

let intercepted = 0;
let mirrored = 0;
let pinnedCount = 0;
let answered = 0;

self.addEventListener("message", (event) => {
  // A page loaded past its worker, as Shift-reload does, is not this one's
  // until it is claimed, and `activate` has been and gone.
  if (event.data === "claim") event.waitUntil(self.clients.claim());
  if (event.data === "stats") {
    event.source?.postMessage({ intercepted, mirrored, pinned: pinnedCount, answered });
  }
});

// So long with nothing arriving is a connection that has died without saying so,
// as a laptop's does between networks. The runtime waits for its packages with
// no limit, and nothing at the terminal ends that wait, ctrl-c included.
const STALLED = 15_000;
const TRIES = 4;

/** What `ask` promises, given up on, and its request with it, if nothing comes. */
async function soon(ask, stop = new AbortController()) {
  let timer;
  const late = new Promise((_, no) => {
    timer = setTimeout(() => {
      no(new Error("nothing arrived"));
      stop.abort();
    }, STALLED);
  });
  try {
    return await Promise.race([ask(stop.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A file's bytes, asked for again where they stop coming, and gone on with from
 * there. From the start, over the wire: what is counted here is the file, and
 * what is sent is compressed. After some tries with nothing new it is an error,
 * which the runtime says and the next command starts it from.
 */
function unstalled(file, res, event) {
  let reader = res.body.getReader();
  let given = 0, seen = 0, tries = 0;
  let over;
  // A worker with nothing to answer is stopped, and the file with it.
  event.waitUntil(new Promise((done) => (over = done)));
  return new ReadableStream({
    async pull(out) {
      for (;;) {
        try {
          reader ??= await soon(async (signal) => {
            const again = await fetch(file, { signal });
            if (!again.ok) throw new Error(`HTTP ${again.status}`);
            return again.body.getReader();
          });
          const { done, value } = await soon(() => reader.read());
          if (done) {
            over();
            return out.close();
          }
          const from = given - seen;
          seen += value.length;
          if (seen <= given) continue;
          given = seen;
          tries = 0;
          return out.enqueue(from > 0 ? value.subarray(from) : value);
        } catch (e) {
          reader?.cancel().catch(() => {});
          reader = null;
          seen = 0;
          if (++tries > TRIES) {
            over();
            return out.error(e);
          }
          // A connection refused is refused at once.
          await new Promise((r) => setTimeout(r, 500 * tries));
        }
      }
    },
    cancel(why) {
      over();
      return reader?.cancel(why);
    },
  });
}

self.addEventListener("fetch", (event) => {
  const url = event.request.url;
  if (url === REGISTRY && event.request.method === "POST") {
    event.respondWith(lookup(event.request));
    return;
  }
  if (!url.startsWith("https://cdn.wasmer.io/") && !url.startsWith(OWN_HOST)) return;
  intercepted += 1;
  event.respondWith(
    (async () => {
      const local = (await map())[url] ?? (await ours()).files?.[url];
      if (!local) return fetch(event.request);
      const res = await soon((signal) => fetch(local, { signal })).catch(() => null);
      // A mirror that 404s, or cannot be reached, must not break the app —
      // fall back to the origin it was mirroring rather than failing the
      // request.
      if (!res?.ok) return fetch(event.request);
      mirrored += 1;

      // Strip the encoding headers before handing this back.
      //
      // `fetch` has already decompressed the body by the time it reaches us,
      // but `Content-Encoding` and `Content-Length` still describe the
      // compressed form. The SDK does its own HTTP decoding inside wasm, sees
      // the header, and tries to decompress bytes that are already plain —
      // failing with "zstd content-encoding is not supported on wasm32", which
      // reads like a server misconfiguration and is the opposite.
      //
      // Stripping them is what lets the wire stay compressed: the transfer is
      // 16 MB of zstd, and what the SDK receives is the 72 MB it expects.
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(unstalled(local, res, event), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    })(),
  );
});
