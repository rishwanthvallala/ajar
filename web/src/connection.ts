import { Pulse, spread } from "@ajar/workspace-ui/socket";
import { Channel, decode, encode, Frame, jsonFrame, parseJson, Role, STREAM_CONTROL, TARGET_ALL, type Store } from "./proto";
import { isEncrypted, SealDirection, Sealer } from "./sealed";

export type ConnState = "connecting" | "open" | "reconnecting" | "closed";

export interface ConnOptions {
  session: string;
  name: string;
  /** Seals content channels. */
  sealer: Sealer;
  role?: Role;
  /**
   * This tab's secret for the session. The relay lets back into a locked
   * session anyone it has let in before by it — locking used to shut out
   * everyone already in at their first blip.
   */
  resume?: string;
  onFrame: (f: Frame) => void;
  /** Called once if the host's frames cannot be opened with this key. */
  onUnreadable?: () => void;
  onState: (s: ConnState, detail?: string) => void;
}

function relayUrl(): string {
  const configured = import.meta.env.VITE_RELAY as string | undefined;
  if (configured) return configured;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/ws`;
}

/**
 * How long before try number `attempt`, counted from 0: 250 ms, 500 ms, then
 * a second at a time for half a minute, and only then 2 s, 4 s and every 8 s.
 * It doubled from the start until 20 November, so a link back after ten
 * seconds was not tried again for up to six more.
 */
export function retryDelay(attempt: number): number {
  if (attempt < 2) return 250 * 2 ** attempt;
  if (attempt < 32) return 1000;
  return Math.min(1000 * 2 ** (attempt - 31), 8000);
}

/**
 * One socket to the relay, with backoff. The agent keeps running while we're
 * away — terminals stay alive and output keeps filling its ring buffers — so
 * reconnecting is a matter of saying hello again and replaying.
 */
export class Connection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private closedByUs = false;
  /** The next attempt, while one is scheduled. */
  private retry: ReturnType<typeof setTimeout> | null = null;
  /** Whether the relay has ever let us in, which makes a new socket a reconnect. */
  private welcomed = false;
  /**
   * Frames waiting to go out, always *unsealed*.
   *
   * They have to be. A guest's content frames authenticate their sender id,
   * the relay allocates a fresh one on every join, and it refuses a frame
   * stamped with any other. So a frame sealed before a drop is worthless
   * after it: what waits here is the frame, and it is stamped and sealed at
   * the moment it actually goes out.
   */
  private pending: Frame[] = [];
  /** Who the relay says we are on *this* socket. Null until it says. */
  private participantId: number | null = null;
  /**
   * Sealing and opening are asynchronous, and terminal bytes have to keep
   * their order. Both directions run through their own promise chain, so a
   * frame can never overtake the one before it.
   */
  private outbound: Promise<void> = Promise.resolve();
  private inbound: Promise<void> = Promise.resolve();
  /** Sealed frames that would not open, while none ever has. */
  private unreadable = 0;
  private readable = false;
  /** Whether the relay is still there, of a socket that says it is open. */
  private readonly pulse = new Pulse(() => {
    if (this.ws && this.isOpen()) this.gone(this.ws);
  });

  constructor(private opts: ConnOptions) {
    this.open();
  }

  private open() {
    this.retry = null;
    this.opts.onState(this.welcomed || this.attempt > 0 ? "reconnecting" : "connecting");
    const ws = new WebSocket(relayUrl());
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.pulse.begin();

    ws.onopen = () => {
      // Not where the backoff resets: a relay that takes the socket and then
      // refuses the hello would be asked again every 250ms, for ever. It
      // resets on `welcome`, which is being let in.
      this.write(
        jsonFrame(Channel.Control, TARGET_ALL, {
          t: "hello",
          session: this.opts.session,
          role: this.opts.role ?? "guest",
          ...(this.opts.resume ? { resume: this.opts.resume } : {}),
        }),
      );
      // Anything that still needs an identity goes straight back to waiting;
      // `welcome` flushes it again once the relay has named us.
      this.flush();
      this.opts.onState("open");
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.pulse.heard();
      if (!(ev.data instanceof ArrayBuffer)) return;
      let frame: Frame;
      try {
        frame = decode(ev.data);
      } catch (e) {
        console.warn("dropping malformed frame", e);
        return;
      }
      const sealer = this.opts.sealer;
      // The `catch` is load-bearing, not defensive dressing: these chains
      // gate every later frame, so one rejection stops the client receiving
      // anything ever again — silently, with the socket still open. A frame
      // that throws is dropped; the next one still gets its turn.
      this.inbound = this.inbound
        .then(async () => {
          const opened = await sealer.open(frame, SealDirection.HostToGuest);
          // Wrong key, or a frame that was interfered with. Neither is worth
          // guessing at — but a run of them with nothing ever opening is a
          // key that does not fit, and saying nothing left the page waiting
          // on a session it could never read.
          if (opened) {
            if (isEncrypted(frame.channel)) this.readable = true;
            this.deliver(opened);
          } else if (!this.readable && ++this.unreadable === 3) {
            this.opts.onUnreadable?.();
          }
        })
        .catch((e) => console.warn("dropping a frame that could not be handled", e));
    };

    ws.onclose = () => this.gone(ws);

    ws.onerror = () => ws.close();
  }

  /**
   * The socket is done with, closed or found silent, and another is dialled
   * after a wait. A silent one is not waited for: its close may be minutes
   * coming, and a guest typed into a dead terminal under "connected" for as
   * long.
   */
  private gone(ws: WebSocket) {
    // A close from a socket we have already replaced says nothing about the
    // one we are on now; acting on it would clear a live identity and
    // schedule a second reconnect loop alongside the first.
    if (this.ws !== ws) return;
    this.ws = null;
    if (ws.readyState !== WebSocket.CLOSED) ws.close();
    // The identity belonged to the socket that just went away. Clearing it
    // sends content frames back to waiting instead of out the new socket
    // stamped with a participant the relay has already forgotten — which
    // it drops, silently, and the typing that caused them disappears.
    this.participantId = null;
    if (this.closedByUs) {
      this.opts.onState("closed");
      return;
    }
    const delay = spread(retryDelay(this.attempt));
    this.attempt += 1;
    this.opts.onState("reconnecting", `retrying in ${Math.round(delay / 100) / 10}s`);
    this.retry = setTimeout(() => this.open(), delay);
  }

  send(f: Frame) {
    // Through the chain even when it will only be parked, so that a frame can
    // never overtake the one before it on the way out.
    this.outbound = this.outbound
      .then(() => this.dispatch(f))
      .catch((e) => console.warn("dropping a frame that could not be sent", e));
  }

  /** Stamp, seal and write one frame — or park it until that is possible. */
  private async dispatch(f: Frame) {
    const content = this.isGuest() && isEncrypted(f.channel);
    if ((content && this.participantId === null) || !this.isOpen()) {
      this.pending.push(f);
      return;
    }
    const routed = content ? { ...f, target: this.participantId! } : f;
    const outgoing = await this.opts.sealer.seal(routed, SealDirection.GuestToHost);
    // Sealing is asynchronous, so the socket may have gone in the meantime.
    // Park the *unsealed* frame, never the one stamped for the old identity.
    if (!this.isOpen()) {
      this.pending.push(f);
      return;
    }
    this.write(outgoing);
  }

  private flush() {
    for (const f of this.pending.splice(0)) this.send(f);
  }

  private isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private deliver(f: Frame) {
    let welcomed = false;
    if (f.channel === Channel.Control) {
      try {
        const msg = JSON.parse(new TextDecoder().decode(f.payload)) as {
          t?: string;
          participant_id?: number;
        };
        if (msg.t === "welcome" && typeof msg.participant_id === "number") {
          this.participantId = msg.participant_id;
          this.attempt = 0;
          this.welcomed = true;
          // Document stream ids belong to the old host-side registration.
          // The application reopens the active path and replays its local
          // delta after this welcome.
          this.pending = this.pending.filter((queued) => queued.channel !== Channel.Doc);
          welcomed = true;
        } else if (msg.t === "beat") this.pulse.beat();
      } catch {
        // The application owns malformed control-message handling.
      }
    } else if (f.channel === Channel.Store && f.streamId === STREAM_CONTROL) {
      // The copy itself is the next frame, and may be all of 25 MB.
      const msg = parseJson<Store>(f);
      if (msg.t === "snapshot") this.pulse.expect(msg.bytes);
    }
    this.opts.onFrame(f);
    if (welcomed) this.flush();
  }

  private isGuest() {
    return (this.opts.role ?? "guest") === "guest";
  }

  /** Raw, already-stamped-and-sealed. Everything else goes via `dispatch`. */
  private write(f: Frame) {
    if (this.isOpen()) {
      this.ws!.send(encode(f));
    } else {
      this.pending.push(f);
    }
  }

  /**
   * A fresh socket, now — for a page back from the back/forward cache.
   *
   * The one it went in with was closed while it was frozen, and the close
   * may only be delivered now, or — as the pad found in Chrome — not before
   * `pageshow` reports it still OPEN. A retry it had scheduled was frozen
   * too. Rather than wait on either, both are dropped and the next socket
   * goes at once, as the reconnect it is.
   */
  resume() {
    if (this.closedByUs) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const old = this.ws;
    this.ws = null;
    this.participantId = null;
    try {
      old?.close();
    } catch {
      // Already closed.
    }
    this.attempt = 0;
    this.open();
  }

  close() {
    this.closedByUs = true;
    this.pulse.stop();
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.ws?.close();
  }
}
