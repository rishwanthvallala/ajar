/**
 * What both pages do about their socket to the relay when it is not there,
 * or only looks as if it is. No imports: `scripts/socket.test.mjs` runs this
 * file as it is.
 */

/**
 * How long a socket may say nothing before it is taken for gone, once the
 * relay has shown it sends beats: past two of its 20 s ones, and short of the
 * 60 s after which the relay lets go of a page.
 */
export const SILENT_MS = 50_000;

/** The slowest a large frame is waited for, in bytes a second: what the relay waits for (`SLOWEST`, ws.rs). */
const SLOWEST = 64 * 1024;

/**
 * A wait before dialling again, or as little as half of it. A relay that
 * restarts loses every page in the same moment, and without this they all
 * came back in the same one, and again at each wait after.
 */
export function spread(ms: number): number {
  return ms * (0.5 + Math.random() / 2);
}

/**
 * Whether the relay is still there. A socket that has gone quiet — half-open,
 * after a laptop slept or a NAT forgot it — stays OPEN for minutes while
 * nothing comes on it, and a page cannot see the pings a browser answers for
 * it. So the relay sends each page a small message with every ping, a beat
 * (`BEAT`, ws.rs), and one that has sent beats and then nothing for
 * `SILENT_MS` is gone. One from before beats is never taken for gone: a quiet
 * room is only quiet.
 */
export class Pulse {
  private heardAt = 0;
  private beats = false;
  /** When a frame that is on its way has had long enough. */
  private dueBy = 0;
  private readonly timer: ReturnType<typeof setInterval>;

  /** `gone` is called every few seconds for as long as the relay is; it is the page that knows which socket it is on. */
  constructor(gone: () => void) {
    this.timer = setInterval(() => {
      if (this.silent()) gone();
    }, 10_000);
  }

  /** A new socket: nothing is owed on it yet. */
  begin(): void {
    this.heardAt = Date.now();
    this.dueBy = 0;
  }

  /** Something came. */
  heard(): void {
    this.heardAt = Date.now();
  }

  /** It was a beat. */
  beat(): void {
    this.beats = true;
  }

  /**
   * One frame of about this many bytes is coming. A browser says nothing of a
   * frame until it has all of it, and no beat can overtake it: on a slow line
   * the copy of a folder is longer than any silence.
   */
  expect(bytes: number): void {
    this.dueBy = Math.max(this.dueBy, Date.now() + SILENT_MS + (bytes / SLOWEST) * 1000);
  }

  silent(): boolean {
    return this.beats && Date.now() > Math.max(this.heardAt + SILENT_MS, this.dueBy);
  }

  /** The page is done with the relay. */
  stop(): void {
    clearInterval(this.timer);
  }
}
