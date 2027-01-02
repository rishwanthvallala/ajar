// Any of the workers but the kernel's: a thread or a translator, and another when that is over.
// To make one costs what a small program takes, so they are kept.
import { parentPort } from "node:worker_threads";
import { LIVE } from "./shared.mjs";
import { thread } from "./thread.mjs";
import { translate } from "./translate.mjs";

const kinds = { thread, translate };
parentPort.on("messageerror", (e) => { parentPort.postMessage({ say: `-- lost: ${e?.stack ?? e}` }); });
parentPort.on("message", (given) => {
  kinds[given.kind](given);
  Atomics.sub(given.own, LIVE, 1);
  parentPort.postMessage({ free: true });
});
