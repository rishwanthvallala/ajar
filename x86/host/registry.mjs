// Images under Node: from a registry, and kept in a folder (LAYERS, or target/layers). A page is
// let read none of them itself, no registry says it may: serve.mjs hands on what this gets.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { TYPES, pull } from "./image.mjs";

const KEEP = process.env.LAYERS ?? fileURLToPath(new URL("../target/layers/", import.meta.url));
const at = (name) => `${KEEP}/${name.replace(/[^\w.-]/g, "_")}`;
/** Public ones, and no other address: this is asked by whoever opens the page. */
const HOSTS = { "docker.io": "registry-1.docker.io", "ghcr.io": "ghcr.io", "quay.io": "quay.io", "mcr.microsoft.com": "mcr.microsoft.com", "public.ecr.aws": "public.ecr.aws", "registry.k8s.io": "registry.k8s.io", "gcr.io": "gcr.io" };
const SHAPE = /^([a-z0-9.]+)\/([a-z0-9]+(?:[._/-]+[a-z0-9]+)*)\/(manifests|blobs)\/(sha256:[0-9a-f]{64}|\w[\w.-]{0,127})$/;
const tokens = new Map();
async function ask(host, repo, what) {
  const url = `https://${HOSTS[host]}/v2/${repo}/${what}`, go = () => fetch(url, { headers: { accept: TYPES, ...(tokens.has(host + repo) && { authorization: `Bearer ${tokens.get(host + repo)}` }) } });
  let r = await go(); if (r.status !== 401) return r;
  const how = Object.fromEntries([...(r.headers.get("www-authenticate") ?? "").matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]])); if (!how.realm?.startsWith("https://")) return r;
  const t = await fetch(`${how.realm}?${new URLSearchParams({ ...(how.service && { service: how.service }), scope: `repository:${repo}:pull` })}`); if (!t.ok) return r;
  const j = await t.json(); tokens.set(host + repo, j.token ?? j.access_token); r = await go(); return r;
}
/** A file with what is at `path`, or the number that says why not. A tag is asked for again after an hour. */
export async function fetched(path) {
  const m = SHAPE.exec(path); if (!m || !HOSTS[m[1]]) return 404;
  const [, host, repo, kind, ref] = m, fixed = ref.startsWith("sha256:"), file = at(fixed ? ref : path);
  if (existsSync(file) && (fixed || Date.now() - statSync(file).mtimeMs < 3600e3)) return file;
  const r = await ask(host, repo, `${kind}/${ref}`); if (!r.ok) return r.status;
  mkdirSync(KEEP, { recursive: true }); const part = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  await pipeline(Readable.fromWeb(r.body), createWriteStream(part));
  if (fixed && `sha256:${createHash("sha256").update(readFileSync(part)).digest("hex")}` !== ref) return 502;
  renameSync(part, file); return file;
}
const store = {
  get(id) { const f = at(id); return existsSync(`${f}.json`) ? { list: JSON.parse(readFileSync(`${f}.json`, "utf8")), body: `${f}.tar` } : null; },
  async put(id, stream, list) { const f = at(id), part = `${f}.${process.pid}`; mkdirSync(KEEP, { recursive: true }); await pipeline(Readable.fromWeb(stream), createWriteStream(part)); renameSync(part, `${f}.tar`); writeFileSync(`${f}.json.${process.pid}`, JSON.stringify(list())); renameSync(`${f}.json.${process.pid}`, `${f}.json`); return { list: list(), body: `${f}.tar` }; },
};
const get = async (path) => { const f = await fetched(path); return typeof f === "number" ? new Response(null, { status: f }) : new Response(Readable.toWeb(createReadStream(f))); };
export const image = (name, say) => pull(name, { get, store, say });
