import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/**
 * One DOMPurify in a page, and it the one this package pins.
 *
 * Monaco ships a copy of DOMPurify inside its own build
 * (`esm/vs/base/browser/dompurify/dompurify.js`) and imports it by that path,
 * so the version its package.json names is never what a page gets, and no
 * `npm update`, override or audit fix reaches it: the copy is whatever was
 * current when that Monaco was cut. On 28 November 2026 the pad's page
 * carried 3.2.7 that way and the session's 3.4.8 — twenty and eight published
 * advisories behind — beside the 3.4.8 these pages sanitize Markdown with.
 *
 * So Monaco's import is pointed at this package's own, in both builds: an
 * alias for both `vite.config.ts` files. The two export the same thing, a
 * default that is the sanitizer, and Monaco uses that default instance while
 * `markdown.ts` makes one of its own (`purify(window)`), so neither's hooks
 * are the other's. `scripts/check-deps.mjs` holds that each built page
 * has one, at the version pinned.
 */
export function oneSanitizer(): { find: RegExp; replacement: string } {
  const ours = createRequire(import.meta.url).resolve("dompurify");
  // With forward slashes on Windows too: it is put where an import's path was.
  return { find: /^\.\/dompurify\/dompurify\.js$/, replacement: join(dirname(ours), "purify.es.mjs").replace(/\\/g, "/") };
}
