// Minimal client-side implementation of the ajar wire format, for tests.
// Mirrors crates/ajar-proto/src/lib.rs.

import { spawn } from "node:child_process";

export const HEADER_LEN = 9;
export const CH_CONTROL = 0x01;
export const CH_PTY = 0x02;
export const CH_FS = 0x03;
export const CH_PRESENCE = 0x04;
export const CH_DOC = 0x05;
export const CH_STORE = 0x06;
export const SNAPSHOT_STREAM = 1;

/** First byte of a binary payload on the doc channel. */
export const DOC_UPDATE = 0x01;
export const DOC_AWARENESS = 0x02;
export const TARGET_ALL = 0;
export const STREAM_CONTROL = 0;

const enc = new TextEncoder();
const dec = new TextDecoder();

// ------------------------------------------------------------------ sealing

const NONCE_LEN = 12;
const DIR_HOST_TO_GUEST = 0xa1;
const DIR_GUEST_TO_HOST = 0xa2;

/** Mirrors `Channel::is_encrypted` on the Rust side. */
export const isEncrypted = (channel) =>
  channel === CH_PTY || channel === CH_FS || channel === CH_DOC || channel === CH_PRESENCE;

export async function importKey(b64url) {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const raw = Buffer.from(padded + "=".repeat((4 - (padded.length % 4)) % 4), "base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(key, frame, direction) {
  if (!isEncrypted(frame.channel)) return frame;
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: authenticatedHeader(frame, direction) },
      key,
      frame.payload,
    ),
  );
  const payload = new Uint8Array(NONCE_LEN + ct.length);
  payload.set(nonce, 0);
  payload.set(ct, NONCE_LEN);
  return { ...frame, payload };
}

async function open(key, frame, direction) {
  if (!isEncrypted(frame.channel)) return frame;
  if (frame.payload.length < NONCE_LEN) return null;
  try {
    const plain = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: frame.payload.subarray(0, NONCE_LEN),
          additionalData: authenticatedHeader(frame, direction),
        },
        key,
        frame.payload.subarray(NONCE_LEN),
      ),
    );
    return { ...frame, payload: plain };
  } catch {
    return null;
  }
}

function authenticatedHeader(frame, direction) {
  const out = new Uint8Array(HEADER_LEN + 1);
  const view = new DataView(out.buffer);
  out[0] = direction;
  out[1] = frame.channel;
  view.setUint32(2, frame.streamId, true);
  view.setUint32(6, frame.target, true);
  return out;
}

/**
 * Pull the session id and key out of whatever the agent printed.
 *
 * The key rides in the link's fragment, which is exactly why a browser never
 * sends it to the relay.
 */
export async function linkOf(agent, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("agent never printed a link")), timeoutMs);
    const poll = setInterval(() => {
      // The panel draws with escape sequences; the plain banner has none.
      const plain = agent.output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
      const m = plain.match(/\/j\/([a-z0-9-]+)(?:#k=([A-Za-z0-9_-]+))?/i);
      if (m) {
        clearInterval(poll);
        clearTimeout(t);
        resolve({ session: m[1], key: m[2] ?? null });
      }
    }, 25);
  });
}

export function encode({ channel, streamId = STREAM_CONTROL, target = TARGET_ALL, payload }) {
  const out = new Uint8Array(HEADER_LEN + payload.length);
  const view = new DataView(out.buffer);
  out[0] = channel;
  view.setUint32(1, streamId, true);
  view.setUint32(5, target, true);
  out.set(payload, HEADER_LEN);
  return out;
}

export function decode(buf) {
  const bytes = new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    channel: bytes[0],
    streamId: view.getUint32(1, true),
    target: view.getUint32(5, true),
    payload: bytes.subarray(HEADER_LEN),
  };
}

export const json = (channel, msg) =>
  encode({ channel, payload: enc.encode(JSON.stringify(msg)) });

export const text = (bytes) => dec.decode(bytes);

// ------------------------------------------------------------------ harness

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitForHealth(httpBase, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${httpBase}/healthz`);
      if (r.ok) {
        // Healthy — but whose health? Something already on the port answers
        // too, while the relay this run started has died for want of it, and
        // every result after is about a different binary. Said, not assumed.
        await sleep(200);
        const dead = started.find((p) => /relay/.test(p.label) && p.exitCode !== null && !p.killedOnPurpose);
        if (dead) throw new Error(`${dead.label} exited at start — is something else on its port?\n${dead.output.slice(-600)}`);
        return true;
      }
    } catch (e) {
      if (/exited at start/.test(e.message)) throw e;
    }
    await sleep(100);
  }
  throw new Error(`relay at ${httpBase} never became healthy`);
}

/** A guest that speaks the protocol, accumulating what it sees. */
export class Guest {
  constructor(wsUrl, session, name, key = null) {
    this.wsUrl = wsUrl;
    this.session = session;
    this.name = name;
    /** Overridable: some tests need to speak as the host. */
    this.role = "guest";
    /** base64url session key, or null for an unencrypted session. */
    this.keyText = key;
    this.key = null;
    // Sealing is asynchronous and terminal bytes must keep their order, so
    // both directions run through their own chain.
    this.outChain = Promise.resolve();
    this.inChain = Promise.resolve();
    /** Frames waiting for a live socket and a known identity. Unsealed. */
    this.pending = [];
    this.reset();
  }

  reset() {
    this.participantId = null;
    this.ptys = new Map(); // ptyId -> accumulated text
    this.closedPtys = new Set(); // said closed by the host: what comes for one after is dropped
    this.ptyMessages = []; // json on the pty channel, in order
    this.control = [];
    this.presence = [];
    this.roster = []; // people, from the host's encrypted roster
    this.store = []; // store messages, in order
    this.snapshot = null; // sealed bytes of the stored copy
    this.fs = []; // every fs message, in order
    this.fsBytes = new Map(); // stream id -> bytes that came on it
    this.docMessages = []; // json on the doc channel
    this.onDoc = null; // (streamId, kind, bytes) for binary doc frames
    this.tree = new Map(); // path -> entry, kept current by patches
    this.contents = new Map(); // path -> content message
  }

  /** Fold an fs message into the mirrored tree, the way a real client does. */
  applyFs(msg) {
    this.fs.push(msg);
    if (msg.t === "tree") {
      this.tree = new Map(msg.entries.map((e) => [e.path, e]));
    } else if (msg.t === "patch") {
      for (const e of [...msg.added, ...msg.changed]) this.tree.set(e.path, e);
      for (const p of msg.removed) this.tree.delete(p);
    } else if (msg.t === "content" || msg.t === "read_error") {
      this.contents.set(msg.path, msg);
    }
  }

  sawFs(predicate) {
    return this.fs.some(predicate);
  }

  async connect() {
    if (this.keyText && !this.key) this.key = await importKey(this.keyText);
    // A new socket starts with new chains. Carrying them over lets a promise
    // belonging to a dead connection order — or block — the live one.
    this.outChain = Promise.resolve();
    this.inChain = Promise.resolve();
    return new Promise((resolve, reject) => {
      // Headers only when a check sets them — a cookie, for a pad's owner.
      // Node's WebSocket takes them where a browser's never could.
      const ws = this.headers
        ? new WebSocket(this.wsUrl, { headers: this.headers })
        : new WebSocket(this.wsUrl);
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.onopen = () => {
        // Straight onto the socket rather than through `send`. The hello is
        // what *earns* a participant id, and a peer stamps every other frame
        // with exactly that id — so routing this one through the queue would
        // park it waiting for the reply it is supposed to cause. The browser
        // client writes its hello on the same raw path, for the same reason.
        this.ws.send(
          json(CH_CONTROL, {
            t: "hello",
            session: this.session,
            role: this.role,
            // A pad link's code, the way the page sends it.
            ...(this.code ? { code: this.code } : {}),
            // The key an agent opens its session with, for tests that speak
            // as one.
            ...(this.hostKey ? { host_key: this.hostKey } : {}),
            // A tab's own secret, which a locked session takes back.
            ...(this.resume ? { resume: this.resume } : {}),
          }),
        );
      };

      ws.onmessage = (ev) => {
        const raw = decode(ev.data);
        if (this.key) {
          this.inChain = this.inChain
            .then(async () => {
              const f = await open(this.key, raw, DIR_HOST_TO_GUEST);
              if (f) this.dispatch(f, resolve, reject);
            })
            // Same reason as the browser client: a rejection here would gate
            // every later frame and the handshake would hang with the socket
            // wide open.
            .catch((e) => console.warn("dropping inbound frame:", e.message));
        } else {
          this.dispatch(raw, resolve, reject);
        }
      };

      // The relay hands out a fresh participant id on every join, and it
      // refuses a content frame stamped with any other. Forgetting the old
      // one is what makes reusing this object across a drop safe — the
      // browser client reuses its `Connection` exactly this way.
      ws.onclose = () => {
        // Only for the socket we are actually on. A close arriving late from
        // the previous one would otherwise wipe the identity just issued.
        if (this.ws !== ws) return;
        this.participantId = null;
      };

      ws.onerror = () => reject(new Error("guest websocket errored"));
      setTimeout(() => reject(new Error("guest handshake timed out")), 10_000);
    });
  }

  dispatch(f, resolve, reject) {
    try {
        if (f.channel === CH_CONTROL) {
          const msg = JSON.parse(text(f.payload));
          this.control.push(msg);
          if (msg.t === "welcome") {
            this.participantId = msg.participant_id;
            this.flushPending();
            // The relay has no names. Introduce ourselves on the encrypted
            // channel, exactly as the browser client does.
            if (this.role !== "host") {
              this.send(json(CH_PRESENCE, { t: "iam", name: this.name, ...(this.resume ? { resume: this.resume } : {}) }));
            }
            resolve(this);
          } else if (msg.t === "error") {
            reject(new Error(`${msg.code}: ${msg.message}`));
          }
          return;
        }
        if (f.channel === CH_PTY) {
          if (f.streamId === STREAM_CONTROL) {
            const msg = JSON.parse(text(f.payload));
            this.ptyMessages.push(msg);
            if (msg.t === "opened" && !this.ptys.has(msg.pty_id)) {
              this.ptys.set(msg.pty_id, "");
            }
            if (msg.t === "closed") {
              this.ptys.delete(msg.pty_id);
              this.closedPtys.add(msg.pty_id);
            }
          } else if (!this.closedPtys.has(f.streamId)) {
            // A shell's last bytes can come after the host has said its
            // terminal is closed — on Linux, bash's parting newline and
            // prompt. The page drops bytes for a tab it has not got; taken
            // here, they made a closed terminal one this guest had again.
            this.ptys.set(f.streamId, (this.ptys.get(f.streamId) ?? "") + text(f.payload));
          }
          return;
        }
        if (f.channel === CH_DOC) {
          if (f.streamId === STREAM_CONTROL) {
            this.docMessages.push(JSON.parse(text(f.payload)));
          } else if (this.onDoc && f.payload.length > 0) {
            this.onDoc(f.streamId, f.payload[0], f.payload.subarray(1));
          }
          return;
        }
        if (f.channel === CH_STORE) {
          if (f.streamId === SNAPSHOT_STREAM) this.snapshot = f.payload;
          else this.store.push(JSON.parse(text(f.payload)));
          return;
        }
        if (f.channel === CH_FS) {
          // Stream 0 is JSON; any other is bytes of a download, or of a file
          // asked for to look at.
          if (f.streamId !== STREAM_CONTROL) {
            const had = this.fsBytes.get(f.streamId) ?? new Uint8Array();
            const next = new Uint8Array(had.length + f.payload.length);
            next.set(had);
            next.set(f.payload, had.length);
            this.fsBytes.set(f.streamId, next);
            return;
          }
          this.applyFs(JSON.parse(text(f.payload)));
          return;
        }
        if (f.channel === CH_PRESENCE) {
          const msg = JSON.parse(text(f.payload));
          this.presence.push(msg);
          if (msg.t === "roster") this.roster = msg.people;
        }
    } catch (e) {
      // Usually a frame we have no key for. Dropping it is what a real
      // client does; throwing here would take the whole test down.
      this.undecodable = (this.undecodable ?? 0) + 1;
    }
  }

  /**
   * Rejoin on the *same* object, the way the browser does after a blip.
   * Deliberately not a fresh `Guest`: the bug this guards against is state
   * carried across the drop, which a new object cannot have.
   */
  async reconnect() {
    try {
      this.ws?.close();
    } catch {}
    await this.connect();
    return this;
  }

  /**
   * Accepts an encoded frame, as the older call sites produce.
   *
   * Mirrors `Connection.send` in the browser client, including the part that
   * matters most: a frame that cannot go out yet waits here *unsealed*, and
   * is stamped with the sender id only at the moment it actually leaves. A
   * client that stamped on the way into the queue would put the identity from
   * the previous socket on everything typed during a blip.
   */
  send(bytes) {
    this.queueOut(decode(bytes.buffer ? bytes : new Uint8Array(bytes)));
  }

  queueOut(frame) {
    this.outChain = this.outChain
      .then(() => this.sendNow(frame))
      .catch((e) => console.warn("dropping outbound frame:", e.message));
  }

  async sendNow(frame) {
    // A guest stamps its own id on sealed channels only; on the rest an
    // unstamped frame already means "to the host". A peer session has no
    // host, so there is no such default and every frame carries its sender.
    const content =
      this.role === "peer" || (this.role === "guest" && isEncrypted(frame.channel));
    if ((content && this.participantId === null) || !this.isOpen()) {
      this.pending.push(frame);
      return;
    }
    const routed = content ? { ...frame, target: this.participantId } : frame;
    const outgoing = this.key ? await seal(this.key, routed, DIR_GUEST_TO_HOST) : routed;
    if (!this.isOpen()) {
      this.pending.push(frame);
      return;
    }
    this.ws.send(encode(outgoing));
  }

  /** Re-offer parked frames. They are already decoded, so `send` is wrong. */
  flushPending() {
    for (const f of this.pending.splice(0)) this.queueOut(f);
  }

  isOpen() {
    return this.ws?.readyState === 1;
  }

  openPty(cols = 80, rows = 24) {
    this.send(json(CH_PTY, { t: "open", cols, rows }));
  }

  type(ptyId, s) {
    this.send(encode({ channel: CH_PTY, streamId: ptyId, payload: enc.encode(s) }));
  }

  reportPresence(activePty) {
    this.send(json(CH_PRESENCE, { t: "report", active_pty: activePty }));
  }

  /** Ask the relay for the copy it is holding. */
  fetchSnapshot() {
    this.send(json(CH_STORE, { t: "fetch" }));
  }

  /** Unseal a stored snapshot with the session key. */
  async openSnapshot() {
    if (!this.snapshot || !this.key) return null;
    const NONCE = 12;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: this.snapshot.subarray(0, NONCE) },
      this.key,
      this.snapshot.subarray(NONCE),
    );
    return JSON.parse(new TextDecoder().decode(plain));
  }

  readFile(path) {
    this.send(json(CH_FS, { t: "read", path }));
  }

  /**
   * Ask the host to do something to the folder, as a guest's page does
   * (`make`, `rename`, `remove`, `replace`), and wait for how it ended:
   * `{ ok, message }`.
   */
  async fileOp(message, timeoutMs = 15_000) {
    const id = (this.nextOp = (this.nextOp ?? 0) + 1);
    this.send(json(CH_FS, { ...message, id }));
    await this.waitUntil((g) => g.fs.some((m) => m.t === "done" && m.id === id), `an answer to ${message.t}`, timeoutMs);
    return this.fs.find((m) => m.t === "done" && m.id === id);
  }

  /** Upload a file whole, a window at a time against the host's acknowledgements, as the page does. */
  async putFile(path, bytes, replace = false) {
    const id = (this.nextOp = (this.nextOp ?? 0) + 1);
    this.send(json(CH_FS, { t: "put", id, path, bytes: bytes.length, replace }));
    await this.waitUntil((g) => g.fs.some((m) => (m.t === "taking" || m.t === "done") && m.id === id), "the host to take the upload");
    const done = () => this.fs.find((m) => m.t === "done" && m.id === id);
    let sent = 0;
    while (!done() && sent < bytes.length) {
      const acked = Math.max(0, ...this.fs.filter((m) => m.t === "got" && m.id === id).map((m) => m.received));
      if (sent - acked >= 1024 * 1024) {
        await sleep(10);
        continue;
      }
      const end = Math.min(sent + 64 * 1024, bytes.length);
      this.send(encode({ channel: CH_FS, streamId: id, payload: bytes.subarray(sent, end) }));
      sent = end;
    }
    await this.waitUntil(() => done(), "the upload to be answered", 30_000);
    return done();
  }

  /** Search the folder's text on the host: `{ groups, truncated }`. */
  async find(query, options = {}) {
    const id = (this.nextOp = (this.nextOp ?? 0) + 1);
    this.send(json(CH_FS, { t: "find", id, query, folder: "", match_case: false, whole_word: false, ...options }));
    await this.waitUntil((g) => g.fs.some((m) => m.t === "found" && m.id === id), "the search's answer");
    return this.fs.find((m) => m.t === "found" && m.id === id);
  }

  /** A file's bytes, to look at — or the `done` that says why not. */
  async viewFile(path) {
    const id = (this.nextOp = (this.nextOp ?? 0) + 1);
    this.send(json(CH_FS, { t: "bytes", id, path }));
    await this.waitUntil((g) => g.fs.some((m) => (m.t === "sight" || m.t === "done") && m.id === id), "the file's bytes to be announced");
    const sight = this.fs.find((m) => m.t === "sight" && m.id === id);
    if (!sight) return this.fs.find((m) => m.t === "done" && m.id === id);
    await this.waitUntil((g) => (g.fsBytes.get(sight.stream)?.length ?? 0) >= sight.bytes, "the file's bytes");
    return { ...sight, data: this.fsBytes.get(sight.stream) ?? new Uint8Array() };
  }

  /** All terminal output this guest has seen, across every pty. */
  get screen() {
    return [...this.ptys.values()].join("");
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }

  /**
   * Wait until a terminal stops producing output.
   *
   * A person types when the shell looks ready; a script that fires at the
   * first byte can land mid-startup, where a slow rc file swallows the
   * keystrokes. That is not a harmless race: a half-received command still
   * performs its `>` redirect, so `printf x > f` arrives as `rintf x > f`
   * and truncates the file before failing.
   */
  async settle(pty, quietMs = 400, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    let last = -1;
    let lastChange = Date.now();
    while (Date.now() < deadline) {
      const len = (this.ptys.get(pty) ?? "").length;
      if (len !== last) {
        last = len;
        lastChange = Date.now();
      } else if (len > 0 && Date.now() - lastChange >= quietMs) {
        return;
      }
      await sleep(50);
    }
  }

  /**
   * Prove the shell is actually reading before relying on it.
   *
   * Waiting for output to go quiet is not enough — zsh's line editor
   * discards typeahead as it starts, so the first character of the first
   * command can vanish even after the prompt has rendered. That is not a
   * harmless race: a half-received command still performs its `>` redirect,
   * so `printf x > f` arriving as `rintf x > f` truncates the file and then
   * fails.
   *
   * So: send a sentinel and require it back. If it never lands, the shell
   * ate it, and we try again.
   */
  async ready(pty, attempts = 6) {
    for (let i = 0; i < attempts; i++) {
      await this.settle(pty);
      const marker = `rdy${Math.random().toString(36).slice(2, 7)}`;
      const before = (this.ptys.get(pty) ?? "").length;
      this.type(pty, `echo ${marker}\r`);
      try {
        await this.waitUntil(
          (g) => {
            const seen = (g.ptys.get(pty) ?? "").slice(before);
            // Twice: once echoed as input, once as output.
            return seen.split(marker).length - 1 >= 2;
          },
          "the shell to answer",
          3000,
        );
        return;
      } catch {
        // Swallowed. Go round again.
      }
    }
    // What it showed, so a recurrence explains itself. smoke-editing failed
    // here once, on 24 September, with nothing more than this line to go on.
    const shown = (this.ptys.get(pty) ?? "")
      .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
      .slice(-300);
    throw new Error(
      `terminal ${pty} never became ready after ${attempts} tries; ` +
        `${this.ptys.has(pty) ? `it showed ${JSON.stringify(shown)}` : "it was never opened"}`,
    );
  }

  async waitUntil(fn, what, timeoutMs = 15_000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (fn(this)) return;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${what}`);
  }
}

/** Tracks child processes so a failing test doesn't leak them. */
/**
 * The agent as a person runs it: in a terminal, showing its panel, taking
 * keys. `agent.press("l")` presses one.
 */
export function startAgentInPanel(procs, args, label = "agent-panel") {
  const agent = procs.start("python3", ["scripts/lib/ptyrun.py", "target/debug/ajar", ...args], label, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  agent.press = (keys) => agent.stdin.write(keys);
  return agent;
}

export class Procs {
  constructor() {
    this.list = [];
    process.on("exit", () => this.killAll());
    // SIGINT is ctrl-c; SIGTERM is what a script or CI step sends when it
    // gives up waiting. Node runs no exit handler for either unless it is
    // listening, so without this a killed suite leaves its relay holding the
    // port — and the *next* run's `waitForHealth` passes against that stale
    // process, which happily serves a binary built before the change under
    // test. That failure looks exactly like a bug in the new code.
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        this.killAll();
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
    }
  }

  /** `opts` is merged into the spawn options — for a process that needs env. */
  start(cmd, args, label, opts = {}) {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    p.label = label;
    p.output = "";
    p.stdout.on("data", (d) => (p.output += d.toString()));
    p.stderr.on("data", (d) => (p.output += d.toString()));
    p.on("error", (e) => {
      throw new Error(`could not start ${label}: ${e.message}`);
    });
    this.list.push(p);
    started.push(p);
    return p;
  }

  /**
   * SIGKILL is a *blip* — the relay holds the session open for its grace
   * period. SIGINT is what ctrl-c sends, which the agent turns into a
   * deliberate close. The difference is the whole point, so callers say
   * which one they mean.
   */
  kill(p, signal = "SIGKILL") {
    p.killedOnPurpose = true;
    try {
      p.kill(signal);
    } catch {}
    if (signal === "SIGKILL") this.list = this.list.filter((x) => x !== p);
  }

  killAll() {
    for (const p of this.list) {
      try {
        p.kill("SIGKILL");
      } catch {}
    }
    this.list = [];
  }
}

// ------------------------------------------------------------------ reporting

let failed = false;
/** Every failure, said again at the end: CI shows only a log's last lines. */
const failures = [];
/** Every process started, so a relay that died at birth can be noticed. */
const started = [];

export function ok(msg) {
  console.log(`  ok    ${msg}`);
}

export function fail(msg) {
  failed = true;
  failures.push(String(msg).split("\n")[0].slice(0, 300));
  console.error(`\n  FAIL  ${msg}\n`);
}

/** The end of a suite: its headline, or every failure. No headline is a suite that stopped short, and so one too. */
export function finish(procs, headline) {
  procs.killAll();
  if (!headline && !failed) fail("the suite ended early, and did not say why");
  if (failed) {
    console.error(`\n  failed:`);
    for (const f of failures) console.error(`    FAIL  ${f}`);
    console.error(`  ${failures.length} failed\n`);
  } else {
    console.log(`\n  ${headline}\n`);
  }
  // Not at once: each suite takes its folder away in a `.finally` after this,
  // which an exit here never let run, and 543 of them were in one machine's
  // temp directory. What falls over meanwhile, everything having been killed,
  // is not a result.
  const code = failed ? 1 : 0;
  for (const late of ["uncaughtException", "unhandledRejection"]) process.on(late, () => {});
  setTimeout(() => process.exit(code), 300);
}
