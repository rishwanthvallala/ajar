import { applyStoredTheme } from "@ajar/workspace-ui/theme";
import "@ajar/workspace-ui/theme.css";
import "@ajar/workspace-ui/workspace.css";
import "@ajar/workspace-ui/tools.css";
import "./style.css";
import "@ajar/workspace-ui/kit.css";
import "./accounts.css";
import { loadEditor, opensAPad } from "./editor-load";

applyStoredTheme("pad");

const fixture = import.meta.env.DEV && new URLSearchParams(location.search).get("preview") === "workspace";

if (fixture) {
  void import("./workspace-preview").then(({ startWorkspacePreview }) => startWorkspacePreview());
} else {
  // The editor's code is most of what a pad's opening waits for: asked for
  // here, beside the page's own, rather than after them (editor-load.ts).
  if (opensAPad(location.pathname)) void loadEditor().catch(() => {});
  void import("./bootstrap").then(({ startPad }) => startPad(), unloaded);
}

/**
 * The page's own scripts could not be had. A deploy takes the old ones away,
 * so a page asked for just before one finds nothing where it says they are;
 * and a connection drops. It was an empty page until 23 December.
 */
function unloaded(): void {
  const root = document.getElementById("app")!;
  root.innerHTML = `<main class="center"><section class="card gate" role="alert"><h1>This page did not finish loading</h1>
<p class="muted">Either the connection dropped, or a new version was put up as it was opening. Nothing saved is lost.</p>
<button type="button" class="btn btn-block btn-primary"><span class="btn-label">Reload</span></button></section></main>`;
  root.querySelector("button")!.onclick = () => location.reload();
}
