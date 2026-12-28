/* global process, console */
/**
 * Checks what `npm pack` would publish: only `dist/` (plus the files npm
 * always adds), both entries, the types entry and the third-party notices
 * present, and no test-only worker code in it. tsup bundles the
 * `@opencode-ai/sdk` client into dist/, so no dist/ code may import the SDK or
 * contain the name `cross-spawn`, which the SDK pins for its server launcher:
 * either would put the SDK and its dependencies back into users' installs. No
 * declaration file may import the SDK either, since users' type checks would
 * then need a package they do not install. Run by `npm run check:pack` after
 * `npm run compile`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ALWAYS = new Set(["package.json", "README.md", "LICENSE", "LICENSE.md"]);
const REQUIRED = [
  "dist/opencode-session-recall.js",
  "dist/opencode-session-recall.d.ts",
  "dist/distill-worker.js",
  "dist/THIRD_PARTY_NOTICES.md",
];
/** Code only the test entries hold: the stall entry's wait and its name. */
const TEST_ONLY = ["Atomics.wait", "stall-worker", "openStalling"];
/** A static import or re-export, a dynamic import or a require of an `@opencode-ai/sdk` path. */
const SDK_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']@opencode-ai\/sdk(?:\/[^"']*)?["']/u;

const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  encoding: "utf8",
});
// A list of packs up to npm 11, an object keyed by package name from npm 12.
const [pack] = Object.values(JSON.parse(out));
const paths = pack.files.map((file) => file.path);
const problems = [];

for (const path of paths) {
  if (!path.startsWith("dist/") && !ALWAYS.has(path)) problems.push(`${path} is not in dist/`);
  if (path.startsWith("dist/") && /stall|test/i.test(path)) {
    problems.push(`${path} looks like a test entry`);
  }
}
for (const path of REQUIRED) {
  if (!paths.includes(path)) problems.push(`${path} is missing`);
}
for (const path of paths.filter((p) => p.endsWith(".js") || p.endsWith(".d.ts"))) {
  const text = readFileSync(join(process.cwd(), path), "utf8");
  if (SDK_IMPORT.test(text)) problems.push(`${path} imports @opencode-ai/sdk`);
  if (!path.endsWith(".js")) continue;
  for (const marker of TEST_ONLY) {
    if (text.includes(marker)) problems.push(`${path} contains test-only code (${marker})`);
  }
  if (text.includes("cross-spawn")) problems.push(`${path} contains the name cross-spawn`);
}

if (problems.length > 0) {
  console.error(`npm pack would publish what it must not:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log(`npm pack lists ${paths.length} files, all as expected`);
