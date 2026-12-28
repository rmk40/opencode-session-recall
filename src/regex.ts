/**
 * Regex match mode for `recall`.
 *
 * A bounded scan over candidate raw text using a user-supplied RegExp. Bypasses
 * BM25/literal entirely — useful for error codes, stack traces, file paths, IDs,
 * URLs, and command patterns where the caller knows the exact shape.
 *
 * Safety: invalid patterns are a caller error (hard error upstream). The only
 * runtime guards are LENGTH CAPS and a deadline checked between matches — the
 * pattern is capped at MAX_REGEX_PATTERN_CHARS, and a field longer than
 * MAX_REGEX_PIECE_CHARS is matched whole only once its pieces have shown that
 * the pattern is quick. There is NO per-match timeout: JS regex is synchronous and
 * uninterruptible, so a pathological pattern (e.g. nested quantifiers like
 * `(a+)+$`) over a crafted field can still backtrack catastrophically and block.
 * This is acceptable only because regex mode is explicit, local, single-user,
 * and never on the automatic critical path (the auto-recall/compaction hooks
 * hardcode match:"smart"). Stateful global regexes are reset around exec to
 * avoid `lastIndex` leakage across fields.
 */

/** Max chars of a field matched at once before the pattern has shown how slow
 *  it is. Bounds input size only — it does NOT prevent catastrophic
 *  backtracking on a crafted pattern (see header). */
const MAX_REGEX_PIECE_CHARS = 50_000;

/** When matching has to stop (`performance.now()` time), and whether it left
 *  text untested because of that. */
export type MatchDeadline = { at: number; untested: boolean };

/** Max pattern length accepted. Caps input size only; a short pattern such as
 *  `(a+)+$` can still backtrack catastrophically (see header). */
export const MAX_REGEX_PATTERN_CHARS = 1_000;

export type CompiledRegex = { ok: true; re: RegExp } | { ok: false; error: string };

/**
 * Compile a user regex. Case-insensitive by default; `g` is always set so we can
 * find match positions for snippets. Returns a structured error rather than
 * throwing so the caller can surface a clean message.
 */
export function compileRegex(pattern: string): CompiledRegex {
  if (pattern.length === 0) return { ok: false, error: "Empty regex pattern." };
  if (pattern.length > MAX_REGEX_PATTERN_CHARS) {
    return {
      ok: false,
      error: `Regex pattern too long (max ${MAX_REGEX_PATTERN_CHARS} chars).`,
    };
  }
  try {
    return { ok: true, re: new RegExp(pattern, "gi") };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `Invalid regex: ${msg}` };
  }
}

/** A whole pattern that is one group, with word or text boundaries around it. */
const ONE_GROUP_RE = /^(?:\\b|\^)*\((?:\?:)?([^()]*)\)(?:\\b|\$)*$/;

/**
 * The texts a pattern lists when it is nothing but alternatives, such as
 * `foo|bar\.ts` or `\b(?:foo|bar)\b`, and none for any other pattern. They are
 * for looking candidates up in an index before the pattern itself is applied,
 * so boundaries are dropped and a bare dot is taken as the dot it nearly
 * always stands for.
 */
export function regexTexts(pattern: string): string[] {
  const texts: string[] = [];
  let text = "";
  const body = ONE_GROUP_RE.exec(pattern)?.[1] ?? pattern;
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (char === "|") {
      texts.push(text);
      text = "";
    } else if (char === "\\") {
      const escaped = body[++i];
      if (escaped === undefined || (escaped !== "b" && /[A-Za-z0-9]/.test(escaped))) return [];
      if (escaped !== "b") text += escaped;
    } else if (/[*+?()[\]{}]/.test(char)) {
      return [];
    } else if (char !== "^" && char !== "$") {
      text += char;
    }
  }
  texts.push(text);
  // An empty alternative matches everywhere.
  return texts.includes("") ? [] : [...new Set(texts)];
}

/**
 * Find the index of the first regex match in text, or -1. Resets regex state.
 *
 * On one long line the time many patterns take grows with the square of its
 * length, which is minutes for a large tool output. So with a `deadline`, a
 * long text is matched in pieces first, up to one that holds a match, to see
 * whether the whole can be matched in the time left. When it can't, the text
 * is left untested. The pieces never decide: a match in one may be there only
 * because of where it is cut, and a match across two is in neither.
 */
export function regexFirstIndex(re: RegExp, text: string, deadline?: MatchDeadline): number {
  const first = (part: string): RegExpExecArray | null => {
    re.lastIndex = 0;
    const match = re.exec(part);
    re.lastIndex = 0;
    return match;
  };
  if (!deadline) return first(text)?.index ?? -1;

  const size = MAX_REGEX_PIECE_CHARS;
  const pieces = Math.ceil(text.length / size);
  const started = performance.now();
  if (pieces > 1) {
    for (let from = 0; from < text.length && performance.now() <= deadline.at; from += size) {
      const match = first(text.slice(from, from + size));
      // One that touches a cut may not be a match in the whole text, which
      // would then have to be matched beyond the pieces timed here.
      if (match && (from === 0 || match.index > 0) && match.index + match[0].length < size) break;
    }
  }
  const now = performance.now();
  if (now + (now - started) * pieces <= deadline.at) return first(text)?.index ?? -1;
  deadline.untested = true;
  return -1;
}

/**
 * Build a snippet centered on the first regex match. `matchIndex` may be passed
 * to reuse an index already computed by the scan (avoids a second exec on
 * expensive patterns); when omitted it is computed here.
 */
export function regexSnippet(re: RegExp, text: string, width = 200, matchIndex?: number): string {
  const idx = matchIndex ?? regexFirstIndex(re, text);
  if (idx === -1) return text.slice(0, width) + (text.length > width ? "..." : "");

  const half = Math.floor(width / 2);
  let start = Math.max(0, idx - half);
  const end = Math.min(text.length, start + width);
  if (end - start < width && start > 0) start = Math.max(0, end - width);

  let result = text.slice(start, end);
  if (start > 0) result = "..." + result;
  if (end < text.length) result = result + "...";
  return result;
}
