import { afterEach, describe, expect, it } from "vitest";
import { createV2HistorySource, openOpencodeDb } from "../src/history/v2.js";
import type { HistorySource } from "../src/history/source.js";
import { makeFakeHarness } from "./helpers.js";
import {
  insertMessage,
  insertProject,
  insertSession,
  limitSpy,
  makeV2PartsDb,
  writeFork,
  type V2TestDb,
} from "./v2-db.js";

/**
 * `seekPage`: where a newest-first walk bounded above starts. Every source
 * reads through the LIMIT spy, which throws on a `session_message` or
 * `session_part` statement without a bound `LIMIT ?`.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const noYield = async (): Promise<void> => {};

async function fresh(): Promise<V2TestDb> {
  const t = await makeV2PartsDb();
  cleanups.push(t.cleanup);
  insertProject(t.db, { id: "prj", worktree: "/w/app" });
  return t;
}

function session(t: V2TestDb, id: string, created = 0): void {
  insertSession(t.db, {
    id,
    project_id: "prj",
    directory: "/w/app",
    time_created: created,
    time_updated: created,
  });
}

/** A user row with `seq` and `created`; its id is `${sessionID}-${seq}`. */
function row(t: V2TestDb, sessionID: string, seq: number, created: number): string {
  const id = `${sessionID}-${seq}`;
  insertMessage(t.db, {
    id,
    session_id: sessionID,
    type: "user",
    seq,
    time_created: created,
    data: { text: `row ${seq}`, time: { created } },
  });
  return id;
}

async function open(t: V2TestDb) {
  const opened = await openOpencodeDb(t.path);
  if (!opened.ok) throw new Error(opened.reason);
  cleanups.push(() => opened.db.close());
  const spy = limitSpy(opened.db);
  return { source: createV2HistorySource(spy, { yieldBetween: noYield }), spy };
}

/** The ids of the first page a walk from the seek reads, newest first. */
async function firstPage(source: HistorySource, sessionID: string, until: number, limit = 3) {
  const sought = await source.seekPage!({ sessionID, until });
  if (!sought.ok) throw new Error(sought.error ?? sought.reason);
  if (sought.value === null) return null;
  const page = await source.messagePage({ sessionID, limit, before: sought.value });
  return page.items.map((m) => m.info.id);
}

describe("v2 seekPage", () => {
  it("names the page that starts at the newest message created at or before the bound", async () => {
    const t = await fresh();
    session(t, "ses_a");
    for (let seq = 1; seq <= 10; seq++) row(t, "ses_a", seq, seq * 1_000);
    const { source, spy } = await open(t);

    expect(await firstPage(source, "ses_a", 5_500)).toEqual(["ses_a-5", "ses_a-4", "ses_a-3"]);
    // A message created exactly at the bound starts the walk.
    expect(await firstPage(source, "ses_a", 7_000)).toEqual(["ses_a-7", "ses_a-6", "ses_a-5"]);

    // Two bounded statements: the creation-time index, which holds all five
    // rows at or before the bound in one page, and the newest row. None reads
    // row data.
    spy.statements.length = 0;
    await source.seekPage!({ sessionID: "ses_a", until: 5_500 });
    const reads = spy.statements.filter((sql) => /\bsession_message\b/.test(sql));
    expect(reads).toHaveLength(2);
    for (const sql of reads) expect(sql).not.toMatch(/\bdata\b/);
  });

  it("starts at the newest page when no message is newer than the one it finds", async () => {
    const t = await fresh();
    session(t, "ses_a");
    for (let seq = 1; seq <= 4; seq++) row(t, "ses_a", seq, seq * 1_000);
    const { source } = await open(t);
    expect(await source.seekPage!({ sessionID: "ses_a", until: 4_000 })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it("answers null when nothing was created at or before the bound", async () => {
    const t = await fresh();
    session(t, "ses_a");
    row(t, "ses_a", 1, 1_000);
    session(t, "ses_empty");
    const { source } = await open(t);
    expect(await source.seekPage!({ sessionID: "ses_a", until: 999 })).toEqual({
      ok: true,
      value: null,
    });
    expect(await source.seekPage!({ sessionID: "ses_empty", until: 5_000 })).toEqual({
      ok: true,
      value: null,
    });
  });

  it("keeps a row whose creation time a retried step moved later on the walk's side", async () => {
    // opencode moves a retried assistant's time_created to the step's start,
    // so seq 4 reads as newer than seq 5, which was written before the retry.
    const t = await fresh();
    session(t, "ses_a");
    row(t, "ses_a", 1, 1_000);
    row(t, "ses_a", 2, 2_000);
    row(t, "ses_a", 3, 3_000);
    row(t, "ses_a", 4, 4_800);
    row(t, "ses_a", 5, 4_200);
    row(t, "ses_a", 6, 6_000);
    const { source } = await open(t);
    expect(await firstPage(source, "ses_a", 4_900)).toEqual(["ses_a-5", "ses_a-4", "ses_a-3"]);
  });

  it("leaves out a fork's copies of its parent's rows, as its pages do", async () => {
    const t = await fresh();
    session(t, "ses_parent");
    for (let seq = 1; seq <= 3; seq++) row(t, "ses_parent", seq, seq * 1_000);
    writeFork(t.db, {
      parentID: "ses_parent",
      forkID: "ses_fork",
      created: 10_000,
      style: "parts",
    });
    row(t, "ses_fork", 4, 11_000);
    row(t, "ses_fork", 5, 12_000);
    const { source } = await open(t);
    // Only copies predate 10,000, and no page holds them.
    expect(await source.seekPage!({ sessionID: "ses_fork", until: 9_000 })).toEqual({
      ok: true,
      value: null,
    });
    expect(await firstPage(source, "ses_fork", 11_500)).toEqual(["ses_fork-4"]);
  });

  it("answers an error without reading for a bound that is not a number", async () => {
    const t = await fresh();
    session(t, "ses_a");
    row(t, "ses_a", 1, 1_000);
    const { source, spy } = await open(t);
    spy.statements.length = 0;
    for (const until of [Number.NaN, "5000" as unknown as number]) {
      expect(await source.seekPage!({ sessionID: "ses_a", until })).toMatchObject({
        ok: false,
        reason: "error",
      });
    }
    expect(spy.statements).toEqual([]);
  });

  it("calls an injected yield before each statement it runs", async () => {
    const t = await fresh();
    session(t, "ses_a");
    for (let seq = 1; seq <= 4; seq++) row(t, "ses_a", seq, seq * 1_000);
    const opened = await openOpencodeDb(t.path);
    if (!opened.ok) throw new Error(opened.reason);
    cleanups.push(() => opened.db.close());
    const spy = limitSpy(opened.db);
    let yields = 0;
    const source = createV2HistorySource(spy, {
      yieldBetween: async () => {
        yields++;
      },
    });
    // Later rows, the newest row, and nothing at or before the bound. The
    // creation-time index holds every row at or before each bound in one
    // page, so no range read runs.
    const counts: Array<{ yields: number; reads: number }> = [];
    for (const until of [2_500, 4_000, 500]) {
      yields = 0;
      spy.statements.length = 0;
      await source.seekPage!({ sessionID: "ses_a", until });
      const reads = spy.statements.filter((sql) => /\bsession_message\b/.test(sql)).length;
      counts.push({ yields, reads });
    }
    expect(counts).toEqual([
      { yields: 2, reads: 2 },
      { yields: 2, reads: 2 },
      { yields: 1, reads: 1 },
    ]);
  });

  it("answers not-found for a session the database does not hold", async () => {
    const t = await fresh();
    const { source } = await open(t);
    expect(await source.seekPage!({ sessionID: "ses_gone", until: 1_000 })).toMatchObject({
      ok: false,
      reason: "not-found",
    });
  });
});

describe("v2 seekPage over creation times out of row order", () => {
  it("starts above a row the creation-time index ranks below sixteen later-created rows", async () => {
    // Seqs 1 to 16 were created at 2001 to 2016 and seq 17 at 1500; the
    // sixteen rows newest by creation time at or before 3000 are seqs 1 to
    // 16, so only the range read finds seq 17.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 16; seq++) row(t, "ses_a", seq, 2_000 + seq);
    row(t, "ses_a", 17, 1_500);
    for (let seq = 18; seq <= 20; seq++) row(t, "ses_a", seq, 9_000 + seq);
    t.db.exec("COMMIT");
    const { source } = await open(t);
    expect(await firstPage(source, "ses_a", 3_000)).toEqual(["ses_a-17", "ses_a-16", "ses_a-15"]);
  });

  it("walks the later rows a range at a time when more rows came before the bound, without reading row data", async () => {
    // 6,000 rows at or before the bound and 3,000 after it: two range reads
    // reach the highest seq the creation-time pages found before those pages
    // could read every earlier row.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 6_000; seq++) row(t, "ses_a", seq, seq);
    for (let seq = 6_001; seq <= 9_000; seq++) row(t, "ses_a", seq, 100_000 + seq);
    t.db.exec("COMMIT");
    const { source, spy } = await open(t);
    spy.statements.length = 0;
    await source.seekPage!({ sessionID: "ses_a", until: 50_000 });
    const reads = spy.statements.filter((sql) => /\bsession_message\b/.test(sql));
    // A creation-time page, the newest row, a range, a second page and the
    // range that reaches seq 6,000.
    expect(reads).toHaveLength(5);
    for (const sql of reads) expect(sql).not.toMatch(/\bdata\b/);
    expect(await firstPage(source, "ses_a", 50_000)).toEqual([
      "ses_a-6000",
      "ses_a-5999",
      "ses_a-5998",
    ]);
  });

  it("finds the start from the creation-time index when far more rows came after the bound", async () => {
    // A long-running session: its newest row before the bound is seq 4,896
    // and 60,000 rows follow it, more than the range reads alone may walk.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 4_896; seq++) row(t, "ses_a", seq, seq);
    for (let seq = 4_897; seq <= 64_896; seq++) row(t, "ses_a", seq, 100_000 + seq);
    t.db.exec("COMMIT");
    const { source, spy } = await open(t);
    spy.statements.length = 0;
    const sought = await source.seekPage!({ sessionID: "ses_a", until: 50_000 });
    expect(sought).toMatchObject({ ok: true, value: expect.any(String) });
    const reads = spy.statements.filter((sql) => /\bsession_message\b/.test(sql));
    // Five creation-time pages read every row at or before the bound, with
    // the newest row and four range reads between them.
    expect(reads).toHaveLength(10);
    for (const sql of reads) expect(sql).not.toMatch(/\bdata\b/);
    expect(await firstPage(source, "ses_a", 50_000)).toEqual([
      "ses_a-4896",
      "ses_a-4895",
      "ses_a-4894",
    ]);
  }, 30_000);
});

describe("v2 seekPage reading the creation-time index and seq ranges in turn", () => {
  /** The `session_message` statements a seek ran. */
  async function seek(t: V2TestDb, until: number) {
    const { source, spy } = await open(t);
    spy.statements.length = 0;
    const sought = await source.seekPage!({ sessionID: "ses_a", until });
    const reads = spy.statements.filter((sql) => /\bsession_message\b/.test(sql));
    return { source, sought, reads };
  }

  /** The columns a statement selects. */
  const selected = (sql: string): string[] =>
    (/SELECT\s+([\s\S]*?)\s+FROM\b/i.exec(sql)?.[1] ?? "").split(",").map((c) => c.trim());

  it("starts at the newest page when every row was created at or before the bound, without a range read", async () => {
    // More rows than one creation-time page holds, all before the bound: the
    // first page already holds the session's newest row.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 1_200; seq++) row(t, "ses_a", seq, seq * 10);
    t.db.exec("COMMIT");
    const { sought, reads } = await seek(t, 100_000);
    expect(sought).toEqual({ ok: true, value: undefined });
    // The creation-time page and the newest row.
    expect(reads).toHaveLength(2);
  });

  it("answers from the first range read that meets a row at or before the bound above the creation-time page", async () => {
    // Seqs 1 to 1,500 were created at 2,001 to 3,500, so the first page of
    // 1,000 by creation time reaches seq 1,500 and no further. Seqs 1,501 and
    // 1,503 carry older creation times than any of them and are at or before
    // the bound; 1,502 and 1,504 are after it.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 1_500; seq++) row(t, "ses_a", seq, 2_000 + seq);
    row(t, "ses_a", 1_501, 1_000);
    row(t, "ses_a", 1_502, 9_000);
    row(t, "ses_a", 1_503, 1_500);
    row(t, "ses_a", 1_504, 9_500);
    t.db.exec("COMMIT");
    const { source, reads } = await seek(t, 5_000);
    // The creation-time page, the newest row and one range read: the second
    // creation-time page, which would also find seq 1,503, is never read.
    expect(reads).toHaveLength(3);
    expect(await firstPage(source, "ses_a", 5_000)).toEqual([
      "ses_a-1503",
      "ses_a-1502",
      "ses_a-1501",
    ]);
  });

  it("continues the creation-time index past rows that share the last creation time of a page", async () => {
    // 1,500 rows created in the same millisecond, their ids descending as
    // their seqs rise: the index's first page holds seqs 1 to 1,000 and the
    // highest seq, 1,500, is on its second page. One row far above in seq,
    // after the bound, keeps the range reads from reaching them first.
    const t = await fresh();
    session(t, "ses_a");
    const id = (seq: number): string => `m${String(9_999 - seq).padStart(4, "0")}`;
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 1_500; seq++) {
      insertMessage(t.db, {
        id: id(seq),
        session_id: "ses_a",
        type: "user",
        seq,
        time_created: 1_000,
        data: { text: `row ${seq}`, time: { created: 1_000 } },
      });
    }
    row(t, "ses_a", 1_000_000, 9_000);
    t.db.exec("COMMIT");
    const { source, reads } = await seek(t, 5_000);
    // Two creation-time pages, the newest row and one range read between
    // them.
    expect(reads).toHaveLength(4);
    expect(await firstPage(source, "ses_a", 5_000)).toEqual([id(1_500), id(1_499), id(1_498)]);
  });

  it("starts at the highest row found once both sides together have examined 40,000 rows, though neither alone has", async () => {
    // Seqs 1 to 15,000, created at their seq, then one row at seq 55,000
    // after either bound. The range reads walk 40,000 empty seqs down to the
    // creation-time pages' highest seq, 2,000 a read, while the pages read
    // 1,000 rows a read, one of each in turn.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 15_000; seq++) row(t, "ses_a", seq, seq);
    row(t, "ses_a", 55_000, 1_000_000);
    t.db.exec("COMMIT");

    // 15,000 rows at or before the bound: after 14 pages (14,000 rows) and
    // 13 range reads (26,000 seqs), neither side is done.
    const capped = await seek(t, 15_000);
    expect(await firstPage(capped.source, "ses_a", 15_000)).toEqual([
      "ses_a-15000",
      "ses_a-14999",
      "ses_a-14998",
    ]);
    expect(capped.reads).toHaveLength(28);
    for (const sql of capped.reads) {
      expect(["seq", "time_created", "id"]).toEqual(expect.arrayContaining(selected(sql)));
    }

    // 13,500 rows at or before the bound: the 14th page reads the last 500
    // of them, so the pages finish before the cap.
    const exact = await seek(t, 13_500);
    expect(exact.reads).toHaveLength(28);
    expect(await firstPage(exact.source, "ses_a", 13_500)).toEqual([
      "ses_a-13500",
      "ses_a-13499",
      "ses_a-13498",
    ]);
  }, 30_000);
});

describe("v2 seqFloor", () => {
  async function floorOf(
    t: V2TestDb,
    sessionID: string,
    after: number,
    before?: number,
  ): Promise<{ value: number | null | undefined; reads: string[] }> {
    const { source, spy } = await open(t);
    spy.statements.length = 0;
    const found = await source.seqFloor!({
      sessionID,
      after,
      ...(before !== undefined && { before }),
    });
    if (!found.ok) throw new Error(found.error ?? found.reason);
    return {
      value: found.value,
      reads: spy.statements.filter((sql) => /\bsession_message\b/.test(sql)),
    };
  }

  it("answers the lowest seq created inside the window, a row out of creation order included", async () => {
    // Seq 4 was created at 4800 and seq 5, written before a retry moved it,
    // at 4200: past a lower bound of 4500, seq 4 is the floor.
    const t = await fresh();
    session(t, "ses_a");
    for (const [seq, created] of [
      [1, 1_000],
      [2, 2_000],
      [3, 3_000],
      [4, 4_800],
      [5, 4_200],
      [6, 5_000],
    ] as const) {
      row(t, "ses_a", seq, created);
    }
    expect((await floorOf(t, "ses_a", 4_500)).value).toBe(4);
    // An upper bound leaves out rows at or after it.
    expect((await floorOf(t, "ses_a", 2_500, 3_000)).value).toBeNull();
    expect((await floorOf(t, "ses_a", 2_500, 3_001)).value).toBe(3);
  });

  it("answers null when nothing was created inside the window", async () => {
    const t = await fresh();
    session(t, "ses_a");
    row(t, "ses_a", 1, 1_000);
    expect((await floorOf(t, "ses_a", 1_000)).value).toBeNull();
  });

  it("finds a small window over a long history in one read of the window's rows", async () => {
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 4_000; seq++) row(t, "ses_a", seq, seq * 10);
    t.db.exec("COMMIT");
    const { value, reads } = await floorOf(t, "ses_a", 39_950);
    expect(value).toBe(3_996);
    expect(reads).toHaveLength(1);
    for (const sql of reads) expect(sql).not.toMatch(/\bdata\b/);
  });

  it("finds a large window over a short history by its range reads up from the oldest row", async () => {
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    for (let seq = 1; seq <= 4_000; seq++) row(t, "ses_a", seq, seq * 10);
    t.db.exec("COMMIT");
    const { value, reads } = await floorOf(t, "ses_a", 25);
    expect(value).toBe(3);
    // A page of the window's rows, the oldest row and one range read.
    expect(reads).toHaveLength(3);
    for (const sql of reads) expect(sql).not.toMatch(/\bdata\b/);
  });

  it("answers the lowest row found once both sides together have examined 40,000 rows", async () => {
    // One row at seq 1 before the window, then 15,000 inside it from seq
    // 40,001 on. The range reads walk the empty seqs up from the oldest row
    // while the pages read the window's rows, and neither side is done.
    const t = await fresh();
    session(t, "ses_a");
    t.db.exec("BEGIN");
    row(t, "ses_a", 1, 1);
    for (let i = 1; i <= 15_000; i++) row(t, "ses_a", 40_000 + i, 1_000 + i);
    t.db.exec("COMMIT");
    const { value, reads } = await floorOf(t, "ses_a", 1_000);
    expect(value).toBe(40_001);
    // Both sides stopped at the bound: 14 pages, the oldest row and 13 range
    // reads.
    expect(reads).toHaveLength(28);
  }, 30_000);

  it("leaves out a fork's copies of its parent's rows", async () => {
    const t = await fresh();
    session(t, "ses_parent");
    for (let seq = 1; seq <= 3; seq++) row(t, "ses_parent", seq, seq * 1_000);
    writeFork(t.db, {
      parentID: "ses_parent",
      forkID: "ses_fork",
      created: 10_000,
      style: "parts",
    });
    row(t, "ses_fork", 4, 11_000);
    expect((await floorOf(t, "ses_fork", 500)).value).toBe(4);
  });

  it("answers not-found for a session the database does not hold, and an error for a bound that is not a number", async () => {
    const t = await fresh();
    session(t, "ses_a");
    const { source } = await open(t);
    expect(await source.seqFloor!({ sessionID: "ses_gone", after: 1 })).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(
      await source.seqFloor!({ sessionID: "ses_a", after: 1, before: Number.NaN }),
    ).toMatchObject({ ok: false, reason: "error" });
  });
});

describe("v2 cursorsAt", () => {
  it("names the pages that start at a message and right after it, in one read of its seq", async () => {
    const t = await fresh();
    session(t, "ses_a");
    // Sparse seqs, as a session that opencode wrote events between has.
    for (const seq of [2, 5, 9, 14, 20]) row(t, "ses_a", seq, seq * 1_000);
    const { source, spy } = await open(t);
    spy.statements.length = 0;
    const at = await source.cursorsAt!({ sessionID: "ses_a", messageID: "ses_a-9" });
    const reads = spy.statements.filter((sql) => /\bsession_message\b/.test(sql));
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/^\s*SELECT seq FROM\b/);
    if (!at.ok) throw new Error(at.error ?? at.reason);

    const older = await source.messagePage({
      sessionID: "ses_a",
      limit: 2,
      before: at.value.older,
    });
    expect(older.items.map((m) => m.info.id)).toEqual(["ses_a-9", "ses_a-5"]);
    const newer = await source.messagePageAscending!({
      sessionID: "ses_a",
      limit: 5,
      after: at.value.newer,
    });
    expect(newer.items.map((m) => m.info.id)).toEqual(["ses_a-14", "ses_a-20"]);
  });

  it("answers not-found for a message no page of the session holds", async () => {
    const t = await fresh();
    session(t, "ses_parent");
    row(t, "ses_parent", 1, 1_000);
    insertMessage(t.db, {
      id: "switch",
      session_id: "ses_parent",
      type: "agent-switched",
      seq: 2,
      time_created: 2_000,
      data: { agent: "plan", time: { created: 2_000 } },
    });
    const [copy] = writeFork(t.db, {
      parentID: "ses_parent",
      forkID: "ses_fork",
      created: 10_000,
      style: "parts",
    });
    const { source } = await open(t);
    for (const [sessionID, messageID] of [
      ["ses_parent", "gone"],
      ["ses_gone", "ses_parent-1"],
      // Another session's message, a row that is no message, and a fork's
      // copy of its parent's.
      ["ses_fork", "ses_parent-1"],
      ["ses_parent", "switch"],
      ["ses_fork", copy!],
    ] as const) {
      const at = await source.cursorsAt!({ sessionID, messageID });
      expect(at, `${messageID} in ${sessionID}`).toMatchObject({ ok: false, reason: "not-found" });
    }
  });

  it("answers unsupported for a message whose position no cursor can name", async () => {
    const t = await fresh();
    session(t, "ses_a");
    row(t, "ses_a", -1, 1_000);
    const { source } = await open(t);
    expect(await source.cursorsAt!({ sessionID: "ses_a", messageID: "ses_a--1" })).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
  });
});

describe("v1 seekPage", () => {
  it("answers unsupported", async () => {
    const { source } = makeFakeHarness();
    expect(await source.seekPage!({ sessionID: "ses_a", until: 1_000 })).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
  });

  it("answers unsupported for a floor", async () => {
    const { source } = makeFakeHarness();
    expect(await source.seqFloor!({ sessionID: "ses_a", after: 1_000 })).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
  });
});
