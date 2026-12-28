import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { search } from "../src/search.js";
import { sessions } from "../src/sessions.js";
import { createUnavailableSource } from "../src/history/source.js";
import type { SearchOutput, SessionsOutput } from "../src/types.js";
import {
  PROJECT_DIR,
  TEST_LIMITS,
  bundle,
  globalSessionFrom,
  makeContext,
  makeFakeHarness,
  makeRecallDeps,
  runTool,
  session,
  setStrictNoLimitMessages,
  textPart,
  userMessage,
  type FakeHarness,
  type FakeOptions,
} from "./helpers.js";

/**
 * What project scope covers: the sessions under the calling session's folder
 * and those of its opencode project, wherever their folder is.
 */

beforeAll(() => setStrictNoLimitMessages(true));
afterAll(() => setStrictNoLimitMessages(false));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const NOW = Date.now();
const ELSEWHERE = "/elsewhere";
const PARENT = "s-parent";

/** The caller, a session under its folder but of another project, one of its
 *  project in a folder elsewhere, and an unrelated one there. */
function harness(project = "prj", options: FakeOptions = {}): FakeHarness {
  const rows = [
    { id: "s-caller", dir: PROJECT_DIR, project },
    { id: "s-below", dir: `${PROJECT_DIR}/packages/app`, project: "prj-below" },
    { id: "s-worktree", dir: `${ELSEWHERE}/worktree`, project },
    { id: "s-foreign", dir: `${ELSEWHERE}/foreign`, project: "prj-foreign" },
  ].map((row, i) => {
    const s = session(row.id, `Note ${row.id}`, row.dir, NOW - (i + 1) * 60_000, undefined, PARENT);
    s.projectID = row.project;
    return s;
  });
  const h = makeFakeHarness({
    corpus: { sessions: [], messagesBySession: {} },
    children: { [PARENT]: rows },
    ...options,
  });
  for (const s of rows) {
    h.globalSessions.push(globalSessionFrom(s));
    h.messagesBySession[s.id] = [
      bundle(userMessage(`m-${s.id}`, s.id, s.time.updated - 500), [
        textPart(`p-${s.id}`, s.id, `m-${s.id}`, "zorblat"),
      ]),
    ];
  }
  return h;
}

const caller = () => makeContext({ sessionID: "s-caller" }).ctx;
const sorted = (ids: string[]): string[] => [...new Set(ids)].sort();
const INSIDE = ["s-below", "s-caller", "s-worktree"];
const FOLDER = ["s-below", "s-caller"];

describe("recall in project scope", () => {
  async function covers(h: FakeHarness, args: Record<string, unknown>, afterSeed?: () => void) {
    const { deps, cleanup } = await makeRecallDeps(h);
    cleanups.push(cleanup);
    afterSeed?.();
    const out = await runTool<SearchOutput>(
      search(h.source, true, TEST_LIMITS, deps),
      { query: "zorblat", excludeCurrentSession: false, ...args },
      caller(),
    );
    expect(out.ok).toBe(true);
    return sorted(out.results.map((r) => r.sessionID));
  }

  it.each([
    { args: { scope: "project" } },
    { args: { project: true } },
    { args: { project: true, match: "smart" } },
    { args: { project: true, since: "1d", deep: true } },
  ])("covers the caller's folder and its opencode project with $args", async ({ args }) => {
    expect(await covers(harness(), args)).toEqual(INSIDE);
  });

  it.each([
    { args: { directory: PROJECT_DIR } },
    { args: { project: PROJECT_DIR } },
    { args: { scope: "project", directory: PROJECT_DIR } },
  ])("filters by folder alone with $args", async ({ args }) => {
    expect(await covers(harness(), args)).toEqual(FOLDER);
  });

  it("does not tie sessions together by the id opencode gives folders outside a repository", async () => {
    expect(await covers(harness("global"), { scope: "project" })).toEqual(FOLDER);
  });

  it("goes by the caller's live record, and by its card when that cannot be read", async () => {
    const moved = harness();
    const live = moved.globalSessions.find((s) => s.id === "s-caller")!;
    expect(
      await covers(moved, { scope: "project" }, () => {
        live.projectID = "prj-foreign";
      }),
    ).toEqual(["s-below", "s-caller", "s-foreign"]);

    const unread = harness("prj", { getThrows: new Set(["s-caller"]) });
    expect(await covers(unread, { scope: "project" })).toEqual(INSIDE);
  });
});

describe("recall_sessions in project scope", () => {
  async function list(
    h: FakeHarness,
    args: Record<string, unknown>,
    opts: { global?: boolean; unavailable?: boolean } = {},
  ): Promise<SessionsOutput> {
    const { store, cleanup } = await makeRecallDeps(h);
    cleanups.push(cleanup);
    const source = opts.unavailable ? createUnavailableSource("v2-sqlite", "gone") : h.source;
    const tool = sessions(source, opts.global ?? true, TEST_LIMITS, {
      cards: () => store.allCards(),
    });
    const out = await runTool<SessionsOutput>(tool, args, caller());
    expect(out.ok).toBe(true);
    return out;
  }
  const idsOf = (out: SessionsOutput) => sorted(out.sessions.map((s) => s.id));

  it("filters a time-bounded listing by the caller's folder and project", async () => {
    const args = { scope: "project", since: "1d" };
    expect(idsOf(await list(harness(), args))).toEqual(INSIDE);
    expect(idsOf(await list(harness("global"), args))).toEqual(FOLDER);
  });

  it("filters the listing it serves from cards by the project the caller's card names", async () => {
    const out = await list(harness(), { scope: "project" }, { unavailable: true });
    expect(idsOf(out)).toEqual(INSIDE);
    const none = await list(harness("global"), { scope: "project" }, { unavailable: true });
    expect(idsOf(none)).toEqual(FOLDER);
  });

  it("withholds only children of other projects under global:false", async () => {
    const out = await list(harness(), { parentID: PARENT }, { global: false });
    expect(idsOf(out)).toEqual(INSIDE);
    expect(out.note).toMatch(/^1 child session in other projects was withheld/);
    const cards = await list(harness(), { parentID: PARENT }, { global: false, unavailable: true });
    expect(idsOf(cards)).toEqual(INSIDE);
  });
});
