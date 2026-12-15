import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULTS, type Limits } from "../src/types.js";
import { search } from "../src/search.js";

/**
 * Regression test for the nullable-maximum schema bug.
 *
 * `z.number().max(Infinity)` emits a zod check `{check: "less_than", value: null}`.
 * The host's zod→JSON-schema conversion turns that check into
 * `"maximum": null`, and strictly-validating model providers reject the ENTIRE
 * request on sight ([400] "None is not of type 'number'"), so every turn that
 * carried the tool schema failed.
 *
 * Trigger: `DEFAULTS.maxSessions` is `Infinity` and flowed into
 * `.max(limits.maxSessions)` on the `sessionLimit` arg.
 *
 * The contract: no bounds check in any schema this plugin ships may carry a
 * null value — a null-valued bound must never exist, whatever the limits are.
 */

function collectNullBounds(node: unknown, path: string): string[] {
  const bad: string[] = [];
  if (Array.isArray(node)) {
    node.forEach((v, i) => bad.push(...collectNullBounds(v, `${path}[${i}]`)));
    return bad;
  }
  // zod 4: checks live at `<schema>.def.checks[]`, each def at `c._zod.def`.
  type ZodCheck = { _zod?: { def?: { check?: string; value?: unknown } } };
  const def = (node as { def?: { checks?: ZodCheck[] } })?.def;
  for (const c of def?.checks ?? []) {
    const cd = c?._zod?.def;
    // A non-finite bound (Infinity) serializes to `null` in the HTTP JSON body,
    // which is exactly what strict providers reject — so flag any bound that is
    // null, undefined, or not finite.
    if (
      (cd?.check === "less_than" || cd?.check === "greater_than") &&
      (cd?.value === null || cd?.value === undefined || typeof cd?.value !== "number" || !Number.isFinite(cd.value))
    ) {
      bad.push(`${path}#${cd.check}=${JSON.stringify(cd?.value ?? null)}`);
    }
  }
  // `def` may be a prototype getter, so descend into it explicitly.
  if (def) bad.push(...collectNullBounds(def, `${path}.def`));
  if (node !== null && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      bad.push(...collectNullBounds(v, `${path}.${k}`));
    }
  }
  return bad;
}

function argSchema(limits: Limits) {
  const def = search(
    {} as never, // HistorySource is not touched while building the schema
    true,
    limits,
    {} as never, // SearchDeps are captured lazily; execute is not called
  );
  return z.object(def.args);
}

describe("tool schema bounds", () => {
  it("has no null-valued bound checks under production default limits", () => {
    expect(collectNullBounds(argSchema(DEFAULTS), "recall")).toEqual([]);
  });

  it("has no null-valued bound checks with explicitly infinite limits", () => {
    expect(collectNullBounds(argSchema({ ...DEFAULTS, maxSessions: Infinity }), "recall")).toEqual(
      [],
    );
  });

  it("keeps the sessionLimit cap when the limit is finite", () => {
    const schema = argSchema({ ...DEFAULTS, maxSessions: 25 });
    type ZodLike = { def?: { innerType?: unknown; checks?: Array<{ _zod?: { def?: { check?: string; value?: unknown } } }> } };
    let s: unknown = schema.shape.sessionLimit;
    while (typeof s === "object" && s !== null && (s as ZodLike).def?.innerType) {
      s = (s as ZodLike).def?.innerType;
    } // unwrap optional/default wrappers
    const checks = (s as ZodLike).def?.checks ?? [];
    const lessThan = checks.find((c) => c._zod?.def?.check === "less_than");
    expect(lessThan?._zod?.def?.value).toBe(25);
  });
});
