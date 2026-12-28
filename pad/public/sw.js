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
    const reading = (async () => {
      const file = download(path);
      const r = await file.begun();
      if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`);
      if (!r.ok) return {};
      const parts = [];
      for (let part; (part = await file.next()); ) parts.push(part);
      return JSON.parse(await new Blob(parts).text());
    })();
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

// So long with nothing arriving, for any file, is a connection that has died
// without saying so, as a laptop's does between networks. The runtime waits for its
// packages with no limit, and nothing at the terminal ends that wait, ctrl-c included.
//
// For any file: on a slow line one waits its turn behind another for longer than
// this, and is none the worse for it. And what was asked for is left to come, with
// the same asked for again beside it. For some hours of 27 December a file was judged
// by itself and begun again, and at 1.6 Mbit/s the first command never ran at all.
const STALLED = 15_000;
const TRIES = 5;
let heard = 0;

/** When nothing has arrived for so long, counted from now at the earliest. */
function silence() {
  const from = performance.now();
  let timer;
  const come = new Promise((done) => {
    const look = () => {
      const left = Math.max(heard, from) + STALLED - performance.now();
      if (left <= 0) done({ silent: true });
      else timer = setTimeout(look, left);
    };
    look();
  });
  return { come, over: () => clearTimeout(timer) };
}

/**
 * One of our files, a piece at a time, and asked for again beside itself where the
 * pieces stop. Again is from its start: what is counted here is the file, and what is
 * sent is compressed. Whichever brings something new is gone on with. After some tries
 * it is an error, which the runtime says, and the next command starts it from.
 */
function download(path) {
  let given = 0, tries = 0, failed = 0, first = null;
  let asked = [];
  const ask = () => {
    tries += 1;
    const stop = new AbortController();
    const one = { stop, seen: 0, reader: null, coming: null };
    one.coming = fetch(path, { signal: stop.signal }).then((res) => ({ one, res }), (error) => ({ one, error }));
    asked.push(one);
  };
  const only = (kept) => {
    for (const one of asked) if (one !== kept) one.stop.abort();
    asked = kept ? [kept] : [];
  };
  /** What comes first of any of them. */
  const news = async () => {
    const quiet = silence();
    try {
      return await Promise.race([...asked.map((one) => one.coming), quiet.come]);
    } finally {
      quiet.over();
    }
  };
  /** Goes on until there is an answer to the first of them, or with `piece` until there is more of the file. */
  const until = async (piece) => {
    if (!asked.length) ask();
    for (;;) {
      if (!piece && first) return first;
      const { silent, one, error, res, read } = await news();
      if (silent) {
        if (tries >= TRIES) {
          only(null);
          throw new Error(`nothing arrived of ${path}`);
        }
        ask();
        continue;
      }
      const short = read?.done && one.seen < given;
      const refused = first && res && !res.ok;
      if (error || short || refused) {
        asked = asked.filter((other) => other !== one);
        one.stop.abort();
        if (asked.length) continue;
        if (tries >= TRIES) throw error ?? new Error(`${path} came in part`);
        // One refused is refused at once.
        await new Promise((r) => setTimeout(r, 500 * ++failed));
        ask();
        continue;
      }
      heard = performance.now();
      if (res) {
        first ??= res;
        if (!res.ok) {
          only(null);
          return first;
        }
        one.reader = res.body.getReader();
      }
      if (read?.done) {
        only(null);
        return null;
      }
      one.coming = one.reader.read().then((next) => ({ one, read: next }), (e) => ({ one, error: e }));
      if (!read) continue;
      const known = given - one.seen;
      one.seen += read.value.length;
      if (one.seen <= given) continue;
      given = one.seen;
      tries = 1;
      failed = 0;
      only(one);
      return known > 0 ? read.value.subarray(known) : read.value;
    }
  };
  return { begun: () => until(false), next: () => until(true), stop: () => only(null) };
}

/** It as a body. A worker with nothing to answer is stopped, and the file with it. */
function body(file, event) {
  let over;
  event.waitUntil(new Promise((done) => (over = done)));
  return new ReadableStream({
    async pull(out) {
      try {
        const piece = await file.next();
        if (piece) return out.enqueue(piece);
        out.close();
      } catch (e) {
        out.error(e);
      }
      over();
    },
    cancel() {
      over();
      file.stop();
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
      const file = download(local);
      const res = await file.begun().catch(() => null);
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
      return new Response(body(file, event), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    })(),
  );
});
