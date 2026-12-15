// Types for the exports of check-audit.mjs, for the tests that import it.

export type Severity = "info" | "low" | "moderate" | "high" | "critical";

export const EXCEPTIONS_FILE: ".github/audit-exceptions.txt";
export const DEPENDENCY_REVIEW_CONFIG: ".github/dependency-review-config.yml";
export const EXIT_CLEAN: 0;
export const EXIT_FINDINGS: 1;
export const EXIT_TOOL_ERROR: 2;
export const AUDIT_TIMEOUT_MS: number;
export const MAX_EXCEPTION_DAYS: number;

export class AuditToolError extends Error {}

export function utcToday(): string;

/** A valid line of the exception file. */
export interface ExceptionEntry {
  id: string;
  line: number;
  expires: string;
  reason: string;
}

/** A line of the exception file that fails the audit. */
export interface ExceptionProblem {
  line: number;
  message: string;
}

export function parseExceptions(
  text: string,
  today?: string,
): {
  entries: Map<string, ExceptionEntry>;
  named: Map<string, number>;
  problems: ExceptionProblem[];
};

/** A problem with the dependency review config, at a line where the text gives one. */
export interface ConfigProblem {
  line?: number;
  message: string;
}

export function parseAllowGhsas(text: string): { ids: string[]; problems: ConfigProblem[] };

export function compareAllowGhsas(
  entries: ReadonlyMap<string, unknown>,
  allowed: readonly string[],
): { missingFromConfig: string[]; missingFromExceptions: string[] };

/** The parts of a spawnSync result that parseAuditReport reads. */
export interface AuditRun {
  status: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}

export interface Advisory {
  id: string;
  /** Every numeric npm advisory ID the report gives the advisory, one per affected package. */
  numerics: Set<string>;
  severity: Severity;
  title: string;
  url: string;
  packages: Set<string>;
}

export function parseAuditReport(result: AuditRun): Map<string, Advisory>;

export interface Evaluation {
  findings: Advisory[];
  excepted: { advisory: Advisory; entry: ExceptionEntry }[];
  stale: ExceptionEntry[];
  misnamed: { entry: ExceptionEntry; advisory: Advisory }[];
}

export function evaluate(
  advisories: ReadonlyMap<string, Advisory>,
  entries: ReadonlyMap<string, ExceptionEntry>,
): Evaluation;

export function command(level: string, title: string, message: string): string;

export function flatten(text: unknown): string;

export interface ResultInput extends Partial<Evaluation> {
  toolError?: string;
  problems?: ExceptionProblem[];
  configProblems?: ConfigProblem[];
  missingFromConfig?: string[];
  missingFromExceptions?: string[];
  syncOnly?: boolean;
}

export function formatResult(input: ResultInput): { lines: string[]; summary: string };

export function runNpmAudit(cwd: string, timeoutMs?: number): AuditRun;

export interface CheckAuditOptions {
  root?: string;
  runAudit?: (root: string, timeoutMs: number) => AuditRun;
  auditTimeoutMs?: number;
  syncOnly?: boolean;
  today?: string;
}

export function checkAudit(options?: CheckAuditOptions): {
  exitCode: 0 | 1 | 2;
  lines: string[];
  summary: string;
};
