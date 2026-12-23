#!/usr/bin/env node
// Collaborative editing, end to end.
//
// The unit tests prove the diff and the document registry. This proves the
// part that can only fail in combination: two people editing one file while
// the terminal next to them rewrites it on disk.
//
//   node scripts/smoke-editing.mjs

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRequire } from "node:module";

const webRequire = createRequire(new URL("../web/package.json", import.meta.url));
const Y = webRequire("yjs");
import {
  CH_DOC,
  DOC_AWARENESS,
  DOC_UPDATE,
  encode,
  fail,
  finish,
  Guest,
  linkOf,
  json,
  ok,
  Procs,
  sleep,
  waitForHealth,
} from "./lib/wire.mjs";

const PORT = 8808;
const HTTP = `http://127.0.0.1:${PORT}`;
const WS = `ws://127.0.0.1:${PORT}/ws`;

const procs = new Procs();
let workdir;

/** A guest with a Yjs document bound to it, the way the browser has one. */
class Editor {
  constructor(guest) {
    this.guest = guest;
    this.ydoc = new Y.Doc();
    this.ytext = this.ydoc.getText("content");
    this.docId = null;
    this.awarenessSeen = 0;
    this.ydoc.on("update", (update, origin) => {
      if (origin === "remote" || this.docId === null) return;
      this.guest.send(
        encode({
          channel: CH_DOC,
          streamId: this.docId,
          payload: Uint8Array.from([DOC_UPDATE, ...update]),
        }),
      );
    });
    // The host sends the full state right after `opened`, which can land
    // before the id is known — the same race the browser client has.
    this.early = [];
    guest.onDoc = (streamId, kind, body) => {
      if (this.docId === null) {
        this.early.push([streamId, kind, body]);
        return;
      }
      if (streamId !== this.docId) return;
      this.absorb(kind, body);
    };
  }

  async open(path) {
    this.guest.send(json(CH_DOC, { t: "open", path }));
    await this.guest.waitUntil(
      (g) => g.docMessages.some((m) => m.t === "opened" && m.path === path),
      `${path} to open for editing`,
    );
    this.docId = this.guest.docMessages.find((m) => m.t === "opened" && m.path === path).doc_id;
    for (const [streamId, kind, body] of this.early.splice(0)) {
      if (streamId === this.docId) this.absorb(kind, body);
    }
    // The full state follows the `opened` message.
    await sleep(250);
    return this.docId;
  }

  absorb(kind, body) {
    if (kind === DOC_UPDATE) Y.applyUpdate(this.ydoc, body, "remote");
    else this.awarenessSeen++;
  }

  get text() {
    return this.ytext.toString();
  }

  type(index, text) {
    this.ytext.insert(index, text);
  }
}

async function main() {
  workdir = await mkdtemp(join(tmpdir(), "ajar-editing-"));
  const file = join(workdir, "note.txt");
  await writeFile(file, "one two three\n");
  await writeFile(join(workdir, "logo.png"), Buffer.from([0x89, 0x50, 0, 1, 2]));

  procs.start("target/debug/ajar-relay", ["--bind", `127.0.0.1:${PORT}`], "relay");
  await waitForHealth(HTTP);
  const agent = procs.start(
    "target/debug/ajar",
    [workdir, "--relay", HTTP, "--name", "hosty"],
    "agent",
  );
  const { session, key } = await linkOf(agent);

  const ga = new Guest(WS, session, "ana", key);
  const gb = new Guest(WS, session, "bo", key);
  await ga.connect();
  await gb.connect();
  const a = new Editor(ga);
  const b = new Editor(gb);

  // ---- both open the same file ----------------------------------------
  const idA = await a.open("note.txt");
  const idB = await b.open("note.txt");
  if (idA !== idB) fail(`one file should be one document: ${idA} vs ${idB}`);
  else ok(`both opened note.txt as document ${idA}`);

  if (a.text !== "one two three\n" || b.text !== "one two three\n") {
    fail(`initial state wrong: ${JSON.stringify([a.text, b.text])}`);
  } else {
    ok("both received the file's contents");
  }

  // ---- an edit reaches the other person --------------------------------
  a.type(3, " AND-A-HALF");
  await gb.waitUntil(() => b.text.includes("AND-A-HALF"), "ana's edit to reach bo");
  ok("an edit reached the other editor");

  // ---- and reaches the disk -------------------------------------------
  await ga.waitUntil(
    async () => (await readFile(file, "utf8")).includes("AND-A-HALF"),
    "the edit to be written back",
    8000,
  ).catch(() => {});
  let onDisk = await readFile(file, "utf8");
  if (!onDisk.includes("AND-A-HALF")) {
    // waitUntil takes a sync predicate; poll explicitly.
    for (let i = 0; i < 40 && !onDisk.includes("AND-A-HALF"); i++) {
      await sleep(100);
      onDisk = await readFile(file, "utf8");
    }
  }
  if (!onDisk.includes("AND-A-HALF")) fail(`the file was never written: ${JSON.stringify(onDisk)}`);
  else ok("the edit was written back to the file");

  // ---- concurrent edits converge --------------------------------------
  const before = a.text;
  a.type(0, "<<");
  b.type(b.text.length, ">>");
  await sleep(1200);
  if (a.text !== b.text) {
    fail(`concurrent edits diverged:\n    ana: ${JSON.stringify(a.text)}\n    bo:  ${JSON.stringify(b.text)}`);
  } else if (!a.text.startsWith("<<") || !a.text.trimEnd().endsWith(">>")) {
    fail(`an edit was lost: ${JSON.stringify(a.text)} (was ${JSON.stringify(before)})`);
  } else {
    ok("simultaneous edits converged, neither lost");
  }

  // ---- the terminal rewrites the file underneath them ------------------
  // This is the case that makes ajar different from an editor: the disk is
  // not the document's private property.
  ga.openPty();
  await ga.waitUntil((g) => g.ptys.size >= 1, "a terminal");
  const [pty] = [...ga.ptys.keys()];
  await ga.ready(pty);
  ga.type(pty, `printf 'rewritten by the terminal\\n' > note.txt\r`);

  await ga.waitUntil(
    () => a.text.includes("rewritten by the terminal"),
    "the terminal's write to reach the editors",
    10_000,
  );
  // Each editor on its own time: compared the moment the first had it, the
  // second was a few milliseconds behind on a loaded macOS runner and this
  // failed with the product working (16 October).
  await gb.waitUntil(() => b.text === a.text, "the terminal's write to reach the second editor too", 5000).catch(() => {});
  if (b.text !== a.text) {
    fail(`only one editor saw the external change:\n    ana: ${JSON.stringify(a.text)}\n    bo:  ${JSON.stringify(b.text)}`);
  } else {
    ok("a write from the terminal reached both editors");
  }

  // ---- the write-back loop terminates ---------------------------------
  // If reconciling marked the document dirty, the agent would write it back,
  // see its own write, reconcile again, and never stop.
  const settled = await readFile(file, "utf8");
  await sleep(1500);
  const stillSettled = await readFile(file, "utf8");
  if (settled !== stillSettled) fail("the file kept changing on its own — write-back is looping");
  else ok("the file settled — no write-back loop");

  // ---- editing something that cannot be edited ------------------------
  gb.send(json(CH_DOC, { t: "open", path: "logo.png" }));
  await gb.waitUntil(
    (g) => g.docMessages.some((m) => m.t === "error" && m.path === "logo.png"),
    "a refusal for the binary file",
  );
  ok("a binary file is refused rather than corrupted");

  // ---- awareness travels ----------------------------------------------
  ga.send(
    encode({
      channel: CH_DOC,
      streamId: idA,
      payload: Uint8Array.from([DOC_AWARENESS, 1, 2, 3]),
    }),
  );
  await gb.waitUntil(() => b.awarenessSeen > 0, "an awareness update to reach bo");
  ok("awareness updates are relayed without being interpreted");

  // ---- the disk changes while people are typing ------------------------
  // A change on disk used to be spliced into the document until the two were
  // equal — deleting whatever had been typed since the last write, for
  // everyone. A log being appended to while someone had it open lost every
  // keystroke between appends.
  const log = join(workdir, "log.txt");
  await writeFile(log, "line1\nline2\n");
  const gc = new Guest(WS, session, "cy", key);
  await gc.connect();
  const c = new Editor(gc);
  await c.open("log.txt");
  const typed = "abcdefghijklmnopqrstuvwxyz";
  for (let i = 0; i < typed.length; i++) {
    c.type(i, typed[i]);
    if (i % 5 === 4) await appendFile(log, `H${i}\n`);
    await sleep(60);
  }
  let merged = "";
  for (let i = 0; i < 60; i++) {
    merged = await readFile(log, "utf8");
    if (merged.startsWith(typed) && merged.includes("H24\n") && c.text === merged) break;
    await sleep(100);
  }
  const appends = [4, 9, 14, 19, 24].every((i) => merged.split(`H${i}\n`).length === 2);
  if (!merged.startsWith(typed) || !appends || c.text !== merged) {
    fail(`typing and appends on disk did not both survive:\n    disk:   ${JSON.stringify(merged)}\n    editor: ${JSON.stringify(c.text)}`);
  } else {
    ok("typing not yet written and appends made on disk meanwhile both survive, once each");
  }

  // ---- a branch checked out underneath --------------------------------
  // Hundreds of files at once are announced as "a lot changed", without which.
  // The tree was read again and the open files were not: the editor went on
  // showing the old text, and the next key typed wrote it back.
  const branch = join(workdir, "branch.txt");
  await writeFile(branch, "on the old branch\n");
  const f = new Editor(gc);
  await f.open("branch.txt");
  await mkdir(join(workdir, "many"));
  await Promise.all(
    Array.from({ length: 1500 }, (_, i) => writeFile(join(workdir, "many", `${i}.txt`), "x\n")),
  );
  await writeFile(branch, "on the new branch\n");
  await Promise.all(
    Array.from({ length: 1500 }, (_, i) => writeFile(join(workdir, "many", `${i}.txt`), "yy\n")),
  );
  await gc.waitUntil(() => f.text === "on the new branch\n", "the new branch's text", 10_000).catch(() => {});
  f.type(0, "typed ");
  await sleep(1500);
  const checkedOut = await readFile(branch, "utf8");
  if (checkedOut !== "typed on the new branch\n") {
    fail(`a burst of changes left an open file behind the disk, and typing wrote it back: ${JSON.stringify(checkedOut)}`);
  } else {
    ok("an open file follows the disk through a change to thousands");
  }

  // ---- an open file deleted underneath ---------------------------------
  // It stayed open and editable, every keystroke went nowhere, and the host's
  // log said so four times a second until someone closed the tab.
  await writeFile(join(workdir, "doomed.txt"), "soon gone\n");
  const d = new Editor(gb);
  await d.open("doomed.txt");
  const logged = () => (agent.output.match(/doomed\.txt: .*closed for editing/g) ?? []).length;
  await rm(join(workdir, "doomed.txt"));
  await gb.waitUntil(
    (g) => g.docMessages.some((m) => m.t === "closed" && m.doc_id === d.docId),
    "the document to be closed for its readers",
    8000,
  );
  const reason = gb.docMessages.find((m) => m.t === "closed" && m.doc_id === d.docId).reason;
  d.type(0, "into the void ");
  await sleep(2000);
  if (logged() !== 1) fail(`the host said it ${logged()} times, not once`);
  else ok(`an open file deleted on the host closes for its readers, with the reason ("${reason}"), said once`);

  // ---- files the browser's editor would change -------------------------
  await writeFile(join(workdir, "latin1.txt"), Buffer.from("caf\xe9 na\xefve\n", "latin1"));
  await writeFile(join(workdir, "mixed.txt"), "one\r\ntwo\n");
  for (const name of ["latin1.txt", "mixed.txt"]) {
    gb.send(json(CH_DOC, { t: "open", path: name }));
    await gb.waitUntil(
      (g) => g.docMessages.some((m) => (m.t === "error" || m.t === "opened") && m.path === name),
      `an answer for ${name}`,
    );
    const answer = gb.docMessages.find((m) => (m.t === "error" || m.t === "opened") && m.path === name);
    if (answer.t !== "error") fail(`${name} was opened for editing, which would rewrite bytes nobody typed`);
    else ok(`${name} is refused for editing: ${answer.message}`);
  }

  gc.close();
  ga.close();
  gb.close();
  finish(procs, "editing works: two people, one file, and a terminal writing underneath");
}

main()
  .catch((e) => {
    fail(e.stack ?? String(e));
    procs.killAll();
    process.exit(1);
  })
  .finally(() => {
    if (workdir) rm(workdir, { recursive: true, force: true }).catch(() => {});
  });
