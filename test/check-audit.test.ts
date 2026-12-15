import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  AUDIT_TIMEOUT_MS,
  checkAudit,
  command,
  EXIT_CLEAN,
  EXIT_FINDINGS,
  EXIT_TOOL_ERROR,
  flatten,
  parseAllowGhsas,
  parseExceptions,
  type AuditRun,
  type Severity,
} from "../scripts/check-audit.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check-audit.mjs", import.meta.url));
// The real path, so it matches the directory the fake npm reports.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "check-audit-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

// Stands in for npm when the script runs `npm audit`: appends its directory
// and arguments to FAKE_NPM_LOG, then either sleeps for FAKE_NPM_SLEEP
// seconds, as an npm audit that never answers, or prints the file in
// FAKE_NPM_STDOUT and FAKE_NPM_STDERR's text and exits with FAKE_NPM_STATUS.
// `exec` lets a timeout's signal stop the sleep itself.
const FAKE_BIN = join(scratch, "bin");
mkdirSync(FAKE_BIN, { recursive: true });
writeFileSync(
  join(FAKE_BIN, "npm"),
  [
    "#!/bin/sh",
    'printf \'%s %s\\n\' "$(pwd -P)" "$*" >>"$FAKE_NPM_LOG"',
    'if [ -n "$FAKE_NPM_SLEEP" ]; then exec sleep "$FAKE_NPM_SLEEP"; fi',
    'cat "$FAKE_NPM_STDOUT"',
    "printf '%s' \"$FAKE_NPM_STDERR\" >&2",
    'exit "$FAKE_NPM_STATUS"',
    "",
  ].join("\n"),
);
chmodSync(join(FAKE_BIN, "npm"), 0o755);

const NPM_ARGS = "audit --json --include=dev --include=optional --include=peer";

/** Runs `body` with `vars` set in process.env, then restores the old values. */
function withEnv<T>(vars: Readonly<Record<string, string>>, body: () => T): T {
  const saved = Object.keys(vars).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, vars);
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function readCalls(log: string): string[] {
  try {
    return readFileSync(log, "utf8").trimEnd().split("\n");
  } catch {
    // npm audit was not run.
    return [];
  }
}

const GLOB = "GHSA-3g3m-2fjr-6pw4";
const MINIMATCH = "GHSA-g3hv-75wg-m249";
const TAR = "GHSA-25mm-r35j-6hgm";

/** An advisory as `npm audit --json` lists it in a package's `via`. */
interface ViaAdvisory {
  source: unknown;
  name?: unknown;
  dependency?: unknown;
  title: unknown;
  url: unknown;
  severity: unknown;
  cwe: string[];
  cvss: { score: number; vectorString: string | null };
  range: string;
}

/** A `via` entry: an advisory, or the name of a vulnerable package depended on. */
type Via = ViaAdvisory | string;

let sourceCount = 0;

/**
 * One advisory. Its `name` and `dependency` default to the package it is
 * listed under (see npmAudit); an override of `name: undefined` leaves the
 * field out of the report.
 */
function advisory(
  ghsa: string,
  severity: Severity,
  overrides: Partial<ViaAdvisory> = {},
): ViaAdvisory {
  sourceCount += 1;
  return {
    source: 1_100_000 + sourceCount,
    title: `Problem tracked as ${ghsa}`,
    url: `https://github.com/advisories/${ghsa}`,
    severity,
    cwe: ["CWE-400"],
    cvss: { score: 7.5, vectorString: null },
    range: "<99.0.0",
    ...overrides,
  };
}

const SEVERITIES: readonly Severity[] = ["info", "low", "moderate", "high", "critical"];

// npm gives each vulnerable package the highest severity among its
// advisories and the packages it is vulnerable through.
function packageSeverity(via: readonly Via[]): Severity {
  let rank = 0;
  for (const entry of via) {
    if (typeof entry === "string") continue;
    const own = SEVERITIES.indexOf(entry.severity as Severity);
    if (own > rank) rank = own;
  }
  return SEVERITIES[rank] ?? "info";
}

/**
 * An `npm audit --json` report (auditReportVersion 2) listing each
 * vulnerable package with its `via` entries.
 */
function npmReport(packages: Readonly<Record<string, readonly Via[]>>): unknown {
  const vulnerabilities: Record<string, unknown> = {};
  for (const [name, via] of Object.entries(packages)) {
    vulnerabilities[name] = {
      name,
      severity: packageSeverity(via),
      isDirect: false,
      via: via.map((entry) =>
        typeof entry === "string" ? entry : { name, dependency: name, ...entry },
      ),
      effects: [],
      range: "*",
      nodes: [`node_modules/${name}`],
      fixAvailable: false,
    };
  }
  return {
    auditReportVersion: 2,
    vulnerabilities,
    metadata: { vulnerabilities: { total: Object.keys(packages).length } },
  };
}

/**
 * An `npm audit --json` run that printed `report`. npm exits 1 when the
 * report lists a vulnerable package.
 */
function audited(report: unknown, status?: number): AuditRun {
  let listed = false;
  if (report !== null && typeof report === "object" && "vulnerabilities" in report) {
    const { vulnerabilities } = report;
    listed =
      vulnerabilities !== null &&
      typeof vulnerabilities === "object" &&
      Object.keys(vulnerabilities).length > 0;
  }
  return { status: status ?? (listed ? 1 : 0), stdout: JSON.stringify(report), stderr: "" };
}

function npmAudit(packages: Readonly<Record<string, readonly Via[]>>, status?: number): AuditRun {
  return audited(npmReport(packages), status);
}

// The default project excepts glob's advisory and lists it in allow-ghsas,
// and npm audit reports it against glob and @opencode/util, which is
// vulnerable through glob.
const GLOB_REASON = "glob pinned by a dev dependency, not shipped";
// An expiry 30 days out stays inside the 90-day cap whenever the tests run,
// including the CLI runs, which read the real clock.
const EXPIRES = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const EXCEPTIONS = `# Accepted advisories\n${GLOB} ${EXPIRES} ${GLOB_REASON}\n`;
const CONFIG = `allow-licenses:\n  - MIT\n\nallow-ghsas:\n  - ${GLOB}\n`;
const GLOB_ONLY = npmAudit({
  "@opencode/util": ["glob"],
  glob: [advisory(GLOB, "high")],
});

interface ProjectFiles {
  /** The exception file's text, or null for no file. */
  exceptions?: string | null;
  /** The dependency review config's text, or null for no file. */
  config?: string | null;
}

let rootCount = 0;

function makeRoot({ exceptions = EXCEPTIONS, config = CONFIG }: ProjectFiles = {}): string {
  rootCount += 1;
  const root = join(scratch, `root-${rootCount}`);
  mkdirSync(join(root, ".github"), { recursive: true });
  if (exceptions !== null) writeFileSync(join(root, ".github/audit-exceptions.txt"), exceptions);
  if (config !== null) writeFileSync(join(root, ".github/dependency-review-config.yml"), config);
  return root;
}

interface CheckOptions extends ProjectFiles {
  run?: AuditRun;
  syncOnly?: boolean;
  auditTimeoutMs?: number;
  today?: string;
  root?: string;
}

/** Runs checkAudit over a fresh project with a stand-in for npm audit. */
function check(options: CheckOptions = {}) {
  const root = options.root ?? makeRoot(options);
  const calls: [string, number][] = [];
  const result = checkAudit({
    root,
    syncOnly: options.syncOnly ?? false,
    auditTimeoutMs: options.auditTimeoutMs,
    today: options.today,
    runAudit: (cwd, timeoutMs) => {
      calls.push([cwd, timeoutMs]);
      return options.run ?? GLOB_ONLY;
    },
  });
  return { ...result, root, calls, output: result.lines.join("\n") };
}

function annotations(lines: readonly string[], level: "error" | "warning"): string[] {
  return lines.filter((line) => line.startsWith(`::${level} `));
}

function expectPrefix(text: string | undefined, prefix: string): void {
  expect(text?.slice(0, prefix.length)).toBe(prefix);
}

// Whether `text` holds a control character or a line or paragraph separator,
// any of which could start a new line in a log viewer.
function hasLineBreaking(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function lastLine(text: string): string | undefined {
  return text.trimEnd().split("\n").at(-1);
}

// Splits a Markdown table row into cells as GitHub does: a backslash escapes
// the next character, and every other `|` separates cells.
function tableCells(row: string): string[] {
  const cells = [""];
  for (let index = 0; index < row.length; index += 1) {
    const char = row.charAt(index);
    if (char === "\\" && index + 1 < row.length) {
      cells[cells.length - 1] += char + row.charAt(index + 1);
      index += 1;
    } else if (char === "|") cells.push("");
    else cells[cells.length - 1] += char;
  }
  return cells.slice(1, -1).map((text) => text.trim());
}

function tableRows(summary: string): string[] {
  return summary.split("\n").filter((line) => line.startsWith("|"));
}

// Markdown text as GitHub shows it: a backslash before an ASCII punctuation
// mark is dropped.
function rendered(markdown: string): string {
  return markdown.replace(/\\([!-/:-@[-`{-~])/gu, "$1");
}

// Whether `markdown` holds any of `chars` without a backslash before it.
function hasUnescaped(markdown: string, chars: string): boolean {
  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown.charAt(index) === "\\") index += 1;
    else if (chars.includes(markdown.charAt(index))) return true;
  }
  return false;
}

describe("checkAudit", () => {
  describe("with a report npm audit completed", () => {
    it("exits 0 and logs the excepted advisory with its reason when every advisory is excepted", () => {
      const result = check();
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(result.calls).toEqual([[result.root, AUDIT_TIMEOUT_MS]]);
      expect(annotations(result.lines, "error")).toEqual([]);
      expect(annotations(result.lines, "warning")).toEqual([]);
      // @opencode/util lists glob by name only, so the advisory names glob alone.
      expect(result.lines).toContain(
        `Excepted by line 2 until ${EXPIRES}: ${GLOB} (high) in glob: Problem tracked as ${GLOB}. Reason: ${GLOB_REASON}`,
      );
      expect(lastLine(result.summary)).toBe(
        "Result: 0 findings, 1 excepted, 0 stale exceptions, 0 invalid exceptions, 0 IDs out of sync with allow-ghsas, 0 dependency review config problems.",
      );
    });

    it("exits 1 and annotates the advisory no exception lists", () => {
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "moderate", { title: "ReDoS" })],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (moderate) in minimatch: ReDoS https://github.com/advisories/${MINIMATCH}`,
      ]);
    });

    it("fails on an advisory of any severity", () => {
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "info")],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
    });

    it("warns about an exception npm audit no longer reports without failing", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${TAR} ${EXPIRES} tar 7 under node-gyp\n`,
        config: `${CONFIG}  - ${TAR}\n`,
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "warning")).toEqual([
        `::warning title=Stale audit exception::.github/audit-exceptions.txt line 3: npm audit no longer reports ${TAR}; remove the line.`,
      ]);
    });

    it("matches an exception whatever the case of the GHSA ID in the advisory URL", () => {
      const result = check({
        run: npmAudit({
          glob: [
            advisory(GLOB, "high", {
              url: `https://github.com/advisories/${GLOB.toUpperCase()}/`,
            }),
          ],
        }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "warning")).toEqual([]);
    });

    it("excepts an advisory without a GHSA ID by its numeric npm advisory ID", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}1105678 ${EXPIRES} an advisory with no GHSA ID\n`,
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          legacy: [
            advisory(TAR, "low", {
              source: 1105678,
              url: "https://www.npmjs.com/advisories/1105678",
              title: "Old problem",
            }),
          ],
        }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "error")).toEqual([]);
      expect(annotations(result.lines, "warning")).toEqual([]);
      expect(result.lines).toContain(
        `Excepted by line 3 until ${EXPIRES}: 1105678 (low) in legacy: Old problem. Reason: an advisory with no GHSA ID`,
      );
    });

    it("fails a numeric exception for an advisory with a GHSA ID and keeps the advisory a finding", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}1101234 ${EXPIRES} minimatch by npm ID\n`,
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high", { source: 1101234, title: "ReDoS" })],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch: ReDoS https://github.com/advisories/${MINIMATCH}`,
        `::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: advisory 1101234 has the GHSA ID ${MINIMATCH}; list it by that ID.`,
      ]);
      expect(annotations(result.lines, "warning")).toEqual([]);
      expect(lastLine(result.output)).toBe(
        "Audit result: 1 findings, 1 excepted, 0 stale exceptions, 1 invalid exceptions, 0 IDs out of sync with allow-ghsas, 0 dependency review config problems.",
      );
    });

    // The registry gives a GHSA advisory against several packages a numeric
    // ID per package: GHSA-67hx-6x53-jw92 is 1117420 for @babel/traverse and
    // 1117412 for babel-traverse. A numeric exception naming either names an
    // advisory with a GHSA ID.
    it.each([
      ["the first package's", 1117420],
      ["a later package's", 1117412],
    ])(
      "fails a numeric exception that names %s ID of an excepted GHSA advisory",
      (_which, numeric) => {
        const babel = "GHSA-67hx-6x53-jw92";
        const result = check({
          exceptions: `${babel} ${EXPIRES} only trusted code is compiled\n${numeric} ${EXPIRES} babel by npm ID\n`,
          config: `allow-ghsas:\n  - ${babel}\n`,
          run: npmAudit({
            "@babel/traverse": [advisory(babel, "critical", { source: 1117420 })],
            "babel-traverse": [advisory(babel, "critical", { source: 1117412 })],
          }),
        });
        expect(result.exitCode).toBe(EXIT_FINDINGS);
        expect(annotations(result.lines, "error")).toEqual([
          `::error title=Invalid audit exception::.github/audit-exceptions.txt line 2: advisory ${numeric} has the GHSA ID ${babel}; list it by that ID.`,
        ]);
        expect(annotations(result.lines, "warning")).toEqual([]);
      },
    );

    it("reports an advisory found under several packages once, at its highest severity", () => {
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "low", { source: 1101234 })],
          "@scope/minimatch-fork": [advisory(MINIMATCH, "critical", { source: 1101235 })],
        }),
      });
      const errors = annotations(result.lines, "error");
      expect(errors).toHaveLength(1);
      expectPrefix(
        errors[0],
        `::error title=Vulnerable dependency::${MINIMATCH} (critical) in @scope/minimatch-fork, minimatch:`,
      );
    });

    it("names the package an advisory names, or the package it is listed under when it names none", () => {
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          "minimatch-bundle": [
            advisory(MINIMATCH, "high", { name: "minimatch", title: "ReDoS" }),
            advisory(TAR, "high", { name: undefined, title: "Path traversal" }),
          ],
        }),
      });
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch: ReDoS https://github.com/advisories/${MINIMATCH}`,
        `::error title=Vulnerable dependency::${TAR} (high) in minimatch-bundle: Path traversal https://github.com/advisories/${TAR}`,
      ]);
    });

    // npm exits 0 when an audit-level setting hides the advisories it lists.
    it("fails on a report that lists advisories even when npm exits 0", () => {
      const result = check({
        run: npmAudit(
          { glob: [advisory(GLOB, "high")], minimatch: [advisory(MINIMATCH, "low")] },
          0,
        ),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.output).not.toContain("Audit could not run");
    });

    it("passes a report that lists no vulnerable package, warning about every exception", () => {
      const result = check({ run: npmAudit({}) });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "warning")).toEqual([
        `::warning title=Stale audit exception::.github/audit-exceptions.txt line 2: npm audit no longer reports ${GLOB}; remove the line.`,
      ]);
    });
  });

  describe("the exception file", () => {
    it("fails on an invalid line, naming it, even when the audit is clean", () => {
      const result = check({ exceptions: `${EXCEPTIONS}CVE-2026-1234 not a GHSA ID\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: "CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      ]);
    });

    it("quotes an invalid line's token without a control character", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}CVE\u001b[2J\u0000x ${EXPIRES} reason\n`,
      });
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: "CVE [2J x" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      ]);
      expect(result.lines.filter(hasLineBreaking)).toEqual([]);
    });

    it("leaves the advisory of a line without a reason unexcepted", () => {
      const result = check({ exceptions: `${GLOB} ${EXPIRES}\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.output).toContain(
        `::error title=Invalid audit exception::.github/audit-exceptions.txt line 1: ${GLOB} needs a reason after the expiry date`,
      );
      expect(result.output).toContain(`::error title=Vulnerable dependency::${GLOB} (high)`);
    });

    it("treats a missing exception file as one that lists nothing", () => {
      const result = check({ exceptions: null });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.output).toContain(`::error title=Vulnerable dependency::${GLOB} (high)`);
      expect(result.output).not.toContain("Audit could not run");
    });

    it("exits 2 without running the audit when the exception file cannot be read", () => {
      const root = makeRoot({ exceptions: null });
      mkdirSync(join(root, ".github/audit-exceptions.txt"));
      const result = check({ root });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(result.calls).toEqual([]);
      const errors = annotations(result.lines, "error");
      expect(errors).toHaveLength(1);
      expectPrefix(
        errors[0],
        "::error title=Audit could not run::cannot read .github/audit-exceptions.txt: ",
      );
    });
  });

  describe("exception expiry", () => {
    const TODAY = "2027-01-31";

    it("names the expiry date in the excepted log line", () => {
      const result = check({ today: TODAY, exceptions: `${GLOB} ${TODAY} ${GLOB_REASON}\n` });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(result.lines).toContain(
        `Excepted by line 1 until ${TODAY}: ${GLOB} (high) in glob: Problem tracked as ${GLOB}. Reason: ${GLOB_REASON}`,
      );
    });

    it("reports an expired exception once, not also as out of sync with allow-ghsas, and keeps its advisory a finding", () => {
      const result = check({ today: TODAY, exceptions: `${GLOB} 2027-01-30 ${GLOB_REASON}\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Invalid audit exception::.github/audit-exceptions.txt line 1: the exception for ${GLOB} expired on 2027-01-30`,
        `::error title=Vulnerable dependency::${GLOB} (high) in glob: Problem tracked as ${GLOB} https://github.com/advisories/${GLOB}`,
      ]);
    });

    it("judges expiry by the today option rather than the clock", () => {
      // Long expired by the clock, but 60 days after the given run date.
      const result = check({
        today: "2020-01-01",
        exceptions: `${GLOB} 2020-03-01 ${GLOB_REASON}\n`,
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
    });

    it("throws on a today option that is not a YYYY-MM-DD date", () => {
      const root = makeRoot();
      expect(() => checkAudit({ root, today: "2027-13-01", runAudit: () => GLOB_ONLY })).toThrow(
        "today must be a YYYY-MM-DD date, not 2027-13-01",
      );
    });
  });

  describe("allow-ghsas in the dependency review config", () => {
    it("fails and names a GHSA ID that only the exception file lists", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${MINIMATCH} ${EXPIRES} minimatch pinned upstream\n`,
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high")],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=allow-ghsas out of sync::.github/audit-exceptions.txt lists ${MINIMATCH}, which allow-ghsas in .github/dependency-review-config.yml lacks. Add them to allow-ghsas.`,
      ]);
    });

    it("fails and names a GHSA ID that only allow-ghsas lists", () => {
      const result = check({ config: `${CONFIG}  - ${TAR}\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=allow-ghsas out of sync::allow-ghsas in .github/dependency-review-config.yml lists ${TAR}, which .github/audit-exceptions.txt lacks. Give each an exception with a reason, or take it out of allow-ghsas.`,
      ]);
    });

    it("compares the exception file's GHSA IDs in the case GitHub writes them", () => {
      const result = check({ exceptions: `${GLOB.toLowerCase()} ${EXPIRES} ${GLOB_REASON}\n` });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "error")).toEqual([]);
    });

    it("leaves numeric exceptions out of the comparison", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}1105678 ${EXPIRES} an advisory with no GHSA ID\n`,
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          legacy: [advisory(TAR, "low", { source: 1105678, url: "" })],
        }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
    });

    it("fails when the config does not exist", () => {
      const result = check({ config: null });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Invalid dependency review config::.github/dependency-review-config.yml: does not exist",
      ]);
    });

    it("reports an allow-ghsas list it cannot read without also comparing it", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${MINIMATCH} ${EXPIRES} minimatch pinned upstream\n`,
        config: `${CONFIG}  - CVE-2026-1234\n`,
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high")],
        }),
      });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Invalid dependency review config::.github/dependency-review-config.yml: allow-ghsas item 2: "CVE-2026-1234" is not a GHSA ID',
      ]);
    });

    it("names the line of an allow-ghsas key with no items", () => {
      const result = check({ config: "allow-licenses:\n  - MIT\nallow-ghsas:\n" });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Invalid dependency review config::.github/dependency-review-config.yml line 3: allow-ghsas has no items, which YAML reads as null and dependency-review-action rejects; write `allow-ghsas: []` for an empty list",
      ]);
    });

    it("exits 2 without running the audit when the config cannot be read", () => {
      const root = makeRoot({ config: null });
      mkdirSync(join(root, ".github/dependency-review-config.yml"));
      const result = check({ root });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(result.calls).toEqual([]);
      expect(result.output).toContain(
        "::error title=Audit could not run::cannot read .github/dependency-review-config.yml: ",
      );
    });

    // dependency-review-action accepts both forms of an empty list.
    it.each([
      ["`allow-ghsas: []`", "allow-licenses:\n  - MIT\nallow-ghsas: []\n"],
      ["absent", "allow-licenses:\n  - MIT\n"],
    ])("passes a project with only numeric exceptions when allow-ghsas is %s", (_name, config) => {
      const result = check({
        exceptions: `1105678 ${EXPIRES} an advisory with no GHSA ID\n`,
        config,
        run: npmAudit({ legacy: [advisory(TAR, "low", { source: 1105678, url: "" })] }),
      });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(annotations(result.lines, "error")).toEqual([]);
    });

    it("fails when allow-ghsas is empty but the exception file lists a GHSA ID", () => {
      const result = check({ config: "allow-ghsas: []\n" });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      const errors = annotations(result.lines, "error");
      expect(errors).toHaveLength(1);
      expectPrefix(
        errors[0],
        `::error title=allow-ghsas out of sync::.github/audit-exceptions.txt lists ${GLOB}, `,
      );
    });
  });

  describe("with syncOnly", () => {
    it("checks both files without running the audit", () => {
      const result = check({ syncOnly: true });
      expect(result.exitCode).toBe(EXIT_CLEAN);
      expect(result.calls).toEqual([]);
      expect(lastLine(result.output)).toBe(
        "Audit result: npm audit skipped (--sync-only), 0 invalid exceptions, 0 IDs out of sync with allow-ghsas, 0 dependency review config problems.",
      );
    });

    it("fails when the lists differ", () => {
      const result = check({ syncOnly: true, config: `${CONFIG}  - ${TAR}\n` });
      expect(result.exitCode).toBe(EXIT_FINDINGS);
      expect(result.calls).toEqual([]);
    });
  });

  describe("when npm audit leaves no report to trust", () => {
    const glob = advisory(GLOB, "high");
    const report = (vulnerabilities: unknown) => ({ auditReportVersion: 2, vulnerabilities });
    const entry = (overrides: Record<string, unknown>) => ({
      name: "glob",
      severity: "high",
      via: [glob],
      ...overrides,
    });

    it.each<[string, AuditRun]>([
      ["npm could not be started", { status: null, error: new Error("spawn npm ENOENT") }],
      ["npm was stopped by a signal", { status: null, signal: "SIGTERM", stdout: "", stderr: "" }],
      [
        "npm printed nothing and exited 1",
        { status: 1, stdout: "", stderr: "npm error audit endpoint returned an error" },
      ],
      [
        "npm printed something other than JSON",
        { status: 0, stdout: "<html>Bad gateway</html>", stderr: "" },
      ],
      ["the report is JSON null", audited(null, 0)],
      ["the report is a JSON array", audited([], 0)],
      ["the report is a JSON string", audited("ok", 0)],
      [
        "npm printed an error object",
        audited({ error: { code: "ENOLOCK", summary: "This command requires a lockfile." } }, 1),
      ],
      [
        "the report has npm 6's format",
        audited({ actions: [], advisories: {}, muted: [], metadata: {} }, 0),
      ],
      [
        "the report has another report version",
        audited({ auditReportVersion: 3, vulnerabilities: {} }, 0),
      ],
      ["the vulnerabilities are a list", audited(report([]), 0)],
      ["a package's entry is null", audited(report({ glob: null }), 1)],
      [
        "a package's entry has an unknown severity",
        audited(report({ glob: entry({ severity: "severe" }) }), 1),
      ],
      ["a package's via is not a list", audited(report({ glob: entry({ via: glob }) }), 1)],
      [
        "a package is vulnerable through a package the report does not list",
        audited(report({ glob: entry({}), "@opencode/util": entry({ via: ["minimatch"] }) }), 1),
      ],
      ["an advisory is null", audited(report({ glob: entry({ via: [null] }) }), 1)],
      [
        "an advisory has an unknown severity",
        npmAudit({ glob: [advisory(GLOB, "high", { severity: "severe" })] }),
      ],
      [
        "an advisory's severity names an Object.prototype property",
        npmAudit({ glob: [advisory(GLOB, "high", { severity: "toString" })] }),
      ],
      [
        "an advisory has neither a GHSA URL nor an integer ID",
        npmAudit({
          glob: [
            advisory(GLOB, "high", {
              source: "1101234",
              url: "https://www.npmjs.com/advisories/1101234",
            }),
          ],
        }),
      ],
      ["npm exited 1 but the report lists no advisory", npmAudit({}, 1)],
      ["npm exited 2 after printing a report", npmAudit({ glob: [glob] }, 2)],
    ])("exits 2 when %s", (_name, run) => {
      const result = check({ run });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      const errors = annotations(result.lines, "error");
      expect(errors).toHaveLength(1);
      expectPrefix(errors[0], "::error title=Audit could not run::");
      expect(lastLine(result.output)).toBe("Audit result: the audit could not run.");
    });

    it("names npm's exit status and the end of its error output", () => {
      const result = check({
        run: {
          status: 3,
          stdout: "",
          stderr: "npm warn first\nnpm warn second\nnpm error lockfile is invalid\n",
        },
      });
      expect(result.output).toContain(
        "exit status 3: npm warn first / npm warn second / npm error lockfile is invalid",
      );
    });

    it("puts each line of npm's error output on one log line", () => {
      const result = check({
        run: {
          status: 3,
          stdout: "",
          stderr: "npm \u001b[31merror\u001b[0m\u2028::error::injected\nnpm error last\n",
        },
      });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::npm audit printed no JSON report (exit status 3: npm  [31merror [0m ::error::injected / npm error last)",
      ]);
      expect(result.lines.filter(hasLineBreaking)).toEqual([]);
    });

    it("leaves lines of npm's error output that hold only spaces or control characters out of the last five it names", () => {
      const result = check({
        run: {
          status: 3,
          stdout: "",
          stderr: "one\n\ntwo\n \nthree\n\u001b\u2028\nfour\nfive\n\n\r\nsix\n\n",
        },
      });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::npm audit printed no JSON report (exit status 3: two / three / four / five / six)",
      ]);
    });

    // String() throws on this signal, so the error shows it as JSON, which
    // escapes ESC but leaves U+2028 and the C1 control U+009B as they are.
    it("writes a run field shown as JSON without a control character or line separator", () => {
      const signal = { toString: null, name: "SIG\u2028TERM\u001b\u009b" } as unknown as string;
      const result = check({ run: { status: null, signal, stdout: "", stderr: "" } });
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Audit could not run::npm audit was stopped by signal {"toString":null,"name":"SIG TERM\\u001b "}',
      ]);
      expect(result.lines.filter(hasLineBreaking)).toEqual([]);
    });

    it("names the status npm exited with after printing a complete report", () => {
      const result = check({ run: { ...npmAudit({ glob: [glob] }, 2), stderr: "npm error boom" } });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::npm audit exited unexpectedly (exit status 2: npm error boom)",
      ]);
    });

    // With --json, npm prints the failed request and adds its own error.
    it("reports npm's error code, summary and request message on one line", () => {
      const result = check({
        run: audited(
          {
            message:
              "request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed",
            statusCode: 503,
            error: {
              code: "E503",
              summary: "audit endpoint\nreturned an error",
              detail: "",
            },
          },
          1,
        ),
      });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::npm audit reported an error: E503: audit endpoint returned an error: request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed",
      ]);
    });

    it.each<[string, unknown, string]>([
      ["an error object with no code or summary", { detail: "x" }, '{"detail":"x"}'],
      ["an error that is a string", "boom", '"boom"'],
    ])("shows %s as JSON", (_name, error, shown) => {
      const result = check({ run: audited({ error }, 1) });
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Audit could not run::npm audit reported an error: ${shown}`,
      ]);
    });

    it("names the report version it does not know", () => {
      const result = check({ run: audited({ actions: [], advisories: {} }, 0) });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::unknown npm audit report format (auditReportVersion undefined)",
      ]);
    });

    // String() throws on this value: its toString is not a function, and the
    // valueOf it inherits returns the object itself rather than a primitive.
    it("exits 2 and shows as JSON a report version String() cannot convert", () => {
      const result = check({
        run: audited({ auditReportVersion: { toString: false }, vulnerabilities: {} }, 0),
      });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(annotations(result.lines, "error")).toEqual([
        '::error title=Audit could not run::unknown npm audit report format (auditReportVersion {"toString":false})',
      ]);
    });

    it("puts a package name from the report on one line in the tool error", () => {
      const result = check({ run: audited(report({ "evil\u2028pkg\u0000x": "not an entry" }), 1) });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::unknown npm audit report format for package evil pkg x",
      ]);
    });

    it("names both packages when one is vulnerable through a package the report does not list", () => {
      const result = check({
        run: audited(report({ "@opencode/util": entry({ via: ["mini\nmatch"] }) }), 1),
      });
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::npm audit lists package @opencode/util as vulnerable through mini match, which it does not report",
      ]);
    });

    it("hands auditTimeoutMs to the audit run", () => {
      const result = check({ auditTimeoutMs: 1234 });
      expect(result.calls).toEqual([[result.root, 1234]]);
    });

    it("exits 2 when npm audit does not finish within auditTimeoutMs", () => {
      const root = makeRoot();
      const log = join(root, "npm-calls.log");
      const result = withEnv(
        {
          PATH: `${FAKE_BIN}${delimiter}${process.env.PATH ?? ""}`,
          FAKE_NPM_LOG: log,
          FAKE_NPM_SLEEP: "30",
        },
        () => checkAudit({ root, auditTimeoutMs: 1000 }),
      );
      expect(readCalls(log)).toEqual([`${root} ${NPM_ARGS}`]);
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(annotations(result.lines, "error")).toEqual([
        "::error title=Audit could not run::npm audit did not run: npm audit did not finish within 1000 ms",
      ]);
    });

    it("exits 2 rather than 1 when an exception line is also invalid, and still reports the line", () => {
      const result = check({
        exceptions: `${EXCEPTIONS}${TAR}\n`,
        run: { status: 1, stdout: "", stderr: "" },
      });
      expect(result.exitCode).toBe(EXIT_TOOL_ERROR);
      expect(result.output).toContain(
        "::error title=Invalid audit exception::.github/audit-exceptions.txt line 3: ",
      );
      expect(result.output).toContain("::error title=Audit could not run::");
    });
  });

  describe("output", () => {
    it("escapes report text so it cannot end its annotation or start another workflow command", () => {
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [
            advisory(MINIMATCH, "high", { title: "100% bad\r\n::error::injected\nmore" }),
          ],
        }),
      });
      for (const line of result.lines) expect(line).not.toMatch(/[\r\n]/u);
      const errors = annotations(result.lines, "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("minimatch: 100%25 bad ::error::injected more https://");
    });

    it("puts registry text on one line in the excepted log line and the finding annotation", () => {
      const breaks = "\r\n\u2028\u0085\u0000";
      const title = `first${breaks}second`;
      const result = check({
        run: npmAudit({
          [`glob${breaks}fork`]: [advisory(GLOB, "high", { title })],
          [`minimatch${breaks}fork`]: [
            advisory(MINIMATCH, "high", {
              title,
              url: `https://example.test/${breaks}/${MINIMATCH}`,
            }),
          ],
        }),
      });
      expect(result.lines).toContain(
        `Excepted by line 2 until ${EXPIRES}: ${GLOB} (high) in glob fork: first second. Reason: ${GLOB_REASON}`,
      );
      expect(annotations(result.lines, "error")).toEqual([
        `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch fork: first second https://example.test/ /${MINIMATCH}`,
      ]);
      expect(result.lines.filter(hasLineBreaking)).toEqual([]);
    });

    it("command escapes the title's : and , as well as %, CR and LF", () => {
      expect(command("error", "50%: a, b\nc", "x: 100%\r\n::warning::y")).toBe(
        "::error title=50%25%3A a%2C b%0Ac::x: 100%25%0D%0A::warning::y",
      );
    });

    it("shows report text in the job summary table as literal text", () => {
      const title = "a | b\n[click](https://evil.example) <img src=x> **c**";
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          "evil|pkg": [advisory(MINIMATCH, "high", { title })],
        }),
      });
      const rows = tableRows(result.summary);
      expect(rows).toHaveLength(3);
      for (const row of rows) expect(tableCells(row)).toHaveLength(4);
      const [, , packages = "", shownTitle = ""] = tableCells(rows[2] ?? "");
      expect(rendered(packages)).toBe("evil|pkg");
      expect(rendered(shownTitle)).toBe(title.replaceAll("\n", " "));
      expect(hasUnescaped(shownTitle, "[]()<>*|")).toBe(false);
    });

    it("links an advisory ID in the job summary only to an https URL", () => {
      const result = check({
        run: npmAudit({
          glob: [advisory(GLOB, "high")],
          minimatch: [advisory(MINIMATCH, "high")],
          tar: [advisory(TAR, "high", { url: `http://github.com/advisories/${TAR}` })],
        }),
      });
      const [linked = "", plain = ""] = tableRows(result.summary)
        .slice(2)
        .map((row) => tableCells(row)[0] ?? "");
      const link = /^\[(.*)\]\((.*)\)$/u.exec(linked);
      expect(link?.slice(1).map(rendered)).toEqual([
        MINIMATCH,
        `https://github.com/advisories/${MINIMATCH}`,
      ]);
      expect(rendered(plain)).toBe(TAR);
      expect(hasUnescaped(plain, "[]()")).toBe(false);
    });

    it("shows npm's error in the job summary as literal text", () => {
      const summary = "see [here](https://evil.example)\n| x |";
      const result = check({ run: audited({ error: { code: "E1", summary } }, 1) });
      const line = result.summary
        .split("\n")
        .find((text) => text.startsWith("The audit could not run: "));
      expect(rendered(line ?? "")).toBe(
        `The audit could not run: npm audit reported an error: E1: ${summary.replaceAll("\n", " ")}`,
      );
      expect(hasUnescaped(line?.slice("The audit could not run".length) ?? "", "[]()|")).toBe(
        false,
      );
    });
  });
});

describe("parseExceptions", () => {
  it("reads each ID and reason, skipping blank and comment lines and trailing comments", () => {
    const { entries, problems } = parseExceptions(
      `# header\r\n\r\n   \r\n${GLOB}   ${EXPIRES}  glob  pinned   upstream # see tracker\r\n1101234 ${EXPIRES} numeric advisory\r\n`,
    );
    expect(problems).toEqual([]);
    expect([...entries.values()]).toEqual([
      { id: GLOB, line: 4, expires: EXPIRES, reason: "glob pinned upstream" },
      { id: "1101234", line: 5, expires: EXPIRES, reason: "numeric advisory" },
    ]);
  });

  it("reads a file with CR line endings, numbering its lines as an editor does", () => {
    const { entries, problems } = parseExceptions(
      `# header\r\r${GLOB} ${EXPIRES} glob pinned # see tracker\rCVE-2026-1234 ${EXPIRES} reason\r`,
    );
    expect([...entries.values()]).toEqual([
      { id: GLOB, line: 3, expires: EXPIRES, reason: "glob pinned" },
    ]);
    expect(problems).toEqual([
      {
        line: 4,
        message:
          '"CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
      },
    ]);
  });

  it("stores a GHSA ID in the case GitHub writes it", () => {
    const { entries } = parseExceptions(`ghsa-3G3M-2FJR-6PW4 ${EXPIRES} glob\n`);
    expect([...entries.keys()]).toEqual([GLOB]);
  });

  it.each([
    [
      "an ID that is neither a GHSA ID nor a number",
      `CVE-2026-1234 ${EXPIRES} reason`,
      '"CVE-2026-1234" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
    ],
    [
      "a GHSA ID with characters GitHub does not use",
      `GHSA-1111-1111-1111 ${EXPIRES} reason`,
      '"GHSA-1111-1111-1111" is not a GHSA ID or a numeric advisory ID; expected <advisory id> <expires YYYY-MM-DD> <reason>',
    ],
    [
      "an ID without a reason",
      `${GLOB} ${EXPIRES}`,
      `${GLOB} needs a reason after the expiry date`,
    ],
    [
      "an ID followed only by a comment",
      `${GLOB} ${EXPIRES} # reason to come`,
      `${GLOB} needs a reason after the expiry date`,
    ],
  ])("reports %s by its line and lists nothing for it", (_name, line, message) => {
    const { entries, problems } = parseExceptions(`# header\n${line}\n`);
    expect(entries.size).toBe(0);
    expect(problems).toEqual([{ line: 2, message }]);
  });

  it("keeps the first of two lines that list the same advisory and reports the second", () => {
    const { entries, problems } = parseExceptions(
      `${GLOB} ${EXPIRES} first\nghsa-3g3m-2FJR-6pw4 ${EXPIRES} second\n`,
    );
    expect(entries.get(GLOB)?.reason).toBe("first");
    expect(problems).toEqual([{ line: 2, message: `${GLOB} is already listed on line 1` }]);
  });

  describe("expiry dates", () => {
    // 2027-05-01 is 90 days after 2027-01-31, across a 28-day February.
    const TODAY = "2027-01-31";

    it("accepts an expiry from the run date through 90 days after it", () => {
      const { entries, problems } = parseExceptions(
        `${GLOB} 2027-01-31 last day today\n${MINIMATCH} 2027-05-01 last day in 90\n`,
        TODAY,
      );
      expect(problems).toEqual([]);
      expect([...entries.values()]).toEqual([
        { id: GLOB, line: 1, expires: "2027-01-31", reason: "last day today" },
        { id: MINIMATCH, line: 2, expires: "2027-05-01", reason: "last day in 90" },
      ]);
    });

    it.each([
      [
        "an expiry that has passed",
        `${GLOB} 2027-01-30 reason`,
        `the exception for ${GLOB} expired on 2027-01-30`,
      ],
      [
        "an expiry 91 days after the run date",
        `${GLOB} 2027-05-02 reason`,
        `the exception for ${GLOB} expires on 2027-05-02, more than 90 days after ${TODAY}`,
      ],
      [
        "an impossible date",
        `${GLOB} 2027-02-30 reason`,
        '"2027-02-30" is not a YYYY-MM-DD expiry date',
      ],
      [
        "a date without leading zeros",
        `${GLOB} 2027-2-1 reason`,
        '"2027-2-1" is not a YYYY-MM-DD expiry date',
      ],
      [
        "a line with a reason but no date",
        `${GLOB} glob pinned upstream`,
        '"glob" is not a YYYY-MM-DD expiry date',
      ],
      ["an ID alone", GLOB, '"" is not a YYYY-MM-DD expiry date'],
    ])("reports %s by its line and lists nothing for it", (_name, line, message) => {
      const { entries, problems } = parseExceptions(`# header\n${line}\n`, TODAY);
      expect(entries.size).toBe(0);
      expect(problems).toEqual([{ line: 2, message }]);
    });

    it("throws on a run date that is not a YYYY-MM-DD date", () => {
      expect(() => parseExceptions("", "2027-02-30")).toThrow(
        "today must be a YYYY-MM-DD date, not 2027-02-30",
      );
    });
  });
});

describe("parseAllowGhsas", () => {
  it("reads plain, quoted and commented items up to the next top-level key", () => {
    const config = [
      "allow-licenses:",
      "  - MIT",
      "allow-ghsas: # accepted advisories",
      "  # glob",
      `  - ${GLOB}`,
      "",
      `  - "${MINIMATCH}"   # minimatch`,
      `  - '${TAR}'`,
      "fail-on-severity: low",
      "deny-packages:",
      "  - pkg:npm/left-pad",
      "",
    ].join("\n");
    expect(parseAllowGhsas(config)).toEqual({ ids: [GLOB, MINIMATCH, TAR], problems: [] });
  });

  // dependency-review-action reads the file as YAML, so every way YAML
  // writes a list of strings is a list it accepts.
  it.each([
    ["an indented list", `allow-ghsas:\n  - ${GLOB}\n  - ${MINIMATCH}\n`, [GLOB, MINIMATCH]],
    ["a list at the key's indentation", `allow-ghsas:\n- ${GLOB}\n`, [GLOB]],
    ["a quoted key", `"allow-ghsas":\n  - ${GLOB}\n`, [GLOB]],
    ["CRLF line endings", `allow-ghsas:\r\n  - ${GLOB}\r\n`, [GLOB]],
    ["an empty flow list", "allow-ghsas: []\nwarn-only: true\n", []],
    ["an empty flow list with spaces and a comment", "allow-ghsas:  [ ]  # none yet\n", []],
    ["a flow list, in order", `allow-ghsas: [${TAR}, "${GLOB}"]\n`, [TAR, GLOB]],
    [
      "a flow list over several lines",
      `allow-ghsas: [\n  ${GLOB},\n  '${TAR}', # tar\n]\n`,
      [GLOB, TAR],
    ],
  ])("reads %s", (_name, config, ids) => {
    expect(parseAllowGhsas(config)).toEqual({ ids, problems: [] });
  });

  it("reads a config without the key as an empty list", () => {
    expect(parseAllowGhsas("allow-licenses:\n  - MIT\n")).toEqual({ ids: [], problems: [] });
  });

  // The yaml package rejects a key given twice, as the action does.
  it.each([
    ["an unterminated flow list", `allow-ghsas: [${GLOB}\n`],
    ["a quoted item followed directly by #", `allow-ghsas:\n  - "${GLOB}"#glob\n`],
    ["a list item after `allow-ghsas: []`", `allow-ghsas: []\n  - ${GLOB}\n`],
    ["two documents", `allow-ghsas: []\n---\nwarn-only: true\n`],
    ["a second allow-ghsas key", `allow-ghsas:\n  - ${GLOB}\nallow-ghsas:\n  - ${MINIMATCH}\n`],
    [
      "a quoted allow-ghsas key after a plain one",
      `allow-ghsas:\n  - ${GLOB}\n'allow-ghsas':\n  - ${MINIMATCH}\n`,
    ],
  ])("reports %s as invalid YAML in one line of the parser's message", (_name, config) => {
    const { ids, problems } = parseAllowGhsas(config);
    expect(ids).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.line).toBeUndefined();
    expectPrefix(problems[0]?.message, "is not valid YAML: ");
    expect(problems[0]?.message).toMatch(/ at line \d+, column \d+$/u);
  });

  it.each([
    ["an empty file", ""],
    ["a top-level list", `- ${GLOB}\n`],
    ["a scalar", "allow-ghsas\n"],
  ])("reports %s as not a mapping", (_name, config) => {
    expect(parseAllowGhsas(config)).toEqual({
      ids: [],
      problems: [{ message: "must be a YAML mapping of the action's options" }],
    });
  });

  // YAML reads a key with no items as null, which dependency-review-action
  // rejects.
  it.each([
    ["at the end of the file", "warn-only: true\nallow-ghsas:\n"],
    [
      "followed only by a comment and the next key",
      "warn-only: true\nallow-ghsas:\n  # none yet\n\nfail-on-severity: low\n",
    ],
    ["given as ~", "warn-only: true\nallow-ghsas: ~\n"],
  ])("reports a key with no items %s at its line, suggesting []", (_name, config) => {
    expect(parseAllowGhsas(config)).toEqual({
      ids: [],
      problems: [
        {
          line: 2,
          message:
            "allow-ghsas has no items, which YAML reads as null and dependency-review-action rejects; write `allow-ghsas: []` for an empty list",
        },
      ],
    });
  });

  it.each([
    ["a string", `warn-only: true\nallow-ghsas: ${GLOB}\n`],
    ["a mapping", `warn-only: true\nallow-ghsas:\n  glob: ${GLOB}\n`],
    ["a number", "warn-only: true\nallow-ghsas: 1\n"],
  ])("reports allow-ghsas as %s at the key's line", (_name, config) => {
    expect(parseAllowGhsas(config)).toEqual({
      ids: [],
      problems: [
        {
          line: 2,
          message:
            "allow-ghsas must be a list of GHSA IDs: `allow-ghsas: []`, or one `- GHSA-…` item per line",
        },
      ],
    });
  });

  it("reports allow-ghsas that is not a list without a line when no line starts with the key", () => {
    expect(parseAllowGhsas(`{ warn-only: true, allow-ghsas: ${GLOB} }\n`)).toEqual({
      ids: [],
      problems: [
        {
          message:
            "allow-ghsas must be a list of GHSA IDs: `allow-ghsas: []`, or one `- GHSA-…` item per line",
        },
      ],
    });
  });

  // Each list follows a valid first item, so the problem names item 2.
  it.each([
    [
      "an ID with a # but no space before it",
      `  - ${MINIMATCH}#minimatch`,
      `allow-ghsas item 2: "${MINIMATCH}#minimatch" is not a GHSA ID`,
    ],
    [
      "a GHSA ID in another case",
      "  - GHSA-G3HV-75WG-M249",
      `allow-ghsas item 2: write GHSA-G3HV-75WG-M249 as ${MINIMATCH}, the form the action matches`,
    ],
    [
      "an ID that is not a GHSA ID",
      "  - CVE-2026-1234",
      'allow-ghsas item 2: "CVE-2026-1234" is not a GHSA ID',
    ],
    [
      "a string with line breaks",
      '  - "CVE\\nx\\u2028y"',
      'allow-ghsas item 2: "CVE x y" is not a GHSA ID',
    ],
    ["a number", "  - 1101234", "allow-ghsas item 2 is 1101234, not a GHSA ID"],
    ["a list", `  - [${MINIMATCH}]`, `allow-ghsas item 2 is ["${MINIMATCH}"], not a GHSA ID`],
    [
      "a mapping",
      `  - id: ${MINIMATCH}`,
      `allow-ghsas item 2 is {"id":"${MINIMATCH}"}, not a GHSA ID`,
    ],
    ["null", "  -", "allow-ghsas item 2 is null, not a GHSA ID"],
    ["an ID listed twice", `  - "${GLOB}"`, `allow-ghsas item 2: ${GLOB} is already item 1`],
  ])("reports an item that is %s and keeps the other items", (_name, line, message) => {
    expect(parseAllowGhsas(`allow-ghsas:\n  - ${GLOB}\n${line}\n`)).toEqual({
      ids: [GLOB],
      problems: [{ message }],
    });
  });

  // A YAML alias can make an item the list that contains it.
  it("reports an item that is an alias of its own list", () => {
    expect(parseAllowGhsas(`allow-ghsas: &ids\n  - ${GLOB}\n  - *ids\n`)).toEqual({
      ids: [GLOB],
      problems: [{ message: "allow-ghsas item 2 is a list that contains itself, not a GHSA ID" }],
    });
  });
});

describe("flatten", () => {
  it("writes a value String() cannot convert as its JSON, on one line", () => {
    expect(flatten({ toString: null, title: "a\u2028b" })).toBe('{"toString":null,"title":"a b"}');
  });

  it("names a value that neither String() nor JSON can write", () => {
    const value: Record<string, unknown> = { toString: null };
    value.self = value;
    expect(flatten(value)).toBe("a value that cannot be shown as text");
  });
});

describe("check-audit.mjs CLI", () => {
  function run(
    args: readonly string[],
    {
      audit = GLOB_ONLY,
      stepSummary,
      ...files
    }: ProjectFiles & { audit?: AuditRun; stepSummary?: string } = {},
  ) {
    const root = makeRoot(files);
    const log = join(root, "npm-calls.log");
    const stdoutFile = join(root, "npm-stdout.txt");
    writeFileSync(stdoutFile, audit.stdout ?? "");
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (value !== undefined && name !== "GITHUB_STEP_SUMMARY" && name !== "FAKE_NPM_SLEEP") {
        env[name] = value;
      }
    }
    Object.assign(env, {
      PATH: `${FAKE_BIN}${delimiter}${process.env.PATH ?? ""}`,
      FAKE_NPM_LOG: log,
      FAKE_NPM_STDOUT: stdoutFile,
      FAKE_NPM_STDERR: audit.stderr ?? "",
      FAKE_NPM_STATUS: String(audit.status ?? 0),
    });
    if (stepSummary !== undefined) env.GITHUB_STEP_SUMMARY = stepSummary;
    const result = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    return {
      root,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: readCalls(log),
    };
  }

  it("runs npm audit over the full tree in the current directory and exits 1 on an unlisted advisory", () => {
    const result = run([], {
      audit: npmAudit({
        glob: [advisory(GLOB, "high")],
        minimatch: [advisory(MINIMATCH, "high")],
      }),
    });
    expect(result.status).toBe(EXIT_FINDINGS);
    expect(result.calls).toEqual([`${result.root} ${NPM_ARGS}`]);
    expect(result.stdout).toContain(
      `::error title=Vulnerable dependency::${MINIMATCH} (high) in minimatch`,
    );
  });

  it("exits 0 when npm audit exits 1 with only excepted advisories", () => {
    const result = run([]);
    expect(result.status).toBe(EXIT_CLEAN);
    expect(result.stdout).toContain("Audit result: 0 findings, 1 excepted,");
  });

  it("exits 2 when npm audit prints no report", () => {
    const result = run([], {
      audit: { status: 1, stdout: "", stderr: "npm error audit endpoint returned an error" },
    });
    expect(result.status).toBe(EXIT_TOOL_ERROR);
    expect(result.stdout).toContain(
      "::error title=Audit could not run::npm audit printed no JSON report (exit status 1: npm error audit endpoint returned an error)",
    );
  });

  it("skips npm audit with --sync-only", () => {
    const result = run(["--sync-only"]);
    expect(result.status).toBe(EXIT_CLEAN);
    expect(result.calls).toEqual([]);
    expect(result.stdout).toContain("npm audit skipped (--sync-only)");
  });

  it("rejects an unknown argument with exit 2 and does not run npm audit", () => {
    const result = run(["--sync-only", "--fix"]);
    expect(result.status).toBe(EXIT_TOOL_ERROR);
    expect(result.stderr).toContain("check-audit: unknown argument --fix");
    expect(result.stderr).toContain("usage: node scripts/check-audit.mjs [--sync-only]");
    expect(result.calls).toEqual([]);
  });

  it("appends the job summary to GITHUB_STEP_SUMMARY", () => {
    const stepSummary = join(scratch, "step-summary.md");
    writeFileSync(stepSummary, "earlier step\n");
    const result = run([], { stepSummary });
    expect(result.status).toBe(EXIT_CLEAN);
    const written = readFileSync(stepSummary, "utf8");
    expectPrefix(written, "earlier step\n### Dependency audit\n");
    expectPrefix(lastLine(written), "Result: 0 findings, 1 excepted,");
  });

  it("keeps its exit code and warns when the job summary cannot be written", () => {
    const result = run([], {
      audit: npmAudit({
        glob: [advisory(GLOB, "high")],
        minimatch: [advisory(MINIMATCH, "high")],
      }),
      // A directory cannot be appended to.
      stepSummary: scratch,
    });
    expect(result.status).toBe(EXIT_FINDINGS);
    expect(result.stdout).toContain(
      "::warning title=No job summary::cannot write the job summary: ",
    );
  });
});
