import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "..");
export type Manifest = { version: 1; files: string[]; source: string; exclusions: string[] };
const forbidden = /(?:^|\/)(?:skills|sessions|blobs|browser-profiles|profiles|screenshots|cache|private|terminal-sessions|custom-session-files|\.entire)(?:\/|$)|^agent\/reliability(?:\/|$)|(?:^|\/)(?:auth|credentials|bootstrap|selected-profile|install-id)(?:[.\/]|$)|\.(?:db(?:-.*)?|sqlite(?:-.*)?|log|png|jpe?g|webp|pem|key|p12|pfx)$/i;
const localBrowser = /(?:^|\/)(?:zen-browser[^/]*|zen[^/]*\.json|policies\.json)$/i;
export function manifest(root = ROOT): Manifest {
  const value = JSON.parse(readFileSync(join(root, "publication.json"), "utf8")) as Manifest;
  if (value.version !== 1 || !Array.isArray(value.files) || !value.files.length || new Set(value.files).size !== value.files.length) throw Error("Invalid nonempty publication inventory");
  for (const file of value.files) {
    if (!file || file.startsWith("/") || file.split("/").some(part => part === ".." || !part) || forbidden.test(file) || localBrowser.test(file)) throw Error(`Prohibited publication path: ${file}`);
  }
  return value;
}
export function audit(root = ROOT): string[] {
  const allowed = new Set(manifest(root).files);
  const files: string[] = [];
  function walk(directory: string) {
    for (const name of readdirSync(directory)) {
      const absolute = join(directory, name), file = relative(root, absolute).split("\\").join("/");
      if (file === ".git") continue;
      if (name === "node_modules" || name === ".venv" || name === "__pycache__") continue;
      const info = lstatSync(absolute);
      if (info.isSymbolicLink()) throw Error(`Publication symlink refused: ${file}`);
      if (info.isDirectory()) { walk(absolute); continue; }
      if (!info.isFile() || !allowed.has(file) || forbidden.test(file) || localBrowser.test(file)) throw Error(`Unreviewed or private publication file: ${file}`);
      const bytes = readFileSync(absolute);
      if (bytes.includes(0)) throw Error(`Binary publication file refused: ${file}`);
      const text = bytes.toString("utf8");
      if (/\/(?:home|Users)\/[A-Za-z0-9._-]+\//.test(text)) throw Error(`Machine-local home path in ${file}`);
      files.push(file);
    }
  }
  walk(root);
  for (const file of allowed) if (!files.includes(file)) throw Error(`Missing publication file: ${file}`);
  return files.sort();
}
export function sha256(file: string): string { return createHash("sha256").update(readFileSync(file)).digest("hex"); }
