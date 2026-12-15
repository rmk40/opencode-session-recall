import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AuditToolError,
  checkAudit,
  command,
  flatten,
  formatResult,
  MAX_EXCEPTION_DAYS,
  parseAuditReport,
  parseExceptions,
  type Advisory,
  type AuditRun,
  type Severity,
} from "../scripts/check-audit.mjs";
import { anyText, anyUnit } from "./property-arbitraries.js";

/**
 * Properties of check-audit.mjs over the text it does not control: npm's
 * report and the advisory titles, URLs and package names in it, and the
 * exception file people edit by hand.
 */

const DAY_MS = 86_400_000;
const SEVERITIES: readonly Severity[] = ["info", "low", "moderate", "high", "critical"];

/** Whether a UTF-16 code unit is a control character (C0, DEL or C1) or a
 *  line or paragraph separator: anything that could start a new line in a
 *  log viewer. */
function isLineBreaking(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

function hasLineBreaking(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (isLineBreaking(text.charCodeAt(index))) return true;
  }
  return false;
}

/** `text` without its line-breaking characters and spaces. */
function withoutBreaksOrSpaces(text: string): string {
  let kept = "";
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charAt(index);
    if (unit !== " " && !isLineBreaking(text.charCodeAt(index))) kept += unit;
  }
  return kept;
}

/** The date `day` days after 1970-01-01, as YYYY-MM-DD. */
function isoDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

// ── flatten and command ──────────────────────────────────────────────────────

describe("flatten", () => {
  it("leaves no control character, line separator or paragraph separator", () => {
    fc.assert(
      fc.property(anyText({ maxLength: 80 }), (text) => {
        expect(hasLineBreaking(flatten(text))).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("keeps every other character in order and leaves text without line breaks as it is", () => {
    fc.assert(
      fc.property(anyText({ maxLength: 80 }), (text) => {
        expect(withoutBreaksOrSpaces(flatten(text))).toBe(withoutBreaksOrSpaces(text));
        const clean = [...text].filter((char) => !hasLineBreaking(char)).join("");
        expect(flatten(clean)).toBe(clean);
      }),
      { numRuns: 500 },
    );
  });
});

/** The Actions runner's escapes for a property value and for a command's
 *  data, undone in the runner's order, `%25` last. */
const PROPERTY_ESCAPES: ReadonlyArray<readonly [string, string]> = [
  ["%0D", "\r"],
  ["%0A", "\n"],
  ["%3A", ":"],
  ["%2C", ","],
  ["%25", "%"],
];
const DATA_ESCAPES: ReadonlyArray<readonly [string, string]> = [
  ["%0D", "\r"],
  ["%0A", "\n"],
  ["%25", "%"],
];

function unescape(text: string, escapes: ReadonlyArray<readonly [string, string]>): string {
  return escapes.reduce((value, [escaped, char]) => value.replaceAll(escaped, char), text);
}

/**
 * A workflow command line read as the Actions runner reads one
 * (`ActionCommand.TryParseV2` in actions/runner), leaving out how it trims
 * the properties and drops empty values: the command info runs from the
 * leading `::` to the next `::`, the command
 * name to the first space in it, the properties after that split at every
 * `,` and then at the first `=`, and the data is everything after the second
 * `::`.
 */
function readCommand(line: string) {
  if (!line.startsWith("::")) return undefined;
  const end = line.indexOf("::", 2);
  if (end === -1) return undefined;
  const info = line.slice(2, end);
  const space = info.indexOf(" ");
  const properties: Record<string, string> = {};
  if (space !== -1) {
    for (const pair of info.slice(space + 1).split(",")) {
      const equals = pair.indexOf("=");
      if (equals > 0) {
        properties[pair.slice(0, equals)] = unescape(pair.slice(equals + 1), PROPERTY_ESCAPES);
      }
    }
  }
  return {
    name: space === -1 ? info : info.slice(0, space),
    properties,
    data: unescape(line.slice(end + 2), DATA_ESCAPES),
  };
}

/** `text` as a workflow command carries it: CR and LF as they are, and each
 *  run of other line-breaking characters as one space. */
function asCommandText(text: string): string {
  let carried = "";
  let inRun = false;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charAt(index);
    const breaking = unit !== "\r" && unit !== "\n" && isLineBreaking(text.charCodeAt(index));
    if (breaking && !inRun) carried += " ";
    if (!breaking) carried += unit;
    inRun = breaking;
  }
  return carried;
}

describe("command", () => {
  const level = fc.constantFrom("error", "warning", "notice");

  it("writes one line without a control character or line or paragraph separator, whatever the title and message hold", () => {
    fc.assert(
      fc.property(level, anyText(), anyText({ maxLength: 80 }), (name, title, message) => {
        expect(hasLineBreaking(command(name, title, message))).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  // readCommand leaves out the runner's trimming and its dropping of empty
  // values, so this checks the escaping alone. The runner itself drops an
  // empty title and trims whitespace from the end of one.
  it("escapes the title and message so that the runner's split and unescaping read back the level, and the title and message with CR and LF kept and each run of other line-breaking characters as a space", () => {
    fc.assert(
      fc.property(level, anyText(), anyText({ maxLength: 80 }), (name, title, message) => {
        expect(readCommand(command(name, title, message))).toEqual({
          name,
          properties: { title: asCommandText(title) },
          data: asCommandText(message),
        });
      }),
      { numRuns: 500 },
    );
  });
});

// ── parseExceptions ──────────────────────────────────────────────────────────

const GHSA_ALPHABET = [..."23456789cfghjmpqrvwx"];
const ghsaGroup = fc.string({
  unit: fc.constantFrom(...GHSA_ALPHABET),
  minLength: 4,
  maxLength: 4,
});
/** A GHSA ID in the case GitHub writes it. */
const ghsaId = fc
  .tuple(ghsaGroup, ghsaGroup, ghsaGroup)
  .map((groups) => `GHSA-${groups.join("-")}`);

/** An advisory ID as a line may write it, and the ID the parser keys it by:
 *  a GHSA ID in any case, or a numeric npm advisory ID. */
const writtenId = fc.oneof(
  ghsaId.chain((key) => fc.mixedCase(fc.constant(key)).map((written) => ({ written, key }))),
  fc.stringMatching(/^\d{1,10}$/u).map((key) => ({ written: key, key })),
);

/** A run date from 2000 through 2099, as a day number (see isoDay). */
const runDay = fc.integer({
  min: Date.UTC(2000, 0, 1) / DAY_MS,
  max: Date.UTC(2099, 11, 31) / DAY_MS,
});

/** A line ending as an editor reads one: LF, CRLF or a lone CR. */
const lineEnding = fc.constantFrom("\n", "\r\n", "\r");

const gap = fc.string({ unit: fc.constantFrom(" ", "\t"), minLength: 1, maxLength: 3 });
const optionalGap = fc.string({ unit: fc.constantFrom(" ", "\t"), maxLength: 2 });

/** A word of a reason: anything but whitespace and `#`. */
const reasonWord = fc
  .string({ unit: anyUnit, minLength: 1, maxLength: 12 })
  .filter((word) => !/[\s#]/u.test(word));

/** Comment text that holds no line terminator of any kind. */
const commentText = anyText().map((text) => text.replace(/[\r\n\u2028\u2029]/gu, ""));

/** A line that holds only a comment, or nothing at all. */
const fillerLine = fc.oneof(
  fc.constant(""),
  optionalGap,
  fc.tuple(optionalGap, commentText).map(([lead, comment]) => `${lead}#${comment}`),
);

/** A valid exception line: an ID, an expiry `offset` days after the run
 *  date, a reason and an optional trailing comment, separated by any run of
 *  spaces and tabs, with filler lines before it. */
const validLine = fc.record({
  id: writtenId,
  offset: fc.integer({ min: 0, max: MAX_EXCEPTION_DAYS }),
  words: fc.array(reasonWord, { minLength: 1, maxLength: 4 }),
  gaps: fc.tuple(optionalGap, gap, gap, gap, optionalGap),
  comment: fc.option(commentText, { nil: undefined }),
  before: fc.array(fillerLine, { maxLength: 2 }),
});

/** A line shaped like an exception whose every field may be wrong, as an
 *  expiry in days after the run date or as text. */
const exceptionLike = fc.record({
  id: fc.oneof(
    { arbitrary: writtenId.map(({ written }) => written), weight: 3 },
    { arbitrary: anyText({ maxLength: 12 }), weight: 1 },
  ),
  expiry: fc.oneof(
    { arbitrary: fc.integer({ min: -20, max: MAX_EXCEPTION_DAYS + 20 }), weight: 4 },
    { arbitrary: fc.integer({ min: -400, max: 400 }), weight: 1 },
    {
      arbitrary: fc.constantFrom("2027-02-30", "2027-2-1", "27-01-01", "0000-01-01", ""),
      weight: 1,
    },
    { arbitrary: anyText({ maxLength: 12 }), weight: 1 },
  ),
  reason: anyText({ maxLength: 20 }),
});

function renderExceptionLike(
  line: { id: string; expiry: number | string; reason: string },
  day: number,
): string {
  const expiry = typeof line.expiry === "number" ? isoDay(day + line.expiry) : line.expiry;
  return `${line.id} ${expiry} ${line.reason}`;
}

/** The part of a line before its comment, which `#` starts. */
function contentOf(line: string): string {
  return (line.split("#")[0] ?? "").trim();
}

describe("parseExceptions", () => {
  it("never throws, and accepts only advisory IDs in GitHub's case that expire from the run date through 90 days after", () => {
    const line = fc.oneof(anyText({ maxLength: 60 }), exceptionLike);
    fc.assert(
      fc.property(runDay, fc.array(line, { maxLength: 8 }), lineEnding, (day, lines, eol) => {
        const today = isoDay(day);
        const text = lines
          .map((entry) => (typeof entry === "string" ? entry : renderExceptionLike(entry, day)))
          .join(eol);
        const { entries } = parseExceptions(text, today);
        for (const [key, entry] of entries) {
          expect(entry.id).toBe(key);
          expect(key).toMatch(/^(?:GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}|\d+)$/u);
          const expires = Date.parse(`${entry.expires}T00:00:00Z`);
          expect(isoDay(expires / DAY_MS)).toBe(entry.expires);
          expect(expires / DAY_MS - day).toBeGreaterThanOrEqual(0);
          expect(expires / DAY_MS - day).toBeLessThanOrEqual(MAX_EXCEPTION_DAYS);
          expect(entry.reason).not.toBe("");
        }
      }),
      { numRuns: 500 },
    );
  });

  it("reports every line that holds more than a comment exactly once, as an exception or as a problem", () => {
    // Lines without a `#` or a line ending, so the content of each is plain
    // whatever it holds and each is one line of the file.
    const junk = anyText({ maxLength: 40 }).map((text) => text.replace(/[#\r\n]/gu, ""));
    const line = fc.oneof(
      junk,
      fillerLine,
      fc.tuple(exceptionLike, fc.option(commentText, { nil: undefined })),
    );
    fc.assert(
      fc.property(runDay, fc.array(line, { maxLength: 10 }), lineEnding, (day, lines, eol) => {
        const rendered = lines.map((entry) => {
          if (typeof entry === "string") return entry;
          const [fields, comment] = entry;
          const text = renderExceptionLike(fields, day).replace(/[#\r\n]/gu, "");
          return comment === undefined ? text : `${text} #${comment}`;
        });
        const { entries, problems } = parseExceptions(rendered.join(eol), isoDay(day));
        const reported = [
          ...[...entries.values()].map((entry) => entry.line),
          ...problems.map((problem) => problem.line),
        ].sort((a, b) => a - b);
        const named = rendered
          .map((text, index) => (contentOf(text) === "" ? 0 : index + 1))
          .filter((lineNumber) => lineNumber > 0);
        expect(reported).toEqual(named);
      }),
      { numRuns: 500 },
    );
  });

  it("reads a file written from valid exceptions back as exactly those exceptions", () => {
    fc.assert(
      fc.property(
        runDay,
        fc.uniqueArray(validLine, { selector: (line) => line.id.key, maxLength: 6 }),
        fc.array(fillerLine, { maxLength: 2 }),
        lineEnding,
        (day, specs, after, eol) => {
          const lines: string[] = [];
          const expected = specs.map((spec) => {
            lines.push(...spec.before);
            const [lead, afterId, afterDate, betweenWords, trail] = spec.gaps;
            const expires = isoDay(day + spec.offset);
            const comment = spec.comment === undefined ? "" : `${trail}#${spec.comment}`;
            lines.push(
              `${lead}${spec.id.written}${afterId}${expires}${afterDate}${spec.words.join(betweenWords)}${comment}`,
            );
            return {
              id: spec.id.key,
              line: lines.length,
              expires,
              reason: spec.words.join(" "),
            };
          });
          lines.push(...after);
          const { entries, problems } = parseExceptions(lines.join(eol), isoDay(day));
          expect(problems).toEqual([]);
          expect([...entries.values()]).toEqual(expected);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("accepts a well-formed exception exactly when it expires from the run date through 90 days after", () => {
    const offset = fc.oneof(
      fc.integer({ min: -400, max: 400 }),
      fc.constantFrom(-1, 0, MAX_EXCEPTION_DAYS, MAX_EXCEPTION_DAYS + 1),
    );
    fc.assert(
      fc.property(
        runDay,
        writtenId,
        offset,
        fc.array(reasonWord, { minLength: 1, maxLength: 3 }),
        (day, id, days, words) => {
          const { entries, problems } = parseExceptions(
            `${id.written} ${isoDay(day + days)} ${words.join(" ")}`,
            isoDay(day),
          );
          const inWindow = days >= 0 && days <= MAX_EXCEPTION_DAYS;
          expect([...entries.keys()]).toEqual(inWindow ? [id.key] : []);
          expect(problems).toHaveLength(inWindow ? 0 : 1);
        },
      ),
      { numRuns: 500 },
    );
  });

  // U+2028 and U+2029 stay inside a line of the file, which ends only at CR,
  // LF or CRLF, and `.` in a pattern does not match them.
  it("skips a comment whatever text follows the #, a line or paragraph separator included", () => {
    const comment = fc
      .tuple(commentText, fc.constantFrom("\u2028", "\u2029"), commentText)
      .filter(([, , rest]) => rest !== "")
      .map(([before, separator, rest]) => `${before}${separator}${rest}`);
    fc.assert(
      fc.property(
        runDay,
        writtenId,
        fc.integer({ min: 0, max: MAX_EXCEPTION_DAYS }),
        fc.array(reasonWord, { minLength: 1, maxLength: 3 }),
        comment,
        (day, id, days, words, text) => {
          const file = `#${text}\n${id.written} ${isoDay(day + days)} ${words.join(" ")} #${text}\n`;
          const { entries, problems } = parseExceptions(file, isoDay(day));
          expect(problems).toEqual([]);
          expect(entries.get(id.key)?.reason).toBe(words.join(" "));
        },
      ),
    );
  });
});

// ── The job summary ──────────────────────────────────────────────────────────

const ASCII_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

/** The first ASCII punctuation mark in `markdown` without a backslash
 *  before it, or undefined when there is none. */
function unescapedPunctuation(markdown: string): string | undefined {
  for (let index = 0; index < markdown.length; index += 1) {
    const char = markdown.charAt(index);
    if (!ASCII_PUNCTUATION.includes(char)) continue;
    if (char === "\\" && ASCII_PUNCTUATION.includes(markdown.charAt(index + 1))) {
      index += 1;
      continue;
    }
    return char;
  }
  return undefined;
}

/** Markdown text as GitHub shows it: a backslash before an ASCII punctuation
 *  mark is dropped. */
function rendered(markdown: string): string {
  return markdown.replace(/\\([!-/:-@[-`{-~])/gu, "$1");
}

/** Splits a Markdown table row into cells as GitHub does: a backslash
 *  escapes the next character, and every other `|` separates cells. */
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

/** `text` with each run of line breaks turned into a space. */
function oneLine(text: string): string {
  return text.split(/[\r\n]+/u).join(" ");
}

/** Text as a summary cell shows it: on one line, trimmed as the table trims
 *  a cell. */
function asCell(text: string): string {
  return oneLine(text).trim();
}

const ERROR_PREFIX = "The audit could not run: ";

describe("the job summary", () => {
  it("shows the audit's error as literal text on one line, whatever it holds", () => {
    const lineCount = formatResult({ toolError: "x" }).summary.split("\n").length;
    fc.assert(
      fc.property(anyText({ minLength: 1, maxLength: 80 }), (error) => {
        const lines = formatResult({ toolError: error }).summary.split("\n");
        expect(lines).toHaveLength(lineCount);
        const shown = lines.filter((line) => line.startsWith(ERROR_PREFIX));
        expect(shown).toHaveLength(1);
        const text = shown[0]!.slice(ERROR_PREFIX.length);
        expect(unescapedPunctuation(text)).toBeUndefined();
        expect(rendered(text)).toBe(oneLine(error));
      }),
      { numRuns: 500 },
    );
  });

  it("keeps every finding in one table row of four cells that show the report's text literally", () => {
    const url = fc.oneof(
      ghsaId.map((id) => `https://github.com/advisories/${id}`),
      anyText().map((text) => `https://github.com/advisories/${text}`),
      fc.webUrl({ withQueryParameters: true, withFragments: true }),
      anyText(),
    );
    const advisory: fc.Arbitrary<Advisory> = fc
      .record({
        id: anyText({ minLength: 1, maxLength: 20 }),
        severity: fc.constantFrom(...SEVERITIES),
        title: anyText({ maxLength: 60 }),
        url,
        packages: fc.array(anyText({ minLength: 1, maxLength: 12 }), {
          minLength: 1,
          maxLength: 3,
        }),
      })
      .map((fields) => ({ ...fields, numerics: new Set(), packages: new Set(fields.packages) }));
    fc.assert(
      fc.property(fc.array(advisory, { minLength: 1, maxLength: 4 }), (findings) => {
        const rows = formatResult({ findings })
          .summary.split("\n")
          .filter((line) => line.startsWith("|"));
        expect(rows).toHaveLength(findings.length + 2);
        findings.forEach((finding, index) => {
          const cells = tableCells(rows[index + 2]!);
          expect(cells).toHaveLength(4);
          const [id = "", severity, packages = "", title = ""] = cells;
          expect(severity).toBe(finding.severity);
          expect(unescapedPunctuation(packages)).toBeUndefined();
          expect(unescapedPunctuation(title)).toBeUndefined();
          expect(rendered(title)).toBe(asCell(finding.title));
          // The ID shows as literal text, linked only to an https URL that
          // cannot end the link or the cell early.
          const link = /^\[(.*)\]\((.*)\)$/su.exec(id);
          if (link) {
            expect(rendered(link[1]!)).toBe(oneLine(finding.id));
            expect(link[2]).toBe(finding.url);
            expect(finding.url).toMatch(/^https:\/\/[^\s|()<>\\]+$/u);
          } else {
            expect(unescapedPunctuation(id)).toBeUndefined();
            expect(rendered(id)).toBe(asCell(finding.id));
          }
        });
      }),
      { numRuns: 300 },
    );
  });
});

// ── npm audit's report ───────────────────────────────────────────────────────

const EXCEPTED = "GHSA-3g3m-2fjr-6pw4";
const PACKAGES = ["glob", "minimatch", "@opencode/util", "tar"] as const;
const packageName = fc.oneof(
  { arbitrary: fc.constantFrom(...PACKAGES), weight: 4 },
  { arbitrary: anyText({ maxLength: 12 }), weight: 1 },
);
const ghsaUrl = fc
  .tuple(
    fc.oneof(fc.constant(EXCEPTED), ghsaId),
    fc.constantFrom("https://github.com/advisories/", "https://example.test/x/", ""),
    fc.constantFrom("", "/"),
  )
  .chain(([id, base, slash]) =>
    fc.mixedCase(fc.constant(id)).map((written) => `${base}${written}${slash}`),
  );

// toString and valueOf, which String() calls, let JSON spell an object that
// String() cannot convert.
const key = fc.oneof(
  fc.constantFrom(
    "auditReportVersion",
    "vulnerabilities",
    "error",
    "message",
    "via",
    "severity",
    "url",
    "source",
    "title",
    "name",
    "toString",
    "valueOf",
  ),
  anyText({ maxLength: 8 }),
);

/** Any JSON value, its keys and strings biased toward the report's own. */
const { value: anyJson } = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    fc.double(),
    anyText(),
    fc.constantFrom(...SEVERITIES),
    ghsaUrl,
    fc.array(tie("value"), { maxLength: 3 }),
    fc.dictionary(key, tie("value"), { maxKeys: 3, noNullPrototype: true }),
  ),
}));

/** One of a known kind most of the time, any JSON value otherwise. */
function mostly<T>(arbitrary: fc.Arbitrary<T>): fc.Arbitrary<unknown> {
  return fc.oneof({ arbitrary, weight: 4 }, { arbitrary: anyJson, weight: 1 });
}

const severity = fc.constantFrom(...SEVERITIES);

/** A report npm could complete: advisories with any title, URL and package
 *  name, keyed by a GHSA URL or a numeric source, and packages vulnerable
 *  through other packages the report lists. */
const completeReport = fc
  .dictionary(
    packageName,
    fc.record({
      severity,
      via: fc.array(
        fc.oneof(
          fc.constantFrom(...PACKAGES),
          fc.record(
            {
              source: fc.nat(),
              url: fc.oneof(ghsaUrl, fc.constant(""), anyText()),
              severity,
              title: anyText(),
              name: packageName,
            },
            { requiredKeys: ["source", "url", "severity", "title"] },
          ),
        ),
        { minLength: 1, maxLength: 3 },
      ),
    }),
    { maxKeys: 4, noNullPrototype: true },
  )
  .map((vulnerabilities) => ({
    auditReportVersion: 2,
    vulnerabilities: Object.fromEntries(
      Object.entries(vulnerabilities).map(([name, vulnerability]) => [
        name,
        {
          ...vulnerability,
          via: vulnerability.via.filter(
            (via) => typeof via !== "string" || Object.hasOwn(vulnerabilities, via),
          ),
        },
      ]),
    ),
  }));

/** A report with any part of it of the wrong shape. */
const malformedReport = fc.oneof(
  {
    arbitrary: fc.record(
      {
        auditReportVersion: mostly(fc.constant(2)),
        vulnerabilities: mostly(
          fc.dictionary(
            packageName,
            mostly(
              fc.record(
                {
                  severity: mostly(severity),
                  via: mostly(
                    fc.array(
                      fc.oneof(
                        packageName,
                        fc.record(
                          {
                            source: mostly(fc.oneof(fc.nat(), fc.integer({ min: -3, max: -1 }))),
                            url: mostly(ghsaUrl),
                            severity: mostly(severity),
                            title: mostly(anyText()),
                            name: mostly(packageName),
                          },
                          { requiredKeys: ["severity"], noNullPrototype: true },
                        ),
                        anyJson,
                      ),
                      { maxLength: 4 },
                    ),
                  ),
                },
                { noNullPrototype: true },
              ),
            ),
            { maxKeys: 4, noNullPrototype: true },
          ),
        ),
      },
      { noNullPrototype: true },
    ),
    weight: 4,
  },
  {
    arbitrary: fc.record(
      { error: anyJson, message: anyJson },
      { requiredKeys: ["error"], noNullPrototype: true },
    ),
    weight: 1,
  },
  { arbitrary: anyJson, weight: 1 },
);

/** What npm may leave on stderr: lines of any text, control characters and
 *  line and paragraph separators included, between line endings. */
const stderr = fc
  .array(fc.tuple(anyText({ maxLength: 20 }), lineEnding), { maxLength: 4 })
  .map((lines) => lines.map(([text, end]) => `${text}${end}`).join(""));

/** What `npm audit --json` may leave: a complete report with the status npm
 *  gives it (1 when it lists a vulnerable package), or any status with a
 *  malformed report or any text on stdout. */
const auditRun: fc.Arbitrary<AuditRun> = fc.oneof(
  {
    arbitrary: fc.record({ report: completeReport, stderr }).map(({ report, stderr }) => ({
      status: Object.keys(report.vulnerabilities).length > 0 ? 1 : 0,
      stdout: JSON.stringify(report),
      stderr,
    })),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      status: fc.constantFrom(0, 1, 2, null),
      signal: fc.constantFrom(null, "SIGTERM"),
      stdout: fc.oneof(
        { arbitrary: malformedReport.map((value) => JSON.stringify(value)), weight: 9 },
        { arbitrary: anyText({ maxLength: 60 }), weight: 1 },
      ),
      stderr,
    }),
    weight: 2,
  },
);

describe("parseAuditReport", () => {
  it("throws only AuditToolError, and returns each advisory with a known severity and a package", () => {
    fc.assert(
      fc.property(auditRun, (run) => {
        let advisories: Map<string, Advisory>;
        try {
          advisories = parseAuditReport(run);
        } catch (error) {
          expect(error).toBeInstanceOf(AuditToolError);
          return;
        }
        for (const advisory of advisories.values()) {
          expect(SEVERITIES).toContain(advisory.severity);
          expect(advisory.packages.size).toBeGreaterThan(0);
        }
      }),
      { numRuns: 500 },
    );
  });

  // checkAudit rethrows any other error, so a TypeError here would end the
  // CLI with exit status 1 instead of a tool error with exit status 2.
  it("throws AuditToolError for a report version that String() cannot convert", () => {
    const notCallable = fc.oneof(fc.constant(null), fc.integer(), fc.boolean(), anyText());
    const version = fc.oneof(
      fc.record({ toString: notCallable }),
      fc.record({ toString: notCallable, valueOf: notCallable }),
      fc.record({ toString: notCallable }).map((value) => [value]),
    );
    fc.assert(
      fc.property(version, (auditReportVersion) => {
        const stdout = JSON.stringify({ auditReportVersion, vulnerabilities: {} });
        expect(() => parseAuditReport({ status: 0, stdout, stderr: "" })).toThrow(AuditToolError);
      }),
    );
  });
});

describe("checkAudit", () => {
  // A project whose exception file excepts EXCEPTED and whose dependency
  // review config allows it, so a report can carry excepted advisories.
  const TODAY = "2030-06-01";
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "check-audit-property-"));
    mkdirSync(join(root, ".github"));
    writeFileSync(
      join(root, ".github/audit-exceptions.txt"),
      `${EXCEPTED} 2030-07-01 pinned by a dev dependency\n`,
    );
    writeFileSync(
      join(root, ".github/dependency-review-config.yml"),
      `allow-ghsas:\n  - ${EXCEPTED}\n`,
    );
  });
  afterAll(() => {
    if (root !== "") rmSync(root, { recursive: true, force: true });
  });

  it("logs every line without a control character or line separator, whatever npm audit leaves", () => {
    fc.assert(
      fc.property(auditRun, (run) => {
        const result = checkAudit({ root, today: TODAY, runAudit: () => run });
        expect([0, 1, 2]).toContain(result.exitCode);
        for (const line of result.lines) expect(hasLineBreaking(line)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });
});
