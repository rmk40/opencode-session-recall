import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalize, tokenize, tokenizeAll } from "../src/normalize.js";
import { anyText } from "./property-arbitraries.js";

/**
 * Properties of the tokenizers over arbitrary text, lone surrogates and
 * every kind of whitespace included. BM25 indexes `tokenizeAll` (term
 * frequency counts) and matching uses `tokenize` (each term once), so the two
 * must always describe the same tokens.
 */

const text = anyText({ maxLength: 60 });

/** `tokens` with every repeat after the first left out. */
function firstOccurrences(tokens: readonly string[]): string[] {
  return tokens.filter((token, index) => tokens.indexOf(token) === index);
}

describe("tokenizeAll and tokenize", () => {
  it("never throw and return only non-empty tokens without whitespace or separators", () => {
    fc.assert(
      fc.property(text, (input) => {
        for (const tokens of [tokenizeAll(input), tokenize(input)]) {
          for (const token of tokens) {
            expect(token).not.toBe("");
            expect(token).not.toMatch(/[\s_\-/.]/u);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  // BM25 counts a term once per token, so a repeated term must stay repeated.
  it("tokenizeAll keeps every repeat: text written twice gives its tokens twice, in order", () => {
    fc.assert(
      fc.property(text, (input) => {
        const once = tokenizeAll(input);
        expect(tokenizeAll(`${input} ${input}`)).toEqual([...once, ...once]);
      }),
      { numRuns: 500 },
    );
  });

  it("tokenize lists each tokenizeAll token once, in the order it first appears", () => {
    fc.assert(
      fc.property(text, (input) => {
        expect(tokenize(input)).toEqual(firstOccurrences(tokenizeAll(input)));
      }),
      { numRuns: 500 },
    );
  });

  it("normalize is the tokenizeAll tokens joined by single spaces", () => {
    fc.assert(
      fc.property(text, (input) => {
        expect(normalize(input)).toBe(tokenizeAll(input).join(" "));
      }),
      { numRuns: 500 },
    );
  });

  it("tokenizing normalized text again gives the same tokens, so normalized fields match raw queries", () => {
    fc.assert(
      fc.property(text, (input) => {
        expect(tokenizeAll(normalize(input))).toEqual(tokenizeAll(input));
      }),
      { numRuns: 500 },
    );
  });

  it("splits an identifier back into its words, whatever separators or camelCase join them", () => {
    // Words of at least two letters, so a camelCase join always follows a
    // lowercase letter: a run of capitals such as `aBC` is not split.
    const word = fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"),
      minLength: 2,
      maxLength: 8,
    });
    const join = fc.constantFrom("_", "-", "/", ".", " ", "\t", "__", " - ", "camel");
    fc.assert(
      fc.property(word, fc.array(fc.tuple(join, word), { maxLength: 6 }), (first, rest) => {
        let identifier = first;
        for (const [separator, next] of rest) {
          identifier +=
            separator === "camel" ? next[0]!.toUpperCase() + next.slice(1) : separator + next;
        }
        expect(tokenizeAll(identifier)).toEqual([first, ...rest.map(([, next]) => next)]);
      }),
      { numRuns: 300 },
    );
  });
});
