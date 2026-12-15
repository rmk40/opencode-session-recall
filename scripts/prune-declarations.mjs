/* global console */
/**
 * Keeps only the declaration files that the package's types entry,
 * dist/opencode-session-recall.d.ts, reaches through relative imports, and
 * removes every other `.d.ts` and `.d.ts.map` from dist/, then the directories
 * that leaves empty. tsc emits a declaration for every module, and the
 * internal ones import `@opencode-ai/sdk`, which the package bundles instead
 * of depending on, so users' type checks would need a package they do not
 * install. A relative import that names a missing declaration throws, which
 * fails the build. Run by `npm run compile` after `tsc --emitDeclarationOnly`.
 */
import { readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const DIST = "dist";
const ENTRY = join(DIST, "opencode-session-recall.d.ts");
/** A relative module specifier in an import, a re-export or an import type. */
const RELATIVE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/gu;

const reached = new Set();
const pending = [{ file: ENTRY, from: undefined }];
while (pending.length > 0) {
  const { file, from } = pending.pop();
  if (reached.has(file)) continue;
  reached.add(file);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const via = from ? `, imported by ${from}` : "";
    throw new Error(`cannot read declaration ${file}${via}`, { cause: error });
  }
  for (const [, specifier] of text.matchAll(RELATIVE)) {
    pending.push({ file: join(dirname(file), specifier.replace(/\.js$/u, ".d.ts")), from: file });
  }
}

let removed = 0;
const directories = [];
for (const entry of readdirSync(DIST, { recursive: true, withFileTypes: true })) {
  const path = join(entry.parentPath, entry.name);
  if (entry.isDirectory()) {
    directories.push(path);
    continue;
  }
  const declaration = path.endsWith(".d.ts.map") ? path.slice(0, -".map".length) : path;
  if (declaration.endsWith(".d.ts") && !reached.has(declaration)) {
    rmSync(path);
    removed += 1;
  }
}
// Deepest first, so a parent left empty by its children goes too.
for (const directory of directories.sort((a, b) => b.length - a.length)) {
  if (readdirSync(directory).length === 0) rmdirSync(directory);
}
console.log(
  `kept ${reached.size} declaration files, removed ${removed} other declarations and maps`,
);
