import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../src/host/opencode-v1-types.js";
import type { ErrorOutput, SearchOutput } from "../src/types.js";
import { TEST_LIMITS, makeFakeHarness, makeRecallDeps, runTool } from "./helpers.js";
import { search } from "../src/search.js";
import {
  compileRegex,
  regexFirstIndex,
  regexSnippet,
  regexTexts,
  MAX_REGEX_PATTERN_CHARS,
} from "../src/regex.js";
import { looksLikeRegex, classifyQuery } from "../src/route.js";

let sharedTool: ToolDefinition;
let cleanup: () => void = () => {};
beforeAll(async () => {
  const h = makeFakeHarness();
  const { deps, cleanup: c } = await makeRecallDeps(h);
  cleanup = c;
  sharedTool = search(h.source, true, TEST_LIMITS, deps);
});
afterAll(() => cleanup());

function recallTool() {
  return sharedTool;
}

// ── R5b regex mode ────────────────────────────────────────────────────

describe("recall regex mode", () => {
  it("matches a pattern across tool/text content", async () => {
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "Unauthorized|permission denied",
      match: "regex",
      scope: "global",
      results: 10,
    });
    expect(out.matchMode).toBe("regex");
    expect(out.results.length).toBeGreaterThan(0);
  });

  it("anchors and character classes work", async () => {
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "rate.?[Ll]imit",
      match: "regex",
      scope: "project",
      results: 10,
    });
    expect(out.results.length).toBeGreaterThan(0);
  });

  it("returns a clear error for an invalid pattern", async () => {
    const out = await runTool<ErrorOutput>(recallTool(), {
      query: "rate(limit",
      match: "regex",
    });
    expect(out.ok).toBe(false);
    expect(out.error).toContain("Invalid regex");
  });

  it("finds nothing for a non-matching pattern without throwing", async () => {
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "zzz_no_such_token_\\d{9}",
      match: "regex",
      scope: "global",
    });
    expect(out.ok).toBe(true);
    expect(out.results).toEqual([]);
  });

  it("respects group:session in regex mode", async () => {
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "cache",
      match: "regex",
      scope: "global",
      group: "session",
      results: 10,
    });
    expect(out.group).toBe("session");
    // grouped: at most one result per session.
    const ids = out.results.map((r) => r.sessionID);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("regex helpers", () => {
  it("compiles case-insensitive global patterns", () => {
    const c = compileRegex("Foo");
    expect(c.ok).toBe(true);
    if (c.ok) {
      expect(c.re.flags).toContain("i");
      expect(c.re.flags).toContain("g");
    }
  });

  it("rejects empty and oversized patterns", () => {
    expect(compileRegex("").ok).toBe(false);
    expect(compileRegex("a".repeat(MAX_REGEX_PATTERN_CHARS + 1)).ok).toBe(false);
  });

  it("rejects invalid patterns with a message", () => {
    const c = compileRegex("(unclosed");
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.error).toContain("Invalid regex");
  });

  it("snippets center on the first match", () => {
    const c = compileRegex("needle");
    if (c.ok) {
      const snip = regexSnippet(c.re, "aaaa needle bbbb", 12);
      expect(snip).toContain("needle");
    }
  });

  it("does not leak regex lastIndex across calls", () => {
    const c = compileRegex("x");
    if (c.ok) {
      // Same regex object reused; global flag would advance lastIndex if not reset.
      const a = regexSnippet(c.re, "x first", 10);
      const b = regexSnippet(c.re, "x second", 10);
      expect(a).toContain("x");
      expect(b).toContain("x");
    }
  });
});

describe("matching a pattern in a text longer than one piece", () => {
  /** Characters matched at once while a pattern's speed is unknown. */
  const PIECE = 50_000;
  const compiled = (pattern: string): RegExp => {
    const result = compileRegex(pattern);
    if (!result.ok) throw new Error(result.error);
    return result.re;
  };
  /** `length` filler characters with `text` written over them at `at`. */
  const filled = (length: number, at: number, text: string): string =>
    "-".repeat(at) + text + "-".repeat(length - at - text.length);

  it.each([
    { what: "a match in the first piece", pattern: "needle", at: 10, text: "needle" },
    { what: "a match across a boundary", pattern: "needle", at: PIECE - 3, text: "needle" },
    { what: "a match at the end", pattern: "needle$", at: 3 * PIECE - 6, text: "needle" },
    {
      what: "a long lazy span across a boundary",
      pattern: String.raw`BEGIN[\s\S]*?END`,
      at: PIECE - 2_000,
      text: `BEGIN${"\n".repeat(3_000)}END`,
    },
    {
      what: "a match whose lookbehind lies before a boundary",
      pattern: "(?<=foo)bar",
      at: PIECE - 3,
      text: "foobar",
      index: PIECE,
    },
    {
      what: "no match that text before a boundary rules out",
      pattern: String.raw`(?<!foo)bar|\bbar|^bar`,
      at: PIECE - 3,
      text: "foobar",
      index: -1,
    },
    {
      what: "no long match that only a cut would end",
      pattern: "x.*b$",
      at: 3_000,
      text: `x${"-".repeat(PIECE - 3_002)}bc`,
      index: -1,
    },
  ])("finds $what, with time left or no deadline", ({ pattern, at, text, index = at }) => {
    const whole = filled(3 * PIECE, at, text);
    expect(regexFirstIndex(compiled(pattern), whole)).toBe(index);
    const deadline = { at: Number.POSITIVE_INFINITY, untested: false };
    expect(regexFirstIndex(compiled(pattern), whole, deadline)).toBe(index);
    expect(deadline.untested).toBe(false);
  });

  describe("when the time a pattern takes is known", () => {
    /** Match `pattern` in four pieces of text holding "needle" at `at`. The
     *  attempts take `costs` ms in turn, the last one repeating, of a clock
     *  that starts at 0, with 100 ms to finish. */
    function timed(pattern: string, at: number, costs: number[]) {
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      const re = compiled(pattern);
      const lengths: number[] = [];
      const exec = re.exec.bind(re);
      re.exec = (text) => {
        now += costs[Math.min(lengths.length, costs.length - 1)]!;
        lengths.push(text.length);
        return exec(text);
      };
      const text = filled(4 * PIECE, at, "needle").slice(0, -10) + "-real-----";
      const deadline = { at: 100, untested: false };
      try {
        const index = regexFirstIndex(re, text, deadline);
        return { index, untested: deadline.untested, longest: Math.max(...lengths) };
      } finally {
        clock.mockRestore();
      }
    }
    const UNTESTED = { index: -1, untested: true, longest: PIECE };
    const tested = (index: number) => ({ index, untested: false, longest: 4 * PIECE });

    it("leaves the text untested when the whole would take too long, whatever a piece holds", () => {
      for (const at of [10, 2 * PIECE + 10, PIECE - 3]) {
        expect(timed("needle", at, [40])).toEqual(UNTESTED);
      }
    });

    it("matches the whole text when that fits before the deadline", () => {
      expect(timed("needle", PIECE - 3, [5])).toEqual(tested(PIECE - 3));
    });

    it("stops measuring at the first match that touches no cut", () => {
      // Another piece would take the time the whole text needs.
      expect(timed("needle", 10, [5, 90])).toEqual(tested(10));
    });

    it.each([
      { edge: "start", pattern: "^needle", at: PIECE, quick: [1, 1] },
      { edge: "end", pattern: "needle$", at: PIECE - 6, quick: [1] },
    ])(
      "never takes a match that only the cut at a piece's $edge makes, nor stops measuring there",
      ({ pattern, at, quick }) => {
        expect(timed(pattern, at, [40])).toEqual(UNTESTED);
        expect(timed(pattern, at, [5])).toEqual(tested(-1));
        expect(timed(`${pattern}|real`, at, [5])).toEqual(tested(4 * PIECE - 9));
        expect(timed(pattern, at, [...quick, 60])).toEqual(UNTESTED);
      },
    );
  });

  it("leaves a short text untested once its deadline is past", () => {
    const deadline = { at: performance.now() - 1, untested: false };
    expect(regexFirstIndex(compiled("needle"), "needle", deadline)).toBe(-1);
    expect(deadline.untested).toBe(true);
  });
});

describe("the texts a pattern of alternatives lists", () => {
  it.each([
    ["foo", ["foo"]],
    ["foo|bar baz|foo", ["foo", "bar baz"]],
    ["(foo|bar)", ["foo", "bar"]],
    [String.raw`\b(?:foo|bar)\b`, ["foo", "bar"]],
    ["^(foo|bar)$", ["foo", "bar"]],
    [String.raw`^foo$|\bbar\b`, ["foo", "bar"]],
    [String.raw`src\/a\.ts|call\(x\)|a\|b`, ["src/a.ts", "call(x)", "a|b"]],
    ["store.ts", ["store.ts"]],
  ])("lists the alternatives of %s", (pattern, texts) => {
    expect(regexTexts(pattern)).toEqual(texts);
  });

  it.each([
    "fo+",
    "fo*|bar",
    "colou?r",
    "[ab]c",
    "fo{2}",
    String.raw`\d+`,
    String.raw`foo\s|bar`,
    String.raw`(a)\1`,
    "(foo|bar)baz",
    "(foo)|(bar)",
    "((foo|bar))",
    "(?=foo)",
    // An empty alternative matches everywhere.
    "foo|",
    "|foo",
    "(foo||bar)",
    String.raw`\b`,
  ])("lists nothing for %s", (pattern) => {
    expect(compileRegex(pattern).ok).toBe(true);
    expect(regexTexts(pattern)).toEqual([]);
  });
});

// ── R5c diversity ─────────────────────────────────────────────────────

describe("result diversity (part grouping)", () => {
  it("caps initial hits per session so one session does not flood results", async () => {
    // The fixture's current session has several 'migration'/'pending' parts;
    // a broad query should still surface other sessions, not just one.
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "cache",
      match: "smart",
      scope: "global",
      group: "part",
      results: 5,
      excludeCurrentSession: false,
    });
    expect(out.ok).toBe(true);
    if (out.results.length >= 3) {
      const counts = new Map<string, number>();
      for (const r of out.results) counts.set(r.sessionID, (counts.get(r.sessionID) ?? 0) + 1);
      // No single session contributes more than the per-session cap (2) unless
      // it had to backfill — and backfill only happens when distinct sessions
      // ran out, which means other sessions are already represented.
      const distinct = counts.size;
      expect(distinct).toBeGreaterThan(1);
    }
  });
});

// ── R5d query-type routing ────────────────────────────────────────────

describe("query routing", () => {
  it("detects regex-like queries", () => {
    expect(looksLikeRegex("error|fail")).toBe(true);
    expect(looksLikeRegex("\\d{3}-\\d{4}")).toBe(true);
    expect(looksLikeRegex("rate(limit)?")).toBe(true);
  });

  it("does not treat plain text, bare paths, or parenthesized prose as regex", () => {
    expect(looksLikeRegex("rate limit middleware")).toBe(false);
    expect(looksLikeRegex("src/foo.ts")).toBe(false);
    // Parenthesized prose / brackets without regex intent must not trigger.
    expect(looksLikeRegex("rate limit (middleware)")).toBe(false);
    expect(looksLikeRegex("timeout (see issue 42)")).toBe(false);
  });

  it("does not treat prose punctuation as regex intent", () => {
    // Sentence-final ?, trailing +/++ after a word, and $ as currency.
    expect(looksLikeRegex("is it safe?")).toBe(false);
    expect(looksLikeRegex("C++")).toBe(false);
    expect(looksLikeRegex("cost is $5")).toBe(false);
    // Arithmetic must not look like a quantifier joining tokens.
    expect(looksLikeRegex("5+3")).toBe(false);
    expect(looksLikeRegex("5*2")).toBe(false);
  });

  it("still detects quantifiers that join real tokens", () => {
    expect(looksLikeRegex("a+b")).toBe(true);
    expect(looksLikeRegex("foo*bar")).toBe(true);
  });

  it("treats a quantified group or class as regex even when trailing", () => {
    expect(looksLikeRegex("rate(limit)?")).toBe(true);
    expect(looksLikeRegex("[a-z]+")).toBe(true);
  });

  it("suggests regex mode only when not already using it", () => {
    expect(classifyQuery("error|fail", "literal").suggested).toBe("regex");
    expect(classifyQuery("error|fail", "regex").suggested).toBeUndefined();
    expect(classifyQuery("plain text", "literal").suggested).toBeUndefined();
  });

  it("surfaces a regex suggestion in the search output", async () => {
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "Unauthorized|nope_no_match_here",
      match: "literal",
      scope: "global",
    });
    const hasRegexSuggestion = (out.suggestions ?? []).some((s) =>
      JSON.stringify(s.example ?? {}).includes("regex"),
    );
    expect(hasRegexSuggestion).toBe(true);
  });

  it("does not suggest regex when the caller already used regex", async () => {
    const out = await runTool<SearchOutput>(recallTool(), {
      query: "Unauthorized|permission",
      match: "regex",
      scope: "global",
    });
    const hasRegexSuggestion = (out.suggestions ?? []).some((s) =>
      JSON.stringify(s.example ?? {}).includes('"regex"'),
    );
    expect(hasRegexSuggestion).toBe(false);
  });
});
