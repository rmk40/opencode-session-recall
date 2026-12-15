/* global process, console, fetch */
// Usage: node scripts/check-provenance.mjs <package-name> [<baseline-file>]
//
// Fails when any published version of <package-name> has no SLSA provenance
// attestation and is not listed in <baseline-file>. A version counts as
// attested only when its registry metadata carries
// dist.attestations.provenance.predicateType with an SLSA provenance type
// (https://slsa.dev/provenance/...). Each baseline line is a version followed
// by the reason it has no provenance; `#` starts a comment. A baseline line
// whose version is not published is printed as a warning, so it can be
// removed. The baseline defaults to .github/provenance-baseline.txt. The
// caller passes the name, so the script sends the registry nothing it read
// from a file.
//
// Exit codes: 0 when every published version has provenance or a baseline
// line, or the package is not published; 1 on a version without either or
// an invalid baseline line; 2 on a usage error or when the check could not
// run: the name is not a valid npm package name, the baseline cannot be
// read, or the registry query failed (an HTTP error, a network failure, or a
// response that is not a package document with a versions object). A tool
// error is reported as an `::error` annotation and never counts as a clean
// check.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { command, flatten } from "./check-audit.mjs";

const REGISTRY = "https://registry.npmjs.org";
/** A package name npm accepts for a new package: lowercase, optionally scoped. */
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const DEFAULT_BASELINE = ".github/provenance-baseline.txt";
const SLSA_PROVENANCE = "https://slsa.dev/provenance/";
const EXIT_TOOL_ERROR = 2;

/** A check that could not run, as opposed to one that found missing provenance. */
class ProvenanceToolError extends Error {}

/** A thrown value's message, on one line. */
function errorMessage(error) {
  return flatten(error instanceof Error ? error.message : error);
}

/**
 * Parses baseline text into a map of version to reason, a map of version
 * to its line number, and the lines without a reason.
 */
export function parseBaseline(text) {
  const baseline = new Map();
  const lines = new Map();
  const errors = [];
  // Lines end at CRLF, LF or a lone CR, as an editor numbers them. A line
  // or paragraph separator stays inside a line, so the s flag lets a
  // comment run past one, which `.` does not match otherwise.
  text.split(/\r\n|\r|\n/u).forEach((raw, index) => {
    const line = raw.replace(/#.*$/su, "").trim();
    if (line === "") return;
    const [version, ...reason] = line.split(/\s+/u);
    if (reason.length === 0) {
      errors.push(`line ${index + 1}: "${version}" needs a reason after the version`);
      return;
    }
    baseline.set(version, reason.join(" "));
    lines.set(version, index + 1);
  });
  return { baseline, lines, errors };
}

/** Whether a version's registry metadata carries an SLSA provenance attestation. */
export function hasProvenance(manifest) {
  const predicateType = manifest?.dist?.attestations?.provenance?.predicateType;
  return typeof predicateType === "string" && predicateType.startsWith(SLSA_PROVENANCE);
}

/** Lists published versions without provenance that the baseline does not exempt. */
export function findMissingProvenance(packument, baseline) {
  return Object.entries(packument.versions ?? {})
    .filter(([version, manifest]) => !hasProvenance(manifest) && !baseline.has(version))
    .map(([version]) => version);
}

/** Lists baseline versions that the registry does not have. */
export function findUnpublishedBaseline(packument, baseline) {
  const versions = packument.versions ?? {};
  return [...baseline.keys()].filter((version) => !Object.hasOwn(versions, version));
}

/**
 * Returns the registry's package document for `name`, or undefined when the
 * registry does not have the package. Throws ProvenanceToolError when the
 * query fails or the answer has no versions object.
 */
async function fetchPackument(name) {
  // The name comes from the command line, so only a name npm could publish
  // goes into the registry URL.
  const valid = NPM_NAME.exec(name);
  if (!valid) {
    throw new ProvenanceToolError(`${JSON.stringify(name)} is not a valid npm package name`);
  }
  const url = `${REGISTRY}/${valid[0].replaceAll("/", "%2F")}`;
  let response;
  try {
    response = await fetch(url, { headers: { accept: "application/json" } });
  } catch (error) {
    throw new ProvenanceToolError(`GET ${url} failed: ${errorMessage(error)}`);
  }
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new ProvenanceToolError(`GET ${url} returned HTTP ${response.status}`);
  }
  let packument;
  try {
    packument = await response.json();
  } catch (error) {
    throw new ProvenanceToolError(
      `GET ${url} returned a body that is not JSON: ${errorMessage(error)}`,
    );
  }
  if (!isObject(packument)) {
    throw new ProvenanceToolError(`GET ${url} returned JSON that is not a package document`);
  }
  if (!isObject(packument.versions)) {
    throw new ProvenanceToolError(
      `GET ${url} returned a package document without a versions object`,
    );
  }
  return packument;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readBaseline(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw new ProvenanceToolError(`cannot read ${path}: ${errorMessage(error)}`);
  }
}

async function main() {
  const [name, baselinePath = DEFAULT_BASELINE] = process.argv.slice(2);
  if (name === undefined || name === "") {
    console.error("usage: node scripts/check-provenance.mjs <package-name> [<baseline-file>]");
    process.exit(EXIT_TOOL_ERROR);
  }
  let packument;
  let baseline;
  let lines;
  try {
    let errors;
    ({ baseline, lines, errors } = parseBaseline(readBaseline(baselinePath)));
    for (const error of errors) {
      console.log(command("error", "Invalid provenance baseline", `${baselinePath} ${error}`));
    }
    if (errors.length > 0) process.exit(1);
    packument = await fetchPackument(name);
  } catch (error) {
    if (!(error instanceof ProvenanceToolError)) throw error;
    console.log(command("error", "Provenance check could not run", error.message));
    process.exit(EXIT_TOOL_ERROR);
  }
  if (!packument) {
    console.log(`${name} is not published; nothing to check.`);
  } else {
    const published = Object.keys(packument.versions).length;
    console.log(
      `Checked ${published} published versions of ${name}; ${baseline.size} listed in the baseline.`,
    );
  }
  const missing = packument ? findMissingProvenance(packument, baseline) : [];
  // With nothing published, every baseline line names an unpublished version.
  for (const version of findUnpublishedBaseline(packument ?? { versions: {} }, baseline)) {
    console.log(
      command(
        "warning",
        "Stale provenance baseline",
        `${baselinePath} line ${lines.get(version)}: ${name}@${version} is not published; remove the line.`,
      ),
    );
  }
  for (const version of missing) {
    console.log(
      command("error", "Missing provenance", `${name}@${version} has no provenance attestation`),
    );
  }
  if (missing.length > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
