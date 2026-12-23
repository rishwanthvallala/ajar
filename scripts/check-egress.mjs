#!/usr/bin/env node
// What one browser can do to the pad's way out (deploy/wisp-server.mjs), and
// what it is left with: how many connections it can hold, whether any outlive
// it, how much it can make the process keep, and whether the SDK's own client
// comes back after a tunnel nobody was using was closed.
//
//   node scripts/check-egress.mjs
//
// The box runs it on Ubuntu 24.04's Node, 18, so CI runs this there too. No
// network: the one destination is this process.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, connect as dial } from "node:net";
import { packet } from "@mercuryworkshop/wisp-js/server";
import WebSocket from "ws";
import { closeIdle, http, options } from "../deploy/wisp-server.mjs";

const { ClosePayload, ConnectPayload, DataPayload, WispBuffer, WispPacket } = packet;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Until `ok()`, or `ms` have passed; whether it came true. */
async function until(ok, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (ok()) return true;
  return ok();
}

let failed = 0;
const say = (ok, what, saw = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || saw === "" ? "" : ` — ${saw}`}`);
  if (!ok) failed++;
};
process.on("unhandledRejection", (e) => {
  say(false, "nothing goes wrong unhandled", e?.stack ?? e);
  process.exit(1);
});

// The far side. What it does with a connection is `behave`'s.
let open = 0;
let behave = (s) => s.resume();
const far = createServer({ pauseOnConnect: true }, (s) => {
  open++;
  s.on("close", () => open--);
  s.on("error", () => {});
  behave(s);
});
far.listen(0, "localhost");
await once(far, "listening");
const FAR = far.address().port;

http.listen(0, "127.0.0.1");
await once(http, "listening");
const URL_ = `ws://127.0.0.1:${http.address().port}/wisp/`;

const bytes = (type, id, payload) => new WispPacket({ type, stream_id: id, payload }).serialize().bytes;
const connect = (id, { hostname = "localhost", port = FAR, udp = false } = {}) =>
  bytes(ConnectPayload.type, id, new ConnectPayload({ stream_type: udp ? 2 : 1, port, hostname }));
const close = (id) => bytes(ClosePayload.type, id, new ClosePayload({ reason: 2 }));
const data = (id, chunk) => bytes(DataPayload.type, id, new DataPayload({ data: new WispBuffer(chunk) }));

/** A tunnel, with what it was told: `closed` by stream id, `got` bytes, and its own `ended` code. */
async function tunnel(url = URL_) {
  const ws = new WebSocket(url);
  const t = { ws, closed: new Map(), got: 0, ended: 0 };
  ws.on("message", (message) => {
    const id = message.readUInt32LE(1);
    if (message[0] === ClosePayload.type) t.closed.set(id, message[5]);
    if (message[0] === DataPayload.type) t.got += message.length - 5;
  });
  ws.on("close", (code) => (t.ended = code));
  ws.on("error", () => {});
  await once(ws, "open");
  return t;
}

console.log("where it goes");
{
  const t = await tunnel();
  t.ws.send(connect(1, { port: 443 }));
  options.hostname_whitelist = [/^localhost$/];
  options.port_whitelist = [FAR];
  t.ws.send(connect(2));
  await until(() => t.closed.size === 2);
  say(t.closed.get(1) === 0x48, "a host not on the list is refused", `told ${t.closed.get(1)}`);
  say(t.closed.get(2) === 0x48 && open === 0, "so is one on it whose address is this machine", `told ${t.closed.get(2)}, ${open} open`);
  options.allow_loopback_ips = true;
  t.ws.send(connect(3, { hostname: "127.0.0.1" }));
  t.ws.send(connect(4, { port: FAR + 1 }));
  t.ws.send(connect(5, { udp: true }));
  await until(() => t.closed.size === 5);
  say([3, 4, 5].every((id) => t.closed.get(id) === 0x48) && open === 0, "and a bare address, another port, and UDP", JSON.stringify([...t.closed]));
  t.ws.send(connect(6));
  say(await until(() => open === 1), "and one it allows is reached");
  t.ws.close();
  await until(() => open === 0);
}

console.log("how many connections one tunnel can hold");
{
  const t = await tunnel();
  for (let id = 1; id <= 200; id++) t.ws.send(connect(id));
  await until(() => t.closed.size === 168);
  await wait(200);
  say(open === 32 && t.closed.size === 168, "200 streams asked for: 32 open, and the rest are told", `${open} open, ${t.closed.size} told`);
  t.ws.close();
  say(await until(() => open === 0), "none once the tunnel has closed", `${open} open`);
}
{
  const t = await tunnel();
  for (let i = 0; i < 500; i++) t.ws.send(connect(7));
  await until(() => open > 1, 700);
  say(open === 1, "500 with one id: one open", `${open} open`);
  t.ws.close();
  say(await until(() => open === 0), "none once the tunnel has closed", `${open} open`);
}
{
  const t = await tunnel();
  for (let id = 1; id <= 300; id++) {
    t.ws.send(connect(id));
    t.ws.send(close(id));
  }
  await wait(700);
  say(open === 0, "300 opened and closed at once: none left", `${open} open`);
  // A name that is looked up already, and so a connection under way.
  for (let id = 1001; id <= 1030; id++) t.ws.send(connect(id));
  t.ws.terminate();
  await wait(700);
  say(open === 0, "30 asked for as the tunnel closes: none left", `${open} open`);
}

console.log("how much one tunnel can make it keep");
{
  const t = await tunnel();
  // The header of a 2 MiB message, and none of the message.
  const header = Buffer.alloc(14);
  header[0] = 0x82;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt(2 << 20), 2);
  t.ws._socket.write(header);
  say((await until(() => t.ended !== 0)) && t.ended === 1009, "a message of 2 MiB is refused before it is sent", `closed with ${t.ended}`);
}
{
  let there;
  behave = (s) => (there = s); // connected, and reading nothing
  const t = await tunnel();
  t.ws.send(connect(1));
  await until(() => open === 1);
  const chunk = new Uint8Array(64 << 10);
  let sent = 0;
  // Past what the system's own buffers take, on any of the machines this runs on.
  for (; sent < 64 << 20 && !t.ended; sent += chunk.length) {
    t.ws.send(data(1, chunk));
    if (t.ws.bufferedAmount > 1 << 20) await wait(5);
  }
  say((await until(() => t.ended !== 0)) && t.ended === 1008, "a browser that sends faster than it can be passed on is closed", `sent ${sent >> 20} MiB, closed with ${t.ended}`);
  there.resume(); // or it would not hear that the other end has gone
  say(await until(() => open === 0), "and what it had open with it", `${open} open`);
}
{
  const SIZE = 48 << 20;
  let there;
  behave = (s) => {
    there = s;
    s.resume();
    s.end(Buffer.alloc(SIZE, 1)); // all of it, and then goodbye
  };
  const t = await tunnel();
  t.ws.pause(); // a browser on a slow link
  t.ws.send(connect(1));
  await until(() => there);
  await wait(1500);
  const taken = there.bytesWritten - there.writableLength;
  const kept = process.memoryUsage().arrayBuffers;
  t.ws.resume();
  await until(() => t.closed.has(1), 20_000);
  say(there.destroyed || taken < SIZE, "a download a browser is not reading waits at the far side", `all ${taken >> 20} MiB of it was taken`);
  say(kept < SIZE + (24 << 20), "not here", `${(kept - SIZE) >> 20} MiB kept`);
  say(t.got === SIZE, "and all of it arrives, though the far side had finished", `${t.got} of ${SIZE} bytes`);
  t.ws.close();
  await until(() => open === 0);
}

console.log("a tunnel with nothing in it");
{
  behave = (s) => s.resume();
  const [idle, used] = [await tunnel(), await tunnel()];
  used.ws.send(connect(1));
  await until(() => open === 1);
  closeIdle();
  await wait(200);
  say(!idle.ended && !used.ended, "is left alone at first", `closed with ${idle.ended}, ${used.ended}`);
  closeIdle(undefined, Date.now() + 61_000);
  await until(() => idle.ended);
  say(idle.ended === 1000 && !used.ended && open === 1, "is closed after a minute, and one in use is not", `closed with ${idle.ended}, ${used.ended}`);
  used.ws.close();
  await until(() => open === 0);
}
{
  // The SDK's half, as a sandbox uses it.
  const { WispNetworkBridge } = await import("../node_modules/@wasmer/sdk/dist/wisp-network.js");
  const bridge = new WispNetworkBridge(URL_);
  const first = await bridge.connectTcp("", `localhost:${FAR}`);
  await until(() => open === 1);
  bridge.socketClose(first.id);
  await until(() => open === 0);
  await wait(50);
  let ended = false;
  http.once("upgrade", () => (ended = true));
  closeIdle(undefined, Date.now() + 61_000);
  await wait(300);
  await bridge.connectTcp("", `localhost:${FAR}`);
  say((await until(() => open === 1)) && ended, "and the SDK opens another when a program next connects", `${open} open, ${ended ? "a new tunnel" : "the old tunnel"}`);
  bridge.close();
  await until(() => open === 0);
}

console.log("the file as the unit runs it");
{
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  const child = spawn(process.execPath, [new URL("../deploy/wisp-server.mjs", import.meta.url).pathname], {
    env: { ...process.env, WISP_PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => ["it exited"])]);
  say(/pypi/.test(line), "listens, and says what it allows", String(line));
  const answer = (path, headers = "") =>
    new Promise((resolve) => {
      let text = "";
      const s = dial(port, "127.0.0.1", () => s.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n${headers}\r\n`));
      s.on("data", (d) => {
        text += d;
        s.end();
      });
      s.on("close", () => resolve(text.split("\r\n")[0]));
      s.on("error", () => resolve(""));
    });
  const upgrade = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n";
  say(/ 200 /.test(await answer("/healthz")), "answers the deploy's health check");
  say(/ 426 /.test(await answer("/wisp/")), "and 426 to a request that is no websocket, which is what the monitor asks");
  say(/ 101 /.test(await answer("/wisp/", upgrade)), "opens a tunnel");
  const other = await answer("/wisp/pypi.org:443", upgrade);
  say(/ 404 /.test(other), "and not wisp-js's other protocol, which has none of these limits", other);
  child.kill();
  await once(child, "exit");
}

console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
