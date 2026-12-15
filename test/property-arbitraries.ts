import fc from "fast-check";

/**
 * Generators shared by the property tests (`*.property.test.ts`).
 */

/** Characters that parsers, escapers and serializers treat specially: line
 *  breaks and separators, C0 and C1 controls, workflow-command and Markdown
 *  punctuation, JSON escapes, an astral character and both halves of a
 *  surrogate pair on their own. */
const SPECIAL = [
  "\r",
  "\n",
  "\r\n",
  "\u2028",
  "\u2029",
  "\u0085",
  "\u0000",
  "\u001b",
  "\u007f",
  "\t",
  " ",
  "%",
  ":",
  "::",
  ",",
  "=",
  "#",
  "|",
  "\\",
  '"',
  "`",
  "[",
  "]",
  "(",
  ")",
  "<",
  ">",
  "*",
  "_",
  "-",
  "/",
  ".",
  "😀",
  "\uD83D",
  "\uDE00",
] as const;

/** One unit of text: printable ASCII, any UTF-16 code unit (so lone
 *  surrogates too), any astral code point, or a special character. */
export const anyUnit: fc.Arbitrary<string> = fc.oneof(
  { arbitrary: fc.string({ unit: "grapheme-ascii", minLength: 1, maxLength: 1 }), weight: 4 },
  {
    arbitrary: fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)),
    weight: 2,
  },
  {
    arbitrary: fc
      .integer({ min: 0x10000, max: 0x10ffff })
      .map((code) => String.fromCodePoint(code)),
    weight: 1,
  },
  { arbitrary: fc.constantFrom(...SPECIAL), weight: 3 },
);

/** Arbitrary text, lone surrogates and every kind of line break included. */
export function anyText(constraints: { minLength?: number; maxLength?: number } = {}) {
  return fc.string({ unit: anyUnit, maxLength: 40, ...constraints });
}

/** Whether cutting `text` at `cut` puts the two halves of a surrogate pair
 *  on either side of the cut. */
export function splitsPair(text: string, cut: number): boolean {
  if (cut <= 0 || cut >= text.length) return false;
  const high = text.charCodeAt(cut - 1);
  const low = text.charCodeAt(cut);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}
