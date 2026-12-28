import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqliteDb } from "../src/sqlite.js";
import {
  EXACT_LIST_ROWS,
  EXACT_READ_ROWS,
  EXACT_TEXTS_MAX,
  exactTerms,
  type Card,
  type ExactHits,
  type ExactQuery,
  type PartTextRow,
  type Store,
} from "../src/store.js";
import { tokenize } from "../src/normalize.js";
import { extractCodeTokens } from "../src/query.js";
import { openV1Store } from "./helpers.js";

/**
 * `exactSearchPausing`: the slim-index rows whose stored text holds a text,
 * looked up across every session or read from the sessions named.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeCard(sessionId: string): Card {
  return {
    sessionId,
    parentId: null,
    rootId: sessionId,
    title: "",
    slug: "",
    directory: "",
    projectId: "",
    agent: null,
    model: null,
    timeCreated: 1000,
    timeUpdated: 1000,
    partCount: 0,
    retainedChars: 0,
    summaryHead: "",
    outcomeHead: "",
    inventory: "",
    files: [],
    tools: [],
    errors: [],
    familyRollup: [],
    distillState: "metadata",
    distilledThrough: null,
    embedding: null,
    embeddingGen: null,
    nlSummary: "",
    summaryHash: "",
  };
}

type Written = string | { text: string; class?: string; at?: number };

/** A store whose lookup statements are listed in `events`, and a writer whose
 *  rows are `${session}-${index}`, oldest first. */
async function fresh(): Promise<{
  store: Store;
  events: string[];
  put: (sessionId: string, texts: Written[]) => void;
}> {
  const dir = mkdtempSync(join(tmpdir(), "recall-exact-"));
  const db = await openSqlite(join(dir, "store.db"));
  if (!db) throw new Error("openSqlite returned null");
  cleanups.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const events: string[] = [];
  const recording: SqliteDb = {
    ...db,
    get: (sql, params) => {
      if (/part_(fts|text)/.test(sql)) events.push("read");
      return db.get(sql, params);
    },
    all: (sql, params) => {
      if (/part_(fts|text)/.test(sql)) events.push("read");
      return db.all(sql, params);
    },
  };
  const store = openV1Store(recording);
  if (!store) throw new Error("openStore returned null");
  const put = (sessionId: string, texts: Written[]): void => {
    const rows = texts.map((written, i): PartTextRow => {
      const row = typeof written === "string" ? { text: written } : written;
      return {
        partId: `${sessionId}-${i}`,
        messageId: `m-${sessionId}-${i}`,
        prevMessageId: null,
        nextMessageId: null,
        class: row.class ?? "human-text",
        timeCreated: row.at ?? 1000 + i,
        raw: row.text,
        // As the distiller writes it: the words split, and code names whole.
        norm: [...new Set([...tokenize(row.text), ...extractCodeTokens(row.text)])].join(" "),
      };
    });
    store.replaceSessionParts(sessionId, rows, makeCard(sessionId));
    events.length = 0;
  };
  return { store, events, put };
}

const many = (n: number, text: (i: number) => string): string[] =>
  Array.from({ length: n }, (_, i) => text(i));

const holds =
  (...texts: string[]) =>
  (raw: string): boolean =>
    texts.some((text) => raw.toLowerCase().includes(text.toLowerCase()));

const parts = (found: ExactHits): string[] => found.hits.map((hit) => hit.partId);

/** Look `texts` up in every session. */
function find(
  store: Store,
  texts: string[],
  over: Partial<Omit<ExactQuery, "matches">> = {},
): Promise<ExactHits> {
  return store.exactSearchPausing(
    { texts, matches: holds(...texts), perSession: 100, ...over } as ExactQuery,
    async () => {},
  );
}

describe("an exact lookup across sessions", () => {
  it("returns the rows whose stored text matches, newest written first, and none that only share its words", async () => {
    const { store, put } = await fresh();
    put("a", ["a token bucket limiter", "the bucket holds a token"]);
    put("b", ["Token Bucket again"]);
    const found = await find(store, ["token bucket"]);
    expect(parts(found)).toEqual(["b-0", "a-0"]);
    expect(found.hits.map((hit) => hit.score)).toEqual([-Infinity, -Infinity]);
    expect(found.capped).toBe(false);
  });

  it.each([
    { text: "github", row: "pushed to GitHub today" },
    { text: "GitHub", row: "pushed to github today" },
    { text: "ratelimit", row: "the rateLimit cache" },
    { text: "rateLimit", row: "the ratelimit cache" },
  ])("finds $text in a row that spells it in another case", async ({ text, row }) => {
    const { store, put } = await fresh();
    put("a", ["unrelated notes", row]);
    expect(parts(await find(store, [text]))).toEqual(["a-1"]);
  });

  it.each([
    { text: "store.ts", row: "edited src/deep/store.ts today", why: "a name inside a longer path" },
    { text: "detail-pa", row: "opened detail-pages.tsx", why: "a text ending inside a word" },
    { text: "getUserNa", row: "calls getUserName()", why: "a text ending inside a camelCase name" },
    { text: "the of", row: "the of in at", why: "a text of short words alone" },
    { text: "plan b", row: "went with plan beta", why: "a text ending in one letter of a word" },
    { text: "Terminal(", row: "launchTerminal(cmd)", why: "a text from the middle of a name" },
  ])("finds $why", async ({ text, row }) => {
    const { store, put } = await fresh();
    put("a", ["unrelated notes", row]);
    expect(parts(await find(store, [text]))).toEqual(["a-1"]);
  });

  it("keeps the newest perSession rows of each session", async () => {
    const { store, put } = await fresh();
    put(
      "a",
      many(5, (i) => `needle ${i}`),
    );
    put("b", ["needle"]);
    expect(parts(await find(store, ["needle"], { perSession: 2 }))).toEqual(["b-0", "a-4", "a-3"]);
  });

  it("leaves out rows created at or outside the time bounds and rows of other classes", async () => {
    const { store, put } = await fresh();
    put("a", [
      { text: "needle", at: 100 },
      { text: "needle", at: 101 },
      { text: "needle", at: 199, class: "reasoning" },
      { text: "needle", at: 200 },
    ]);
    expect(parts(await find(store, ["needle"], { after: 100, before: 200 }))).toEqual([
      "a-2",
      "a-1",
    ]);
    expect(parts(await find(store, ["needle"], { classes: ["reasoning"] }))).toEqual(["a-2"]);
  });

  it("looks up each of several texts, and says so when it leaves some out", async () => {
    const { store, put } = await fresh();
    put("a", ["alpha", "beta", "gamma"]);
    const two = await find(store, ["alpha", "gamma"]);
    expect(parts(two)).toEqual(["a-2", "a-0"]);
    expect(two.capped).toBe(false);

    const others = many(EXACT_TEXTS_MAX, (i) => `word${i}x`);
    put("b", others);
    const full = await find(store, [...others.slice(1), "alpha"]);
    expect(parts(full)).toContain("a-0");
    expect(full.capped).toBe(false);
    const over = await find(store, [...others, "alpha"]);
    expect(parts(over)).not.toContain("a-0");
    expect(over.capped).toBe(true);
  });

  it("finds a phrase in an old row although a thousand newer rows hold its words apart", async () => {
    const { store, put } = await fresh();
    put("old", ["the token bucket design"]);
    put(
      "new",
      many(EXACT_LIST_ROWS, () => "bucket of token"),
    );
    const found = await find(store, ["token bucket"]);
    expect(parts(found)).toEqual(["old-0"]);
    expect(found.capped).toBe(true);
  });

  it("finds a file name that a thousand rows or more hold only inside a longer path", async () => {
    const { store, put } = await fresh();
    put(
      "a",
      many(EXACT_LIST_ROWS, (i) => `edited src/index.ts in pass ${i}`),
    );
    const found = await find(store, ["index.ts"], { perSession: 2 });
    expect(parts(found)).toEqual([`a-${EXACT_LIST_ROWS - 1}`, `a-${EXACT_LIST_ROWS - 2}`]);
    expect(found.capped).toBe(true);
  });

  it("tests a rare text's row before the rows of common texts use up what it reads", async () => {
    const { store, put } = await fresh();
    put("old", ["gamma"]);
    for (const word of ["alpha", "beta"]) {
      put(
        word,
        many(EXACT_LIST_ROWS, () => word),
      );
    }
    const found = await find(store, ["alpha", "beta", "gamma"], { perSession: 1 });
    expect(parts(found)).toContain("old-0");
    expect(found.capped).toBe(true);
  });

  it("returns the newest rows, and says so, when a thousand rows or more hold the text", async () => {
    const { store, put } = await fresh();
    put("old", ["token bucket"]);
    put(
      "new",
      many(EXACT_LIST_ROWS, () => "token bucket"),
    );
    const found = await find(store, ["token bucket"], { perSession: 2 });
    expect(parts(found)).toEqual([`new-${EXACT_LIST_ROWS - 1}`, `new-${EXACT_LIST_ROWS - 2}`]);
    expect(found.capped).toBe(true);
  });

  it("reads at most the newest rows its budget allows over all texts, and says so", async () => {
    const { store, put } = await fresh();
    const each = EXACT_LIST_ROWS - 100;
    for (const word of ["alpha", "beta", "gamma"])
      put(
        word,
        many(each, () => word),
      );
    const found = await find(store, ["alpha", "beta", "gamma"], { perSession: each });
    expect(found.capped).toBe(true);
    expect(found.hits).toHaveLength(EXACT_READ_ROWS);
    const inAlpha = found.hits.filter((hit) => hit.sessionId === "alpha").map((hit) => hit.partId);
    expect(inAlpha).toHaveLength(EXACT_READ_ROWS - 2 * each);
    expect(inAlpha[0]).toBe(`alpha-${each - 1}`);
  });

  it("matches the last word whole once two thousand rows hold it", async () => {
    const { store, put } = await fresh();
    put("a", ["zeta sessions", "zeta session"]);
    expect(parts(await find(store, ["zeta session"]))).toEqual(["a-1", "a-0"]);
    put(
      "common",
      many(2_000, () => "session"),
    );
    expect(parts(await find(store, ["zeta session"]))).toEqual(["a-1"]);
  });

  it("awaits the pause before its first statement, between every two and after its last", async () => {
    const { store, events, put } = await fresh();
    put(
      "a",
      many(EXACT_LIST_ROWS + 10, () => "token bucket"),
    );
    await store.exactSearchPausing(
      { texts: ["token bucket", "bucket"], matches: holds("bucket"), perSession: 1 },
      async () => void events.push("pause"),
    );
    expect(events.filter((event) => event === "read").length).toBeGreaterThan(5);
    expect(events[0]).toBe("pause");
    expect(events.at(-1)).toBe("pause");
    expect(events.join(" ")).not.toContain("read read");
  });

  it("reports a text without a word, which the index cannot look up, as capped", async () => {
    const { store, put } = await fresh();
    put("a", ["const f = (x) => y"]);
    expect(await find(store, ["=>"])).toEqual({ hits: [], capped: true });
  });
});

describe("an exact lookup in named sessions", () => {
  it("tests every indexed row of theirs, whatever words the text has", async () => {
    const { store, put } = await fresh();
    // More rows than one statement reads, the match in the oldest one.
    put("a", ["the rateLimiter => x", ...many(600, (i) => `filler ${i}`)]);
    put("b", ["Limiter => x"]);
    const found = await store.exactSearchPausing(
      { sessions: ["a", "a"], matches: holds("imiter =>"), perSession: 5 },
      async () => {},
    );
    expect(parts(found)).toEqual(["a-0"]);
    expect(found.capped).toBe(false);
  });

  it("stops reading a session once it has perSession rows", async () => {
    const { store, events, put } = await fresh();
    put(
      "a",
      many(600, () => "needle"),
    );
    const found = await store.exactSearchPausing(
      { sessions: ["a"], matches: holds("needle"), perSession: 2 },
      async () => {},
    );
    expect(parts(found)).toEqual(["a-599", "a-598"]);
    expect(events).toEqual(["read"]);
  });
});

describe("exactTerms", () => {
  it.each([
    // A word the text ends inside is matched by its beginning.
    { text: "token buck", whole: ["token"], open: "buck" },
    // Under four characters it is left out while other words remain.
    { text: "token buc", whole: ["token"] },
    { text: "buc", whole: ["buc"] },
    // A text that ends past its last word holds it whole.
    { text: "token buck ", whole: ["token", "buck"] },
    // Short words are left out while longer ones remain.
    { text: "go to the store ", whole: ["store", "the"] },
    { text: "go to ", whole: ["go", "to"] },
  ])("asks both columns alike for the plain words of '$text'", ({ text, whole, open }) => {
    const words = { whole, ...(open !== undefined && { open }) };
    expect(exactTerms(text).anyOf).toEqual([
      { column: "raw", ...words },
      { column: "norm", ...words },
    ]);
  });

  it("asks for a name with inner capitals unsplit in both columns, then split", () => {
    expect(exactTerms("rateLimit").anyOf).toEqual([
      { column: "raw", whole: [], open: "ratelimit" },
      { column: "norm", whole: [], open: "ratelimit" },
      { column: "norm", whole: ["rate"], open: "limit" },
    ]);
  });

  it("asks the raw column for a path whole, and the norm column for its words", () => {
    // Ends inside a word, but every path below the folder begins with it.
    expect(exactTerms("/work/projects").anyOf).toEqual([
      { column: "raw", whole: ["/work/projects"] },
      { column: "norm", whole: ["work"], open: "projects" },
    ]);
  });

  it("asks for nothing when the text has no word", () => {
    expect(exactTerms("=> {")).toEqual({ anyOf: [] });
  });

  it("gives a phrase of every raw word in order, a short last one included, and none for a single word", () => {
    expect(exactTerms("go read src/Store.ts by").phrase).toEqual({
      whole: ["go", "read", "src/store.ts", "by"],
    });
    expect(exactTerms("read twice").phrase).toEqual({ whole: ["read"], open: "twice" });
    expect(exactTerms("src/store.ts")).not.toHaveProperty("phrase");
  });
});
