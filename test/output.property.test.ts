import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decodeContextCursor,
  decodeContinuation,
  decodeGetCursor,
  decodeMessagesCursor,
  decodeRecallCursor,
  decodeSessionsCursor,
  encodeContextCursor,
  encodeGetCursor,
  encodeMessagesCursor,
  encodeRecallCursor,
  encodeSessionsCursor,
  fitPart,
  OUTPUT_BUDGET,
  PART_TEXT_FIELDS,
  resumePart,
  section,
  writeOutput,
  type ContextCursor,
  type Decoded,
  type GetCursor,
  type MessagePosition,
  type MessagesCursor,
  type OutputBudget,
  type OutputSection,
  type OutputStop,
  type PartPosition,
  type RecallCursor,
  type SessionsCursor,
} from "../src/output.js";
import type { PartOutput, PartTextField } from "../src/types.js";
import { anyText, anyUnit, splitsPair } from "./property-arbitraries.js";

/**
 * Properties of the output serializer, the part cutter and the continuation
 * codecs over arbitrary records, header fields, budgets and cursor tokens.
 * The example-based cases live in `output.test.ts`.
 */

const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");
const roundTrip = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

/** A field's text as offsets count it: a string as is, anything else as its
 *  JSON. */
function fieldText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

const jsonRecord = fc.jsonValue({ maxDepth: 2, stringUnit: anyUnit });

/** Text of up to `times` repeats of a short piece, long enough to fill an
 *  output budget on its own. */
function longText(times: number) {
  return fc
    .tuple(anyText({ minLength: 1, maxLength: 6 }), fc.integer({ min: 1, max: times }))
    .map(([text, count]) => text.repeat(count));
}

/** Short text or long. */
function partText(maxLength: number, times: number) {
  return fc.oneof(anyText({ maxLength }), longText(times));
}

/** A part whose text fields hold up to about `times` repeats of a short
 *  piece. */
function partWith(times: number): fc.Arbitrary<PartOutput> {
  return fc.record(
    {
      id: anyText({ minLength: 1, maxLength: 8 }),
      type: fc.constantFrom("text", "tool", "reasoning"),
      pruned: fc.boolean(),
      toolName: anyText({ maxLength: 8 }),
      content: partText(120, times),
      title: anyText({ maxLength: 30 }),
      input: fc.oneof(partText(60, times), jsonRecord),
      output: partText(120, times),
      error: anyText({ maxLength: 30 }),
    },
    { requiredKeys: ["id", "type", "pruned"], noNullPrototype: true },
  );
}

// ── writeOutput ──────────────────────────────────────────────────────────────

/** Names the serializer or the head below writes itself, which a tool's
 *  own header fields and record arrays never use. */
const RESERVED = new Set(["ok", "trimmed", "continuation", "counts", "__proto__"]);

type SectionCase = { key: string; records: unknown[] } | { key: string; parts: PartOutput[] };

const sectionKey = anyText({ minLength: 1, maxLength: 6 }).filter((key) => !RESERVED.has(key));

const sectionCase: fc.Arbitrary<SectionCase> = fc.oneof(
  fc.record({
    key: sectionKey,
    records: fc.oneof(
      {
        arbitrary: fc.array(
          fc.oneof({ arbitrary: jsonRecord, weight: 4 }, { arbitrary: longText(2_000), weight: 1 }),
          { maxLength: 8 },
        ),
        weight: 6,
      },
      // Enough small records to pass the default budget's line limit.
      { arbitrary: fc.array(fc.nat(), { minLength: 1_000, maxLength: 2_500 }), weight: 1 },
    ),
  }),
  fc.record({ key: sectionKey, parts: fc.array(partWith(2_000), { maxLength: 6 }) }),
);

const outputCase = fc.record({
  sections: fc.uniqueArray(sectionCase, { selector: (s) => s.key, minLength: 1, maxLength: 3 }),
  fields: fc.dictionary(
    anyText({ maxLength: 8 }),
    fc.oneof({ arbitrary: jsonRecord, weight: 8 }, { arbitrary: longText(2_000), weight: 1 }),
    { maxKeys: 4, noNullPrototype: true },
  ),
  // Budgets smaller than the default, but with room for the 2 KiB the
  // serializer sets aside for the header while it fits records.
  budget: fc.option(
    fc.record({
      bytes: fc.integer({ min: 4_096, max: 24_576 }),
      lines: fc.integer({ min: 1, max: 120 }),
    }),
    { nil: undefined, freq: 4 },
  ),
});

type OutputCase = {
  sections: SectionCase[];
  fields: Record<string, unknown>;
  budget: OutputBudget | undefined;
};

const recordsOf = (s: SectionCase): readonly unknown[] => ("parts" in s ? s.parts : s.records);

/** The continuation the head writes for a stop. */
const continuationOf = (stop: OutputStop<PartPosition>): string =>
  `rc.test.${JSON.stringify(stop)}`;

/** Runs writeOutput the way a tool does: one section per record array, the
 *  parts cut by fitPart, and a head that keeps the header fields, counts the
 *  records shown and continues at the stop. */
function write(c: OutputCase) {
  const keys = new Set(c.sections.map((s) => s.key));
  const fields = Object.fromEntries(
    Object.entries(c.fields).filter(([key]) => !RESERVED.has(key) && !keys.has(key)),
  );
  const sections: Array<OutputSection<PartPosition>> = c.sections.map((s) =>
    "parts" in s
      ? section<PartOutput, PartPosition>(s.key, s.parts, fitPart)
      : section<unknown, PartPosition>(s.key, s.records),
  );
  const written = writeOutput<PartPosition>({
    sections,
    head: (stop, shown) => ({
      fields: { ...fields, counts: { ...shown } },
      ...(stop && { continuation: continuationOf(stop) }),
    }),
    budget: c.budget,
  });
  return { written, fields };
}

const parse = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("writeOutput", () => {
  it("always writes one JSON document within the budget's bytes and lines", () => {
    fc.assert(
      fc.property(outputCase, (c) => {
        const budget = c.budget ?? OUTPUT_BUDGET;
        const { written } = write(c);
        expect(() => parse(written.text)).not.toThrow();
        expect(bytesOf(written.text)).toBeLessThanOrEqual(budget.bytes);
        expect(written.text.split("\n").length).toBeLessThanOrEqual(budget.lines);
      }),
      { numRuns: 300 },
    );
  });

  it("keeps every header field, or else is an error that shows no record", () => {
    fc.assert(
      fc.property(outputCase, (c) => {
        const { written, fields } = write(c);
        const parsed = parse(written.text);
        if (parsed.ok === true) {
          for (const [key, value] of Object.entries(fields)) {
            expect(parsed[key]).toEqual(roundTrip(value));
          }
        } else {
          expect(parsed).toEqual({ ok: false, trimmed: true, error: expect.any(String) });
          for (const s of c.sections) expect(written.shown[s.key]).toBe(0);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("shows the records in order up to its stop, and is trimmed with a continuation exactly when it stops short", () => {
    fc.assert(
      fc.property(outputCase, (c) => {
        const { written } = write(c);
        const parsed = parse(written.text);
        if (parsed.ok !== true) return;
        const stop = written.stop;
        expect(parsed.trimmed).toBe(stop === undefined ? undefined : true);
        expect(parsed.continuation).toBe(stop === undefined ? undefined : continuationOf(stop));
        const stopAt =
          stop === undefined
            ? c.sections.length
            : c.sections.findIndex((s) => s.key === stop.section);
        expect(stopAt).toBeGreaterThanOrEqual(0);
        c.sections.forEach((s, index) => {
          const shown = parsed[s.key] as unknown[];
          const all = recordsOf(s).map(roundTrip);
          expect(written.shown[s.key]).toBe(shown.length);
          if (index < stopAt) expect(shown).toEqual(all);
          if (index > stopAt) expect(shown).toEqual([]);
          if (index !== stopAt || stop === undefined) return;
          // The stopped record is not shown whole: it is left out, or shown
          // in part with the cut marked and the stop naming where it resumes.
          expect(stop.index).toBeLessThan(all.length);
          expect(shown.slice(0, stop.index)).toEqual(all.slice(0, stop.index));
          expect(shown).toHaveLength(stop.index + (stop.rest === undefined ? 0 : 1));
          if (stop.rest !== undefined) {
            const stopped = recordsOf(s)[stop.index] as PartOutput;
            const piece = shown[stop.index] as PartOutput;
            expect(piece.id).toBe(stopped.id);
            expect(stop.rest.part).toBe(stopped.id);
            expect(piece.cutAt?.field).toBe(stop.rest.field);
            expect(piece.cutAt?.offset).toBe(stop.rest.offset);
          }
        });
      }),
      { numRuns: 300 },
    );
  });
});

// ── fitPart and resumePart ───────────────────────────────────────────────────

/** Bytes of `part` with every text field empty and resume and cut marks at
 *  their widest: what any piece of it costs before its text. */
function shellBytes(part: PartOutput): number {
  let widest = 0;
  const shell: Record<string, unknown> = { ...part };
  for (const field of PART_TEXT_FIELDS) {
    if (part[field] === undefined) continue;
    widest = Math.max(widest, fieldText(part[field]).length);
    shell[field] = "";
  }
  shell.resumedAt = { field: "content", offset: widest };
  shell.cutAt = { field: "content", offset: widest, length: widest };
  return bytesOf(JSON.stringify(shell));
}

describe("fitPart and resumePart", () => {
  it("walk a part piece by piece, each within the budget, showing every text field once, in order, never between the halves of a surrogate pair", () => {
    fc.assert(
      // A budget with room for a few code points beyond the part's fixed
      // fields, so every piece holds some of its text.
      fc.property(partWith(100), fc.integer({ min: 16, max: 80 }), (whole, room) => {
        const bytes = shellBytes(whole) + room;
        const shown: Partial<Record<PartTextField, string>> = {};
        const add = (piece: PartOutput) => {
          for (const field of PART_TEXT_FIELDS) {
            if (piece[field] !== undefined) {
              shown[field] = (shown[field] ?? "") + fieldText(piece[field]);
            }
          }
        };
        const textLength = PART_TEXT_FIELDS.reduce(
          (sum, field) => sum + fieldText(whole[field]).length,
          0,
        );
        let current = whole;
        for (let pieces = 0; bytesOf(JSON.stringify(current)) > bytes; pieces++) {
          // Each piece moves the cut forward or leaves a field behind.
          expect(pieces).toBeLessThanOrEqual(textLength + 2 * PART_TEXT_FIELDS.length);
          const fitted = fitPart(current, bytes);
          if (fitted === undefined) throw new Error(`no piece of the part fits ${bytes} bytes`);
          const { record, rest } = fitted;
          expect(bytesOf(JSON.stringify(record))).toBeLessThanOrEqual(bytes);
          add(record);
          const field = rest.field!;
          const text = fieldText(whole[field]);
          expect(rest.part).toBe(whole.id);
          expect(rest.offset).toBe(shown[field]?.length);
          expect(record.cutAt).toEqual({ field, offset: rest.offset, length: text.length });
          expect(splitsPair(text, rest.offset!)).toBe(false);
          const next = resumePart(whole, field, rest.offset!);
          if (next === undefined)
            throw new Error(`the part does not resume at ${field}:${rest.offset}`);
          current = next;
        }
        add(current);
        for (const field of PART_TEXT_FIELDS) {
          expect(shown[field]).toBe(
            whole[field] === undefined ? undefined : fieldText(whole[field]),
          );
        }
      }),
      { numRuns: 300 },
    );
  });

  /** A text part whose content is cut after `end` code units, with the cut
   *  marked at that offset. */
  function contentPiece(content: string, end: number): PartOutput {
    return {
      id: "p",
      type: "text",
      pruned: false,
      content: content.slice(0, end),
      cutAt: { field: "content", offset: end, length: content.length },
    };
  }

  /** fitPart on a text part shows the longest prefix of its content that
   *  fits without splitting a surrogate pair. The next cut that splits none,
   *  one code unit further or two when that unit starts a pair, does not
   *  fit, and when fitPart shows nothing, not even that first cut fits. A
   *  lone surrogate is a code unit like any other. */
  function expectLongestPrefix(content: string, bytes: number): void {
    const fitted = fitPart({ id: "p", type: "text", pruned: false, content }, bytes);
    const end = fitted?.record.content?.length ?? 0;
    if (fitted) {
      expect(fitted.record).toEqual(contentPiece(content, end));
      expect(splitsPair(content, end)).toBe(false);
      expect(bytesOf(JSON.stringify(fitted.record))).toBeLessThanOrEqual(bytes);
    }
    if (end === content.length) return;
    const next = end + (splitsPair(content, end + 1) ? 2 : 1);
    expect(bytesOf(JSON.stringify(contentPiece(content, next)))).toBeGreaterThan(bytes);
  }

  /** Content made of `unit`, and a budget from a little under what a piece
   *  holding none of it costs to a little over what a piece holding all of
   *  it does. */
  function contentAndBudget(unit: fc.Arbitrary<string>, maxLength: number) {
    return fc.string({ unit, minLength: 1, maxLength }).chain((content) => {
      const none = bytesOf(JSON.stringify(contentPiece(content, 0)));
      const all = bytesOf(JSON.stringify(contentPiece(content, content.length)));
      return fc.tuple(fc.constant(content), fc.integer({ min: none - 8, max: all + 8 }));
    });
  }

  const highSurrogate = fc
    .integer({ min: 0xd800, max: 0xdbff })
    .map((code) => String.fromCharCode(code));
  const lowSurrogate = fc
    .integer({ min: 0xdc00, max: 0xdfff })
    .map((code) => String.fromCharCode(code));

  it("cuts content at the longest prefix that fits, whatever escapes JSON gives its characters", () => {
    // Any code unit: quotes, backslashes, controls and lone surrogates cost
    // JSON escapes of 2 to 6 bytes, and a pair forms where a high surrogate
    // meets a low one.
    const unit = fc.oneof(
      fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 1 }),
      fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)),
      highSurrogate,
      lowSurrogate,
      fc.constantFrom('"', "\\", "\u0000", "\n", "\u2028"),
    );
    fc.assert(
      fc.property(contentAndBudget(unit, 200), ([content, bytes]) => {
        expectLongestPrefix(content, bytes);
      }),
      // A 106-byte piece holds 2 of 100 ASCII characters, with its cut
      // offset of 2 written in 1 digit, not the 3 of the content's length.
      { numRuns: 500, examples: [[["a".repeat(100), 106]]] },
    );
  });

  // A prefix that ends between the halves of a pair costs a 6-byte `\udXXX`
  // escape, more than the 4 bytes of the whole pair, so its JSON size does
  // not grow with its length: the pair can fit where its first half does
  // not. A lone surrogate is no pair, so a cut may end right after one.
  it("cuts content made of astral characters and lone surrogates at the longest prefix that fits", () => {
    const unit = fc.oneof(
      fc.integer({ min: 0x10000, max: 0x10ffff }).map((code) => String.fromCodePoint(code)),
      fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 1 }),
      highSurrogate,
      lowSurrogate,
    );
    const loneHigh = `\uD83D${"a".repeat(99)}`;
    fc.assert(
      fc.property(contentAndBudget(unit, 100), ([content, bytes]) => {
        expectLongestPrefix(content, bytes);
      }),
      // A 106-byte piece shows all of "😀", where its first half alone does
      // not fit, and a 115-byte piece shows 2 of the 50 emoji. A 110-byte
      // piece shows a lone high surrogate and a 112-byte one it and 2 more
      // characters, and a 109-byte piece shows "a\uD83D" of "a\uD83Db".
      {
        examples: [
          [["😀", 106]],
          [["😀".repeat(50), 115]],
          [[loneHigh, 110]],
          [[loneHigh, 112]],
          [["a\uD83Db", 109]],
        ],
      },
    );
  });
});

// ── Continuations ────────────────────────────────────────────────────────────

const nonEmpty = anyText({ minLength: 1, maxLength: 12 });
const offset = fc.oneof(fc.nat(), fc.constant(Number.MAX_SAFE_INTEGER));
const count = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });
/** A finite time, -0 written as 0 as JSON writes it. */
const time = fc
  .double({ noNaN: true, noDefaultInfinity: true })
  .map((value) => (Object.is(value, -0) ? 0 : value));

const partPosition: fc.Arbitrary<PartPosition> = fc.oneof(
  fc.record({ part: nonEmpty }),
  fc.record({ part: nonEmpty, field: fc.constantFrom(...PART_TEXT_FIELDS), offset }),
);
const messagePosition: fc.Arbitrary<MessagePosition> = fc.record(
  { message: nonEmpty, at: partPosition },
  { requiredKeys: ["message"] },
);

const getCursor: fc.Arbitrary<GetCursor> = fc.oneof(
  fc.record(
    { message: nonEmpty, ordinal: offset, at: partPosition },
    { requiredKeys: ["message"] },
  ),
  fc.record({
    message: nonEmpty,
    ordinal: offset,
    at: partPosition,
    atFirst: fc.constant(true as const),
  }),
);
const contextCursor: fc.Arbitrary<ContextCursor> = fc.record({
  center: nonEmpty,
  at: messagePosition,
});
const messagesCursor: fc.Arbitrary<MessagesCursor> = fc.oneof(
  fc.record(
    {
      session: nonEmpty,
      order: fc.constant("oldest" as const),
      page: fc.option(nonEmpty, { nil: null }),
    },
    { requiredKeys: ["session", "page"] },
  ),
  fc.record(
    {
      session: nonEmpty,
      order: fc.constant("oldest" as const),
      page: fc.option(nonEmpty, { nil: null }),
      at: messagePosition,
      pageLimit: count,
    },
    { requiredKeys: ["session", "page", "at"] },
  ),
);
const sessionsCursor: fc.Arbitrary<SessionsCursor> = fc.record(
  {
    anchor: nonEmpty,
    shown: offset,
    ids: nonEmpty,
    rest: nonEmpty,
    restCount: count,
    left: count,
  },
  { requiredKeys: ["anchor", "shown", "ids", "rest", "restCount"] },
);
const recallCursor: fc.Arbitrary<RecallCursor> = fc.record(
  {
    query: nonEmpty,
    after: time,
    before: time,
    result: fc.record({ index: offset, sessionID: nonEmpty, partID: nonEmpty }),
    shown: nonEmpty,
    expansion: fc.record({ index: offset, at: messagePosition }, { requiredKeys: ["index"] }),
  },
  { requiredKeys: ["query", "result", "shown"] },
);

type Codec<T> = {
  tool: string;
  cursors: fc.Arbitrary<T>;
  encode: (cursor: T) => string;
  decode: (token: string) => Decoded<T>;
};

const getCodec: Codec<GetCursor> = {
  tool: "recall_get",
  cursors: getCursor,
  encode: encodeGetCursor,
  decode: decodeGetCursor,
};
const contextCodec: Codec<ContextCursor> = {
  tool: "recall_context",
  cursors: contextCursor,
  encode: encodeContextCursor,
  decode: decodeContextCursor,
};
const messagesCodec: Codec<MessagesCursor> = {
  tool: "recall_messages",
  cursors: messagesCursor,
  encode: encodeMessagesCursor,
  decode: decodeMessagesCursor,
};
const sessionsCodec: Codec<SessionsCursor> = {
  tool: "recall_sessions",
  cursors: sessionsCursor,
  encode: encodeSessionsCursor,
  decode: decodeSessionsCursor,
};
const recallCodec: Codec<RecallCursor> = {
  tool: "recall",
  cursors: recallCursor,
  encode: encodeRecallCursor,
  decode: decodeRecallCursor,
};

type Decoder = {
  tool: string;
  decode: (token: string) => Decoded<unknown>;
  /** Checks that what the decoder accepts from `token` encodes back to a
   *  token it decodes the same way. */
  reencodes: (token: string) => void;
};

function decoderOf<T>(codec: Codec<T>): Decoder {
  return {
    tool: codec.tool,
    decode: (token) => codec.decode(token),
    reencodes: (token) => {
      const decoded = codec.decode(token);
      if (decoded.ok) expect(codec.decode(codec.encode(decoded.value))).toEqual(decoded);
    },
  };
}

const DECODERS: readonly Decoder[] = [
  decoderOf(getCodec),
  decoderOf(contextCodec),
  decoderOf(messagesCodec),
  decoderOf(sessionsCodec),
  decoderOf(recallCodec),
];

/** A valid token for any tool. */
const anyToken = fc.oneof(
  getCursor.map((c) => ({ tool: getCodec.tool, token: encodeGetCursor(c) })),
  contextCursor.map((c) => ({ tool: contextCodec.tool, token: encodeContextCursor(c) })),
  messagesCursor.map((c) => ({ tool: messagesCodec.tool, token: encodeMessagesCursor(c) })),
  sessionsCursor.map((c) => ({ tool: sessionsCodec.tool, token: encodeSessionsCursor(c) })),
  recallCursor.map((c) => ({ tool: recallCodec.tool, token: encodeRecallCursor(c) })),
);

/** Every field name any codec writes. */
const TOKEN_FIELDS = [
  "v",
  "k",
  "m",
  "ordinal",
  "part",
  "field",
  "offset",
  "f",
  "c",
  "anchorId",
  "s",
  "o",
  "page",
  "n",
  "h",
  "t",
  "r",
  "l",
  "q",
  "after",
  "before",
  "ri",
  "rs",
  "rp",
  "x",
] as const;
const fieldValue = fc.oneof(
  anyText({ maxLength: 8 }),
  fc.constant(""),
  fc.nat(),
  fc.integer({ min: -3, max: -1 }),
  fc.double(),
  fc.constantFrom(1, 1.5, 2 ** 53, null, true, false, "oldest", ...PART_TEXT_FIELDS),
  fc.constantFrom(...DECODERS.map((d) => d.tool)),
  fc.array(fc.nat(), { maxLength: 2 }),
  fc.constant({}),
);

const payloadOf = (token: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(token.slice("rc.".length), "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
const tokenOf = (payload: unknown): string =>
  `rc.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;

/** A valid token with up to three of its fields set to any value, added or
 *  removed. */
const mutatedToken = fc
  .tuple(
    anyToken,
    fc.array(
      fc.record({
        field: fc.constantFrom(...TOKEN_FIELDS),
        value: fc.option(fieldValue, { nil: undefined }),
      }),
      { maxLength: 3 },
    ),
  )
  .map(([{ token }, changes]) => {
    const payload = payloadOf(token);
    for (const { field, value } of changes) {
      if (value === undefined) delete payload[field];
      else payload[field] = value;
    }
    return tokenOf(payload);
  });

/** Anything a model may pass back as a cursor. */
const anyCursorText = fc.oneof(
  { arbitrary: mutatedToken, weight: 6 },
  { arbitrary: anyText({ maxLength: 80 }), weight: 1 },
  { arbitrary: anyText({ maxLength: 80 }).map((text) => `rc.${text}`), weight: 1 },
  {
    arbitrary: anyText({ maxLength: 60 }).map(
      (text) => `rc.${Buffer.from(text, "utf8").toString("base64url")}`,
    ),
    weight: 1,
  },
  { arbitrary: jsonRecord.map(tokenOf), weight: 1 },
);

function expectRoundTrip<T>(codec: Codec<T>): void {
  fc.assert(
    fc.property(codec.cursors, (cursor) => {
      expect(codec.decode(codec.encode(cursor))).toEqual({ ok: true, value: cursor });
    }),
    { numRuns: 300 },
  );
}

describe("continuations", () => {
  it("a recall_get cursor decodes to exactly the position it encodes", () => {
    expectRoundTrip(getCodec);
  });

  it("a recall_context cursor decodes to exactly the position it encodes", () => {
    expectRoundTrip(contextCodec);
  });

  it("a recall_messages cursor decodes to exactly the position it encodes", () => {
    expectRoundTrip(messagesCodec);
  });

  it("a recall_sessions cursor decodes to exactly the position it encodes", () => {
    expectRoundTrip(sessionsCodec);
  });

  it("a recall cursor decodes to exactly the position it encodes", () => {
    expectRoundTrip(recallCodec);
  });

  it("a cursor for one tool is refused by every other tool", () => {
    fc.assert(
      fc.property(anyToken, ({ tool, token }) => {
        for (const decoder of DECODERS) {
          if (decoder.tool === tool) continue;
          expect(decoder.decode(token).ok).toBe(false);
          expect(decodeContinuation(decoder.tool, token).ok).toBe(false);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("decoding never throws, and whatever a decoder accepts encodes back to a token it decodes the same way", () => {
    fc.assert(
      fc.property(anyCursorText, (token) => {
        for (const decoder of DECODERS) {
          const decoded = decoder.decode(token);
          if (!decoded.ok) expect(decoded.error).toEqual(expect.any(String));
          decoder.reencodes(token);
          expect(decodeContinuation(decoder.tool, token).ok).toBeTypeOf("boolean");
        }
      }),
      { numRuns: 500 },
    );
  });
});
