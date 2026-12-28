import { openSqliteReadOnly, type ReadOnlyDb, type Row, type SqlValue } from "../sqlite.js";
import { unavailableText } from "../digest.js";
import { yieldOnBudget } from "../yield.js";
import type { HistoryMessage, HistorySession } from "./model.js";
import {
  assertBoundedLimit,
  createHistoryDriftState,
  emptyReadCounts,
  hasReadCounts,
  MalformedSessionError,
  type ArchivedFilter,
  type HistoryDriftBase,
  type HistoryDriftState,
  type HistoryReadCounts,
  type HistorySource,
  type Listing,
  type ListingOrder,
  type Lookup,
  type MessageCursors,
  type MessagePage,
} from "./source.js";
import {
  CONTENT_TYPES,
  decodePartRow,
  decodeRow,
  identityOf,
  isUserRoleType,
  PART_TYPES,
  partId,
  projectMessage,
  projectSession,
  resolveIdentity,
  parseModelRef,
  type DecodedRow,
  type MessageParts,
  type SessionContext,
  type UserIdentity,
  type V2MessageRow,
  type V2PartRow,
  type V2SessionRow,
} from "./v2-project.js";

/**
 * The v2 history adapter: opencode v2's own `opencode.db`, read-only.
 *
 * The v2 plugin API cannot list sessions or page messages, so this reads the
 * `session_v2`, `session_message`, `session_part` and `project` tables
 * directly (as cortexkit/magic-context does) and projects rows through
 * `history/v2-project.ts`. The rules:
 *
 * - Read-only: the handle comes from `openSqliteReadOnly` (`query_only`), and
 *   every read is one statement. No transaction is ever held, least of all
 *   across an `await`.
 * - Bounded: every `session_message` and `session_part` statement binds
 *   `LIMIT ?` (a test spy enforces it), and a page also stops at a byte
 *   ceiling on the encoded size of its message rows plus their part rows,
 *   read before any body is loaded. A row larger than the ceiling on its own
 *   is never loaded at all: it projects as a placeholder message (see
 *   {@link placeholderData}), or a part row as a placeholder part, so paging,
 *   drill, deep and the distiller keep moving past it, and the placeholder
 *   text is what gets indexed. The body statements re-read every size, since
 *   rows can grow between statements, and cut where a running total would
 *   pass what is left of the ceiling, so the body and part bytes a page loads
 *   never exceed it. The lookups that attribute user rows to an agent and a
 *   model run after those reads and are not charged to it (see `identities`
 *   for their bound). A first message whose parts do not fit loads them in
 *   ordinal order up to the cut (possibly none) and is marked `partial` (see
 *   {@link MessageParts}); `getMessage` continues it from a part ordinal,
 *   charging the envelope's metadata rather than its inline content, and a
 *   continuation may pass the ceiling by at most that metadata
 *   ({@link CONTINUATION_METADATA_MAX}) so that it always moves forward. An
 *   oversized row's placeholder takes the session's agent and model; no
 *   statement reads anything from its body (beyond measuring it, which on
 *   SQLite before 3.43 loads it inside SQLite). (The exceptions are the
 *   compaction status filter, which parses a compaction row's JSON inside
 *   SQLite, and a continuation's envelope read, which has SQLite split a row
 *   within the ceiling into its metadata and its inline content.)
 * - Consistent: opencode moves an assistant's inline content into part rows
 *   on a later write. A read that took the envelope before such a move and
 *   the part rows after it would hold that content twice, so a read whose
 *   envelope held inline content re-checks the row's `time_updated` and size
 *   after its part read and reads the message again when they changed.
 * - Parts by their own statements: part sizes and part bodies are read by
 *   `session_part` statements scoped by session id and the page's message
 *   ids. No `session_message` statement reads `session_part`. A database
 *   without the table (opencode before 2.4) reads inline content only.
 * - Polite: every statement, and every few rows decoded or projected, is a
 *   yield point. A read yields to the event loop at the first one past a
 *   time budget ({@link yieldOnBudget}), so it holds the shared v2 service's
 *   loop for about one slice, plus at most one statement, at a time.
 * - Tolerant: a row with unparseable data becomes a placeholder message (a
 *   `MalformedSessionError` under `strict`), so a page with rows is never
 *   empty; non-content types never leave SQL. The next-page cursor comes from
 *   the rows a page actually returned, so a row that changes eligibility
 *   between the size read and the body read is never skipped.
 */

// ── Schema guard ─────────────────────────────────────────────────────────────

/** Every column this adapter reads (`core/src/session/sql.ts`,
 *  `core/src/project/sql.ts` in opencode v2). */
export const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  session_v2: [
    "id",
    "project_id",
    "parent_id",
    "fork_session_id",
    "slug",
    "directory",
    "title",
    "version",
    "agent",
    "model",
    "time_created",
    "time_updated",
    "time_idle",
    "time_archived",
  ],
  session_message: ["id", "session_id", "type", "seq", "time_created", "time_updated", "data"],
  project: ["id", "name", "worktree"],
};

/**
 * Columns of the tables behind optional capabilities. A table that is absent
 * or lacks a column turns its capability off and never refuses: without
 * `session_part` (opencode before 2.4), assistant content is inline only.
 */
export const OPTIONAL_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  session_part: [
    "message_id",
    "session_id",
    "ordinal",
    "type",
    "call_id",
    "time_created",
    "time_updated",
    "data",
  ],
};

/**
 * The opencode migrations this build was tested against, oldest first: the
 * full migration table of opencode 2.4.1. A database whose newest migration
 * is not listed still opens; it is reported as drift, since it may store
 * history in a shape this build does not read.
 */
export const TESTED_MIGRATIONS: readonly string[] = [
  "20260127222353_familiar_lady_ursula",
  "20260211171708_add_project_commands",
  "20260213144116_wakeful_the_professor",
  "20260225215848_workspace",
  "20260227213759_add_session_workspace_id",
  "20260228203230_blue_harpoon",
  "20260303231226_add_workspace_fields",
  "20260309230000_move_org_to_state",
  "20260312043431_session_message_cursor",
  "20260323234822_events",
  "20260410174513_workspace-name",
  "20260413175956_chief_energizer",
  "20260423070820_add_icon_url_override",
  "20260427172553_slow_nightmare",
  "20260428004200_add_session_path",
  "20260501142318_next_venus",
  "20260504145000_add_sync_owner",
  "20260507164347_add_workspace_time",
  "20260510033149_session_usage",
  "20260511000411_data_migration_state",
  "20260511173437_session-metadata",
  "20260601010001_normalize_storage_paths",
  "20260601202201_amazing_prowler",
  "20260602002951_lowly_union_jack",
  "20260602182828_add_project_directories",
  "20260603001617_session_message_projection_indexes",
  "20260603040000_session_message_projection_order",
  "20260603141458_session_input_inbox",
  "20260603160727_jittery_ezekiel_stane",
  "20260604172448_event_sourced_session_input",
  "20260605003541_add_session_context_snapshot",
  "20260605042240_add_context_epoch_agent",
  "20260611035744_credential",
  "20260611192811_lush_chimera",
  "20260612174303_project_dir_strategy",
  "20260622142730_simplify_session_context_epoch",
  "20260622170816_reset_v2_session_state",
  "20260622202450_simplify_session_input",
  "20260804233008_loose_psylocke",
  "20260805200742_import_legacy_credentials",
  "20260808023530_workspace_domain",
  "20260811161259_execution_claim_attempts",
  "20260812181746_session_inbox",
  "20260812213948_worktree",
  "20260819222447_session_viewed_state",
  "20260823191254_nullable_workspace_binding",
  "20260910120000_clear_v1_session_permission",
  "20260923013825_project_time_active",
  "20261007190000_azure_cli_external_credential",
  "20261010180456_project_time_archived",
  "20261024002554_session_allowance",
  "20261024175301_drop_session_allowance",
  "20261025123711_blob",
  "20261025154125_drop_session_pending",
  "20261026223005_schedule",
  "20261029002625_session_part",
  "20261029073502_session_time_busy",
  "20261029165540_schedule_checks",
  "20261030054400_job",
  "20261116043204_automation",
  "20261116181958_automation_event_position",
  "20261116213417_automation_active_index",
  "20261119211416_machine",
  "20261120004954_machine-key",
];

/** `session*` tables this build knows: the ones it reads and the ones
 *  opencode keeps beside them that hold no history it would miss
 *  (`session_asset` is an index opencode rebuilds from the messages). */
const KNOWN_SESSION_TABLES = new Set([
  "session",
  "session_share",
  "session_inbox",
  "session_asset",
  "session_message",
  "session_part",
  "session_v2",
]);
/** Known table name prefixes: opencode 2.4.1's search tables and their FTS
 *  shadow tables. */
const KNOWN_SESSION_PREFIXES = ["session_search"];
/** `session*` tables listed at most. */
const SESSION_TABLES_LIMIT = 256;

/** What a schema check learned beyond the required columns. */
export type V2SchemaInfo = {
  /** The newest applied opencode migration id, or null when unreadable. */
  migration: string | null;
  /** Whether {@link migration} is in {@link TESTED_MIGRATIONS}. */
  migrationTested: boolean;
  /** Whether `session_part` exists with every column in
   *  {@link OPTIONAL_COLUMNS}, so assistant part rows are read. */
  parts: boolean;
  /** Columns of an optional table that exists without them
   *  (`table.column`), sorted; the table's capability is off. */
  missingOptional: string[];
  /** `session*` tables outside the known set, sorted. */
  unknownTables: string[];
};

export type V2SchemaCheck = ({ ok: true } & V2SchemaInfo) | { ok: false; reason: string };

/** A table's column names. The table name is bound, so no statement text
 *  names a history table. */
function columnsOf(db: ReadOnlyDb, table: string): Set<string> {
  return new Set(
    db.all("SELECT name FROM pragma_table_info(?)", [table]).map((row) => String(row.name)),
  );
}

/**
 * Check that every column we read exists. The rest is recorded, never
 * refused: the newest `migration` id (an opencode release that adds one must
 * not strand users), the optional `session_part` capability, and unknown
 * `session*` tables.
 */
export function checkV2Schema(db: ReadOnlyDb): V2SchemaCheck {
  const missing: string[] = [];
  try {
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
      const present = columnsOf(db, table);
      for (const column of columns) if (!present.has(column)) missing.push(`${table}.${column}`);
    }
  } catch (error) {
    return { ok: false, reason: `cannot read the opencode.db schema: ${messageOf(error)}` };
  }
  if (missing.length > 0) {
    return { ok: false, reason: `opencode.db schema lacks ${missing.join(", ")}` };
  }
  return { ok: true, ...inspectV2Schema(db) };
}

/** The optional parts of {@link checkV2Schema}. Never throws: anything it
 *  cannot read leaves its capability off. */
export function inspectV2Schema(db: ReadOnlyDb): V2SchemaInfo {
  const migration = newestMigration(db);
  const missingOptional: string[] = [];
  let parts = false;
  try {
    const present = columnsOf(db, "session_part");
    if (present.size > 0) {
      const lacking = OPTIONAL_COLUMNS.session_part!.filter((column) => !present.has(column));
      for (const column of lacking) missingOptional.push(`session_part.${column}`);
      parts = lacking.length === 0;
    }
  } catch {
    parts = false;
  }
  return {
    migration,
    migrationTested: migration !== null && TESTED_MIGRATIONS.includes(migration),
    parts,
    missingOptional: missingOptional.sort(),
    unknownTables: unknownSessionTables(db),
  };
}

/** The newest applied opencode migration id, or null when unreadable. */
function newestMigration(db: ReadOnlyDb): string | null {
  try {
    const row = db.get("SELECT id FROM migration ORDER BY id DESC LIMIT 1");
    return typeof row?.id === "string" ? row.id : null;
  } catch {
    return null;
  }
}

/** `session*` tables outside the known set, sorted; empty when unreadable. */
function unknownSessionTables(db: ReadOnlyDb): string[] {
  try {
    const rows = db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name LIMIT ?",
      ["session%", SESSION_TABLES_LIMIT],
    );
    return rows
      .map((row) => String(row.name))
      .filter(
        (name) =>
          !KNOWN_SESSION_TABLES.has(name) &&
          !KNOWN_SESSION_PREFIXES.some((prefix) => name.startsWith(prefix)),
      );
  } catch {
    return [];
  }
}

/** The fixed drift a schema check implies. */
export function v2DriftBase(schema: V2SchemaInfo): HistoryDriftBase {
  return {
    capabilities: { parts: schema.parts },
    migration: { newest: schema.migration, tested: schema.migrationTested },
    unknownTables: [...schema.unknownTables],
    missingColumns: [...schema.missingOptional],
  };
}

export type OpencodeDbOpen =
  | { ok: true; db: ReadOnlyDb; migration: string | null; schema: V2SchemaInfo }
  | { ok: false; reason: string };

/** Open `opencode.db` read-only and check its schema. The handle is closed
 *  on a failed check; never throws. `schema` is meant for every source
 *  facade over the handle (`V2SourceOptions.schema`). */
export async function openOpencodeDb(path: string): Promise<OpencodeDbOpen> {
  const opened = await openSqliteReadOnly(path);
  if (!opened.ok) return opened;
  const check = checkV2Schema(opened.db);
  if (!check.ok) {
    try {
      opened.db.close();
    } catch {
      // The schema reason is the one worth reporting.
    }
    return check;
  }
  const schema: V2SchemaInfo = {
    migration: check.migration,
    migrationTested: check.migrationTested,
    parts: check.parts,
    missingOptional: check.missingOptional,
    unknownTables: check.unknownTables,
  };
  return { ok: true, db: opened.db, migration: check.migration, schema };
}

// ── Cursors ──────────────────────────────────────────────────────────────────

/** Prefix of a newest-first page cursor. */
const CURSOR_PREFIX = "v2:";
/** Prefix of an oldest-first page cursor, so neither walk takes the other's. */
const ASCENDING_CURSOR_PREFIX = "v2a:";

function encodeCursor(prefix: string, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`cursor seq must be a non-negative safe integer, got ${String(seq)}`);
  }
  return btoa(`${prefix}${seq}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(prefix: string, cursor: string): number {
  const invalid = new Error(`Invalid message cursor: ${cursor.slice(0, 64)}`);
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid;
  let decoded: string;
  try {
    decoded = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    throw invalid;
  }
  if (!decoded.startsWith(prefix)) throw invalid;
  const match = /^(\d{1,16})$/.exec(decoded.slice(prefix.length));
  if (!match) throw invalid;
  const seq = Number(match[1]);
  if (!Number.isSafeInteger(seq)) throw invalid;
  return seq;
}

/** Opaque newest-first page cursor: `base64url("v2:" + seq)`, read as "rows
 *  below `seq`". `seq` is a non-negative safe integer (up to 16 digits), the
 *  same range the decoder accepts. */
export function encodeV2Cursor(seq: number): string {
  return encodeCursor(CURSOR_PREFIX, seq);
}

/** Decode a newest-first cursor; anything that is not one (an oldest-first
 *  cursor included) rejects. */
export function decodeV2Cursor(cursor: string): number {
  return decodeCursor(CURSOR_PREFIX, cursor);
}

/** Opaque oldest-first page cursor: `base64url("v2a:" + seq)`, read as "rows
 *  above `seq`", with the same `seq` range as {@link encodeV2Cursor}. */
export function encodeV2AscendingCursor(seq: number): string {
  return encodeCursor(ASCENDING_CURSOR_PREFIX, seq);
}

/** Decode an oldest-first cursor; anything that is not one (a newest-first
 *  cursor included) rejects. */
export function decodeV2AscendingCursor(cursor: string): number {
  return decodeCursor(ASCENDING_CURSOR_PREFIX, cursor);
}

// ── Source ───────────────────────────────────────────────────────────────────

export type V2SourceOptions = {
  /** The opencode project id `scope: "project"` filters to. Without one
   *  (the distiller's global facade), project-scope listings reject. */
  projectID?: string;
  /** Per-read cap on summed encoded `data` bytes of message and part rows,
   *  and the largest single row whose body is ever loaded (a larger one
   *  becomes a placeholder). A page always holds at least one message.
   *  Default 4 MiB. */
  pageByteCeiling?: number;
  /** Per-read cap on part rows. A first message with more parts is cut and
   *  continued through `getMessage`. Default 2,000. */
  pagePartRows?: number;
  /** Awaited at every yield point (before each statement and every few rows
   *  decoded or projected). Default: {@link yieldOnBudget}, which yields to
   *  the event loop only once a slice of work has run. */
  yieldBetween?: () => Promise<void>;
  /** What the schema check found ({@link openOpencodeDb}'s `schema`).
   *  Default: probed once per handle. */
  schema?: V2SchemaInfo;
  /** The drift state this source records its reads in. Default: one state
   *  per handle, shared by every source over it. */
  drift?: HistoryDriftState;
};

/** The default {@link V2SourceOptions.pageByteCeiling}. It covers message
 *  bodies and part rows; the lookups that attribute user rows are read
 *  outside it (see `identities` for their bound). */
const DEFAULT_PAGE_BYTE_CEILING = 4 * 1024 * 1024;
const DEFAULT_PAGE_PART_ROWS = 2_000;
/** Children per page when the caller gives no limit. */
const CHILDREN_PAGE = 1_000;
/** Messages per `session_part` statement, which binds one or two
 *  parameters for each. */
const PART_ID_CHUNK = 500;
/** Messages a page holds at most, whatever its limit, so the per-message
 *  parameters of its statements stay far below SQLite's bound-parameter
 *  limit. */
const PAGE_MESSAGES_MAX = 5_000;
/** Part rows decoded between yield points. */
const PARTS_PER_YIELD = 200;
/** The largest envelope metadata (the row's data without its inline content)
 *  a part continuation loads; a larger one is left out and the message takes
 *  the session's agent and model. A continuation can pass the byte ceiling by
 *  at most this much (see `getMessage`). */
export const CONTINUATION_METADATA_MAX = 16 * 1024;
/** Reads of one message tried while its stored row keeps changing under the
 *  part read, before the read settles for leaving its inline content out. */
const ENVELOPE_ATTEMPTS = 3;
/** The lowest part ordinal: a whole message reads from here. */
const FIRST_ORDINAL = Number.MIN_SAFE_INTEGER;
/** Sessions whose immutable fork fields are remembered per source. */
const FORK_MEMO_LIMIT = 512;
/** Rows decoded or projected between yield points. */
const ROWS_PER_YIELD = 25;
/** Switch rows of one type read at once between a page's oldest and newest
 *  user; a longer run falls back to one seek per user. */
const SWITCH_SCAN_LIMIT = 64;

type SwitchType = "agent-switched" | "model-switched";
/** A switch row whose data is a JSON object; anything else (bad JSON, an
 *  array, a scalar) is skipped in SQL, so it cannot hide an older valid
 *  switch. Nested CASE: `json_type` rejects malformed JSON. */
const SWITCH_OBJECT = "CASE WHEN json_valid(data) THEN json_type(data) = 'object' ELSE 0 END";
const NO_CURSOR_SEQ = Number.MAX_SAFE_INTEGER;
/** Page plans retried when a whole planned range turns ineligible between the
 *  size read and the body read. */
const PAGE_ATTEMPTS = 3;
/** Seqs one range read of a seek or a floor covers: seq is unique within a
 *  session, so a range read examines at most this many rows. Creation times
 *  rise with seq only mostly (opencode moves an assistant's `time_created` to
 *  the start of a retried step), so a seek or a floor reads both by creation
 *  time and by seq. */
const SCAN_RANGE = 2_000;
/** Rows one seek or floor read returns from the creation-time index. */
const SCAN_PAGE = 1_000;
/** How much one seek or floor reads before it settles for the best seq found
 *  so far: the rows read by creation time plus the seqs its range reads
 *  covered. Seqs are sparse (a session's top seq can be several times its row
 *  count), so the rows actually examined are usually far fewer. */
const SCAN_ROWS_MAX = 40_000;

/** Which way a page walks a session's rows by `seq`. */
type PageOrder = {
  /** How a row's seq compares with the cursor's to be past it. */
  past: "<" | ">";
  /** The SQL sort that puts a page's first row first. */
  sort: "DESC" | "ASC";
  /** The cursor seq of a walk's first page. */
  start: number;
  encode: (seq: number) => string;
  decode: (cursor: string) => number;
};

const NEWEST_FIRST: PageOrder = {
  past: "<",
  sort: "DESC",
  start: NO_CURSOR_SEQ,
  encode: encodeV2Cursor,
  decode: decodeV2Cursor,
};

const OLDEST_FIRST: PageOrder = {
  past: ">",
  sort: "ASC",
  start: Number.MIN_SAFE_INTEGER,
  encode: encodeV2AscendingCursor,
  decode: decodeV2AscendingCursor,
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const SESSION_COLUMNS = `s.id, s.project_id, s.parent_id, s.fork_session_id, s.slug,
  s.directory, s.title, s.version, s.agent, s.model, s.time_created, s.time_updated,
  s.time_idle, s.time_archived, p.name AS project_name, p.worktree AS project_worktree`;
const SESSION_FROM = "FROM session_v2 s LEFT JOIN project p ON p.id = s.project_id";
/** Normalized recency; `coalesce` because multi-argument `max` is NULL when
 *  any argument is. */
const RECENCY = "max(s.time_updated, coalesce(s.time_idle, 0))";

const CONTENT_TYPE_LIST = CONTENT_TYPES.map((type) => `'${type}'`).join(", ");
/** Content rows only. A compaction counts once completed; its JSON is read
 *  through a lazy CASE so no other row's data is parsed, and a compaction
 *  with unparseable data passes through for the decoder to report. */
const CONTENT_FILTER = `type IN (${CONTENT_TYPE_LIST})
  AND CASE WHEN type <> 'compaction' THEN 1
           WHEN json_valid(data) THEN json_extract(data, '$.status') = 'completed'
           ELSE 1 END`;
/** Forked sessions start with copies of the parent's rows; exclude them with
 *  opencode's own rule (`core/src/session/stats.ts:100`): keep a row unless
 *  the session is a fork and the row predates the fork. Binds (isFork,
 *  sessionCreated). */
const FORK_FILTER = "(? = 0 OR time_created >= ?)";
const MESSAGE_COLUMNS = "id, session_id, type, seq, time_created, time_updated, data";
const MESSAGE_META_COLUMNS = "id, session_id, type, seq, time_created, time_updated";

/**
 * SQL for the encoded size in bytes of `column`. `octet_length` (SQLite
 * 3.43+) reads only the record header; `length(CAST(... AS BLOB))` works
 * everywhere but loads the value inside SQLite. `length(...)` would count
 * characters, which undercounts multibyte text.
 */
function byteLengthSql(db: ReadOnlyDb, column: string): string {
  try {
    db.get("SELECT octet_length('x') AS n");
    return `octet_length(${column})`;
  } catch {
    return `length(CAST(${column} AS BLOB))`;
  }
}

/** The text a placeholder carries in place of a message or part row too
 *  large to load. Worded without domain words (see {@link unavailableText}). */
export function oversizedNote(bytes: number, ceiling: number): string {
  return unavailableText(`${bytes}-byte row over the ${ceiling}-byte cap`);
}

/** The text a placeholder carries in place of a message or part row whose
 *  data cannot be decoded (outside `strict`, which rejects instead): the
 *  decoder's reason without its `message <id>` or `message <id> part <n>`
 *  lead. */
export function malformedNote(reason: string): string {
  return unavailableText(reason.replace(/^message \S+ (?:part -?\d+ )?/, ""));
}

/** The text that ends a message whose parts a read cut short: what was left
 *  out and where the rest starts. Worded without domain words. */
export function cutNote(omittedParts: number, omittedBytes: number, nextOrdinal: number): string {
  const size = omittedBytes > 0 ? ` (${omittedBytes} bytes)` : "";
  return unavailableText(
    `${omittedParts} more items${size} over the read cap, continued from ordinal ${nextOrdinal}`,
  );
}

/** The text that ends a message whose inline content a read left out because
 *  the stored row kept changing while it was read. */
export function changedNote(omittedParts: number, nextOrdinal: number): string {
  return unavailableText(
    `${omittedParts} more items left out while the row changed, continued from ordinal ${nextOrdinal}`,
  );
}

/** `n` comma-separated SQL parameters. */
function bindList(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/**
 * Minimal data for a placeholder row of `type`, shaped so the projector yields
 * one part carrying `note` in the row's own shape, so its role and authorship
 * are what the loaded row's would be: assistant and compaction text, a
 * synthetic (injected) text for `synthetic`, a completed `skill` or `shell`
 * tool part (injected, with an empty input) for those, and plain user text
 * for `user`.
 */
function placeholderData(
  type: string,
  note: string,
): { type: string; data: Record<string, unknown> } {
  switch (type) {
    case "assistant":
      return { type, data: { content: [{ type: "text", text: note }] } };
    case "compaction":
      return { type, data: { status: "completed", summary: note } };
    case "synthetic":
      return { type, data: { text: note } };
    case "skill":
      return { type, data: { skill: "", name: "", text: note } };
    case "shell":
      return { type, data: { status: "exited", exit: 0, output: { output: note } } };
    default:
      return { type: "user", data: { text: note } };
  }
}

/**
 * An assistant row's identity from the one `json_extract` with several paths
 * the next-assistant lookup returns: a JSON array `[agent, model.id,
 * model.providerID, model.variant]`, or NULL for a row over the byte ceiling
 * or with invalid JSON. Only non-empty strings count, for every field.
 */
function identityFromArray(value: SqlValue | undefined): {
  agent?: string;
  model?: Record<string, string>;
} {
  if (typeof value !== "string") return {};
  let fields: unknown;
  try {
    fields = JSON.parse(value);
  } catch {
    return {};
  }
  if (!Array.isArray(fields)) return {};
  const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  const [agent, id, providerID, variant] = fields.map(text);
  const out: { agent?: string; model?: Record<string, string> } = {};
  if (agent) out.agent = agent;
  if (id) {
    const model: Record<string, string> = { id, providerID: providerID ?? "" };
    if (variant) model.variant = variant;
    out.model = model;
  }
  return out;
}

type SessionRecord = { row: V2SessionRow; fork: boolean };

function asString(value: SqlValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: SqlValue | undefined): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

/** The highest or lowest `seq` among `rows`; undefined when there is none. */
function extremeSeq(rows: Row[], pick: (a: number, b: number) => number): number | undefined {
  let out: number | undefined;
  for (const row of rows) {
    const seq = asNumber(row.seq);
    if (seq !== null) out = out === undefined ? seq : pick(out, seq);
  }
  return out;
}

/** The error a seek or a floor answers for a bound that is not a number. */
function timeError(
  what: string,
  value: unknown,
): { ok: false; reason: "error"; error: string } | undefined {
  if (typeof value === "number" && !Number.isNaN(value)) return undefined;
  return {
    ok: false,
    reason: "error",
    error: `${what} time must be a number, got ${String(value)}`,
  };
}

function toSessionRecord(row: Row): SessionRecord {
  return {
    fork: typeof row.fork_session_id === "string" && row.fork_session_id !== "",
    row: {
      id: asString(row.id) ?? "",
      project_id: asString(row.project_id) ?? "",
      parent_id: asString(row.parent_id),
      slug: asString(row.slug) ?? "",
      directory: asString(row.directory) ?? "",
      title: asString(row.title),
      version: asString(row.version) ?? "",
      agent: asString(row.agent),
      model: asString(row.model),
      time_created: asNumber(row.time_created) ?? 0,
      time_updated: asNumber(row.time_updated) ?? 0,
      time_idle: asNumber(row.time_idle),
      time_archived: asNumber(row.time_archived),
      project_name: asString(row.project_name),
      project_worktree: asString(row.project_worktree),
    },
  };
}

function toMessageRow(row: Row): V2MessageRow {
  return {
    id: asString(row.id) ?? "",
    session_id: asString(row.session_id) ?? "",
    type: asString(row.type) ?? "",
    seq: asNumber(row.seq) ?? 0,
    time_created: asNumber(row.time_created) ?? 0,
    time_updated: asNumber(row.time_updated) ?? 0,
    data: asString(row.data) ?? "",
  };
}

function toPartRow(row: Row): V2PartRow {
  return {
    message_id: asString(row.message_id) ?? "",
    session_id: asString(row.session_id) ?? "",
    ordinal: asNumber(row.ordinal) ?? 0,
    type: asString(row.type) ?? "",
    call_id: asString(row.call_id),
    time_created: asNumber(row.time_created) ?? 0,
    time_updated: asNumber(row.time_updated) ?? 0,
    data: asString(row.data) ?? "",
  };
}

/** Part rows of one message as measured by a size read: from the read's
 *  first ordinal on, the row count, their loadable bytes (a row over the
 *  ceiling costs nothing; it becomes a placeholder) and all their bytes; and
 *  the count of rows before that ordinal. */
type PartSize = { rows: number; bytes: number; total: number; skipped: number };

/** Where a part read stopped short: the message (its position on the page)
 *  and the first ordinal it did not load. */
type PartCut = { pos: number; ordinal: number };

/** One assistant message's part rows as read, before the projector merges
 *  them. `inlineCount` is the number of inline content items when the
 *  envelope was read without them (a continuation); otherwise they are in
 *  the decoded envelope. */
type PartLoad = {
  rows: Row[];
  start: number;
  inlineCount?: number;
  /** `changed`: the inline content was left out because the row kept
   *  changing, not for lack of room. */
  cut?: { nextOrdinal: number; omittedRows: number; omittedBytes: number; changed?: boolean };
};

/** A message row's identity for change detection: a row that is rewritten
 *  (opencode moving its inline content into part rows) gets a new
 *  `time_updated` and, with its content gone, a new size. */
type Fingerprint = { timeUpdated: number; bytes: number };

/** A decoded (or placeholder) message row, ready to project. */
type Decoded = Extract<DecodedRow, { ok: true }>;

function fingerprintOf(row: Row): Fingerprint {
  return { timeUpdated: asNumber(row.time_updated) ?? 0, bytes: asNumber(row.bytes) ?? 0 };
}

function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return a.timeUpdated === b.timeUpdated && a.bytes === b.bytes;
}

const utf8 = new TextEncoder();

/** Encoded UTF-8 bytes of a value a statement returned. */
function utf8Length(text: string): number {
  return utf8.encode(text).length;
}

/** Inline content items in a decoded envelope. */
function inlineCountOf(data: Record<string, unknown>): number {
  return Array.isArray(data.content) ? data.content.length : 0;
}

/** Escape LIKE wildcards so a title search matches literally. */
function likeContains(search: string): string {
  return `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function assertListLimit(limit: unknown): asserts limit is number {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw new Error(`session list limit must be a positive integer, got ${String(limit)}`);
  }
}

/** Whether a decoded assistant row says it completed. */
function completedRow(data: Record<string, unknown>): boolean {
  const time = data.time;
  return (
    typeof time === "object" &&
    time !== null &&
    typeof (time as Record<string, unknown>).completed === "number"
  );
}

/** The schema and drift state of each handle, so every facade over one
 *  handle (a runtime's global source and its per-project facades) probes
 *  the schema once and accumulates one drift. */
const sharedByHandle = new WeakMap<
  ReadOnlyDb,
  { schema: V2SchemaInfo; drift: HistoryDriftState }
>();

function sharedState(
  db: ReadOnlyDb,
  opts: V2SourceOptions,
): { schema: V2SchemaInfo; drift: HistoryDriftState } {
  let entry = sharedByHandle.get(db);
  if (!entry) {
    const schema = opts.schema ?? inspectV2Schema(db);
    entry = { schema, drift: createHistoryDriftState(v2DriftBase(schema)) };
    sharedByHandle.set(db, entry);
  }
  return { schema: opts.schema ?? entry.schema, drift: opts.drift ?? entry.drift };
}

export function createV2HistorySource(db: ReadOnlyDb, opts: V2SourceOptions = {}): HistorySource {
  const projectID = opts.projectID;
  const byteCeiling = opts.pageByteCeiling ?? DEFAULT_PAGE_BYTE_CEILING;
  // At least one row: a cap of 0 would cut every read at the same ordinal.
  const partRowCap =
    typeof opts.pagePartRows === "number" && Number.isFinite(opts.pagePartRows)
      ? Math.max(1, Math.floor(opts.pagePartRows))
      : DEFAULT_PAGE_PART_ROWS;
  const pause = opts.yieldBetween ?? yieldOnBudget;
  const { schema, drift } = sharedState(db, opts);
  /** Whether part rows are read at all (`session_part` with every column). */
  const partsOn = schema.parts;
  const BYTES = byteLengthSql(db, "data");
  const PART_BYTES = byteLengthSql(db, "p.data");
  /** A row's inline content as SQLite re-encodes it (only ever evaluated on a
   *  row within the ceiling whose data is valid JSON; NULL when the data has
   *  no `content`). */
  const INLINE_BYTES = byteLengthSql(db, "json_extract(data, '$.content')");
  /** `expr` for a row within the ceiling whose data is valid JSON, else NULL.
   *  Binds the ceiling. Nested CASEs, so no JSON function sees malformed JSON
   *  and nothing parses a row over the ceiling. */
  const ifValid = (expr: string): string =>
    `CASE WHEN ${BYTES} <= ? THEN CASE WHEN json_valid(data) THEN ${expr} END END`;
  /** A row's columns, with `data` NULL when it is larger than the ceiling
   *  now (re-checked here, not trusted from an earlier size read), plus its
   *  size. Binds the ceiling first. The size expression appears twice; with
   *  `octet_length` both reads are header-only, so only the pre-3.43
   *  `length(CAST(...))` fallback pays for it twice (one row, point reads
   *  only; a page measures once in its CTE). */
  const BODY_COLUMNS = `${MESSAGE_META_COLUMNS}, ${BYTES} AS bytes,
    CASE WHEN ${BYTES} <= ? THEN data END AS data`;
  /** The same columns for a page, from a budgeted range (see messagePage):
   *  `m` is the message row, `b` its size and running page total. */
  const PAGE_BODY_COLUMNS = `m.id, m.session_id, m.type, m.seq, m.time_created, m.time_updated,
    b.bytes AS bytes, CASE WHEN b.bytes <= ? THEN m.data END AS data`;

  /** Decode a body row, or build the placeholder for one too large to load. */
  function decodeBody(row: Row): DecodedRow {
    const message = toMessageRow(row);
    const bytes = asNumber(row.bytes) ?? 0;
    if (row.data == null && bytes > byteCeiling) {
      const { type, data } = placeholderData(message.type, oversizedNote(bytes, byteCeiling));
      return { ok: true, row: { ...message, type, data: "" }, data };
    }
    return decodeRow(message);
  }

  /**
   * Part row sizes per message, from ordinal `from` on (rows below it are
   * only counted): one `session_part` statement per {@link PART_ID_CHUNK}
   * messages, each after a yield point. Messages without part rows are
   * absent.
   */
  async function partSizes(
    sessionID: string,
    ids: string[],
    from: number,
  ): Promise<Map<string, PartSize>> {
    const out = new Map<string, PartSize>();
    if (!partsOn) return out;
    for (let i = 0; i < ids.length; i += PART_ID_CHUNK) {
      const chunk = ids.slice(i, i + PART_ID_CHUNK);
      await pause();
      const rows = read("part sizes", () =>
        db.all(
          `SELECT message_id,
             sum(CASE WHEN ordinal >= ? THEN 1 ELSE 0 END) AS n,
             sum(CASE WHEN ordinal >= ? AND bytes <= ? THEN bytes ELSE 0 END) AS bytes,
             sum(CASE WHEN ordinal >= ? THEN bytes ELSE 0 END) AS total,
             sum(CASE WHEN ordinal < ? THEN 1 ELSE 0 END) AS skipped
           FROM (
             SELECT p.message_id AS message_id, p.ordinal AS ordinal, ${PART_BYTES} AS bytes
             FROM session_part p
             WHERE p.session_id = ? AND p.message_id IN (${bindList(chunk.length)})
           )
           GROUP BY message_id LIMIT ?`,
          [from, from, byteCeiling, from, from, sessionID, ...chunk, chunk.length],
        ),
      );
      for (const row of rows) {
        out.set(asString(row.message_id) ?? "", {
          rows: asNumber(row.n) ?? 0,
          bytes: asNumber(row.bytes) ?? 0,
          total: asNumber(row.total) ?? 0,
          skipped: asNumber(row.skipped) ?? 0,
        });
      }
    }
    return out;
  }

  /**
   * The part rows of a page's assistant messages from ordinal `from` on, in
   * page then ordinal order, under `budget` loadable bytes and the part row
   * cap, one `session_part` statement per {@link PART_ID_CHUNK} messages.
   * Each statement re-reads the sizes, returns a row over the byte ceiling
   * without its data (a placeholder) and stops where a running total would
   * pass what is left of the budget or the cap; the first row it leaves out
   * comes back as `cut`. With `force`, the first row of the message at
   * position 0 always comes back with its data when it is within the ceiling
   * on its own, even past `budget`: a continuation uses it so that every
   * read moves past at least one part row.
   */
  async function readParts(
    sessionID: string,
    page: Array<{ id: string; pos: number }>,
    from: number,
    budget: number,
    force: boolean,
  ): Promise<{ loaded: Row[]; cut?: PartCut }> {
    const loaded: Row[] = [];
    let left = Math.max(0, budget);
    let rowsLeft = partRowCap;
    for (let i = 0; i < page.length; i += PART_ID_CHUNK) {
      const chunk = page.slice(i, i + PART_ID_CHUNK);
      const forcedPos = force && i === 0 ? 0 : -1;
      await pause();
      // Both joins are CROSS JOINs so the page's messages stay the outer
      // loop and each lookup goes by message id: with `session_part` outer,
      // the planner could walk the whole session's part rows (or the whole
      // table) to find a few messages' rows.
      const rows = read("part rows", () =>
        db.all(
          `WITH page(message_id, pos) AS (VALUES ${chunk.map(() => "(?, ?)").join(", ")}),
           sized AS (
             SELECT p.message_id AS message_id, p.ordinal AS ordinal, g.pos AS pos,
               ${PART_BYTES} AS bytes
             FROM page g CROSS JOIN session_part p
             WHERE p.session_id = ? AND p.message_id = g.message_id AND p.ordinal >= ?
             ORDER BY g.pos, p.ordinal LIMIT ?
           ), budget AS (
             SELECT message_id, ordinal, pos, bytes,
               sum(CASE WHEN bytes <= ? THEN bytes ELSE 0 END)
                 OVER (ORDER BY pos, ordinal ROWS UNBOUNDED PRECEDING) AS running,
               row_number() OVER (ORDER BY pos, ordinal) AS rn
             FROM sized
           ), marked AS (
             SELECT message_id, ordinal, pos, bytes, running,
               CASE WHEN rn <= ? AND (running <= ? OR (rn = 1 AND pos = ?)) THEN 1 ELSE 0 END AS inc
             FROM budget
           ), edge AS (
             SELECT message_id, ordinal, pos, bytes, running, inc,
               lag(inc, 1, 1) OVER (ORDER BY pos, ordinal) AS prev
             FROM marked
           )
           SELECT p.message_id, p.session_id, p.ordinal, p.type, p.call_id, p.time_created,
             p.time_updated, e.pos AS pos, e.bytes AS bytes, e.inc AS inc,
             CASE WHEN e.inc = 1 AND e.bytes <= ? THEN p.data END AS data
           FROM edge e CROSS JOIN session_part p
           WHERE p.session_id = ? AND p.message_id = e.message_id AND p.ordinal = e.ordinal
             AND (e.inc = 1 OR e.prev = 1)
           ORDER BY e.pos, e.ordinal LIMIT ?`,
          [
            ...chunk.flatMap((m) => [m.id, m.pos]),
            sessionID,
            from,
            rowsLeft + 1,
            byteCeiling,
            rowsLeft,
            left,
            forcedPos,
            byteCeiling,
            sessionID,
            rowsLeft + 1,
          ],
        ),
      );
      // `inc` is a prefix of the rows in read order, so the one row without
      // it is the first one left out.
      for (const row of rows) {
        if (asNumber(row.inc) !== 1) {
          return {
            loaded,
            cut: { pos: asNumber(row.pos) ?? 0, ordinal: asNumber(row.ordinal) ?? 0 },
          };
        }
        loaded.push(row);
      }
      for (const row of rows) if (row.data != null) left -= asNumber(row.bytes) ?? 0;
      left = Math.max(0, left);
      rowsLeft -= rows.length;
    }
    return { loaded };
  }

  /** Bytes of the part rows a read loaded with their data. */
  function loadedBytes(rows: Row[]): number {
    let sum = 0;
    for (const row of rows) if (row.data != null) sum += asNumber(row.bytes) ?? 0;
    return sum;
  }

  /** The cut that leaves a message's inline content out after the part rows
   *  a read loaded (the next ordinal is past the last of them). */
  function inlineCut(rows: Row[], from: number): NonNullable<PartLoad["cut"]> {
    const last = rows.length > 0 ? asNumber(rows[rows.length - 1]!.ordinal) : null;
    return { nextOrdinal: last === null ? from : last + 1, omittedRows: 0, omittedBytes: 0 };
  }

  /** Settle a read whose row kept changing under it: keep the part rows it
   *  loaded and leave the inline content for the continuation, which also
   *  finds any rows moved there meanwhile. */
  function leaveInline(load: PartLoad, from: number, counts: HistoryReadCounts): void {
    load.cut = { ...inlineCut(load.rows, from), changed: true };
    counts.changedMessages++;
  }

  /**
   * The ids, among `rows` (message rows with the `time_updated` and `bytes`
   * they were read with), whose stored row changed since: one
   * `session_message` statement per {@link PART_ID_CHUNK} ids, each after a
   * yield point. A row that is gone counts as changed.
   */
  async function changedRows(
    sessionID: string,
    rows: Array<{ id: string; was: Fingerprint }>,
  ): Promise<Set<string>> {
    const changed = new Set<string>();
    for (let i = 0; i < rows.length; i += PART_ID_CHUNK) {
      const chunk = rows.slice(i, i + PART_ID_CHUNK);
      await pause();
      const now = read("message fingerprints", () =>
        db.all(
          `SELECT id, time_updated, ${BYTES} AS bytes FROM session_message
           WHERE session_id = ? AND id IN (${bindList(chunk.length)}) LIMIT ?`,
          [sessionID, ...chunk.map((r) => r.id), chunk.length],
        ),
      );
      const byId = new Map(now.map((row) => [asString(row.id) ?? "", row]));
      for (const { id, was } of chunk) {
        const row = byId.get(id);
        if (!row || !sameFingerprint(was, fingerprintOf(row))) changed.add(id);
      }
    }
    return changed;
  }

  /**
   * Part rows of one message as content items for the projector, in ordinal
   * order: a row over the byte ceiling (the only kind a read returns without
   * its data) becomes a text placeholder naming its size, and one whose data
   * does not decode a text placeholder naming why (or a
   * {@link MalformedSessionError} under `strict`). Counts what it saw.
   */
  async function partItems(
    rows: Row[],
    strict: boolean,
    counts: HistoryReadCounts,
    unknownTypes: Set<string>,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (i > 0 && i % PARTS_PER_YIELD === 0) await pause();
      const row = rows[i]!;
      const part = toPartRow(row);
      if (!PART_TYPES.includes(part.type)) {
        counts.unknownPartTypes++;
        unknownTypes.add(part.type);
      }
      if (row.data == null) {
        counts.oversizedParts++;
        items.push({ type: "text", text: oversizedNote(asNumber(row.bytes) ?? 0, byteCeiling) });
        continue;
      }
      const decoded = decodePartRow(part);
      if (!decoded.ok) {
        if (strict) throw new MalformedSessionError(decoded.reason);
        counts.malformedParts++;
        items.push({ type: "text", text: malformedNote(decoded.reason) });
        continue;
      }
      items.push(decoded.item);
    }
    return items;
  }

  /** The omitted part rows of a message cut at `nextOrdinal`, as a cut. */
  async function cutAt(
    sessionID: string,
    messageID: string,
    nextOrdinal: number,
  ): Promise<NonNullable<PartLoad["cut"]>> {
    const rest = (await partSizes(sessionID, [messageID], nextOrdinal)).get(messageID);
    return {
      nextOrdinal,
      // The read saw at least the row it left out, whatever the sizes say now.
      omittedRows: Math.max(1, rest?.rows ?? 0),
      omittedBytes: rest?.total ?? 0,
    };
  }

  /** One statement; a driver error rejects with context (a transport-style
   *  failure in the source contract). */
  function read<T>(what: string, fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      throw new Error(`opencode history read failed (${what}): ${messageOf(error)}`, {
        cause: error,
      });
    }
  }

  function sessionById(id: string): SessionRecord | undefined {
    const row = read("session", () =>
      db.get(`SELECT ${SESSION_COLUMNS} ${SESSION_FROM} WHERE s.id = ?`, [id]),
    );
    return row ? toSessionRecord(row) : undefined;
  }

  /** A session's fork filter binds (isFork, created). Both fields are fixed at
   *  creation, so they are remembered per source (FIFO-bounded); an unknown
   *  session is not remembered.
   *
   *  This makes deletion handling depend on call order: a session deleted
   *  before this source first reads it rejects "Session not found", but one
   *  deleted after its first read still has its binds here, finds no rows,
   *  and pages as empty (`nextCursor: null`); only a page that has rows to
   *  project re-reads the session and rejects. Both end the walk. */
  const forkMemo = new Map<string, SqlValue[]>();
  function forkBinds(id: string): SqlValue[] | undefined {
    const known = forkMemo.get(id);
    if (known) return known;
    const row = read("session fork", () =>
      db.get("SELECT fork_session_id, time_created FROM session_v2 WHERE id = ?", [id]),
    );
    if (!row) return undefined;
    const fork = typeof row.fork_session_id === "string" && row.fork_session_id !== "";
    const binds = [fork ? 1 : 0, asNumber(row.time_created) ?? 0];
    if (forkMemo.size >= FORK_MEMO_LIMIT) {
      const oldest = forkMemo.keys().next().value;
      if (oldest !== undefined) forkMemo.delete(oldest);
    }
    forkMemo.set(id, binds);
    return binds;
  }

  /** The session fields projection reads. Directory, agent and model can
   *  change, so they are read per call (one primary-key statement, only when
   *  there are rows to project). */
  function contextOf(id: string): SessionContext | undefined {
    const row = read("session context", () =>
      db.get("SELECT directory, agent, model FROM session_v2 WHERE id = ?", [id]),
    );
    if (!row) return undefined;
    return {
      id,
      directory: asString(row.directory) ?? "",
      agent: asString(row.agent) || null,
      model: parseModelRef(asString(row.model)) ?? null,
    };
  }

  /**
   * One listing statement. `"recent"` orders by normalized recency; `"id"` by
   * the immutable session id, after `after` when given. One row past `limit`
   * decides `truncated`, and a truncated id listing resumes from its last id.
   */
  function listing(
    where: string[],
    binds: SqlValue[],
    o: { limit: number; order: ListingOrder; after?: string },
  ): Listing<HistorySession> {
    const clauses = [...where];
    const params = [...binds];
    if (o.after !== undefined) {
      clauses.push("s.id > ?");
      params.push(o.after);
    }
    const clause = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const order = o.order === "id" ? "s.id ASC" : `${RECENCY} DESC, s.id DESC`;
    const rows = read("session list", () =>
      db.all(`SELECT ${SESSION_COLUMNS} ${SESSION_FROM} ${clause} ORDER BY ${order} LIMIT ?`, [
        ...params,
        o.limit + 1,
      ]),
    );
    const truncated = rows.length > o.limit;
    const items = rows.slice(0, o.limit).map((row) => projectSession(toSessionRecord(row).row));
    const last = items[items.length - 1];
    if (truncated && o.order === "id" && last) {
      return { ok: true, items, truncated, nextCursor: last.id };
    }
    return { ok: true, items, truncated };
  }

  /** Why a listing's paging options are rejected, or undefined. */
  function pagingError(o: { order?: ListingOrder; after?: unknown }): string | undefined {
    if (o.after === undefined) return undefined;
    if (typeof o.after !== "string") return "a listing cursor must be a string";
    if (o.order !== "id") return 'a listing cursor needs order "id"';
    return undefined;
  }

  /** The latest parseable `type` switch row before `seq`, as a partial
   *  identity: one index seek on (session_id, type, seq). */
  async function switchBefore(
    type: SwitchType,
    sessionID: string,
    seq: number,
    yieldFirst = true,
  ): Promise<Partial<UserIdentity> | undefined> {
    if (yieldFirst) await pause();
    const row = read("switch", () =>
      db.get(
        `SELECT ${MESSAGE_COLUMNS} FROM session_message
         WHERE session_id = ? AND type = ? AND seq < ? AND ${SWITCH_OBJECT}
         ORDER BY seq DESC LIMIT ?`,
        [sessionID, type, seq, 1],
      ),
    );
    if (!row) return undefined;
    const decoded = decodeRow(toMessageRow(row));
    return decoded.ok ? identityOf(decoded) : undefined;
  }

  /**
   * For each user seq (ascending), the latest `type` switch before it,
   * independent of which page the user row sits on. One seek resolves the
   * oldest user; one bounded range read covers the switches between the
   * oldest and newest user. If that range holds more than
   * {@link SWITCH_SCAN_LIMIT} switches, each remaining user gets its own seek
   * instead, so a burst of switches can never push a user's predecessor out
   * of view.
   */
  async function latestSwitches(
    type: SwitchType,
    sessionID: string,
    userSeqs: number[],
  ): Promise<Map<number, Partial<UserIdentity> | undefined>> {
    const out = new Map<number, Partial<UserIdentity> | undefined>();
    const oldest = userSeqs[0]!;
    const newest = userSeqs[userSeqs.length - 1]!;
    out.set(oldest, await switchBefore(type, sessionID, oldest));
    if (newest === oldest) return out;

    await pause();
    const range = read("switch range", () =>
      db.all(
        `SELECT ${MESSAGE_COLUMNS} FROM session_message
         WHERE session_id = ? AND type = ? AND seq > ? AND seq < ? AND ${SWITCH_OBJECT}
         ORDER BY seq DESC LIMIT ?`,
        [sessionID, type, oldest, newest, SWITCH_SCAN_LIMIT + 1],
      ),
    );
    const truncated = range.length > SWITCH_SCAN_LIMIT;
    const switches = range.map((row) => decodeRow(toMessageRow(row)));
    let seeks = 0;
    for (const seq of userSeqs) {
      if (seq === oldest) continue;
      if (truncated) {
        // Single-row index seeks: yield before the first and then every
        // ROWS_PER_YIELD, not before each one.
        const yieldFirst = seeks++ % ROWS_PER_YIELD === 0;
        out.set(seq, await switchBefore(type, sessionID, seq, yieldFirst));
        continue;
      }
      // Newest first, so the first one below `seq` is its latest predecessor.
      const hit = switches.find((d) => d.row.seq < seq);
      out.set(seq, hit ? (hit.ok ? identityOf(hit) : undefined) : out.get(oldest));
    }
    return out;
  }

  /**
   * Attribute user-role rows: each field from the latest
   * preceding agent/model switch, else the next assistant, else the session.
   * The switch lookups are per user and independent of page size, so a page
   * and `getMessage` attribute the same row the same way. Every statement is
   * LIMIT-bound; none runs unless the rows include a user.
   *
   * These reads come after a page's body and part reads and are not charged
   * to its byte ceiling, because which rows they need depends on which rows
   * those reads kept. Their bound, per switch type: one switch row for the
   * oldest user row, at most {@link SWITCH_SCAN_LIMIT} + 1 from the range
   * read and, when the range holds more, one per remaining user row; plus
   * the agent and model fields of one assistant row. opencode writes a
   * switch row as the agent or model chosen, the previous one, event
   * metadata and a timestamp, so each is small, but nothing here caps its
   * size.
   */
  async function identities(
    decoded: Array<Extract<DecodedRow, { ok: true }>>,
    sessionID: string,
    session: SessionContext,
  ): Promise<Map<string, UserIdentity>> {
    const out = new Map<string, UserIdentity>();
    const users = decoded.filter((d) => isUserRoleType(d.row.type));
    if (users.length === 0) return out;
    const userSeqs = [...new Set(users.map((d) => d.row.seq))].sort((a, b) => a - b);
    const newestUser = userSeqs[userSeqs.length - 1]!;
    const newestRow = Math.max(...decoded.map((d) => d.row.seq));

    const agents = await latestSwitches("agent-switched", sessionID, userSeqs);
    const models = await latestSwitches("model-switched", sessionID, userSeqs);

    const assistants = decoded
      .filter((d) => d.row.type === "assistant")
      .sort((a, b) => a.row.seq - b.row.seq);
    let after: Partial<UserIdentity> | undefined;
    if (!assistants.some((a) => a.row.seq > newestUser)) {
      await pause();
      // The identity of a row over the byte ceiling is NULL, exactly as an
      // on-page oversized assistant's placeholder carries none, so a page and
      // getMessage both fall back to the session for it. One json_extract with
      // several paths keeps it to one parse of the row.
      const row = read("next assistant", () =>
        db.get(
          `SELECT seq,
             CASE WHEN ${BYTES} <= ? THEN
               CASE WHEN json_valid(data) THEN
                 json_extract(data, '$.agent', '$.model.id', '$.model.providerID', '$.model.variant')
               END
             END AS identity
           FROM session_message
           WHERE session_id = ? AND type = 'assistant' AND seq > ?
           ORDER BY seq ASC LIMIT ?`,
          [byteCeiling, sessionID, newestRow, 1],
        ),
      );
      if (row) {
        after = identityOf({
          row: { ...toMessageRow(row), type: "assistant" },
          data: identityFromArray(row.identity),
        });
      }
    }

    for (const user of users) {
      const seq = user.row.seq;
      const next = assistants.find((a) => a.row.seq > seq);
      out.set(
        user.row.id,
        resolveIdentity(
          [agents.get(seq), models.get(seq), next ? identityOf(next) : after],
          session,
        ),
      );
    }
    return out;
  }

  /**
   * Decode body rows (newest first). An undecodable row rejects under
   * `strict` (the distiller's quarantine); otherwise it becomes a placeholder,
   * so a page with rows is never empty and a walk never stops early on bad
   * data. Yields every {@link ROWS_PER_YIELD} rows.
   */
  async function decodeRows(rows: Row[], strict: boolean): Promise<Decoded[]> {
    const decoded: Decoded[] = [];
    for (let i = 0; i < rows.length; i++) {
      if (i > 0 && i % ROWS_PER_YIELD === 0) await pause();
      // An oversized row's placeholder carries no agent or model: reading them
      // would make SQLite parse the whole row, the stall the ceiling exists to
      // prevent. It takes the session's, in pages and point reads alike.
      const d = decodeBody(rows[i]!);
      if (d.ok) {
        decoded.push(d);
        continue;
      }
      if (strict) throw new MalformedSessionError(d.reason);
      decoded.push(malformedPlaceholder(d.row, d.reason));
    }
    return decoded;
  }

  /** The placeholder for a row whose data does not decode. */
  function malformedPlaceholder(row: V2MessageRow, reason: string): Decoded {
    const { type, data } = placeholderData(row.type, malformedNote(reason));
    return { ok: true, row: { ...row, type, data: "" }, data };
  }

  /**
   * Project decoded rows (newest first), each assistant row with its part rows
   * from `parts` (keyed by message id). A part row that does not decode
   * rejects under `strict` and becomes a placeholder otherwise. Yields every
   * {@link ROWS_PER_YIELD} rows. Adds what it could not project faithfully to
   * `counts`, a `partial` message among them unless `countPartial` is false
   * (for a read the caller capped below the ceiling, whose cut it asked for).
   */
  async function project(
    decoded: Decoded[],
    session: SessionContext,
    strict: boolean,
    parts: Map<string, PartLoad>,
    counts: HistoryReadCounts,
    unknownTypes: Set<string>,
    countPartial = true,
  ): Promise<HistoryMessage[]> {
    const who = await identities(decoded, session.id, session);
    const fallback = resolveIdentity([], session);
    const items: HistoryMessage[] = [];
    for (let i = 0; i < decoded.length; i++) {
      if (i > 0 && i % ROWS_PER_YIELD === 0) await pause();
      const d = decoded[i]!;
      const load = d.row.type === "assistant" ? parts.get(d.row.id) : undefined;
      let messageParts: MessageParts | undefined;
      if (load) {
        const partList = await partItems(load.rows, strict, counts, unknownTypes);
        messageParts = { items: partList, start: load.start };
        if (load.cut) {
          const inline = load.inlineCount ?? inlineCountOf(d.data);
          const omittedParts = load.cut.omittedRows + inline;
          messageParts.cut = {
            nextOrdinal: load.cut.nextOrdinal,
            omittedParts,
            omittedBytes: load.cut.omittedBytes,
            note: load.cut.changed
              ? changedNote(omittedParts, load.cut.nextOrdinal)
              : cutNote(omittedParts, load.cut.omittedBytes, load.cut.nextOrdinal),
          };
        }
      }
      const message = projectMessage(d, session, who.get(d.row.id) ?? fallback, messageParts);
      if (!message) continue;
      if (message.partial && countPartial) counts.partialMessages++;
      if (load && load.rows.length > 0 && message.parts.length === 0 && completedRow(d.data)) {
        counts.emptyWithParts++;
      }
      items.push(message);
    }
    return items;
  }

  /** Record one read's counts in the shared drift state; the counts to put on
   *  a page, when any is non-zero. */
  function recordRead(
    counts: HistoryReadCounts,
    unknownTypes: Set<string>,
  ): HistoryReadCounts | undefined {
    drift.record(counts, unknownTypes);
    return hasReadCounts(counts) ? counts : undefined;
  }

  /** Project one point read and record it; the result carries the read's
   *  counts when any is non-zero, and the ordinals of the part rows it
   *  loaded. `countPartial` as in {@link project}. */
  async function finishPoint(
    decoded: Decoded,
    session: SessionContext,
    load: PartLoad | undefined,
    counts: HistoryReadCounts,
    unknownTypes: Set<string>,
    strict: boolean,
    countPartial = true,
  ): Promise<Lookup<HistoryMessage>> {
    const id = decoded.row.id;
    const loads = new Map<string, PartLoad>(load ? [[id, load]] : []);
    const [message] = await project(
      [decoded],
      session,
      strict,
      loads,
      counts,
      unknownTypes,
      countPartial,
    );
    const readCounts = recordRead(counts, unknownTypes);
    if (!message) return { ok: false, reason: "not-found", error: `Message not found: ${id}` };
    const ordinals = load ? loadedOrdinals(id, load) : undefined;
    return {
      ok: true,
      value: message,
      ...(readCounts && { counts: readCounts }),
      ...(ordinals && { partOrdinals: ordinals }),
    };
  }

  /** The part ids a load's part rows project to (their merged positions from
   *  `load.start`, placeholders included), each with its row's ordinal;
   *  undefined when the load holds no part row. */
  function loadedOrdinals(messageID: string, load: PartLoad): Map<string, number> | undefined {
    if (load.rows.length === 0) return undefined;
    const ordinals = new Map<string, number>();
    load.rows.forEach((row, i) => {
      const ordinal = asNumber(row.ordinal);
      if (ordinal !== null) ordinals.set(partId(messageID, load.start + i), ordinal);
    });
    return ordinals;
  }

  /**
   * Of the first `keep` rows, the assistant rows (id to position) whose
   * stored row changed while their part rows were read, among those such a
   * change could make hold content twice: the envelope held inline content,
   * part rows were loaded for it and the read was not cut (a cut leaves the
   * inline content out). opencode moves inline content into part rows after
   * the existing ordinals and empties the envelope, so a read that took the
   * envelope before the move and the part rows after it would hold that
   * content twice, under different ids.
   */
  async function movedDuringRead(
    sessionID: string,
    rows: Row[],
    decoded: Decoded[],
    loads: Map<string, PartLoad>,
    keep: number,
  ): Promise<Map<string, number>> {
    const candidates: Array<{ id: string; pos: number; was: Fingerprint }> = [];
    for (let pos = 0; pos < keep; pos++) {
      const d = decoded[pos]!;
      const load = loads.get(d.row.id);
      if (!load || load.cut || load.rows.length === 0 || inlineCountOf(d.data) === 0) continue;
      candidates.push({ id: d.row.id, pos, was: fingerprintOf(rows[pos]!) });
    }
    if (candidates.length === 0) return new Map();
    const changed = await changedRows(sessionID, candidates);
    return new Map(candidates.filter((c) => changed.has(c.id)).map((c) => [c.id, c.pos]));
  }

  /**
   * Continue an assistant message from part ordinal `from` (see
   * `HistorySource.getMessage`). The envelope is read without its inline
   * content: its metadata (the data minus `content`, left out when over
   * {@link CONTINUATION_METADATA_MAX}), the count of its inline items and
   * its fingerprint. The part rows from `from` on are read under what the
   * metadata and the inline content leave of the ceiling, the first one
   * forced in; then, when every part row fit, the inline content is read if
   * it still fits, in a statement that also re-reads the fingerprint.
   *
   * The bound: a continuation loads at most the ceiling, except that its
   * forced first part row, which is within the ceiling on its own, loads
   * even when the metadata leaves it too little room. That read loads the
   * metadata and part rows only, never the inline content, so it stays under
   * `byteCeiling + CONTINUATION_METADATA_MAX`. A retry, after a read the row
   * changed under, gets only what is left of the ceiling and forces nothing,
   * so the whole call stays under the same bound. Each call moves past at
   * least one part row, so every part row within the ceiling is returned
   * with its data by some continuation.
   *
   * `cap` (at most the ceiling) narrows what the call reads ahead: the part
   * rows and the inline content fit under it beside the metadata, the forced
   * first part row aside, and inline content that does not fit beside them
   * is left for the next call, which reads it alone. A cut below the ceiling
   * is one the caller asked for, so it is not counted as drift. Retries are
   * still decided against the ceiling.
   */
  async function continueMessage(
    sessionID: string,
    messageID: string,
    from: number,
    fork: SqlValue[],
    strict: boolean,
    cap: number,
  ): Promise<Lookup<HistoryMessage>> {
    const capped = cap < byteCeiling;
    // Body bytes this call has loaded, discarded attempts included, and the
    // read to fall back on when a discarded attempt is not read again.
    let spent = 0;
    let settle: (() => Promise<Lookup<HistoryMessage>>) | undefined;
    for (let attempt = 0; ; attempt++) {
      // One primary-key read: no yield before the first.
      if (attempt > 0) await pause();
      const retry = settle !== undefined;
      const budget = byteCeiling - spent;
      // What this attempt reads ahead at most.
      const window = Math.min(budget, cap);
      const metaCap = retry
        ? Math.max(0, Math.min(CONTINUATION_METADATA_MAX, budget))
        : CONTINUATION_METADATA_MAX;
      // A retry also measures the metadata, to tell a block left out for
      // being over CONTINUATION_METADATA_MAX (which a first read leaves out
      // too) from one that no longer fits what is left of the ceiling. A
      // first read does not need it: its only cap is the maximum.
      const metaSize = retry
        ? `, ${ifValid(`${BYTES} - coalesce(${INLINE_BYTES}, 0)`)} AS meta_bytes`
        : "";
      // The metadata is measured as the row less its inline content, a few
      // bytes over what `json_remove` returns, so the row is split once.
      const head = read("message head", () =>
        db.get(
          `SELECT ${MESSAGE_META_COLUMNS}, ${BYTES} AS bytes,
             CASE WHEN ${BYTES} > ? THEN 'oversized'
                  WHEN NOT json_valid(data) THEN 'invalid'
                  WHEN json_type(data) <> 'object' THEN 'other'
                  ELSE 'object' END AS shape,
             ${ifValid("json_array_length(data, '$.content')")} AS inline_count,
             ${ifValid(
               `CASE WHEN ${BYTES} - coalesce(${INLINE_BYTES}, 0) <= ?
                  THEN json_remove(data, '$.content') END`,
             )} AS meta${metaSize}
           FROM session_message
           WHERE id = ? AND session_id = ? AND ${CONTENT_FILTER} AND ${FORK_FILTER} LIMIT ?`,
          [
            byteCeiling,
            byteCeiling,
            byteCeiling,
            metaCap,
            ...(retry ? [byteCeiling] : []),
            messageID,
            sessionID,
            ...fork,
            1,
          ],
        ),
      );
      if (!head)
        return { ok: false, reason: "not-found", error: `Message not found: ${messageID}` };
      if (head.type !== "assistant") {
        return {
          ok: false,
          reason: "unsupported",
          error: `message ${messageID} is not an assistant message, so it has no part rows to continue`,
        };
      }
      const session = contextOf(sessionID);
      if (!session) return sessionNotFound(sessionID);

      // A placeholder envelope carries its note as its inline content. A
      // real one carries its metadata only, its inline content read last.
      const message = toMessageRow(head);
      const bytes = asNumber(head.bytes) ?? 0;
      const shape = asString(head.shape);
      let decoded: Decoded;
      let charge = 0;
      let inlineCount = 0;
      let inlineBytes = 0;
      if (shape === "oversized") {
        const placeholder = decodeBody(head);
        decoded = placeholder.ok
          ? placeholder
          : malformedPlaceholder(placeholder.row, placeholder.reason);
      } else if (shape === "invalid" || shape === "other") {
        const what = shape === "invalid" ? "is not valid JSON" : "is not an object";
        const reason = `message ${messageID} data ${what}`;
        if (strict) throw new MalformedSessionError(reason);
        decoded = malformedPlaceholder(message, reason);
      } else {
        inlineCount = asNumber(head.inline_count) ?? 0;
        let data: Record<string, unknown> = {};
        const meta = asString(head.meta);
        if (retry && meta === null) {
          // Metadata over the maximum is left out, as a first read leaves it
          // out, and the retry goes on. A retry whose metadata no longer
          // fits what is left of the ceiling keeps the earlier read.
          const metaBytes = asNumber(head.meta_bytes);
          if (metaBytes === null || metaBytes <= CONTINUATION_METADATA_MAX) return settle!();
        }
        if (meta !== null) {
          charge = utf8Length(meta);
          const parsed = decodeRow({ ...message, data: meta });
          if (parsed.ok) data = parsed.data;
        }
        // The inline content is at most the row less the metadata (all of
        // the row when the metadata was left out); its own read re-checks it.
        if (inlineCount > 0) inlineBytes = Math.max(0, bytes - charge);
        decoded = { ok: true, row: { ...message, data: "" }, data: { ...data, content: [] } };
      }
      spent += charge;
      const inlinePending = inlineCount > 0;

      const start = (await partSizes(sessionID, [messageID], from)).get(messageID)?.skipped ?? 0;
      // Room is kept for the inline content beside the part rows, except
      // under a cap it does not fit beside the metadata: then the part rows
      // take the window and the inline content waits for the next call.
      const inlineRoom = capped && inlineBytes > window - charge ? 0 : inlineBytes;
      // A first read forces its first part row in; a retry only takes what
      // is left of the ceiling.
      const got = await readParts(
        sessionID,
        [{ id: messageID, pos: 0 }],
        from,
        window - charge - inlineRoom,
        !retry,
      );
      const partBytes = loadedBytes(got.loaded);
      spent += partBytes;
      const counts = emptyReadCounts();
      const unknownTypes = new Set<string>();
      const load: PartLoad = { rows: got.loaded, start };
      if (inlinePending) load.inlineCount = inlineCount;
      const finish = () =>
        finishPoint(decoded, session, load, counts, unknownTypes, strict, !capped);
      if (got.cut) {
        load.cut = await cutAt(sessionID, messageID, got.cut.ordinal);
        if (retry && got.loaded.length === 0) return settle!();
      } else if (inlinePending) {
        // With no part row loaded on a first read, the metadata and the
        // inline content are the envelope's own size, within the ceiling.
        const room = got.loaded.length > 0 || retry ? window - charge - partBytes : byteCeiling;
        await pause();
        const tail = read("message inline content", () =>
          db.get(
            `SELECT time_updated, ${BYTES} AS bytes,
               ${ifValid(`CASE WHEN ${INLINE_BYTES} <= ? THEN json_extract(data, '$.content') END`)} AS content
             FROM session_message WHERE id = ? AND session_id = ? LIMIT ?`,
            [byteCeiling, Math.max(0, room), messageID, sessionID, 1],
          ),
        );
        const content = tail ? asString(tail.content) : null;
        if (content !== null) spent += utf8Length(content);
        if (!tail || !sameFingerprint(fingerprintOf(head), fingerprintOf(tail))) {
          // The row changed under the part read. Read it again while what is
          // left of the ceiling holds another read of the same size; then
          // settle for the part rows read, with the inline content left for
          // the continuation (which reads part rows moved there too).
          const settled = (): Promise<Lookup<HistoryMessage>> => {
            leaveInline(load, from, counts);
            return finish();
          };
          if (
            attempt < ENVELOPE_ATTEMPTS - 1 &&
            byteCeiling - spent >= charge + partBytes + inlineBytes
          ) {
            settle = settled;
            continue;
          }
          return settled();
        }
        const items = parseInline(content);
        if (items === undefined) {
          if (retry) return settle!();
          load.cut = inlineCut(got.loaded, from);
        } else {
          decoded.data.content = items;
        }
      }
      return finish();
    }
  }

  /**
   * One bounded page of a session's messages in `order`, from past `cursor`
   * (a cursor of the same order; the session's first page without one). See
   * `HistorySource.messagePage` and `messagePageAscending`.
   */
  async function readPage(
    o: { sessionID: string; limit: number; strict?: boolean },
    cursor: string | undefined,
    order: PageOrder,
  ): Promise<MessagePage> {
    assertBoundedLimit(o.limit);
    let bound = cursor === undefined ? order.start : order.decode(cursor);
    const fork = forkBinds(o.sessionID);
    if (!fork) throw new Error(`Session not found: ${o.sessionID}`);
    const notFound = new Error(`Session not found: ${o.sessionID}`);

    const strict = o.strict === true;
    const limit = Math.min(o.limit, PAGE_MESSAGES_MAX);

    // Body bytes this call has loaded, discarded attempts included, and the
    // page to fall back on when a discarded attempt is not read again.
    let spent = 0;
    let settle: (() => Promise<MessagePage>) | undefined;

    // Each attempt plans a page from sizes, then reads its bodies. Rows can
    // change eligibility between the two statements (a compaction completing,
    // a row growing), so the cursor comes from the rows actually returned.
    // A planned range that emptied entirely retries, bounded, as does a page
    // whose message was rewritten under its part read (see
    // `movedDuringRead`). A retry after bodies were loaded gets only what
    // is left of the ceiling and keeps its first message only when that
    // fits, so one call never loads more than the ceiling.
    for (let attempt = 0; attempt < PAGE_ATTEMPTS; attempt++) {
      const retry = settle !== undefined;
      const budget = byteCeiling - spent;
      // Sizes first: pick the page without loading a row body.
      await pause();
      const sizes = read("page sizes", () =>
        db.all(
          `SELECT id, type, seq, ${BYTES} AS bytes FROM session_message
           WHERE session_id = ? AND seq ${order.past} ? AND ${CONTENT_FILTER} AND ${FORK_FILTER}
           ORDER BY seq ${order.sort} LIMIT ?`,
          [o.sessionID, bound, ...fork, limit + 1],
        ),
      );
      if (sizes.length === 0) return settle ? settle() : { items: [], nextCursor: null };
      const planned = await partSizes(
        o.sessionID,
        sizes.map((size) => asString(size.id) ?? ""),
        FIRST_ORDINAL,
      );
      // Each message costs its envelope plus, for an assistant, its part
      // rows' bytes and count. The first message is always taken (on a
      // retry, when its envelope fits); its parts are cut to fit if they do
      // not.
      let take = 0;
      let bytes = 0;
      let partRows = 0;
      const extra: SqlValue[] = [];
      for (const size of sizes) {
        if (take >= limit) break;
        const rowBytes = asNumber(size.bytes) ?? 0;
        // An oversized row is never loaded, so it costs the page nothing.
        const envelope = rowBytes > byteCeiling ? 0 : rowBytes;
        const id = asString(size.id) ?? "";
        const own = size.type === "assistant" ? planned.get(id) : undefined;
        const cost = envelope + (own?.bytes ?? 0);
        const rowsCost = own?.rows ?? 0;
        if (take === 0 && retry && envelope > budget) break;
        if (take > 0 && (bytes + cost > budget || partRows + rowsCost > partRowCap)) break;
        bytes += cost;
        partRows += rowsCost;
        take++;
        if (own && own.bytes > 0) extra.push(id, own.bytes);
      }
      if (take === 0) return settle!();
      // The planned range, from the page's first row to its last in `order`.
      const first = asNumber(sizes[0]!.seq) ?? 0;
      const last = asNumber(sizes[take - 1]!.seq) ?? 0;
      const plannedMore = sizes.length > take;

      // Bodies, under the cumulative budget: envelope sizes are re-read in
      // the same statement (rows may have grown since the size read), each
      // row's planned part bytes are added to it, a running total in `order`
      // cuts the page where it would pass the ceiling, and only rows inside
      // the cut load `data`. The first row is always kept (on a retry, when
      // its envelope fits); its parts are cut by the part read when they no
      // longer fit. The CTEs hold only ids, seqs and sizes; bodies are read
      // by the final join, which looks each budget row's message up by seq.
      // CROSS JOIN keeps the budget rows the outer loop: left to itself the
      // planner may walk every row of the session through its session_id
      // index and match each against the budget rows, a cost that grows
      // with the session rather than the page. The range bounds the lookup
      // as well.
      const firstCap = retry ? budget : byteCeiling;
      const high = Math.max(first, last);
      const low = Math.min(first, last);
      await pause();
      const rows = read("page rows", () =>
        db.all(
          `WITH sized AS (
             SELECT id, seq, ${BYTES} AS bytes FROM session_message
             WHERE session_id = ? AND seq <= ? AND seq >= ? AND ${CONTENT_FILTER} AND ${FORK_FILTER}
             ORDER BY seq ${order.sort} LIMIT ?
           ), extra(id, bytes) AS (
             VALUES (NULL, 0)${", (?, ?)".repeat(extra.length / 2)}
           ), budget AS (
             SELECT s.seq AS seq, s.bytes AS bytes,
               sum(CASE WHEN s.bytes <= ? THEN s.bytes ELSE 0 END + coalesce(e.bytes, 0))
                 OVER (ORDER BY s.seq ${order.sort} ROWS UNBOUNDED PRECEDING) AS running,
               row_number() OVER (ORDER BY s.seq ${order.sort}) AS rn
             FROM sized s LEFT JOIN extra e ON e.id = s.id
           )
           SELECT ${PAGE_BODY_COLUMNS}
           FROM budget b CROSS JOIN session_message m
           WHERE m.session_id = ? AND m.seq = b.seq AND m.seq <= ? AND m.seq >= ?
             AND (b.running <= ?
               OR (b.rn = 1 AND CASE WHEN b.bytes <= ? THEN b.bytes ELSE 0 END <= ?))
           ORDER BY m.seq ${order.sort} LIMIT ?`,
          [
            o.sessionID,
            high,
            low,
            ...fork,
            take,
            ...extra,
            byteCeiling,
            byteCeiling,
            o.sessionID,
            high,
            low,
            budget,
            byteCeiling,
            firstCap,
            take,
          ],
        ),
      );
      if (rows.length === 0) {
        if (settle) return settle();
        // The whole planned range became ineligible: continue past it.
        if (!plannedMore) return { items: [], nextCursor: null };
        bound = last;
        continue;
      }
      let envelopes = 0;
      for (const row of rows) if (row.data != null) envelopes += asNumber(row.bytes) ?? 0;
      spent += envelopes;

      const decoded = await decodeRows(rows, strict);

      // Parts of the page's assistant rows, under what the envelopes left
      // of the ceiling. A cut in the first message makes it partial and
      // ends the page with it (holding no part row at all when its first
      // one does not fit beside the envelope; a continuation reads it); a
      // cut in a later message ends the page before that message, which
      // leads the next page instead.
      const counts = emptyReadCounts();
      const unknownTypes = new Set<string>();
      const loads = new Map<string, PartLoad>();
      let keep = rows.length;
      const assistants = rows.flatMap((row, pos) =>
        row.type === "assistant" ? [{ id: asString(row.id) ?? "", pos }] : [],
      );
      const finish = async (): Promise<MessagePage> => {
        const kept = rows.slice(0, keep);
        for (const row of kept) {
          if (row.type === "assistant") continue;
          const stray = planned.get(asString(row.id) ?? "");
          if (stray) counts.strayParts += stray.rows + stray.skipped;
        }
        // If a row became eligible mid-range, LIMIT cut the page before the
        // planned last row; resuming from the last returned row keeps every
        // row past it for the next page.
        const returnedLast = asNumber(kept[kept.length - 1]!.seq) ?? last;
        const more = plannedMore || returnedLast !== last || keep < rows.length;
        const session = contextOf(o.sessionID);
        if (!session) throw notFound;
        const items = await project(
          decoded.slice(0, keep),
          session,
          strict,
          loads,
          counts,
          unknownTypes,
        );
        const pageCounts = recordRead(counts, unknownTypes);
        return {
          items,
          nextCursor: more ? order.encode(returnedLast) : null,
          ...(pageCounts && { counts: pageCounts }),
        };
      };
      if (partsOn && assistants.length > 0) {
        const got = await readParts(
          o.sessionID,
          assistants,
          FIRST_ORDINAL,
          budget - envelopes,
          false,
        );
        const partBytes = loadedBytes(got.loaded);
        spent += partBytes;
        if (got.cut) keep = Math.max(1, got.cut.pos);
        for (const { id, pos } of assistants) {
          if (pos >= keep) break;
          loads.set(id, {
            rows: got.loaded.filter((part) => asNumber(part.pos) === pos),
            start: 0,
          });
        }
        if (got.cut?.pos === 0) {
          // Only an assistant row has part rows, so position 0 is one.
          const firstID = asString(rows[0]!.id) ?? "";
          const load = loads.get(firstID);
          if (load) load.cut = await cutAt(o.sessionID, firstID, got.cut.ordinal);
        }
        const moved = await movedDuringRead(o.sessionID, rows, decoded, loads, keep);
        if (moved.size > 0) {
          // This page, settled: the first message leaves its inline
          // content for the continuation and a later one leads the next
          // page.
          const settled = (): Promise<MessagePage> => {
            for (const [id, pos] of moved) {
              if (pos > 0) {
                keep = Math.min(keep, pos);
                continue;
              }
              leaveInline(loads.get(id)!, FIRST_ORDINAL, counts);
              keep = 1;
            }
            return finish();
          };
          // Read the page again only while what is left of the ceiling
          // holds another read of the same size.
          if (attempt < PAGE_ATTEMPTS - 1 && byteCeiling - spent >= envelopes + partBytes) {
            settle = settled;
            continue;
          }
          return settled();
        }
      }
      return finish();
    }
    if (settle) return settle();
    // Every attempt's planned range emptied between the size read and the
    // body read. This empty page with a cursor is the one case that can end
    // a drill early (a reader may stop on an empty page); it takes
    // PAGE_ATTEMPTS consecutive whole-range invalidations, which only a
    // concurrent writer rewriting the tail on every read could cause. Each
    // of them moved `bound` to a row's seq, so it encodes.
    return { items: [], nextCursor: order.encode(bound) };
  }

  return {
    kind: "v2-sqlite",
    // One database answers every scope, so project and global lookups agree.
    scopedLookup: false,

    history: () => drift.snapshot(),

    async listSessions(o): Promise<Listing<HistorySession>> {
      assertListLimit(o.limit);
      const order = o.order ?? "recent";
      const invalid = pagingError({ order, after: o.after });
      if (invalid) return { ok: false, error: invalid };
      const where: string[] = [];
      const params: SqlValue[] = [];
      if (o.scope === "project") {
        if (projectID === undefined) {
          throw new Error(
            'this opencode history source has no project id, so scope "project" is unavailable; use scope "global"',
          );
        }
        where.push("s.project_id = ?");
        params.push(projectID);
      }
      // The default mirrors the v1 server: `listGlobal` in opencode's
      // packages/opencode/src/session/session.ts (origin/dev) adds
      // `isNull(time_archived)` unless `input.archived` is set; the project
      // listing (`Session.list`) has no such filter, so project scope keeps
      // archived sessions.
      const archived: ArchivedFilter = o.archived ?? (o.scope === "global" ? "exclude" : "include");
      if (archived === "exclude") where.push("s.time_archived IS NULL");
      if (o.search) {
        where.push("s.title LIKE ? ESCAPE '\\'");
        params.push(likeContains(o.search));
      }
      return listing(where, params, { limit: o.limit, order, after: o.after });
    },

    async getSession(id): Promise<Lookup<HistorySession>> {
      const record = sessionById(id);
      if (!record) return { ok: false, reason: "not-found", error: `Session not found: ${id}` };
      return { ok: true, value: projectSession(record.row) };
    },

    async listChildren(parentID, o = {}): Promise<Listing<HistorySession>> {
      const limit = o.limit ?? CHILDREN_PAGE;
      assertListLimit(limit);
      const order = o.order ?? "recent";
      const invalid = pagingError({ order, after: o.after });
      if (invalid) return { ok: false, error: invalid };
      const where = ["s.parent_id = ?"];
      if (o.archived === "exclude") where.push("s.time_archived IS NULL");
      return listing(where, [parentID], { limit, order, after: o.after });
    },

    messagePage(o): Promise<MessagePage> {
      return readPage(o, o.before, NEWEST_FIRST);
    },

    messagePageAscending(o): Promise<MessagePage> {
      return readPage(o, o.after, OLDEST_FIRST);
    },

    /**
     * The highest seq of a row created at or before `until` (fork copies left
     * out, as pages leave them out), read without any row's data, the mirror
     * of {@link seqFloor}. One read pages the rows at or before `until` down
     * the creation-time index, {@link SCAN_PAGE} at a time, keeping the
     * highest seq: once they are all read, that seq is exact. In turn, range
     * reads walk seq down from the session's newest row to the highest seq
     * found so far, each over at most {@link SCAN_RANGE} seqs: the first row
     * at or before `until` they meet is exact as well. Whichever finishes
     * first answers, so the cost follows the smaller of the history up to
     * `until` and the history after it. Once the rows paged and the seqs
     * covered add up to {@link SCAN_ROWS_MAX}, the highest seq found so far
     * answers. It is the highest among at least the {@link SCAN_PAGE} newest
     * rows at or before `until`, so a row above it would have to be out of
     * time order with more rows than that, where a retried step is out of
     * order with a few.
     */
    async seekPage(o): Promise<Lookup<string | null | undefined>> {
      const invalid = timeError("seek", o.until);
      if (invalid) return invalid;
      const fork = forkBinds(o.sessionID);
      if (!fork) return sessionNotFound(o.sessionID);
      let examined = 0;
      let last: { time: number; id: string } | undefined;
      let start: number | undefined;
      /** The next page of rows at or before `until`, newest by creation
       *  time first; true once every such row was read. */
      const pageDown = async (): Promise<boolean> => {
        await pause();
        const below = last
          ? { clause: "(time_created, id) < (?, ?)", binds: [last.time, last.id] }
          : { clause: "time_created <= ?", binds: [o.until] };
        const rows = read("seek", () =>
          db.all(
            `SELECT seq, time_created, id FROM session_message
             WHERE session_id = ? AND ${below.clause} AND ${FORK_FILTER}
             ORDER BY time_created DESC, id DESC LIMIT ?`,
            [o.sessionID, ...below.binds, ...fork, SCAN_PAGE],
          ),
        );
        examined += rows.length;
        const highest = extremeSeq(rows, Math.max);
        if (highest !== undefined) start = start === undefined ? highest : Math.max(start, highest);
        const end = rows[rows.length - 1];
        if (end) last = { time: asNumber(end.time_created) ?? 0, id: asString(end.id) ?? "" };
        return rows.length < SCAN_PAGE;
      };
      const exact = await pageDown();
      if (start === undefined) return { ok: true, value: null };
      await pause();
      const top =
        asNumber(
          read("seek top", () =>
            db.get(
              `SELECT seq FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
              [o.sessionID, 1],
            ),
          )?.seq,
        ) ?? start;
      // The cursor reads rows below its seq, so it names the row past `seq`.
      const startAt = (seq: number): Lookup<string | null | undefined> =>
        seq >= top || !Number.isSafeInteger(seq + 1) || seq + 1 < 0
          ? { ok: true, value: undefined }
          : { ok: true, value: encodeV2Cursor(seq + 1) };
      if (exact) return startAt(start);
      for (let hi = top; ;) {
        if (hi <= start) return startAt(start);
        const lo = Math.max(start, hi - SCAN_RANGE);
        await pause();
        const hit = read("seek range", () =>
          db.get(
            `SELECT seq FROM session_message
             WHERE session_id = ? AND seq > ? AND seq <= ? AND time_created <= ? AND ${FORK_FILTER}
             ORDER BY seq DESC LIMIT ?`,
            [o.sessionID, lo, hi, o.until, ...fork, 1],
          ),
        );
        const seq = asNumber(hit?.seq);
        if (seq !== null) return startAt(seq);
        examined += hi - lo;
        hi = lo;
        if (hi <= start) return startAt(start);
        if (examined >= SCAN_ROWS_MAX) return startAt(start);
        if ((await pageDown()) || examined >= SCAN_ROWS_MAX) return startAt(start);
      }
    },

    /**
     * The lowest seq of a row created inside the window (fork copies left
     * out), read without any row's data. One read pages the window's rows up
     * the creation-time index, {@link SCAN_PAGE} at a time, keeping the lowest
     * seq: once they are all read, that seq is exact. In turn, range reads
     * walk seq up from the session's oldest row to the lowest seq found so
     * far, each over at most {@link SCAN_RANGE} seqs: the first row inside the
     * window they meet is exact as well. Whichever finishes first answers, so
     * the cost follows the smaller of the window and the history before it.
     * Once the rows paged and the seqs covered add up to
     * {@link SCAN_ROWS_MAX}, the lowest seq found so far answers, for the
     * reason {@link seekPage} gives.
     */
    async seqFloor(o): Promise<Lookup<number | null | undefined>> {
      const invalid =
        timeError("floor", o.after) ??
        (o.before === undefined ? undefined : timeError("floor", o.before));
      if (invalid) return invalid;
      const fork = forkBinds(o.sessionID);
      if (!fork) return sessionNotFound(o.sessionID);
      const upper = o.before === undefined ? "" : "AND time_created < ?";
      const upperBind = o.before === undefined ? [] : [o.before];
      let examined = 0;
      let last: { time: number; id: string } | undefined;
      let floor: number | undefined;
      /** The next page of the window's rows by creation time; true once
       *  every row of the window was read. */
      const pageUp = async (): Promise<boolean> => {
        await pause();
        const after = last
          ? { clause: "(time_created, id) > (?, ?)", binds: [last.time, last.id] }
          : { clause: "time_created > ?", binds: [o.after] };
        const rows = read("floor", () =>
          db.all(
            `SELECT seq, time_created, id FROM session_message
             WHERE session_id = ? AND ${after.clause} ${upper} AND ${FORK_FILTER}
             ORDER BY time_created ASC, id ASC LIMIT ?`,
            [o.sessionID, ...after.binds, ...upperBind, ...fork, SCAN_PAGE],
          ),
        );
        examined += rows.length;
        const lowest = extremeSeq(rows, Math.min);
        if (lowest !== undefined) floor = floor === undefined ? lowest : Math.min(floor, lowest);
        const end = rows[rows.length - 1];
        if (end) last = { time: asNumber(end.time_created) ?? 0, id: asString(end.id) ?? "" };
        return rows.length < SCAN_PAGE;
      };
      if (await pageUp()) return { ok: true, value: floor ?? null };
      await pause();
      let lo =
        asNumber(
          read("floor bottom", () =>
            db.get(
              `SELECT seq FROM session_message WHERE session_id = ? ORDER BY seq ASC LIMIT ?`,
              [o.sessionID, 1],
            ),
          )?.seq,
        ) ?? floor!;
      for (;;) {
        if (lo >= floor!) return { ok: true, value: floor! };
        const hi = Math.min(floor!, lo + SCAN_RANGE);
        await pause();
        const hit = read("floor range", () =>
          db.get(
            `SELECT seq FROM session_message
             WHERE session_id = ? AND seq >= ? AND seq < ? AND time_created > ? ${upper} AND ${FORK_FILTER}
             ORDER BY seq ASC LIMIT ?`,
            [o.sessionID, lo, hi, o.after, ...upperBind, ...fork, 1],
          ),
        );
        const seq = asNumber(hit?.seq);
        if (seq !== null) return { ok: true, value: seq };
        examined += hi - lo;
        lo = hi;
        if (lo >= floor!) return { ok: true, value: floor! };
        if (examined >= SCAN_ROWS_MAX) return { ok: true, value: floor! };
        if ((await pageUp()) || examined >= SCAN_ROWS_MAX) return { ok: true, value: floor! };
      }
    },

    async cursorsAt(o): Promise<Lookup<MessageCursors>> {
      const fork = forkBinds(o.sessionID);
      if (!fork) return sessionNotFound(o.sessionID);
      // One primary-key read: no yield before it.
      const row = read("message position", () =>
        db.get(
          `SELECT seq FROM session_message
           WHERE id = ? AND session_id = ? AND ${CONTENT_FILTER} AND ${FORK_FILTER} LIMIT ?`,
          [o.messageID, o.sessionID, ...fork, 1],
        ),
      );
      if (!row) {
        return { ok: false, reason: "not-found", error: `Message not found: ${o.messageID}` };
      }
      const seq = asNumber(row.seq);
      if (seq === null || seq < 0 || !Number.isSafeInteger(seq + 1)) {
        return {
          ok: false,
          reason: "unsupported",
          error: `message ${o.messageID} is at a position no page cursor can name`,
        };
      }
      // A newest-first cursor reads rows below its seq, so it names the one
      // past the message.
      return {
        ok: true,
        value: { older: encodeV2Cursor(seq + 1), newer: encodeV2AscendingCursor(seq) },
      };
    },

    async getMessage(sessionID, messageID, o = {}): Promise<Lookup<HistoryMessage>> {
      const notFound = {
        ok: false as const,
        reason: "not-found" as const,
        error: `Message not found: ${messageID}`,
      };
      const partOrdinal = o.partOrdinal;
      if (partOrdinal !== undefined && !Number.isSafeInteger(partOrdinal)) {
        return {
          ok: false,
          reason: "error",
          error: `part ordinal must be an integer, got ${String(partOrdinal)}`,
        };
      }
      if (partOrdinal !== undefined && !partsOn) {
        return {
          ok: false,
          reason: "unsupported",
          error: "this opencode database has no part rows, so it cannot continue a message",
        };
      }
      const fork = forkBinds(sessionID);
      if (!fork) {
        return { ok: false, reason: "not-found", error: `Session not found: ${sessionID}` };
      }
      const strict = o.strict === true;
      if (partOrdinal !== undefined) {
        // A cap that is not a positive number leaves the ceiling in force.
        const cap =
          typeof o.maxBytes === "number" && Number.isFinite(o.maxBytes) && o.maxBytes >= 1
            ? Math.min(byteCeiling, Math.floor(o.maxBytes))
            : byteCeiling;
        return continueMessage(sessionID, messageID, partOrdinal, fork, strict, cap);
      }

      // Body bytes this call has loaded, discarded attempts included, and the
      // read to fall back on when a discarded attempt is not read again. A
      // retry gets only what is left of the ceiling, so one call never loads
      // more than the ceiling.
      let spent = 0;
      let settle: (() => Promise<Lookup<HistoryMessage>>) | undefined;
      for (let attempt = 0; ; attempt++) {
        // One primary-key read: no yield before the first.
        if (attempt > 0) await pause();
        const budget = byteCeiling - spent;
        // On a retry the envelope loads only when it fits what is left.
        const cap = settle ? Math.max(0, Math.min(byteCeiling, budget)) : byteCeiling;
        const row = read("message", () =>
          db.get(
            `SELECT ${BODY_COLUMNS} FROM session_message
             WHERE id = ? AND session_id = ? AND ${CONTENT_FILTER} AND ${FORK_FILTER} LIMIT ?`,
            [cap, messageID, sessionID, ...fork, 1],
          ),
        );
        if (!row) return notFound;
        const bytes = asNumber(row.bytes) ?? 0;
        if (settle && row.data == null && bytes <= byteCeiling) return settle();
        const session = contextOf(sessionID);
        if (!session) return sessionNotFound(sessionID);
        const decoded = await decodeRows([row], strict);
        const envelope = row.data != null ? bytes : 0;
        spent += envelope;

        // An assistant's part rows, under what its envelope left of the
        // ceiling; a first part row that does not fit beside the envelope
        // cuts the message before it, for a continuation to read.
        const counts = emptyReadCounts();
        const unknownTypes = new Set<string>();
        const loads = new Map<string, PartLoad>();
        if (partsOn && row.type === "assistant") {
          const got = await readParts(
            sessionID,
            [{ id: messageID, pos: 0 }],
            FIRST_ORDINAL,
            budget - envelope,
            false,
          );
          const partBytes = loadedBytes(got.loaded);
          spent += partBytes;
          const load: PartLoad = { rows: got.loaded, start: 0 };
          if (got.cut) load.cut = await cutAt(sessionID, messageID, got.cut.ordinal);
          loads.set(messageID, load);
          const moved = await movedDuringRead(sessionID, [row], decoded, loads, 1);
          if (moved.size > 0) {
            const settled = (): Promise<Lookup<HistoryMessage>> => {
              leaveInline(load, FIRST_ORDINAL, counts);
              return finishPoint(decoded[0]!, session, load, counts, unknownTypes, strict);
            };
            // Read again only while what is left of the ceiling holds
            // another read of the same size.
            if (attempt < ENVELOPE_ATTEMPTS - 1 && byteCeiling - spent >= envelope + partBytes) {
              settle = settled;
              continue;
            }
            return settled();
          }
        }
        return finishPoint(
          decoded[0]!,
          session,
          loads.get(messageID),
          counts,
          unknownTypes,
          strict,
        );
      }
    },
  };
}

function sessionNotFound(sessionID: string): { ok: false; reason: "not-found"; error: string } {
  return { ok: false, reason: "not-found", error: `Session not found: ${sessionID}` };
}

/** Inline content items from `json_extract(data, '$.content')`, or undefined
 *  when the read left them out or they are not an array. */
function parseInline(text: string | null): unknown[] | undefined {
  if (text === null) return undefined;
  try {
    const items: unknown = JSON.parse(text);
    return Array.isArray(items) ? items : undefined;
  } catch {
    return undefined;
  }
}
