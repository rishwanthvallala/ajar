# Shared workspace UI

This document tracks the Ajar/Pad workspace unification introduced by the
OpenSpec change `unify-pad-workspace-ui`.

## Baseline — 18 September 2026

Built from the locked root dependencies with `npm run build`. Sizes are the
production entry assets reported by Vite and recompressed locally with gzip.

| Application | Initial JavaScript | Gzip | Initial CSS | Gzip |
|---|---:|---:|---:|---:|
| Ajar | 367,697 B | 95,409 B | 20,398 B | 4,702 B |
| Pad | 21,373 B | 7,610 B | 3,489 B | 1,235 B |

The editor, editing bindings, terminal, shell, sync, and runtime remain separate
lazy chunks. Baseline screenshots were captured at 1440×900 in dark mode for
both products, plus Ajar's light, mobile, and 200% zoom states, under
`web/artifacts/workspace-ui-baseline/` (the repository intentionally ignores
generated browser artifacts).

Baseline verification:

- `npm run build` passed for Ajar and Pad.
- `scripts/check-workspace-layout.cjs` passed against a fresh Ajar development
  server on port 5193: lifecycle, pointer/keyboard resize, four viewports,
  drawer focus, preferences, preview isolation, lazy loading, and disposal.
- A first run against an unrelated server already occupying port 5173 reached
  the live-session fixture and timed out waiting for Monaco. The isolated rerun
  above establishes the branch baseline and avoids attributing foreign server
  state to this change.

## Implementation result

`packages/workspace-ui` is a private source-only npm workspace. It owns the
workspace DOM, responsive geometry, pointer and keyboard separators, the mobile
Files drawer and focus trap, preference storage, disposal, design tokens, and
workspace styling. It has no transport, persistence, editor, terminal, or
runtime dependency.

| Owner | Responsibilities |
|---|---|
| `packages/workspace-ui` | Shared shell, layout state, accessible drawer/resizers, theme and panel styles |
| `web/src/workspace.ts` | Ajar adapter and lazy `EditorPane`; Ajar session code still owns host controls and terminal tabs |
| `pad/src/workspace.ts` | Pad action/file/editor/preview/terminal mount points over the shared shell |
| `pad/src/app.ts` | Monaco models, Yjs peers, durable saves, WASIX runtime, xterm console, Run/Share and server preview; the Share dialog itself is `pad/src/share.ts` |

Ajar continues to restore `ajar.sidebar`, `ajar.sidebarWidth`, and `ajar.split`.
Pad uses the corresponding `pad.*` keys. Storage access is guarded so denied or
invalid values fall back to a usable 15 rem sidebar and 60/40 editor-terminal
split. Layout notifications refit Monaco and xterm without remounting them.

Pad now mounts Run, Preview, Share, Your pads, active filename,
connection/save status, presence, file creation, Monaco, xterm, server
preview, and for a viewer a Viewing bar, into the shared regions. The server iframe replaces Monaco inside the upper region and exposes
an explicit **Back to editor** control. The iframe still uses the separately
configured preview origin. Hidden preview content is asserted to occupy no row
at boot.

## Theme, languages and the Colours switch — 2 October 2026

The shell also owns two preferences, kept with the layout ones under the same
prefix: `ajar.theme` / `pad.theme` (`system`, `light` or `dark`) and
`ajar.highlight` / `pad.highlight` (`on` or `off`).

- **Theme.** `src/theme.ts` sets `data-theme` on `<html>` for a chosen theme
  and removes it for System; `theme.css` holds the dark tokens twice — under
  `prefers-color-scheme` when the attribute is not `light`, and under
  `[data-theme="dark"]`. Each product's `main.ts` calls `applyStoredTheme()`
  first thing, because both CSPs forbid an inline head script. Monaco and
  xterm follow through `onThemeChange()`; Monaco uses `ajar-light` /
  `ajar-dark`, which are `vs` / `vs-dark` plus the CSV column colours and,
  since 7 October, an editor and gutter background of the shell's `--surface`
  (`#ffffff`, `#161a22`), so the editor sits in the page rather than on
  Monaco's own grey. Those two are written out in `defineEditorThemes`, not
  read from `theme.css`: a change to `--surface` has to be made in both. The
  same two themes set the line numbers and a CSV's delimiters at WCAG AA
  against that surface since 18 October (review M6): line numbers `#5d6673`
  light and `#9aa3b0` dark, the current line's `#1f2937` and `#e6e9ee`, and
  the final empty line's dimmed number `#6e7681` and `#7d8592` (4.6:1 and
  4.7:1), where Monaco's own dim was 1.8:1 and 2.2:1; and since 20 October
  comments, `#008000` light and `#6a9955` dark (5.1:1 and 5.2:1), where
  Monaco's dark green was 4.39:1 on this darker surface. Each
  product's terminal takes `--surface` from the stylesheet — the pad's since
  September, ajar's since 7 October. ajar's landing page has its own theme
  switch since 7 October, writing the same `ajar.theme`. The
  other stylesheet rules that read `prefers-color-scheme` — dark text on
  ajar's accent buttons in `web/src/style.css`, and the pad's account pages
  in `pad/src/accounts.css` — honour the attribute the same way.
- **Languages.** `src/languages.ts` is the one `languageFor`, read from Monaco's
  registry. Ajar's viewer had its own 25-extension map until this change.
  `src/delimited.ts` registers `csv` and `tsv`; `delimited-tokens.ts` is fetched
  on first use, like Monaco's own tokenizers.
- **Colours off** sets every model to `plaintext`, which stops tokenizing
  rather than hiding colours. The shell renders the button and calls
  `onHighlightChange`; each product re-languages its own models.

Checked by `scripts/test-ui.cjs`: both layout suites cycle the theme, and
`checkPadEditor` drives the built pad's Monaco — languages, the CSV chunk
fetched only when a folder has a CSV, Colours across a reload, and Dark
reaching Monaco and xterm. The tokenizer's edge cases are in
`pad/src/check.ts`.

## What the page is built from, beyond the shell — 19 November 2026

Until then the package was the shell and its layout, and everything a page
did inside it was each product's own. The pad's did a great deal more by
November — search, a Markdown file formatted, Format, starters, a tree that
makes and moves things — and the guest's page of a session had none of it:
[ajar-parity.md](ajar-parity.md). What is not the pad's own by nature now
lives here, and both import it:

| Module | What |
|---|---|
| `kit.ts`, `kit.css` | Elements, buttons, toasts, the modal, the confirm dialog. Out of `pad/src/ui.ts`, which keeps the pad's brand, sign-in buttons and name dialog and passes the rest on |
| `index.ts` | The shell; since 23 December also Help (`addHelp`), in the header or, on a phone, under the files, and a phone's header with the name over the status (`workspace.css`) |
| `icons.ts`, `tree-icons.ts` | The inline SVG both draw |
| `names.ts` | What a name typed into a file tree may be, and where a dragged row may land |
| `socket.ts` | When a page's socket to the relay has gone without saying so (`Pulse`), and how long to wait before dialling again (`spread`) |
| `search.ts`, `search-match.ts`, `search-keys.ts`, `search-worker.ts` | The sidebar's search. Drawn on a `SearchSurface` either product's workspace is; its words ("this pad", "this folder") and, for contents, where it searches — in its worker, or wherever the product says (`find`: the host of a session) — are the product's |
| `markdown.ts` | A Markdown file formatted and sanitised |
| `format.ts` | The formatters, each fetched when first used |
| `starters.ts` | What an empty file can start as |
| `problems.ts` | Where a program's output points into the folder |
| `images.ts` | Which files are pictures |
| `undo.ts` | Undo in a file other people are in too: a model's undo and redo handed to its Yjs document while the two are bound, and a change from outside put in without leaving Monaco's own steps pointing at the wrong text |
| `suggest.ts` | The Suggest switch over `@ajar/complete`, told by each product whether there is a model to load |
| `tools.css` | The styles of all of the above that are drawn in the shell — the search panel, the editor's tools, a formatted file, an image, a terminal's keys and tab, a phone on its side — scoped to `.shell`, which both are in |

Their dependencies — the formatters, marked, DOMPurify, jsonc-parser — are
this package's now.

**Moved without moving a pixel of the pad.** Its stylesheets were split by
where the rules stood, and thirty screenshots of the built pad — light and
dark, a phone upright and on its side, search, the replace preview, a name
being typed, a starter, the dialogs, the dashboard, the guide, the plans —
were the same bytes before and after.

What stays each product's: the pad's tree is a list of buttons drawn whole,
which a pad's few hundred files allow, and the session's is windowed and one
stop for the keyboard, for a folder of twenty thousand; they share their
icons, their naming rules and their look, not their code. And what each does
with a search's result, a formatted file's link or a starter is its own —
the pad's `app.ts`, the session's `workspace.ts` and `viewer.ts`.

One difference between the two editors that sharing uncovered: the pad's
Monaco (0.55) loads the editor's standard features — find and replace, the
right-click menu, folding, grey text for a suggestion — whenever a language
is registered; the session's (0.56) does not, and until this change had
none of them. It asks for them by name now (`features/register.all`).

## Development previews

```sh
npm run dev:ajar
# http://127.0.0.1:5173/?preview=workspace

npm run dev:pad
# http://127.0.0.1:5175/?preview=workspace
```

Pad checks `/?preview=workspace` before importing its store, peer, package
mirror, or runtime bootstrap. Its fixture covers populated, empty, saving, save
failure/retry, runtime loading, running, and disconnected states. Preferences
are in memory; Run and Share are simulated. The root UI gate asserts that the
fixture makes no API, peer WebSocket, Wasmer, mirrored-package, or service
worker request. Vite eliminates the fixture from production: the production
query follows the normal Pad flow and contains no fixture controls or chunk.

## Landmarks — 7 October 2026

The shell's title is a heading now, `<h1 id="workspace">`, styled as the same
quiet line it was as a `<strong>`, and the editor and terminals sit in
`<main class="main">`, so a screen reader has a heading to land on and a main
region to skip to. `workspace.css` also carries `.visually-hidden`, for words
there for a screen reader and not the eye — ajar uses it so a terminal tab
reads "terminal 1, also here: bob". What fills those regions is each product's
own: ajar's file tree is an ARIA tree with one roving stop
(`web/src/tree.ts`); the pad's rows are still buttons (`pad/src/files.ts`).

The sidebar's separator is inside the Files `<aside>` since 18 October: it sat
between the aside and `<main>`, in no landmark (review M6). It is drawn over
the grid's 8px track beside the aside (`left: 100%`), and `<main>` takes the
last column by line, `-2 / -1`, rather than the third by its place, so the
track and the one-column layouts are as they were.
`check-workspace-layout.cjs` asserts nothing a keyboard reaches is outside a
landmark.

Narrow — the files a drawer — is under 48 rem wide, and since 18 October also
a touch screen on its side 30 rem tall or less, where the width is better spent
on the editor and the terminal (the pad puts those side by side there).

## Final bundle comparison — 19 September 2026

The comparable entry/controller assets from the locked production build are:

| Application | Baseline raw/gzip | Final raw/gzip | Change |
|---|---:|---:|---:|
| Ajar JS entry | 367,697 / 95,409 B | 368,182 / 95,089 B | +485 / -320 B |
| Ajar CSS | 20,398 / 4,702 B | 21,156 / 4,756 B | +758 / +54 B |
| Pad JS entry/bootstrap path | 21,373 / 7,610 B | 37,485 / 12,715 B | +16,112 / +5,105 B |
| Pad CSS | 3,489 / 1,235 B | 11,793 / 2,900 B | +8,304 / +1,665 B |

Pad's final JS figure combines the 423-byte entry, 1,820-byte preload helper,
and 35,242-byte normal bootstrap. The gzip increase is below the proposed
10 KiB review threshold. The existing editor, xterm, shell/runtime support,
sync, and Wasmer assets retain their separate chunks; the development fixture
is absent from `dist`. Ajar imports no Pad code.

## Requirement and validation ledger

| Area | Delivered evidence |
|---|---|
| Shared presentation | Both products consume `@ajar/workspace-ui`; the Ajar layout suite and Pad layout suite pass pointer/keyboard resizing, bounds, focus return, disposal, light/dark themes, four viewports, and larger text. |
| Ajar behavior | Existing lazy-editor, stale-selection, terminal input/resize, drawer, storage restoration/failure, and remount checks pass. |
| Pad behavior | Root boot checks preserve Monaco content and undo history plus xterm contents across layout/theme changes. File/folder controls and all product actions remain reachable at desktop and mobile sizes. |
| Status and preview | Accessible Pad fixtures cover every planned status; preview switching retains editor state and terminal height, the normal boot has no blank preview row, and the real flow keeps the separate preview origin plus error recovery. |
| Fixture isolation | No API/runtime/package/socket/service-worker activity; no production preference writes; production omits fixture controls and code. |
| Delivery | Root lockfile, typecheck, Docker copy inputs, and both frontend production builds include the shared package. |

Validation completed on Windows:

- Clean `npm ci --ignore-scripts --no-audit --no-fund` passed.
- `npm run typecheck` passed all three workspaces.
- `npm run build` passed Ajar and Pad.
- `npm run test:ui` passed both layout suites and both production boot checks.
- `node --check` passed the changed browser harnesses.
- `git diff --check` passed.

The real Pad app/runtime harness and Ajar smoke suites could not run on this
Windows host because no Rust/Cargo toolchain or `ajar-relay.exe` is installed;
those flows remain the supported Linux CI release gate. Docker copied the new
package in both manifest-install and source-build phases, but local image
construction could not start because the Docker Desktop Linux engine is not
running. These unavailable checks are not reported as passes.

The relay-dependent Pad verification this left open is routine now:
`check.sh` runs `pad/scripts/terminal-check.mjs`, `user-check.mjs` and
`accounts-check.mjs` on every CI run, the last against a real relay with an
owner, an editor and a viewer in one pad. `app-check.mjs` and
`preview-check.mjs` are run by hand — see
[testing.md](testing.md#the-pads-own-harnesses).
