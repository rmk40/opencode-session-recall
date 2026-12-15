/* global process, console */
// Usage: node scripts/check-audit.mjs [--sync-only]
//
// Runs `npm audit` over the full dependency tree, dev, optional and peer
// dependencies included, and fails on any advisory of any severity that
// .github/audit-exceptions.txt does not list. Each exception line reads
//
//   <advisory id> <expires YYYY-MM-DD> <reason>
//
// where the ID is a GHSA ID or a numeric npm advisory ID; a numeric ID
// matches only an advisory without a GHSA ID. `#` starts a comment, so a
// reason cannot contain it. A line fails the audit when it is malformed,
// when its expiry date has passed, or when the expiry is more than 90 days
// after the day of the run, so every exception is reviewed at least that
// often. An exception that matches no reported advisory is stale and
// printed as a warning, so it can be removed.
//
// The allow-ghsas list in .github/dependency-review-config.yml must hold
// exactly the GHSA IDs of the exception file, so dependency review accepts
// the same advisories as this audit. The check names every ID that one
// side lists and the other lacks. It reads the file with the yaml package
// and accepts what the action accepts: a list of GHSA IDs, or `[]` or no
// key for an empty list. A bare `allow-ghsas:` with no items reads as null,
// which the action rejects, so the check reports it. --sync-only checks
// both files and their sync without running `npm audit`, so it needs no
// network.
//
// Text from the registry, such as advisory titles, is put on one line
// before it is logged, and escaped in workflow commands.
//
// Exit codes: 0 when every advisory is listed and the two lists match, 1 on
// an unlisted advisory, an invalid or expired exception, an invalid config
// or lists that differ, 2 when the audit could not run or its report could
// not be read. A tool error never counts as a clean audit.
//
// When GITHUB_STEP_SUMMARY is set, the result is also appended to the job
// summary.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";

export const EXCEPTIONS_FILE = ".github/audit-exceptions.txt";
export const DEPENDENCY_REVIEW_CONFIG = ".github/dependency-review-config.yml";
export const EXIT_CLEAN = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_TOOL_ERROR = 2;
export const AUDIT_TIMEOUT_MS = 10 * 60_000;
export const MAX_EXCEPTION_DAYS = 90;

const SEVERITY_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const GHSA = "GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}";
const GHSA_ID = new RegExp(`^${GHSA}$`, "iu");
const GHSA_IN_URL = new RegExp(`/(${GHSA})/?$`, "iu");
// dependency-review-action compares allow-ghsas entries with GitHub's
// advisory IDs exactly, and GitHub writes the part after "GHSA" in lowercase.
const CANONICAL_GHSA_ID = new RegExp(`^${GHSA}$`, "u");
const NUMERIC_ID = /^\d+$/u;

/** An `npm audit` run that produced no report the check can trust. */
export class AuditToolError extends Error {}

function isSeverity(value) {
  return typeof value === "string" && Object.hasOwn(SEVERITY_RANK, value);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeId(id) {
  return GHSA_ID.test(id) ? `GHSA${id.slice(4).toLowerCase()}` : id;
}

/** Returns the YYYY-MM-DD date `text` names, in UTC, or undefined. */
function parseDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text);
  if (!match) return undefined;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return date;
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86_400_000);
}

/** The run date as YYYY-MM-DD in UTC. */
export function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Parses the exception file. Returns the valid entries by advisory ID, the
 * line of every advisory ID a line names whether or not the rest of the
 * line is valid (named), and the lines that fail the audit: an ID that is
 * neither a GHSA ID nor a numeric advisory ID, an expiry that is not a
 * YYYY-MM-DD date, has passed or is more than MAX_EXCEPTION_DAYS after
 * `today`, a missing reason, or an ID listed twice. `today` is the run date
 * as YYYY-MM-DD in UTC.
 */
export function parseExceptions(text, today = utcToday()) {
  const todayDate = parseDate(today);
  if (!todayDate) {
    throw new Error(`today must be a YYYY-MM-DD date, not ${today}`);
  }
  const latest = addDays(todayDate, MAX_EXCEPTION_DAYS);
  const entries = new Map();
  const named = new Map();
  const problems = [];
  // Lines end at CRLF, LF or a lone CR, as an editor numbers them. A line
  // or paragraph separator stays inside a line, so the s flag lets a
  // comment run past one, which `.` does not match otherwise.
  text.split(/\r\n|\r|\n/u).forEach((raw, index) => {
    const line = index + 1;
    const content = raw.replace(/#.*$/su, "").trim();
    if (content === "") return;
    const [id, expires, ...reason] = content.split(/\s+/u);
    const problem = (message) => problems.push({ line, message });
    if (!GHSA_ID.test(id) && !NUMERIC_ID.test(id)) {
      problem(
        `"${id}" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>`,
      );
      return;
    }
    const key = normalizeId(id);
    const first = named.get(key);
    if (first === undefined) named.set(key, line);
    const expiresDate = parseDate(expires ?? "");
    if (!expiresDate) {
      problem(`"${expires ?? ""}" is not a YYYY-MM-DD expiry date`);
      return;
    }
    if (reason.length === 0) {
      problem(`${id} needs a reason after the expiry date`);
      return;
    }
    if (first !== undefined) {
      problem(`${key} is already listed on line ${first}`);
      return;
    }
    if (expiresDate < todayDate) {
      problem(`the exception for ${key} expired on ${expires}`);
      return;
    }
    if (expiresDate > latest) {
      problem(
        `the exception for ${key} expires on ${expires}, more than ${MAX_EXCEPTION_DAYS} days after ${today}`,
      );
      return;
    }
    entries.set(key, { id: key, line, expires, reason: reason.join(" ") });
  });
  return { entries, named, problems };
}

/**
 * Reads the allow-ghsas list from the dependency review config with the
 * yaml package and checks it the way dependency-review-action reads it. The
 * document must be a mapping, and allow-ghsas must be absent or a list of
 * GHSA IDs in the form GitHub writes them, without duplicates; absent and
 * `[]` both mean an empty list. YAML reads a bare `allow-ghsas:` as null,
 * which the action rejects. The yaml package rejects a key given twice, as
 * the action does, so a second allow-ghsas key is reported as invalid YAML.
 * A problem carries a line number where the text gives one and otherwise
 * names the list item.
 */
export function parseAllowGhsas(text) {
  const problems = [];
  // Lines as the yaml package counts them: it ends a line only at LF or CRLF.
  const keyIndex = text
    .split(/\r?\n/u)
    .findIndex((raw) => /^(?:allow-ghsas|"allow-ghsas"|'allow-ghsas')\s*:/u.test(raw));
  const keyLine = keyIndex === -1 ? undefined : keyIndex + 1;
  let document;
  try {
    document = parseYaml(text);
  } catch (error) {
    // The yaml package's message names the line and column on its first
    // line, which ends in a colon, and quotes the source on the lines after.
    const message = error instanceof Error ? error.message : toText(error);
    const first = message.split(/\r?\n/u)[0].replace(/:$/u, "");
    problems.push({ message: `is not valid YAML: ${first}` });
    return { ids: [], problems };
  }
  if (!isObject(document)) {
    problems.push({
      message: "must be a YAML mapping of the action's options",
    });
    return { ids: [], problems };
  }
  if (!Object.hasOwn(document, "allow-ghsas")) return { ids: [], problems };
  const value = document["allow-ghsas"];
  if (value === null) {
    problems.push({
      line: keyLine,
      message:
        "allow-ghsas has no items, which YAML reads as null and dependency-review-action rejects; write `allow-ghsas: []` for an empty list",
    });
    return { ids: [], problems };
  }
  if (!Array.isArray(value)) {
    problems.push({
      line: keyLine,
      message:
        "allow-ghsas must be a list of GHSA IDs: `allow-ghsas: []`, or one `- GHSA-…` item per line",
    });
    return { ids: [], problems };
  }

  const ids = [];
  const firstItem = new Map();
  value.forEach((item, index) => {
    const where = `allow-ghsas item ${index + 1}`;
    if (typeof item !== "string") {
      problems.push({
        message: `${where} is ${describeNonString(item)}, not a GHSA ID`,
      });
      return;
    }
    if (!CANONICAL_GHSA_ID.test(item)) {
      problems.push({
        message: GHSA_ID.test(item)
          ? `${where}: write ${item} as ${normalizeId(item)}, the form the action matches`
          : `${where}: "${flatten(item)}" is not a GHSA ID`,
      });
      return;
    }
    if (firstItem.has(item)) {
      problems.push({
        message: `${where}: ${item} is already item ${firstItem.get(item)}`,
      });
      return;
    }
    firstItem.set(item, index + 1);
    ids.push(item);
  });
  return { ids, problems };
}

/**
 * Returns the GHSA IDs the exception file lists that allow-ghsas lacks,
 * and the reverse. A numeric advisory ID has no GHSA ID to allow in
 * dependency review, so it takes no part.
 */
export function compareAllowGhsas(entries, allowed) {
  const excepted = [...entries.keys()].filter((id) => CANONICAL_GHSA_ID.test(id));
  const allowedIds = new Set(allowed);
  const exceptedIds = new Set(excepted);
  return {
    missingFromConfig: excepted.filter((id) => !allowedIds.has(id)),
    missingFromExceptions: allowed.filter((id) => !exceptedIds.has(id)),
  };
}

/**
 * A run's exit status and the last five lines of its error output that hold
 * more than whitespace and control characters, each on one line.
 */
function describeOutput(result) {
  const stderr = toText(result.stderr ?? "")
    .split(/\r\n|\r|\n/u)
    .map((line) => flatten(line).trim())
    .filter((line) => line !== "")
    .slice(-5)
    .join(" / ");
  const status = `exit status ${toText(result.status)}`;
  return stderr === "" ? status : `${status}: ${stderr}`;
}

/**
 * Reads an `npm audit --json` run into a map of advisory ID to advisory.
 * The report maps each vulnerable package name to an entry whose `via`
 * list holds the advisories against that package as objects and, as plain
 * names, the vulnerable packages it depends on. An advisory is keyed by
 * the GHSA ID in its URL, or by its numeric npm advisory ID (`source`)
 * when the URL has none. Throws AuditToolError for anything other than a
 * report npm completed: a failed spawn, output that is not JSON, an npm or
 * registry error object, a report format this check does not know, a
 * package that names another the report does not list, an unexpected exit
 * status, or a report that contradicts its exit status.
 */
export function parseAuditReport(result) {
  if (result.error) {
    throw new AuditToolError(`npm audit did not run: ${toText(result.error.message)}`);
  }
  if (result.status === null) {
    throw new AuditToolError(`npm audit was stopped by signal ${toText(result.signal)}`);
  }
  let report;
  try {
    report = JSON.parse(result.stdout ?? "");
  } catch {
    throw new AuditToolError(`npm audit printed no JSON report (${describeOutput(result)})`);
  }
  if (!isObject(report)) {
    throw new AuditToolError("npm audit printed JSON that is not a report object");
  }
  if ("error" in report) {
    const error = isObject(report.error) ? report.error : {};
    const detail = [error.code, error.summary, report.message]
      .filter((part) => typeof part === "string" && part !== "")
      .join(": ");
    throw new AuditToolError(
      `npm audit reported an error: ${flatten(detail || JSON.stringify(report.error))}`,
    );
  }
  if (report.auditReportVersion !== 2 || !isObject(report.vulnerabilities)) {
    throw new AuditToolError(
      `unknown npm audit report format (auditReportVersion ${flatten(report.auditReportVersion)})`,
    );
  }
  // npm audit exits 1 when it finds advisories and 0 when it finds none or
  // the caller's audit-level hides them.
  if (result.status !== 0 && result.status !== 1) {
    throw new AuditToolError(`npm audit exited unexpectedly (${describeOutput(result)})`);
  }

  const vulnerabilities = report.vulnerabilities;
  const advisories = new Map();
  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    if (
      !isObject(vulnerability) ||
      !isSeverity(vulnerability.severity) ||
      !Array.isArray(vulnerability.via)
    ) {
      throw new AuditToolError(`unknown npm audit report format for package ${flatten(name)}`);
    }
    for (const via of vulnerability.via) {
      if (typeof via === "string") {
        if (!Object.hasOwn(vulnerabilities, via)) {
          throw new AuditToolError(
            `npm audit lists package ${flatten(name)} as vulnerable through ${flatten(via)}, which it does not report`,
          );
        }
        continue;
      }
      if (!isObject(via) || !isSeverity(via.severity)) {
        throw new AuditToolError(
          `unknown npm audit advisory format under package ${flatten(name)}`,
        );
      }
      const url = typeof via.url === "string" ? via.url : "";
      const ghsa = GHSA_IN_URL.exec(url)?.[1];
      const numeric = Number.isSafeInteger(via.source) ? String(via.source) : undefined;
      const id = ghsa ? normalizeId(ghsa) : numeric;
      if (!id) {
        throw new AuditToolError(
          `an advisory under package ${flatten(name)} has no GHSA URL and no numeric ID`,
        );
      }
      // The registry gives a GHSA advisory a numeric ID per affected package,
      // so one advisory can carry several.
      const advisory = advisories.get(id) ?? {
        id,
        numerics: new Set(),
        severity: via.severity,
        title: typeof via.title === "string" ? via.title : "",
        url,
        packages: new Set(),
      };
      if (SEVERITY_RANK[via.severity] > SEVERITY_RANK[advisory.severity]) {
        advisory.severity = via.severity;
      }
      advisory.packages.add(typeof via.name === "string" ? via.name : name);
      if (numeric !== undefined) advisory.numerics.add(numeric);
      advisories.set(id, advisory);
    }
  }

  if (result.status !== 0 && advisories.size === 0) {
    throw new AuditToolError(
      `npm audit found no advisories but failed (${describeOutput(result)})`,
    );
  }
  return advisories;
}

/**
 * Splits the advisories into the ones an exception lists and the ones it
 * does not. An advisory with a GHSA ID matches only an exception with that
 * ID; a numeric exception matches only an advisory without one. Also
 * returns the numeric exceptions that name an advisory with a GHSA ID
 * (misnamed), and the exceptions that list no reported advisory (stale).
 */
export function evaluate(advisories, entries) {
  const findings = [];
  const excepted = [];
  const used = new Set();
  const byNumeric = new Map();
  for (const advisory of advisories.values()) {
    for (const numeric of advisory.numerics) {
      if (numeric !== advisory.id) byNumeric.set(numeric, advisory);
    }
    const entry = entries.get(advisory.id);
    if (entry) {
      excepted.push({ advisory, entry });
      used.add(entry.id);
    } else {
      findings.push(advisory);
    }
  }
  const misnamed = [];
  const stale = [];
  for (const entry of entries.values()) {
    if (used.has(entry.id)) continue;
    const advisory = byNumeric.get(entry.id);
    if (advisory) misnamed.push({ entry, advisory });
    else stale.push(entry);
  }
  return { findings, excepted, stale, misnamed };
}

// eslint-disable-next-line no-control-regex -- the pattern exists to find control characters
const LINE_BREAKING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu;

/**
 * Escapes text for the data part of a GitHub Actions workflow command: `%`,
 * CR and LF as the runner's `%25`, `%0D` and `%0A`, which it turns back into
 * those characters, and every run of other control characters and line or
 * paragraph separators as a space.
 */
function escapeData(text) {
  return toText(text)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replace(LINE_BREAKING, " ");
}

/**
 * A GitHub Actions workflow command, such as an `::error` annotation, with
 * its title and message escaped (the title's `:` and `,` too). It is one log
 * line that holds no control character or line or paragraph separator: CR and
 * LF reach the runner only as `%0D` and `%0A`, and any other such character
 * as a space.
 */
export function command(level, title, message) {
  return `::${level} title=${escapeData(title).replaceAll(":", "%3A").replaceAll(",", "%2C")}::${escapeData(message)}`;
}

/**
 * `value` as String() writes it. String() throws on an object for which
 * neither toString nor valueOf returns a primitive. JSON can spell one,
 * `{"toString":false}`, whose toString is not a function and whose
 * inherited valueOf returns the object itself, so such a value is written as
 * its JSON instead, or named when JSON cannot write it either.
 */
function toText(value) {
  try {
    return String(value);
  } catch {
    try {
      const json = JSON.stringify(value);
      if (typeof json === "string") return json;
    } catch {
      // Named below.
    }
    return "a value that cannot be shown as text";
  }
}

/**
 * Puts untrusted text, such as an advisory title from the registry, on one
 * log line: every control character, line and paragraph separators
 * included, becomes a space, so the text cannot start a line of its own
 * and with it a workflow command.
 */
export function flatten(text) {
  return toText(text).replace(LINE_BREAKING, " ");
}

/**
 * Shows a YAML value that is not a string as JSON, or names its kind when it
 * cannot be serialized, as when a YAML alias makes a list contain itself.
 */
function describeNonString(value) {
  try {
    return flatten(JSON.stringify(value));
  } catch {
    return Array.isArray(value) ? "a list that contains itself" : "a mapping";
  }
}

function packageList(advisory) {
  return [...advisory.packages]
    .sort((a, b) => a.localeCompare(b))
    .map(flatten)
    .join(", ");
}

function describeAdvisory(advisory) {
  const title = advisory.title ? `: ${flatten(advisory.title)}` : "";
  return `${advisory.id} (${advisory.severity}) in ${packageList(advisory)}${title}`;
}

/**
 * Makes untrusted text render as literal text in a Markdown table cell or
 * list item: line breaks become spaces and every ASCII punctuation mark is
 * backslash-escaped, so the text cannot end the cell or form a link, an
 * image or HTML.
 */
function cell(text) {
  return toText(text)
    .replace(/[\r\n]+/gu, " ")
    .replace(/[!-/:-@[-`{-~]/gu, "\\$&");
}

/** Links `text` to `url` only when the URL cannot break out of a table cell. */
function cellLink(text, url) {
  return /^https:\/\/[^\s|()<>\\]+$/u.test(url) ? `[${cell(text)}](${url})` : cell(text);
}

/** Formats a result as log lines with workflow commands and as Markdown for the job summary. */
export function formatResult({
  toolError,
  problems = [],
  configProblems = [],
  missingFromConfig = [],
  missingFromExceptions = [],
  findings = [],
  excepted = [],
  stale = [],
  misnamed = [],
  syncOnly = false,
}) {
  const lines = [];
  const summary = ["### Dependency audit", ""];

  if (toolError) {
    lines.push(command("error", "Audit could not run", toolError));
    summary.push(`The audit could not run: ${cell(toolError)}`, "");
  }
  for (const { line, message } of problems) {
    lines.push(
      command("error", "Invalid audit exception", `${EXCEPTIONS_FILE} line ${line}: ${message}`),
    );
  }
  if (problems.length > 0) {
    summary.push(`Invalid lines in \`${EXCEPTIONS_FILE}\`:`, "");
    for (const { line, message } of problems) summary.push(`- Line ${line}: ${cell(message)}`);
    summary.push("");
  }
  for (const { line, message } of configProblems) {
    const where = line === undefined ? "" : ` line ${line}`;
    lines.push(
      command(
        "error",
        "Invalid dependency review config",
        `${DEPENDENCY_REVIEW_CONFIG}${where}: ${message}`,
      ),
    );
  }
  if (configProblems.length > 0) {
    summary.push(`allow-ghsas in \`${DEPENDENCY_REVIEW_CONFIG}\` could not be read:`, "");
    for (const { line, message } of configProblems) {
      const where = line === undefined ? "" : `Line ${line}: `;
      summary.push(`- ${where}${cell(message)}`);
    }
    summary.push("");
  }
  if (missingFromConfig.length > 0) {
    lines.push(
      command(
        "error",
        "allow-ghsas out of sync",
        `${EXCEPTIONS_FILE} lists ${missingFromConfig.join(", ")}, which allow-ghsas in ${DEPENDENCY_REVIEW_CONFIG} lacks. Add them to allow-ghsas.`,
      ),
    );
  }
  if (missingFromExceptions.length > 0) {
    lines.push(
      command(
        "error",
        "allow-ghsas out of sync",
        `allow-ghsas in ${DEPENDENCY_REVIEW_CONFIG} lists ${missingFromExceptions.join(", ")}, which ${EXCEPTIONS_FILE} lacks. Give each an exception with a reason, or take it out of allow-ghsas.`,
      ),
    );
  }
  if (missingFromConfig.length > 0 || missingFromExceptions.length > 0) {
    summary.push(
      `allow-ghsas in \`${DEPENDENCY_REVIEW_CONFIG}\` and \`${EXCEPTIONS_FILE}\` list different advisories.`,
      "",
    );
    if (missingFromConfig.length > 0) {
      summary.push(`- Missing from allow-ghsas: ${missingFromConfig.map(cell).join(", ")}`);
    }
    if (missingFromExceptions.length > 0) {
      summary.push(`- Missing from the exceptions: ${missingFromExceptions.map(cell).join(", ")}`);
    }
    summary.push("");
  }
  for (const advisory of findings) {
    const where = advisory.url ? ` ${flatten(advisory.url)}` : "";
    lines.push(command("error", "Vulnerable dependency", `${describeAdvisory(advisory)}${where}`));
  }
  if (findings.length > 0) {
    summary.push("| Advisory | Severity | Packages | Title |", "| --- | --- | --- | --- |");
    for (const advisory of findings) {
      summary.push(
        `| ${cellLink(advisory.id, advisory.url)} | ${advisory.severity} | ${cell(packageList(advisory))} | ${cell(advisory.title)} |`,
      );
    }
    summary.push("");
  }
  for (const entry of stale) {
    lines.push(
      command(
        "warning",
        "Stale audit exception",
        `${EXCEPTIONS_FILE} line ${entry.line}: npm audit no longer reports ${entry.id}; remove the line.`,
      ),
    );
  }
  if (stale.length > 0) {
    summary.push("Stale exceptions, which npm audit no longer reports:", "");
    for (const entry of stale) summary.push(`- Line ${entry.line}: ${cell(entry.id)}`);
    summary.push("");
  }
  for (const { entry, advisory } of misnamed) {
    lines.push(
      command(
        "error",
        "Invalid audit exception",
        `${EXCEPTIONS_FILE} line ${entry.line}: advisory ${entry.id} has the GHSA ID ${advisory.id}; list it by that ID.`,
      ),
    );
  }
  if (misnamed.length > 0) {
    summary.push("Exceptions that name an advisory by its numeric ID:", "");
    for (const { entry, advisory } of misnamed) {
      summary.push(`- Line ${entry.line}: ${cell(entry.id)} is ${cell(advisory.id)}`);
    }
    summary.push("");
  }
  // Listed advisories go to the log rather than to annotations, which a
  // step shows only the first few of.
  for (const { advisory, entry } of excepted) {
    lines.push(
      `Excepted by line ${entry.line} until ${entry.expires}: ${describeAdvisory(advisory)}. Reason: ${flatten(entry.reason)}`,
    );
  }
  if (excepted.length > 0) {
    summary.push("Excepted:", "");
    for (const { advisory, entry } of excepted) {
      summary.push(
        `- ${cell(advisory.id)} (${advisory.severity}) until ${entry.expires}: ${cell(entry.reason)}`,
      );
    }
    summary.push("");
  }

  const unsynced = missingFromConfig.length + missingFromExceptions.length;
  const invalid = problems.length + misnamed.length;
  const checks = `${invalid} invalid exceptions, ${unsynced} IDs out of sync with allow-ghsas, ${configProblems.length} dependency review config problems`;
  const outcome = toolError
    ? "the audit could not run"
    : syncOnly
      ? `npm audit skipped (--sync-only), ${checks}`
      : `${findings.length} findings, ${excepted.length} excepted, ${stale.length} stale exceptions, ${checks}`;
  lines.push(`Audit result: ${outcome}.`);
  summary.push(`Result: ${outcome}.`, "");
  return { lines, summary: `${summary.join("\n")}\n` };
}

function describeTimeout(ms) {
  return ms % 60_000 === 0 ? `${ms / 60_000} minutes` : `${ms} ms`;
}

/**
 * Runs `npm audit` over the full tree in `cwd` and stops it after
 * `timeoutMs`. npm reads the tree from package-lock.json, so nothing needs
 * installing. The --include flags take precedence over an `omit` setting
 * in the caller's npm configuration or NODE_ENV=production, so dev,
 * optional and peer dependencies are always audited.
 */
export function runNpmAudit(cwd, timeoutMs = AUDIT_TIMEOUT_MS) {
  const result = spawnSync(
    "npm",
    ["audit", "--json", "--include=dev", "--include=optional", "--include=peer"],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: timeoutMs,
    },
  );
  if (result.error?.code === "ETIMEDOUT") {
    return {
      ...result,
      error: new Error(`npm audit did not finish within ${describeTimeout(timeoutMs)}`),
    };
  }
  return result;
}

function readExceptions(root) {
  try {
    return readFileSync(join(root, EXCEPTIONS_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw new AuditToolError(`cannot read ${EXCEPTIONS_FILE}: ${error.message}`);
  }
}

/** Returns the dependency review config, or undefined when there is none. */
function readDependencyReviewConfig(root) {
  try {
    return readFileSync(join(root, DEPENDENCY_REVIEW_CONFIG), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new AuditToolError(`cannot read ${DEPENDENCY_REVIEW_CONFIG}: ${error.message}`);
  }
}

/**
 * Compares allow-ghsas in the dependency review config with the advisory
 * IDs the exception file names, valid lines or not, so an expired or
 * malformed exception is reported once, as such, and not also as out of
 * sync. The lists are compared only when allow-ghsas reads cleanly, so a
 * malformed list is not also reported as missing IDs.
 */
function checkAllowGhsas(root, named) {
  const config = readDependencyReviewConfig(root);
  if (config === undefined) {
    return {
      configProblems: [{ message: "does not exist" }],
      missingFromConfig: [],
      missingFromExceptions: [],
    };
  }
  const { ids, problems: configProblems } = parseAllowGhsas(config);
  if (configProblems.length > 0) {
    return { configProblems, missingFromConfig: [], missingFromExceptions: [] };
  }
  return { configProblems, ...compareAllowGhsas(named, ids) };
}

/**
 * Audits the project at `root` against its exception file, checks that
 * allow-ghsas in the dependency review config lists the same GHSA IDs, and
 * returns the exit code, log lines and job summary. With `syncOnly`, it
 * checks both files and their sync without running the audit. `runAudit`
 * stands in for npm in tests and receives `root` and `auditTimeoutMs`;
 * `today`, as YYYY-MM-DD in UTC, stands in for the clock.
 */
export function checkAudit({
  root = ".",
  runAudit = runNpmAudit,
  auditTimeoutMs = AUDIT_TIMEOUT_MS,
  syncOnly = false,
  today = utcToday(),
} = {}) {
  let entries;
  let problems = [];
  let sync = {};
  let advisories;
  try {
    let named;
    ({ entries, named, problems } = parseExceptions(readExceptions(root), today));
    sync = checkAllowGhsas(root, named);
    advisories = syncOnly ? undefined : parseAuditReport(runAudit(root, auditTimeoutMs));
  } catch (error) {
    if (!(error instanceof AuditToolError)) throw error;
    return {
      exitCode: EXIT_TOOL_ERROR,
      ...formatResult({ toolError: error.message, problems, ...sync }),
    };
  }
  const { findings, excepted, stale, misnamed } = advisories
    ? evaluate(advisories, entries)
    : { findings: [], excepted: [], stale: [], misnamed: [] };
  const failed =
    findings.length > 0 ||
    problems.length > 0 ||
    misnamed.length > 0 ||
    sync.configProblems.length > 0 ||
    sync.missingFromConfig.length > 0 ||
    sync.missingFromExceptions.length > 0;
  return {
    exitCode: failed ? EXIT_FINDINGS : EXIT_CLEAN,
    ...formatResult({
      problems,
      ...sync,
      findings,
      excepted,
      stale,
      misnamed,
      syncOnly,
    }),
  };
}

const USAGE = "usage: node scripts/check-audit.mjs [--sync-only]";

function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--sync-only");
  if (unknown.length > 0) {
    console.error(`check-audit: unknown argument ${unknown.join(" ")}`);
    console.error(USAGE);
    process.exit(EXIT_TOOL_ERROR);
  }
  const { exitCode, lines, summary } = checkAudit({
    syncOnly: args.includes("--sync-only"),
  });
  for (const line of lines) console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    } catch (error) {
      console.log(
        command("warning", "No job summary", `cannot write the job summary: ${error.message}`),
      );
    }
  }
  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
