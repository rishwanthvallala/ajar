/**
 * A first Run, in a worker of its own: Python as it was saved, the pad's files,
 * and one program (docs/dev/first-result.md). It answers the program's calls in
 * the middle of them, so it waits by stopping, and is told things through shared
 * memory (`Line`) rather than by messages, which it would never get to.
 */
import { Beyond, Exit, type Host, type Tty } from "./host";
import { addRest, filesOf, open, restore, run } from "./image";
import { type Asked, Line, type Told } from "./line";

const tell = (told: Told, moved: Transferable[] = []) => (postMessage as (m: Told, t: Transferable[]) => void)(told, moved);

/** Now, and not a moment later: this is asked in the middle of a call. */
function fetchNow(url: string): Uint8Array {
  const ask = new XMLHttpRequest();
  ask.open("GET", url, false);
  ask.responseType = "arraybuffer";
  ask.timeout = 60_000;
  ask.send();
  // A server that answers for any address, as a pad's does, sends the page.
  if (ask.status !== 200 || ask.getResponseHeader("Content-Type")?.startsWith("text/html")) throw new Beyond(`${url}, which did not come (${ask.status})`);
  return new Uint8Array(ask.response as ArrayBuffer);
}

onmessage = async ({ data: asked }: MessageEvent<Asked>) => {
  const line = new Line(asked.line);
  let host: Host | null = null;
  try {
    // Each says as it comes that it does: the page gives up on a line that brings nothing.
    let said = 0;
    const get = async (name: string): Promise<Response> => {
      const r = await fetch(asked.from + name, { priority: "high" });
      if (!r.ok || !r.body) throw new Error(`${name}: ${r.status}`);
      const heard = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, to) {
          if (performance.now() - said > 500) {
            said = performance.now();
            tell({ kind: "arrived" });
          }
          to.enqueue(chunk);
        },
      });
      return new Response(r.body.pipeThrough(heard), { headers: { "Content-Type": r.headers.get("Content-Type") ?? "" } });
    };
    const bytes = async (name: string) => new Uint8Array(await (await get(name)).arrayBuffer());
    const compiled = (name: string) => WebAssembly.compileStreaming(get(name));
    // What it will import comes with Python and not after it, a file at a time.
    const [module, memory, rest, library] = await Promise.all([
      compiled("first.wasm"),
      bytes("first.mem"),
      asked.ahead.rest ? Promise.all([compiled("rest.wasm"), bytes("rest.mem")]) : null,
      Promise.all(asked.ahead.files.map(async (path): Promise<[string, Uint8Array]> => [path, await bytes(`lib/${path}`)])).then((all) => new Map(all)),
    ]);
    const image = open(memory), files = filesOf(image.state);
    // Older than anything the program can write, so that a new time is a change.
    const mtime = files.now() - 1_000_000_000n;
    for (const [path, bytes] of asked.files) files.put(`/workspace/${path}`, bytes, { mtime });
    const PLACES = [["/workspace", ""], ["/tmp", "/tmp/"]] as const;
    const before = new Map([...files.under("/workspace")].map(([path, node]) => [path, node.mtime]));

    let tty: Tty = { ...asked.tty, echo: true, lines: true };
    // The C library's word for an end by ctrl-c, which no terminal says.
    const notice = "Program recieved termination signal: Interrupt", text = new TextDecoder();
    let interrupted = false;
    const write = (bytes: Uint8Array) => {
      if (bytes.length < 64 && text.decode(bytes.slice()).startsWith(notice)) {
        interrupted = true;
        return;
      }
      const copy = bytes.slice();
      line.sent(copy.length);
      tell({ kind: "wrote", bytes: copy }, [copy.buffer]);
    };
    const made = restore(module, image, files, {
      write,
      read: (max) => line.read(max, tty, write),
      readable: () => line.readable(tty, write),
      wait: (ms) => line.wait(ms),
      load: (path) => {
        const { home } = image.state;
        if (!path.startsWith(home)) throw new Beyond(path);
        const name = path.slice(home.length);
        return library.get(name) ?? fetchNow(`${asked.from}lib/${name}`);
      },
      tty: () => ({ ...tty, ...line.size() }),
      setTty: (next) => void (tty = next),
    }, (started, slots) => {
      const [code, data] = rest ?? [new WebAssembly.Module(fetchNow(`${asked.from}rest.wasm`) as BufferSource), fetchNow(`${asked.from}rest.mem`)];
      addRest(started, image.state, code, data, slots);
    });
    host = made.host;
    tell({ kind: "ready", memory: made.host.memory, interrupt: image.state.interrupt });
    let ended!: Exit;
    try {
      run(made, image.state, `/workspace/${asked.program}`, asked.name);
    } catch (e) {
      if (!(e instanceof Exit)) throw e;
      ended = e;
    }
    // An empty folder is told of by its name with a slash. What Python keeps of the modules
    // it compiled is left: it is by their times here, which are not the engine's.
    const changed: [string, Uint8Array][] = [];
    for (const [place, prefix] of PLACES) {
      for (const [path, node] of files.under(place)) {
        const was = prefix ? undefined : before.get(path);
        if (!prefix) before.delete(path);
        if (was === node.mtime || /(^|\/)__pycache__(\/|$)/.test(path)) continue;
        changed.push(node.children ? [`${prefix}${path}/`, new Uint8Array()] : [prefix + path, (node.data ?? new Uint8Array()).slice(0, node.size)]);
      }
    }
    tell({ kind: "ended", code: interrupted ? 130 : ended.code, changed, gone: [...before.keys()], left: line.left() });
  } catch (e) {
    tell({ kind: "beyond", why: (e as Error).message, seen: host?.seen ?? false, known: e instanceof Beyond });
  }
};
