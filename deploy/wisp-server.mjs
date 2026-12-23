/**
 * The pad's way out to the network, and the only one.
 *
 * A sandbox in the browser cannot open a TCP socket. WISP carries TCP over a
 * single WebSocket, and this is the other end of it: the sandbox connects here,
 * this process makes the real connection, and bytes are relayed.
 *
 * ## Why this is an allowlist and not a proxy
 *
 * An unrestricted WISP endpoint is an open TCP proxy with our IP as the exit.
 * Anybody with a pad link would be able to reach any host on the internet from
 * this address — scanning, spam, credential stuffing — and the first we would
 * know is an abuse report or a terminated instance.
 *
 * The thing actually being bought here is `pip install`. So the allowlist is
 * exactly the hosts that needs and nothing else. Widening it is a deliberate
 * act, visible in one place, and each name added is a decision about what this
 * address can be used to reach.
 *
 * The other restrictions matter as much as the hostname list:
 *
 * - `allow_private_ips` and `allow_loopback_ips` stay false, which blocks the
 *   link-local range and so **169.254.169.254** — the EC2 instance metadata
 *   service, which hands out this instance's IAM credentials to anything that
 *   can make an HTTP request from it. That is the single worst thing a
 *   server-side proxy can be talked into reaching.
 * - `allow_direct_ip` is false, so a raw address cannot be used to step around
 *   the hostname list.
 * - UDP is off. pip does not need it, and open UDP is how a proxy becomes an
 *   amplification source.
 *
 * The hostname is checked, then resolved, then the *resolved address* is
 * checked again, so a name that points into private space is refused rather
 * than followed.
 *
 * TLS is end to end between the sandbox and the far host: python does the
 * handshake and this process relays ciphertext. It sees hostnames and byte
 * counts, never content.
 */
import { lookup } from "node:dns/promises";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { logging, packet, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { WebSocketServer } from "ws";

// Anchored, because an unanchored `pypi\.org` also matches
// `pypi.org.example.com`, which is a host somebody else controls.
const ALLOWED = [
  /^pypi\.org$/,
  /^files\.pythonhosted\.org$/,
  /^python-registry\.wasmer\.app$/,
];

// The address each allowed name last resolved to. wisp-js checks what a name
// resolves to before it lets a stream through, and this is that very answer,
// so what is connected to is what was checked rather than a second lookup's.
const addresses = new Map();

Object.assign(wisp.options, {
  hostname_whitelist: ALLOWED,
  port_whitelist: [443],
  allow_direct_ip: false,
  allow_private_ips: false,
  allow_loopback_ips: false,
  allow_udp_streams: false,
  allow_tcp_streams: true,
  dns_method: async (hostname) => {
    addresses.delete(hostname);
    const { address } = await lookup(hostname, { order: "verbatim" });
    addresses.set(hostname, address);
    return address;
  },
  // Its own stream limits are left alone. `stream_limit_total` counts by
  // stream id, which one id named again and again got round; `Tunnel` below
  // counts the sockets. `stream_limit_per_host` throws in 0.4.1: it does
  // `for (let stream of connection.streams)` over what the same file elsewhere
  // reads with `Object.keys()`, so the first stream took the process down.
});

// Its warnings repeat whatever name a stranger asked for, up to a message long.
logging.set_level(logging.ERROR);

// How many tunnels may be open at once, in total and from one address.
//
// N tunnels x 32 streams was unlimited concurrent TCP out of this instance's
// IP, which is the part that gets an address blocked rather than merely busy.
//
// The SDK opens one tunnel when something in a tab first uses the network and
// never closes it, so these counted tabs left open rather than people
// installing — until a tunnel with nothing in it began to be closed after
// IDLE_MS. The SDK opens another the next time it needs one.
const MAX_TUNNELS = 64;
const MAX_TUNNELS_PER_IP = 8;
const IDLE_MS = 60_000;

// A pad that opens hundreds of sockets is not installing a package.
const MAX_STREAMS = 32;
// The most one tunnel can have this process hold: a message being received
// (the SDK sends at most 64 KiB in one; ws's own limit is 100 MiB, and four
// of those half sent were this unit's whole memory), what the far side has
// not yet taken, and what the browser has not.
const MAX_MESSAGE = 1 << 20;
const MAX_UNSENT = 2 << 20;
const SEND_BUFFER = 1 << 20;

const { ClosePayload, WispPacket, close_reasons, packet_types } = packet;

/**
 * One connection to the far side, in place of wisp-js's own.
 *
 * That one closed with `end()`, which leaves the far side to finish, and could
 * not be closed at all until it had connected: 300 streams opened and closed
 * at once left 300 sockets open after the tunnel had gone (23 December). It
 * also read ahead 128 chunks a stream, and dropped what it had read when the
 * far side finished first.
 */
class Outgoing {
  unsent = 0;

  constructor(hostname, port) {
    this.hostname = hostname;
    this.port = port;
    this.socket = new Socket();
    // Whoever waits is told by the "close" that follows.
    this.socket.on("error", (e) => {
      if (!this.chunks) console.warn(`could not reach ${hostname}: ${e.message}`);
    });
  }

  async connect() {
    const host = addresses.get(this.hostname);
    // Its name led nowhere, and without a host connect() means this machine.
    if (!host) throw new Error("no address");
    // Closed while its name was being looked up; connect() would revive it.
    if (this.socket.destroyed) throw new Error("closed before it connected");
    await new Promise((resolve, reject) => {
      this.socket.once("connect", resolve);
      this.socket.once("close", () => reject(new Error("could not connect")));
      this.socket.setNoDelay(true);
      this.socket.connect({ host, port: this.port });
    });
    // Read as it is asked for, so a slow browser slows the far side down
    // rather than filling this process.
    this.chunks = this.socket[Symbol.asyncIterator]();
  }

  /** The next bytes, or null once there are no more. */
  async recv() {
    try {
      const { done, value } = await this.chunks.next();
      return done ? null : value;
    } catch {
      return null; // reset, or closed from here
    }
  }

  async send(data) {
    await new Promise((sent) => this.socket.write(data, sent));
    this.unsent -= data.length;
  }

  close() {
    this.socket.destroy();
  }

  pause() {}
  resume() {}
}

/** One browser's tunnel: at most MAX_STREAMS sockets, and none after it. */
class Tunnel extends wisp.ServerConnection {
  usedAt = Date.now();
  gone = false;

  constructor(ws, path, version) {
    // UDP is refused before it gets as far as a socket.
    super(ws, path, { TCPSocket: Outgoing, UDPSocket: Outgoing, wisp_version: version });
    this.ws.send_buffer_size = SEND_BUFFER;
    // A message over MAX_MESSAGE is an error, and then a close.
    ws.on("error", () => {});
    ws.on("close", () => this.cleanup());
  }

  /** Close it, and everything open in it, saying why if there is a why. */
  end(code, why) {
    this.ws.close(code, why);
    this.cleanup();
  }

  async cleanup() {
    this.gone = true;
    // A browser that does not answer the close has 30 seconds to go on sending.
    this.ws.ws.onmessage = null;
    // wisp-js waits for the send buffer to go down, which it now may never.
    this.ws.send_buffer_size = Infinity;
    await super.cleanup();
  }

  create_stream(id, type, hostname, port) {
    // Messages that came with the close are still read after it.
    if (this.gone) return;
    // An id in use is somebody's stream. Taking it for another left the first
    // one's socket open with nothing knowing of it: 400 of them through one
    // tunnel, and still there when it had closed.
    if (this.streams[id]) return;
    if (Object.keys(this.streams).length >= MAX_STREAMS) {
      const reason = close_reasons.ConnThrottled;
      this.ws.send(new WispPacket({ type: ClosePayload.type, stream_id: id, payload: new ClosePayload({ reason }) }));
      return;
    }
    super.create_stream(id, type, hostname, port);
  }

  route_packet(buffer) {
    // wisp says how much a browser may send before it is told to go on, and
    // wisp-js does not hold it to that.
    const stream = buffer.size >= WispPacket.min_size && this.streams[buffer.view.getUint32(1, true)];
    if (stream && buffer.bytes[0] === packet_types.DATA) {
      stream.socket.unsent += buffer.size - WispPacket.min_size;
      const unsent = Object.values(this.streams).reduce((sum, s) => sum + s.socket.unsent, 0);
      if (unsent > MAX_UNSENT) return this.end(1008, "sent faster than it can be passed on");
    }
    super.route_packet(buffer);
  }

  /** Whether nothing has been open in it for `ms`, as of `now`. */
  idle(now, ms) {
    if (Object.keys(this.streams).length > 0) this.usedAt = now;
    return now - this.usedAt >= ms;
  }

  async serve() {
    try {
      await this.setup();
      if (this.gone) return this.cleanup(); // setup started its pings
      await this.run();
    } catch {
      this.cleanup(); // not wisp, or closed before it had said so
    }
  }
}

let openTunnels = 0;
const perIp = new Map();
const tunnels = new Set();

/** The address nginx saw, which is the only one worth counting. */
function callerOf(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    // Rightmost: a proxy appends the peer it actually saw, so anything left of
    // the last element was supplied by the caller. Same reasoning as the relay.
    const parts = forwarded.split(",");
    return parts[parts.length - 1].trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE });

export const http = createServer((req, res) => {
  // Nothing here serves HTTP. Answering the health probe and refusing the rest
  // keeps a stray request from looking like a working open proxy.
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok\n");
  }
  res.writeHead(426, { "content-type": "text/plain" });
  res.end("this endpoint carries wisp over a websocket\n");
});

http.on("upgrade", (req, socket, head) => {
  // A refused tunnel's client may reset the connection while it is told so.
  socket.on("error", () => {});
  const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);

  // Without its last slash wisp-js speaks a second protocol, one destination
  // to a socket, which nothing here uses and none of the above bounds.
  if (!req.url.endsWith("/")) return refuse("404 Not Found");

  const caller = callerOf(req);
  const mine = perIp.get(caller) ?? 0;

  if (openTunnels >= MAX_TUNNELS || mine >= MAX_TUNNELS_PER_IP) {
    // Refused before the WebSocket exists, so there is nothing to tear down and
    // the client gets a status rather than a silent close. Whose address it is
    // is in nginx's log, and not in this one.
    const why = openTunnels >= MAX_TUNNELS ? "server" : "address";
    console.warn(`refusing a tunnel: ${why} limit reached (${openTunnels} open)`);
    return refuse("503 Service Unavailable");
  }

  openTunnels += 1;
  perIp.set(caller, mine + 1);
  // Once, whichever way the socket ends: it closes once. Releasing twice hands
  // out allowance nobody gave back; never releasing leaks the ceiling shut
  // after enough churn, which is worse than having no ceiling because it
  // arrives quietly.
  socket.once("close", () => {
    openTunnels -= 1;
    const left = perIp.get(caller) - 1;
    if (left > 0) perIp.set(caller, left);
    else perIp.delete(caller);
  });

  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.binaryType = "arraybuffer";
    // As wisp-js decides it: only version 2 names a protocol.
    const tunnel = new Tunnel(ws, req.url, req.headers["sec-websocket-protocol"] ? 2 : 1);
    tunnels.add(tunnel);
    ws.on("close", () => tunnels.delete(tunnel));
    tunnel.serve();
  });
});

/** Close every tunnel that has had nothing open in it for `ms`. */
export function closeIdle(ms = IDLE_MS, now = Date.now()) {
  for (const tunnel of tunnels) if (tunnel.idle(now, ms)) tunnel.end(1000, "idle");
}

/** What scripts/check-egress.mjs lets it reach instead, so as to reach nobody. */
export const options = wisp.options;

// Run, as the unit runs it, and not imported by that check.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const PORT = Number(process.env.WISP_PORT ?? 8788);
  const HOST = process.env.WISP_HOST ?? "127.0.0.1";

  // A proxy that can be killed by one malformed request is a denial of service
  // with extra steps. systemd restarts it, but not losing every other pad's
  // connection in the meantime is worth the guard.
  process.on("uncaughtException", (e) => console.error("uncaught:", e?.stack ?? e));
  process.on("unhandledRejection", (e) => console.error("unhandled:", e?.stack ?? e));

  setInterval(closeIdle, 5_000);
  http.listen(PORT, HOST, () => {
    console.log(`wisp on ${HOST}:${PORT}, allowing ${ALLOWED.map(String).join(" ")} on 443`);
  });
}
