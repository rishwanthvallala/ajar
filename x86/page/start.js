// The kernel's worker: what it is given comes first, and it is never done. So what it keeps files in is
// opened before it begins: afterwards it hears of nothing, and needs to ask for nothing. One at a time may
// have that; a worker that was just ended may have it for two seconds more.
onmessage = async ({ data }) => {
  onmessage = null;
  if (data.store) {
    const [folder, file] = data.store; data.store = null;
    try {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("x86-files", { create: true })).getDirectoryHandle(folder, { create: true }), f = await d.getFileHandle(file, { create: true });
      for (const t = performance.now(); ;) try { data.store = await f.createSyncAccessHandle(); break; } catch (e) { if (e.name !== "NoModificationAllowedError" || performance.now() - t > 4000) throw e; await new Promise((r) => setTimeout(r, 50)); }
    } catch (e) { postMessage({ kept: { error: e.name === "NoModificationAllowedError" ? "it is open in another tab" : `this browser has no place for it (${e.name})`, never: true } }); }
  }
  self.given = data; importScripts("linux.js");
};
