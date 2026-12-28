import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../src/host/opencode-v1-types.js";
import { incompleteSearch, search } from "../src/search.js";
import { createDrill, type DrillTargetStats } from "../src/drill.js";
import { createUnavailableSource } from "../src/history/source.js";
import type { Limits, SearchOutput } from "../src/types.js";
import {
  OTHER_DIR,
  PROJECT_DIR,
  TEST_LIMITS,
  assistantMessage,
  bundle,
  completedToolPart,
  globalSessionFrom,
  makeContext,
  makeFakeHarness,
  makeRecallDeps,
  reasoningPart,
  runTool,
  runToolRaw,
  session,
  setStrictNoLimitMessages,
  textPart,
  userMessage,
  type FakeHarness,
} from "./helpers.js";

/**
 * Literal and regex searches: which sessions they open, how far they read
 * them, and what the output says was left unread. The needle is in reasoning
 * where only the slim index holds it (a card does not carry it), and in tool
 * output where nothing does.
 */

beforeAll(() => setStrictNoLimitMessages(true));
afterAll(() => setStrictNoLimitMessages(false));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const NOW = Date.now();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** One message, by where its text goes. */
type Said =
  | { user: string }
  | { reply: string }
  | { thought: string }
  | { output: string }
  | { input: string; tool: string };

type Spec = {
  id: string;
  title?: string;
  dir?: string;
  parent?: string;
  /** Minutes ago the session was last updated. */
  ago: number;
  /** Oldest first, a second apart, the newest at the session's update. */
  said: Said[];
};

function add(h: FakeHarness, spec: Spec): void {
  const updated = NOW - spec.ago * MINUTE;
  const s = session(
    spec.id,
    spec.title ?? `Untitled ${spec.id}`,
    spec.dir ?? PROJECT_DIR,
    updated,
    undefined,
    spec.parent,
  );
  s.time.created = updated - spec.said.length * 1_000;
  h.sessions.push(s);
  h.globalSessions.push(globalSessionFrom(s));
  h.messagesBySession[s.id] = spec.said.map((said, i) => {
    const id = `${s.id}-m${i}`;
    const at = updated - (spec.said.length - 1 - i) * 1_000;
    const part = `${s.id}-p${i}`;
    if ("user" in said) {
      return bundle(userMessage(id, s.id, at), [textPart(part, s.id, id, said.user)]);
    }
    const parts =
      "reply" in said
        ? textPart(part, s.id, id, said.reply)
        : "thought" in said
          ? reasoningPart(part, s.id, id, said.thought)
          : "output" in said
            ? completedToolPart(part, s.id, id, "bash", { command: "make" }, said.output)
            : completedToolPart(part, s.id, id, said.tool, { command: said.input }, "done");
    return bundle(assistantMessage(id, s.id, at), [parts]);
  });
}

/** A harness holding only the given sessions. */
function harness(...specs: Spec[]): FakeHarness {
  const h = makeFakeHarness({ corpus: { sessions: [], messagesBySession: {} } });
  for (const spec of specs) add(h, spec);
  return h;
}

async function recallOver(h: FakeHarness, limits: Partial<Limits> = {}): Promise<ToolDefinition> {
  const all = { ...TEST_LIMITS, ...limits };
  const { deps, cleanup } = await makeRecallDeps(h, all);
  cleanups.push(cleanup);
  return search(h.source, true, all, deps);
}

const outside = () => makeContext({ sessionID: "s-elsewhere" }).ctx;
const run = (
  tool: ToolDefinition,
  args: Record<string, unknown>,
  ctx = outside(),
): Promise<SearchOutput> => runTool<SearchOutput>(tool, args, ctx);

const found = (out: SearchOutput): string[] => [...new Set(out.results.map((r) => r.sessionID))];
const opened = (out: SearchOutput): string[] =>
  (out.coverage?.sessionStops?.sessions ?? []).map((s) => s.sessionID);
const stops = (out: SearchOutput) =>
  Object.fromEntries(
    (out.coverage?.sessionStops?.sessions ?? []).map((s) => [s.sessionID, s.stop]),
  );

const chatter = (n: number, chars = 20): Said[] =>
  Array.from({ length: n }, (_, i) => ({ reply: `chatter ${i} `.padEnd(chars, ".") }));

describe("an exact search of sessions the caller named", () => {
  const buried = (id: string): Spec => ({
    id,
    ago: 5,
    said: [{ output: "zorblat done" }, ...chatter(6)],
  });

  it.each([
    { how: "literal, sessionID", args: { query: "zorblat done", sessionID: "s-a" } },
    { how: "regex, sessionID", args: { query: "zor.lat d", match: "regex", sessionID: "s-a" } },
    { how: "literal, sessions", args: { query: "zorblat done", sessions: ["s-a", "s-b"] } },
  ])("reads past pages that match nothing to the session's end ($how)", async ({ args }) => {
    const tool = await recallOver(harness(buried("s-a"), { ...buried("s-b"), said: chatter(4) }), {
      drillPageMessages: 1,
    });
    const out = await run(tool, args);
    expect(found(out)).toEqual(["s-a"]);
    expect(new Set(Object.values(stops(out)))).toEqual(new Set(["end"]));
    expect(out).not.toHaveProperty("incomplete");
  });

  it.each([
    { how: "a smart search", args: { query: "zorblat done", match: "smart", sessionID: "s-a" } },
    { how: "a fuzzy search", args: { query: "zorblat done", match: "fuzzy", sessionID: "s-a" } },
    { how: "an open literal search", args: { query: "zorblat done" } },
  ])("leaves the early stop to $how", async ({ args }) => {
    const spec = { ...buried("s-a"), title: "zorblat done" };
    const tool = await recallOver(harness(spec), { drillPageMessages: 1 });
    expect(stops(await run(tool, args))).toEqual({ "s-a": "anchor" });
  });

  it("returns old indexed text although newer messages use up the session's budget", async () => {
    const h = harness({ id: "s-a", ago: 5, said: [{ thought: "zorblat" }, ...chatter(6, 200)] });
    const tool = await recallOver(h, { drillPageMessages: 1, drillCharsPerSession: 300 });
    for (const where of [{ sessionID: "s-a" }, { sessions: ["s-a"] }]) {
      const out = await run(tool, { query: "zorblat", ...where });
      expect(found(out)).toEqual(["s-a"]);
      expect(stops(out)).toEqual({ "s-a": "sessionBudget" });
    }
  });

  it.each([
    { filter: { role: "user" }, kept: { user: "zorblat" }, rejected: { reply: "zorblat" } },
    { filter: { authorship: "human" }, kept: { user: "zorblat" }, rejected: { reply: "zorblat" } },
    {
      filter: { toolName: "bash" },
      kept: { input: "zorblat", tool: "bash" },
      rejected: { input: "zorblat", tool: "read" },
    },
  ] satisfies Array<{ filter: object; kept: Said; rejected: Said }>)(
    "finds a match behind more indexed rows than results that $filter rejects",
    async ({ filter, kept, rejected }) => {
      // The newest message alone uses up the walk's budget.
      const said = [kept, ...Array.from({ length: 20 }, () => rejected), ...chatter(1, 5_000)];
      const tool = await recallOver(harness({ id: "s-a", ago: 5, said }), {
        drillPageMessages: 1,
        drillCharsPerSession: 2_000,
      });
      for (const where of [{ sessionID: "s-a" }, { sessions: ["s-a"] }, {}]) {
        const out = await run(tool, { query: "zorblat", results: 3, ...filter, ...where });
        expect(
          out.results.map((r) => r.messageID),
          JSON.stringify(where),
        ).toEqual(["s-a-m0"]);
      }
    },
  );

  it("opens the named sessions whose indexed text matches when not all fit", async () => {
    const h = harness(
      ...["s-1", "s-2", "s-3"].map((id, i): Spec => ({ id, ago: i + 1, said: chatter(1) })),
      { id: "s-old", ago: 900, said: [{ thought: "zorblat" }, ...chatter(1)] },
      { id: "s-older", ago: 1_000, said: [{ output: "zorblat" }] },
    );
    const tool = await recallOver(h, { drillSessions: 2 });
    const args = { query: "zorblat", sessions: ["s-1", "s-2", "s-3", "s-old", "s-older"] };
    const out = await run(tool, args);
    expect(new Set(opened(out))).toEqual(new Set(["s-old", "s-1"]));
    expect(out.incomplete?.reason).toMatch(/^2 of 5 sessions were read in full/);
    expect(out.incomplete?.example).toEqual({ sessions: ["s-2", "s-3", "s-older"], deep: true });

    const rest = await run(tool, { ...args, ...out.incomplete?.example });
    expect(found(rest)).toEqual(["s-older"]);
    expect(rest).not.toHaveProperty("incomplete");
  });

  it("reads the named sessions whose indexed text matches before others can use up the query's budget", async () => {
    const h = harness(
      ...["s-1", "s-2"].map((id, i): Spec => ({ id, ago: i + 1, said: chatter(1, 200) })),
      { id: "s-old", ago: 900, said: [{ thought: "zorblat" }, ...chatter(1, 200)] },
    );
    const tool = await recallOver(h, { drillSessions: 2, drillCharsPerQuery: 100 });
    const args = { query: "zorblat", sessions: ["s-1", "s-2", "s-old"] };
    const out = await run(tool, args);
    expect(found(out)).toEqual(["s-old"]);
    expect(stops(out)).toEqual({ "s-old": "end", "s-1": "queryBudget" });
    expect(new Set(out.incomplete?.example?.sessions as string[])).toEqual(new Set(["s-1", "s-2"]));

    // The same when every named session fits.
    const both = await run(tool, { ...args, sessions: ["s-1", "s-old"] });
    expect(found(both)).toEqual(["s-old"]);
    expect(stops(both)).toEqual({ "s-old": "end", "s-1": "queryBudget" });
  });

  it("finds a pattern past the first 50,000 characters of a tool output", async () => {
    const output = `${"-".repeat(70_000)} exit code 137 ${"-".repeat(1_000)}`;
    const tool = await recallOver(harness({ id: "s-a", ago: 5, said: [{ output }] }));
    const args = { query: String.raw`code \d{3}`, match: "regex", sessionID: "s-a" };
    const out = await run(tool, args);
    expect(found(out)).toEqual(["s-a"]);
    expect(out.results[0]?.snippet).toContain("code 137");
  });

  it("does not suggest dropping excludeCurrentSession:false", async () => {
    const h = harness({ id: "s-cur", ago: 1, said: [{ user: "zorblat" }] });
    const tool = await recallOver(h);
    const ctx = makeContext({ sessionID: "s-cur" }).ctx;
    const args = { query: "zorblat", excludeCurrentSession: false };
    const advises = (out: SearchOutput) =>
      out.suggestions?.some((s) => s.action.includes("excludeCurrentSession")) ?? false;
    expect(advises(await run(tool, args, ctx))).toBe(true);
    expect(advises(await run(tool, { ...args, sessions: ["s-cur"] }, ctx))).toBe(false);
    expect(advises(await run(tool, { ...args, sessionID: "s-cur" }, ctx))).toBe(false);
  });
});

describe("which sessions an open exact search opens", () => {
  /** Sessions whose title holds the query's words, so their cards rank first,
   *  but whose text does not hold the query. */
  const decoys = (n: number): Spec[] =>
    Array.from({ length: n }, (_, i) => ({
      id: `s-decoy${i}`,
      title: "bucket token",
      ago: i + 1,
      said: chatter(1),
    }));
  const holder = (id: string, ago: number, over: Partial<Spec> = {}): Spec => ({
    id,
    ago,
    said: [{ user: "hello" }, { thought: "a token bucket" }],
    ...over,
  });

  it("gives two thirds of the slots to sessions whose indexed text holds the query and the rest to the ranking", async () => {
    const h = harness(...decoys(4), ...[1, 2, 3, 4].map((i) => holder(`s-hold${i}`, 1_000 + i)));
    const tool = await recallOver(h, { drillSessions: 3 });
    const out = await run(tool, { query: "token bucket" });
    expect(opened(out).filter((id) => id.startsWith("s-hold"))).toHaveLength(2);
    expect(opened(out).filter((id) => id.startsWith("s-decoy"))).toHaveLength(1);

    // The sessions left are named, and searching them finds the rest.
    expect(out.incomplete?.reason).toBe(
      "Opened 3 of the 8 sessions in scope. The index finds this text in 2 more.",
    );
    const rest = await run(tool, { query: "token bucket", ...out.incomplete?.example });
    expect(
      new Set([...found(out), ...found(rest)].filter((id) => id.startsWith("s-hold"))),
    ).toEqual(new Set(["s-hold1", "s-hold2", "s-hold3", "s-hold4"]));
    expect(rest).not.toHaveProperty("incomplete");
  });

  it("opens the best-ranked of the sessions that hold the text first", async () => {
    const h = harness(
      ...[1, 2].map((i) => holder(`s-hold${i}`, i)),
      holder("s-named", 1_000, { title: "token bucket" }),
      ...decoys(2),
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    expect(opened(await run(tool, { query: "token bucket" }))).toEqual(["s-named"]);
  });

  it.each([10, 1_000])(
    "lets a session holding the text in %i rows lead the ranking",
    async (rows) => {
      const h = harness(
        holder("s-flood", 5, {
          said: Array.from({ length: rows }, () => ({ thought: "token bucket" })),
        }),
        { id: "s-named", title: "token bucket", ago: 1_000, said: chatter(1) },
      );
      const tool = await recallOver(h, { drillSessions: 1 });
      expect(opened(await run(tool, { query: "token bucket" }))).toEqual(["s-flood"]);
    },
  );

  it("counts every ranked session it did not open as skipped, but not one the caller excluded", async () => {
    const h = harness(...decoys(3), holder("s-hold", 900));
    const tool = await recallOver(h, { drillSessions: 1 });
    const skipped = async (args: object) => {
      const out = await run(tool, { query: "token bucket", ...args });
      expect(opened(out)).toEqual(["s-hold"]);
      return out.coverage?.skippedByReason?.sessionsLimit;
    };
    expect(await skipped({})).toBe(3);
    expect(await skipped({ excludeSessionID: "s-decoy1" })).toBe(2);
  });

  it("counts a subagent that authorship human kept from leading as skipped", async () => {
    // The best card is a top-level session's, and another subagent's ranks
    // above that of s-kid, so only holding the text would open s-kid.
    const h = harness(
      { id: "s-top", title: "bucket token", ago: 1, said: [{ user: "bucket or token" }] },
      {
        id: "s-other",
        title: "bucket token",
        parent: "s-parent",
        ago: 2,
        said: [{ user: "bucket or token" }],
      },
      { id: "s-kid", parent: "s-parent", ago: 900, said: [{ user: "a token bucket" }] },
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    const out = await run(tool, { query: "token bucket", authorship: "human" });
    expect(opened(out)).not.toContain("s-kid");
    expect(out.coverage?.skippedByReason?.authorship).toBe(1);
  });

  it("passes the share a session with few matches leaves on to the others", async () => {
    const matches = (n: number): Said[] =>
      Array.from({ length: n }, (_, i) => ({ thought: `zorblat ${i}` }));
    // The newest message of each uses up what the walk may read.
    const h = harness(
      { id: "s-many", ago: 5, said: [...matches(30), ...chatter(1, 5_000)] },
      { id: "s-one", ago: 6, said: [...matches(1), ...chatter(1, 5_000)] },
    );
    const tool = await recallOver(h, { drillPageMessages: 1, drillCharsPerSession: 2_000 });
    const out = await run(tool, { query: "zorblat", results: 10 });
    expect(out.results).toHaveLength(10);
    expect(new Set(found(out))).toEqual(new Set(["s-many", "s-one"]));
    // The nine matches s-one leaves room for, and the page the walk reads.
    const many = out.coverage?.sessionStops?.sessions.find((s) => s.sessionID === "s-many");
    expect(many?.fetched).toBe(10);
  });

  it("fetches a message once however many of its parts match", async () => {
    const said: Said[] = [
      ...Array.from({ length: 4 }, (): Said => ({ thought: "zorblat" })),
      ...chatter(1, 5_000),
    ];
    const h = harness({ id: "s-a", ago: 5, said });
    // The newest match repeats the text in more parts than a session's share.
    h.messagesBySession["s-a"]![3]!.parts = Array.from({ length: 8 }, (_, i) =>
      reasoningPart(`s-a-p3-${i}`, "s-a", "s-a-m3", "zorblat"),
    );
    const tool = await recallOver(h, { drillPageMessages: 1, drillCharsPerSession: 2_000 });
    const out = await run(tool, { query: "zorblat", results: 5 });
    // The four matching messages and the one page the walk reads.
    expect(out.coverage?.messagesFetched).toBe(5);
  });

  it.each([
    { query: "github", first: "pushed to github", second: "pushed to GitHub" },
    { query: "GitHub", first: "pushed to GitHub", second: "pushed to github" },
  ])("names the session that spells $query in another case", async ({ query, first, second }) => {
    const h = harness(
      { id: "s-first", ago: 5, said: [{ thought: first }] },
      { id: "s-second", ago: 900, said: [{ thought: second }] },
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    const out = await run(tool, { query });
    const named = (out.incomplete?.example?.sessions as string[]) ?? [];
    expect(new Set([...found(out), ...named])).toEqual(new Set(["s-first", "s-second"]));
    expect(found(await run(tool, { query, sessions: named }))).toEqual(named);
  });

  it("lets the sessions found lead when the text is looked up as a phrase", async () => {
    // A thousand rows hold its words apart, one row holds it as written.
    const words = Array.from({ length: 1_000 }, (): Said => ({ thought: "bucket of token" }));
    const h = harness(holder("s-hold", 900), ...decoys(2), { id: "s-words", ago: 9, said: words });
    const tool = await recallOver(h, { drillSessions: 1 });
    expect(opened(await run(tool, { query: "token bucket" }))).toEqual(["s-hold"]);
  });

  it.each([
    { filter: "title", args: { title: "untitled s-other" } },
    { filter: "directory", args: { directory: OTHER_DIR } },
    { filter: "project", args: { project: true }, over: { dir: OTHER_DIR } },
    { filter: "excludeSessionID", args: { excludeSessionID: "s-hold" } },
    { filter: "the implicit exclusion", args: {}, current: "s-hold" },
    { filter: "excludeFamily", args: { excludeFamily: true }, current: "s-hold" },
    {
      filter: "authorship human",
      args: { authorship: "human" },
      over: { parent: "s-parent", said: [{ user: "a token bucket" }] },
    },
    { filter: "since", args: { since: "2h" } },
    {
      filter: "a lower bound the session outlived but the text did not",
      args: { after: new Date(NOW - 500 * MINUTE - 1_500).toISOString() },
      over: { said: [{ thought: "a token bucket" }, ...chatter(3)] },
    },
    { filter: "until", args: { until: "20h" } },
  ])("keeps $filter over a session whose text matches", async ({ args, over, current }) => {
    const other: Spec = { id: "s-other", ago: 1, dir: OTHER_DIR, said: chatter(1) };
    const h = harness(holder("s-hold", 500, over as Partial<Spec> | undefined), other);
    const tool = await recallOver(h);
    expect(opened(await run(tool, { query: "token bucket" }))).toContain("s-hold");
    const ctx = makeContext({ sessionID: current ?? "s-elsewhere" }).ctx;
    const out = await run(tool, { query: "token bucket", ...args }, ctx);
    expect(out.ok).toBe(true);
    expect(found(out)).not.toContain("s-hold");
    expect(out.incomplete?.example?.sessions ?? []).not.toContain("s-hold");
  });

  it("caps the current session's relatives at their share of the slots", async () => {
    const h = harness(
      { id: "s-cur", ago: 1, said: chatter(1) },
      ...[1, 2, 3, 4].map((i) => holder(`s-kid${i}`, 10 + i, { parent: "s-cur" })),
      ...decoys(3),
    );
    const tool = await recallOver(h, { drillSessions: 4 });
    const ctx = makeContext({ sessionID: "s-cur" }).ctx;
    const out = await run(tool, { query: "token bucket" }, ctx);
    expect(opened(out).filter((id) => id.startsWith("s-kid"))).toHaveLength(2);
    expect(opened(out).filter((id) => id.startsWith("s-decoy"))).toHaveLength(2);
  });

  it("spends no slot on a session the search leaves out", async () => {
    const h = harness(
      holder("s-hold2", 900),
      holder("s-hold1", 5, { title: "token bucket" }),
      ...decoys(2),
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    const args = { query: "token bucket" };
    expect(opened(await run(tool, args))).toEqual(["s-hold1"]);
    expect(opened(await run(tool, { ...args, excludeSessionID: "s-hold1" }))).toEqual(["s-hold2"]);
  });

  it("spends no slot on a session that holds the text only outside the time bounds", async () => {
    // s-late was created before the bound and says it after.
    const late = holder("s-late", 5, { said: [...chatter(3), { thought: "a token bucket" }] });
    const h = harness(holder("s-within", 900), late, ...decoys(2));
    const tool = await recallOver(h, { drillSessions: 1 });
    const args = { query: "token bucket" };
    expect(opened(await run(tool, args))).toEqual(["s-late"]);
    const before = new Date(NOW - 5 * MINUTE - 500).toISOString();
    expect(opened(await run(tool, { ...args, before }))).toEqual(["s-within"]);
  });

  it("keeps a slot for the relative that holds the text over relatives that rank on its words", async () => {
    // The family may take two of the three slots, and three relatives rank
    // above s-kid.
    const h = harness(
      { id: "s-cur", ago: 1, said: chatter(1) },
      ...decoys(3).map((spec) => ({ ...spec, parent: "s-cur" })),
      { id: "s-out", title: "bucket", ago: 50, said: chatter(1) },
      holder("s-kid", 900, { parent: "s-cur" }),
    );
    const tool = await recallOver(h, { drillSessions: 3 });
    const ctx = makeContext({ sessionID: "s-cur" }).ctx;
    const ids = opened(await run(tool, { query: "token bucket" }, ctx));
    expect(ids).toEqual(expect.arrayContaining(["s-kid", "s-out"]));
    expect(ids.filter((id) => id.startsWith("s-decoy"))).toHaveLength(1);
  });

  it("does not count a relative's own prompt as text it holds", async () => {
    const kid: Spec = {
      id: "s-kid",
      title: "token bucket",
      parent: "s-cur",
      ago: 5,
      said: [{ user: "find the token bucket" }, ...chatter(1)],
    };
    const h = harness({ id: "s-cur", ago: 1, said: chatter(1) }, kid, holder("s-hold", 900));
    const tool = await recallOver(h, { drillSessions: 1 });
    const args = { query: "token bucket" };
    const ctx = makeContext({ sessionID: "s-cur" }).ctx;
    const out = await run(tool, args, ctx);
    expect(opened(out)).toEqual(["s-hold"]);
    // It holds the text all the same, so the notice names it.
    expect(out.incomplete?.example).toEqual({ sessions: ["s-kid"] });
    // For a session that is no relative of the caller the prompt counts.
    expect(opened(await run(tool, args))).toEqual(["s-kid"]);
  });

  it("finds a name written in camelCase beside one written in lower case", async () => {
    // Another token fills the one place in each card's inventory, so only the
    // slim index holds the name.
    const spelled = (name: string): Said[] => [
      { reply: "other_token other_token" },
      { thought: `the ${name} cache` },
    ];
    const h = harness(
      holder("s-lower", 5, { said: spelled("ratelimit") }),
      ...decoys(4),
      holder("s-camel", 1_000, { said: spelled("rateLimit") }),
    );
    const tool = await recallOver(h, { drillSessions: 3, inventoryTokens: 1 });
    const out = await run(tool, { query: "ratelimit" });
    const reached = [...found(out), ...((out.incomplete?.example?.sessions as string[]) ?? [])];
    expect(new Set(reached)).toEqual(new Set(["s-lower", "s-camel"]));
  });

  it("keeps a sibling folder's session out when a directory is given with project scope", async () => {
    const h = harness(
      { id: "s-app", dir: `${PROJECT_DIR}/app`, ago: 5, said: chatter(1) },
      holder("s-lib", 900, { dir: `${PROJECT_DIR}/lib` }),
    );
    const tool = await recallOver(h);
    const args = { query: "token bucket", scope: "project" };
    expect(opened(await run(tool, args))).toContain("s-lib");
    const out = await run(tool, { ...args, directory: `${PROJECT_DIR}/app` });
    expect(opened(out)).not.toContain("s-lib");
    expect(out.incomplete?.example?.sessions ?? []).not.toContain("s-lib");
  });

  it("applies title to the sessions the index adds to a smart search", async () => {
    const h = harness(...decoys(1), holder("s-hold", 900));
    const tool = await recallOver(h);
    const args = { query: "token bucket", match: "smart" };
    expect(opened(await run(tool, args))).toContain("s-hold");
    expect(opened(await run(tool, { ...args, title: "bucket" }))).toEqual(["s-decoy0"]);
  });
});

describe("a deep sweep with a title filter", () => {
  it.each([
    { how: "a project and a time range", scope: { project: true, since: "7d" } },
    { how: "a sessions list", scope: { sessions: ["s-a", "s-b"] } },
  ])("sweeps only the sessions whose title matches ($how)", async ({ scope }) => {
    const said: Said[] = [{ output: "zorblat" }];
    const h = harness(
      { id: "s-a", title: "Release notes", ago: 5, said },
      { id: "s-b", title: "Billing", ago: 6, said },
    );
    const tool = await recallOver(h);
    const args = { query: "zorblat", deep: true, ...scope };
    expect(found(await run(tool, args))).toEqual(["s-a", "s-b"]);
    const out = await run(tool, { ...args, title: "release" });
    expect(opened(out)).toEqual(["s-a"]);
    expect(out.coverage?.limitedBy).toContain("title");
  });
});

describe("what an exact search says it left unread", () => {
  /** A newer session that takes the one slot, then one whose tool output
   *  holds the needle. */
  const hidden = (): Spec[] => [
    { id: "s-new", ago: 1, said: chatter(1) },
    { id: "s-out", ago: 3 * 24 * 60, said: [{ output: "zorblat" }, ...chatter(1)] },
  ];

  it.each([
    { given: {}, example: { since: "7d", project: true, deep: true } },
    { given: { scope: "project" }, example: { since: "7d", deep: true } },
    { given: { project: true, last: "5d" }, example: { deep: true } },
    { given: { directory: PROJECT_DIR }, example: { since: "7d", deep: true } },
    { given: { scope: "global", since: "6d" }, example: { project: true, deep: true } },
  ])("names a deep sweep that works with $given", async ({ given, example }) => {
    const tool = await recallOver(harness(...hidden()), { drillSessions: 1 });
    const args = { query: "zorblat", type: "tool", ...given };
    const out = await run(tool, args);
    expect(out.results).toEqual([]);
    expect(out.incomplete?.reason).toMatch(
      /^Opened 1 of the 2 sessions in scope\. The index finds the text in no other/,
    );
    expect(out.incomplete?.example).toEqual(example);
    const deep = await run(tool, { ...args, ...out.incomplete?.example });
    expect(found(deep)).toEqual(["s-out"]);
    expect(deep).not.toHaveProperty("incomplete");
  });

  it("bounds the sweep a week below the search's own upper bound", async () => {
    const [newer, output] = hidden();
    const h = harness({ ...newer!, ago: 25 * 24 * 60 }, { ...output!, ago: 26 * 24 * 60 });
    const tool = await recallOver(h, { drillSessions: 1 });
    const args = { query: "zorblat", type: "tool", before: new Date(NOW - 20 * DAY).toISOString() };
    const out = await run(tool, args);
    expect(out.incomplete?.example).toEqual({
      after: new Date(NOW - 27 * DAY).toISOString(),
      project: true,
      deep: true,
    });
    expect(found(await run(tool, { ...args, ...out.incomplete?.example }))).toEqual(["s-out"]);
  });

  it.each([
    { how: "sessionID", args: { sessionID: "s-a" }, ctx: outside() },
    {
      how: "scope session",
      args: { scope: "session" },
      ctx: makeContext({ sessionID: "s-a" }).ctx,
    },
    { how: "a list of one", args: { sessions: ["s-a"] }, ctx: outside() },
  ])("reports one session cut by its budget, and the rest is reachable ($how)", async (c) => {
    const h = harness({ id: "s-a", ago: 5, said: [{ output: "zorblat" }, ...chatter(4, 200)] });
    const tool = await recallOver(h, { drillPageMessages: 1, drillCharsPerSession: 300 });
    const args = { query: "zorblat", ...c.args };
    const out = await run(tool, args, c.ctx);
    expect(out.results).toEqual([]);
    expect(out.incomplete?.reason).toMatch(/^Reading stopped after 2 messages of this session/);
    expect(out.incomplete?.example).toEqual({ sessionID: "s-a", deep: true });
    expect(out.nearMisses?.[0]?.reason).toBe("Only 2 of its messages were read, and none matched.");
    // It comes before the coverage, where a cut-off reader still sees it.
    const keys = Object.keys(out);
    expect(keys.indexOf("incomplete")).toBeLessThan(keys.indexOf("coverage"));
    expect(found(await run(tool, { ...args, ...out.incomplete?.example }, c.ctx))).toEqual(["s-a"]);
  });

  it("says so beside a result when the text may start inside a longer word elsewhere", async () => {
    const h = harness(
      { id: "s-new", ago: 1, said: [{ user: "zorblat" }] },
      { id: "s-old", ago: 60, said: [{ thought: "the prezorblat step" }] },
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    const out = await run(tool, { query: "orblat" });
    expect(found(out)).toEqual(["s-new"]);
    expect(out.incomplete?.reason).toMatch(/^Opened 1 of the 2 sessions in scope\. The index/);
    const deep = await run(tool, { query: "orblat", ...out.incomplete?.example });
    expect(found(deep)).toEqual(["s-new", "s-old"]);
  });

  it("says so beside a result when the index holds the text in no other session", async () => {
    const h = harness(
      { id: "s-new", ago: 1, said: [{ user: "zorblat" }] },
      { id: "s-old", ago: 60, said: [{ output: "zorblat" }] },
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    const out = await run(tool, { query: "zorblat" });
    expect(found(out)).toEqual(["s-new"]);
    expect(out.incomplete?.reason).toMatch(/^Opened 1 of the 2 sessions in scope\./);
    const deep = await run(tool, { query: "zorblat", ...out.incomplete?.example });
    expect(found(deep)).toEqual(["s-new", "s-old"]);
  });

  it("names a selected session the query's budget ended before", async () => {
    const h = harness(
      ...["s-1", "s-2"].map((id, i): Spec => ({
        id,
        ago: i + 1,
        said: [{ thought: "zorblat" }, ...chatter(1, 200)],
      })),
    );
    const tool = await recallOver(h, { drillCharsPerQuery: 100 });
    const out = await run(tool, { query: "zorblat" });
    const [read] = found(out);
    const left = read === "s-1" ? "s-2" : "s-1";
    expect(stops(out)).toEqual({ [read!]: "end", [left]: "queryBudget" });
    expect(out.incomplete?.reason).toBe(
      "Opened 1 of the 2 sessions in scope. The index finds this text in 1 more.",
    );
    expect(out.incomplete?.example).toEqual({ sessions: [left] });
    expect(found(await run(tool, { query: "zorblat", ...out.incomplete?.example }))).toEqual([
      left,
    ]);
  });

  it("names an opened session with more matching messages than the hundred looked up", async () => {
    // Every match but the oldest is by an author the search leaves out, and
    // the newest message ends the walk.
    const search = async (first: Said, replies: number) => {
      const matches = Array.from({ length: replies }, (): Said => ({ reply: "zorblat" }));
      const said: Said[] = [first, ...matches, ...chatter(1, 5_000)];
      const tool = await recallOver(harness({ id: "s-a", ago: 5, said }), {
        drillPageMessages: 1,
        drillCharsPerSession: 2_000,
      });
      const args = { query: "zorblat", role: "user" };
      const out = await run(tool, args);
      expect(out.results).toEqual([]);
      expect(stops(out)).toEqual({ "s-a": "sessionBudget" });
      return {
        incomplete: out.incomplete,
        deep: () => run(tool, { ...args, ...out.incomplete?.example }),
      };
    };
    const all = await search({ user: "hello" }, 100);
    expect(all.incomplete?.reason).toBe(
      "Every session in scope was opened, but 1 of the 1 only in part.",
    );
    const more = await search({ user: "zorblat" }, 100);
    expect(more.incomplete?.reason).toBe(
      "Every session in scope was opened. In 1 of them the index finds more matches than were looked up, and reading stopped before the end.",
    );
    expect(more.incomplete?.example).toEqual({ sessions: ["s-a"], deep: true });
    expect((await more.deep()).results.map((r) => r.messageID)).toEqual(["s-a-m0"]);
  });

  it("names every opened session whose share of the fetches left matches behind", async () => {
    // Under the hundred the index lists, over each one's share of them.
    const ids = ["s-1", "s-2", "s-3"];
    const specs = ids.map((id, i): Spec => {
      const replies = Array.from({ length: 60 }, (): Said => ({ reply: "zorblat" }));
      return { id, ago: i + 1, said: [...replies, ...chatter(1, 5_000)] };
    });
    const tool = await recallOver(harness(...specs), {
      drillPageMessages: 1,
      drillCharsPerSession: 2_000,
    });
    const out = await run(tool, { query: "zorblat", role: "user" });
    expect(out.incomplete?.reason).toMatch(/^Every session .* In 3 of them the index finds more /);
    expect(new Set(out.incomplete?.example?.sessions as string[])).toEqual(new Set(ids));
  });

  it.each([
    { how: "a text without a word", args: { query: "=>" } },
    { how: "a pattern that lists no texts", args: { query: "zorbl?at", match: "regex" } },
  ])("claims nothing about the index for $how", async ({ args }) => {
    const tool = await recallOver(harness(...hidden()), { drillSessions: 1 });
    const out = await run(tool, args);
    expect(out.incomplete?.reason).toBe("Opened 1 of the 2 sessions in scope.");
  });

  it("leaves unfetched matches out of the notice when the session is a result already", async () => {
    const matches = Array.from({ length: 30 }, (): Said => ({ thought: "zorblat" }));
    const h = harness({ id: "s-a", ago: 5, said: [...matches, ...chatter(1, 5_000)] });
    const tool = await recallOver(h, { drillPageMessages: 1, drillCharsPerSession: 2_000 });
    const out = await run(tool, { query: "zorblat", group: "session", results: 10 });
    expect(found(out)).toEqual(["s-a"]);
    expect(out.incomplete?.reason).toMatch(/^Every session in scope was opened, but 1 of the 1 /);
  });

  it("warns that its example covers less than an empty global search did", async () => {
    const [newer, output] = hidden();
    const tool = await recallOver(harness(newer!, { ...output!, ago: 30 * 24 * 60 }), {
      drillSessions: 1,
    });
    const args = { query: "zorblat", scope: "global" };
    const out = await run(tool, args);
    expect(out.results).toEqual([]);
    expect(out.incomplete?.action).toMatch(
      /The example covers only this project and the last 7 days\.$/,
    );
    const deep = await run(tool, { ...args, ...out.incomplete?.example });
    expect(deep.ok).toBe(true);
    expect(deep.results).toEqual([]);
  });

  it.each([
    { given: { scope: "project" }, covers: "the last 7 days" },
    { given: { since: "6d" }, covers: "this project" },
    {
      given: { directory: PROJECT_DIR, before: new Date(NOW).toISOString() },
      covers: "the 7 days up to your upper bound",
    },
    {
      given: { directory: PROJECT_DIR, fallback: true, since: "6d" },
      covers: "that directory",
    },
    { given: { scope: "project", since: "6d" }, covers: undefined },
    { given: { directory: PROJECT_DIR, since: "6d" }, covers: undefined },
  ])("says what the example covers of a search with $given", async ({ given, covers }) => {
    const tool = await recallOver(harness(...hidden()), { drillSessions: 1 });
    const out = await run(tool, { query: "zorblat", ...given });
    if (covers === undefined) {
      expect(out.incomplete?.action).toMatch(/ with deep:true to sweep them all\.$/);
      expect(out.incomplete?.example).toEqual({ deep: true });
    } else {
      expect(out.incomplete?.action).toContain(`The example covers only ${covers}.`);
    }
  });

  it("names a deep sweep without a caller directory only when the call filters by one", async () => {
    const tool = await recallOver(harness(...hidden()), { drillSessions: 1 });
    const ctx = makeContext({ sessionID: "s-elsewhere", directory: undefined }).ctx;
    const args = { query: "zorblat", type: "tool" };
    const out = await run(tool, args, ctx);
    expect(out.incomplete?.reason).toMatch(/^Opened 1 of the 2 sessions in scope/);
    expect(out.incomplete?.action).not.toContain("deep");
    expect(out.incomplete).not.toHaveProperty("example");

    const filtered = { ...args, directory: PROJECT_DIR };
    const cut = await run(tool, filtered, ctx);
    expect(cut.incomplete?.example).toEqual({ since: "7d", deep: true });
    const deep = await run(tool, { ...filtered, ...cut.incomplete?.example }, ctx);
    expect(found(deep)).toEqual(["s-out"]);
  });

  it("names the sessions an open search opened only in part", async () => {
    const h = harness(
      { id: "s-a", ago: 5, said: [{ output: "zorblat" }, ...chatter(4, 200)] },
      { id: "s-b", ago: 6, said: chatter(1) },
    );
    const tool = await recallOver(h, { drillPageMessages: 1, drillCharsPerSession: 100 });
    const out = await run(tool, { query: "zorblat" });
    expect(out.incomplete?.reason).toBe(
      "Every session in scope was opened, but 1 of the 2 only in part.",
    );
    expect(out.incomplete?.example).toEqual({ sessions: ["s-a"], deep: true });
    expect(found(await run(tool, { query: "zorblat", ...out.incomplete?.example }))).toEqual([
      "s-a",
    ]);
  });

  it("says the index does not tell authors apart when the search keeps only some", async () => {
    const holders = [1, 2, 3].map((i): Spec => ({
      id: `s-${i}`,
      ago: i,
      said: [{ user: "hi" }, { reply: "zorblat" }],
    }));
    const tool = await recallOver(harness(...holders), { drillSessions: 1 });
    const says = (out: SearchOutput) => out.incomplete?.reason.includes("does not say who wrote");
    expect(says(await run(tool, { query: "zorblat" }))).toBe(false);
    expect(says(await run(tool, { query: "zorblat", role: "user" }))).toBe(true);
    expect(says(await run(tool, { query: "zorblat", authorship: "human" }))).toBe(true);
  });

  it.each([
    { when: "everything in scope was read", args: {}, limits: {} },
    { when: "the search is smart", args: { match: "smart" }, limits: { drillSessions: 1 } },
    { when: "the search is fuzzy", args: { match: "fuzzy" }, limits: { drillSessions: 1 } },
  ])("says nothing when $when", async ({ args, limits }) => {
    const tool = await recallOver(harness(...hidden()), limits);
    const out = await run(tool, { query: "zorblat", ...args });
    expect(out.ok).toBe(true);
    expect(out).not.toHaveProperty("incomplete");
  });

  it("says nothing on a full page of results", async () => {
    const h = harness(
      ...[1, 2, 3].map((i): Spec => ({ id: `s-${i}`, ago: i, said: [{ user: "zorblat" }] })),
    );
    const tool = await recallOver(h, { drillSessions: 1 });
    expect(await run(tool, { query: "zorblat", results: 1 })).not.toHaveProperty("incomplete");
    expect(await run(tool, { query: "zorblat", results: 5 })).toHaveProperty("incomplete");
  });

  it("says nothing, and calls near misses card searches, when history is unavailable", async () => {
    const h = harness({ id: "s-a", ago: 1, said: [{ user: "hello" }] }, ...hidden());
    const limits = { ...TEST_LIMITS, drillSessions: 1 };
    const { deps, cleanup } = await makeRecallDeps(h, limits);
    cleanups.push(cleanup);
    const source = createUnavailableSource("v2-sqlite", "cannot open the database");
    const drill = createDrill({ source, gate: deps.gate, limits });
    const tool = search(source, true, limits, { ...deps, drill });
    const out = await run(tool, { query: "zorblat" });
    expect(out.ok).toBe(true);
    expect(out).not.toHaveProperty("incomplete");
    expect(out.nearMisses?.[0]?.reason).toMatch(/^Only its card /);
  });

  it("leaves out the suggestions that read its result as an absence", async () => {
    const suggested = (out: SearchOutput) => out.suggestions?.map((s) => s.reason) ?? [];
    const args = { query: "zorblat", type: "tool" };
    const cut = await run(await recallOver(harness(...hidden()), { drillSessions: 1 }), args);
    expect(cut.incomplete).toBeDefined();
    expect(suggested(cut).join("\n")).not.toMatch(/Literal search found|searched\./);
    const [only] = hidden();
    const whole = await run(await recallOver(harness(only!)), args);
    expect(whole.incomplete).toBeUndefined();
    expect(suggested(whole)).toEqual(
      expect.arrayContaining(["Literal search found no hits.", "Only 1 session was searched."]),
    );
    expect(whole.nearMisses?.[0]?.reason).toMatch(/^Everything in it .* was read/);
  });

  it("reads the same whether optional arguments are omitted, mistyped or given their defaults", async () => {
    const tool = await recallOver(harness(...hidden()), { drillSessions: 1 });
    const given = await run(tool, { query: "zorblat" });
    expect(given.incomplete).toBeDefined();
    const mistyped = {
      match: 7,
      role: 7,
      type: null,
      sessions: "s-out",
      sessionID: 7,
      sessionLimit: "1",
      deep: "yes",
      deepCursor: 7,
      project: 7,
      results: "3",
    };
    for (const raw of [{}, mistyped]) {
      const out = await runToolRaw<SearchOutput>(tool, { query: "zorblat", ...raw }, outside());
      expect(opened(out)).toEqual(opened(given));
      expect(out.results.map((r) => r.partID)).toEqual(given.results.map((r) => r.partID));
      expect(out.incomplete).toEqual(given.incomplete);
    }
  });
});

describe("text an exact search read but did not test", () => {
  const cutWarning = (out: SearchOutput) => out.warnings?.findIndex((w) => /too large/.test(w));

  /** Mark messages as cut short by the read, as a source does with one too
   *  large for a page. */
  function cutShort(h: FakeHarness, ids: string[]): void {
    const { source } = h;
    h.source = {
      ...source,
      messagePage: async (o) => {
        const page = await source.messagePage(o);
        const partial = { nextOrdinal: 1, omittedParts: 1, omittedBytes: 9_000 };
        const items = page.items.map((m) => (ids.includes(m.info.id) ? { ...m, partial } : m));
        return { ...page, items };
      },
    };
  }

  it.each([
    { how: "a named session", args: { sessionID: "s-a" } },
    { how: "a deep sweep", args: { sessions: ["s-a"], deep: true } },
  ])(
    "names a message too large to read whole, ahead of other warnings ($how)",
    async ({ args }) => {
      const h = harness({ id: "s-a", ago: 5, said: chatter(2) });
      cutShort(h, ["s-a-m1"]);
      const tool = await recallOver(h);
      // A window beyond the limit warns as well.
      const out = await run(tool, { query: "zorblat", window: 99, ...args });
      expect(out.warnings!.length).toBeGreaterThan(1);
      expect(cutWarning(out)).toBe(0);
      expect(out.warnings![0]).toMatch(/^1 message was .* recall_get reads on: s-a-m1 in s-a\.$/);
      expect(out.nearMisses?.[0]?.reason).toMatch(/^It was read except for the rest of 1 message /);
      expect(out.coverage?.sessionStops?.sessions[0]).not.toHaveProperty("cutMessages");
    },
  );

  it("names three of several, and none on a full page or a smart search", async () => {
    const h = harness({ id: "s-a", ago: 5, said: [...chatter(4), { user: "zorblat" }] });
    cutShort(
      h,
      [0, 1, 2, 3].map((i) => `s-a-m${i}`),
    );
    const tool = await recallOver(h);
    const args = { query: "zorblat", sessionID: "s-a" };
    const out = await run(tool, args);
    expect(out.warnings![0]).toMatch(/^4 messages were /);
    expect(out.warnings![0]!.match(/ in s-a/g)).toHaveLength(3);
    expect(cutWarning(await run(tool, { ...args, results: 1 })) ?? -1).toBe(-1);
    expect(cutWarning(await run(tool, { ...args, match: "smart" })) ?? -1).toBe(-1);
  });

  it.each([
    { how: "a literal search", args: { sessionID: "s-a" } },
    { how: "a regex search", args: { sessionID: "s-a", match: "regex" } },
    { how: "a deep sweep", args: { sessions: ["s-a"], deep: true } },
  ])("says that matching was too slow, and calls no session a miss ($how)", async ({ args }) => {
    const tool = await recallOver(harness({ id: "s-a", ago: 5, said: chatter(2) }));
    const search = { query: "zorblat", ...args };
    expect((await run(tool, search)).nearMisses).toHaveLength(1);
    // Every reading of the clock is ten seconds after the last.
    let now = performance.now();
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 10_000));
    try {
      const out = await run(tool, search);
      expect(out.warnings?.[0]).toMatch(/^Matching was too slow to test all the text /);
      expect(out).not.toHaveProperty("nearMisses");
    } finally {
      clock.mockRestore();
    }
  });
});

describe("incompleteSearch", () => {
  const target = (
    sessionId: string,
    stop: DrillTargetStats["stop"],
    fetched = 1,
  ): DrillTargetStats => ({ sessionId, fetched, candidate: fetched, eligible: fetched, stop });
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `s-${i}`);
  const open = {
    kind: "open",
    inScope: ["s-a", "s-b"],
    matching: [],
    heldBack: [],
    byAuthor: false,
    indexTested: false,
  } as const;

  it("leaves a session that failed to load to the load errors", () => {
    const targets = [target("s-a", "loadError", 0), target("s-b", "end")];
    expect(incompleteSearch({ kind: "named", unopened: [] }, targets)).toBeUndefined();
    expect(incompleteSearch({ ...open, matching: ["s-a"] }, targets)).toBeUndefined();
  });

  it("counts a session as opened by what was read of it", () => {
    const of = (stop: DrillTargetStats["stop"], fetched: number) =>
      incompleteSearch(open, [target("s-a", "end"), target("s-b", stop, fetched)])?.reason;
    expect(of("queryBudget", 0)).toBe("Opened 1 of the 2 sessions in scope.");
    expect(of("queryBudget", 1)).toMatch(/^Every session in scope was opened, but 1 of the 2 /);
    // One with nothing in the time window ends without a read.
    expect(of("end", 0)).toBeUndefined();
  });

  it("does not hold back matches of a session read to its end", () => {
    const scope = { ...open, heldBack: ["s-a", "s-b"] };
    const targets = [target("s-a", "end"), target("s-b", "anchor")];
    expect(incompleteSearch(scope, targets)?.example).toEqual({ sessions: ["s-b"], deep: true });
  });

  it("names no more sessions than a search accepts", () => {
    const named = incompleteSearch({ kind: "named", unopened: ids(150) }, []);
    expect(named?.example?.sessions).toEqual(ids(100));
    const indexed = incompleteSearch({ ...open, matching: ids(150) }, []);
    expect(indexed?.example?.sessions).toEqual(ids(100));
  });

  it("says that the index finds the text in no other session only when it tested every row", () => {
    const of = (indexTested: boolean) =>
      incompleteSearch({ ...open, indexTested }, [target("s-a", "end")])?.reason;
    expect(of(false)).toBe("Opened 1 of the 2 sessions in scope.");
    expect(of(true)).toMatch(/ The index finds the text in no other, but /);
  });
});

describe("sessionLimit above what one search opens", () => {
  const lowered = (out: SearchOutput) => out.warnings?.some((w) => w.includes("was lowered to 2"));

  it("warns only when more sessions were there to open", async () => {
    const specs = [1, 2, 3].map((i): Spec => ({
      id: `s-${i}`,
      ago: i,
      said: [{ user: "zorblat" }],
    }));
    const three = await recallOver(harness(...specs), { drillSessions: 2 });
    const args = { query: "zorblat", sessionLimit: 9 };
    expect(lowered(await run(three, args))).toBe(true);
    expect(lowered(await run(three, { ...args, sessions: ["s-1", "s-2", "s-3"] }))).toBe(true);
    expect(lowered(await run(three, { ...args, sessions: ["s-1", "s-2"] }))).toBeFalsy();
    expect(lowered(await run(three, { ...args, sessionLimit: 2 }))).toBeFalsy();
    const two = await recallOver(harness(...specs.slice(0, 2)), { drillSessions: 2 });
    expect(lowered(await run(two, args))).toBeFalsy();
  });
});

describe("context expansion of a hit it cannot reach", () => {
  it("names the hit in warnings instead of leaving it out silently", async () => {
    // Past the 200 messages a source without cursors is walked for.
    const h = harness({ id: "s-a", ago: 5, said: [{ user: "zorblat" }, ...chatter(220)] });
    const tool = await recallOver(h);
    const out = await run(tool, { query: "zorblat", sessionID: "s-a", expand: "context" });
    expect(found(out)).toEqual(["s-a"]);
    expect(out.expanded).toBeUndefined();
    expect(out.warnings?.join("\n")).toMatch(
      /Expansion skipped result 1: Message s-a-m0 is not among the newest 200 messages/,
    );
  });
});
