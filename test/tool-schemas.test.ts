import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseOptions } from "../src/options.js";
import { startingToolSet, type ToolName, type ToolSet } from "../src/host/v2-tools.js";
import { DEFAULTS, TOOLS, type Limits } from "../src/types.js";

/**
 * The five tools' input schemas as hosts hand them to model providers: each
 * tool's zod shape wrapped in `z.object` and converted to JSON Schema draft
 * 2020-12. Providers reject a tool schema that holds anything but a finite
 * number in a numeric keyword, and zod writes a non-finite bound or default as
 * `null`, so one bad field blocks every request in every session.
 */

type JsonSchema = Record<string, unknown>;

/** The two conversions hosts use: zod's Standard JSON Schema interface and
 *  `z.toJSONSchema`. */
const CONVERTERS: ReadonlyArray<readonly [string, (schema: z.ZodObject) => JsonSchema]> = [
  [
    "~standard.jsonSchema.input",
    (schema) => schema["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
  ],
  ["z.toJSONSchema", (schema) => z.toJSONSchema(schema) as JsonSchema],
];

/** Keywords whose value must be a finite number. */
const NUMBER_KEYWORDS = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
]);

/** Keywords whose value must be a non-negative integer. */
const COUNT_KEYWORDS = new Set([
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minContains",
  "maxContains",
]);

/** Keywords whose value maps names to subschemas, so their keys are names,
 *  not keywords. */
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions"]);

/**
 * Every place in a converted schema that a provider would reject: a numeric
 * keyword that is not a finite number (or a count that is not a non-negative
 * integer), any non-finite number, and any `null`. No tool accepts null, so a
 * null in its schema can only be a number zod could not write.
 */
function schemaProblems(node: unknown, path = "$", out: string[] = []): string[] {
  if (node === null) {
    out.push(`${path} is null`);
  } else if (typeof node === "number") {
    if (!Number.isFinite(node)) out.push(`${path} is ${node}`);
  } else if (Array.isArray(node)) {
    node.forEach((item, i) => schemaProblems(item, `${path}[${i}]`, out));
  } else if (typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      const at = `${path}.${key}`;
      if (NUMBER_KEYWORDS.has(key) && !(typeof value === "number" && Number.isFinite(value))) {
        out.push(`${at} is ${String(value)}, not a finite number`);
      } else if (
        COUNT_KEYWORDS.has(key) &&
        !(Number.isSafeInteger(value) && (value as number) >= 0)
      ) {
        out.push(`${at} is ${String(value)}, not a non-negative integer`);
      } else if (SCHEMA_MAPS.has(key) && value !== null && typeof value === "object") {
        for (const [name, sub] of Object.entries(value)) {
          schemaProblems(sub, `${at}.${name}`, out);
        }
      } else {
        schemaProblems(value, at, out);
      }
    }
  }
  return out;
}

/** The tools a v2 instance registers for a raw plugin config. */
function toolsFromOptions(raw: Record<string, unknown>): ToolSet {
  const { limits, global, ephemeral } = parseOptions(raw);
  return startingToolSet({ limits, global, ephemeral });
}

/** The tools built straight from limits, bypassing `parseOptions`, so a test
 *  can hand them values that no config resolves to. */
function toolsFromLimits(overrides: Partial<Limits>): ToolSet {
  return startingToolSet({ limits: { ...DEFAULTS, ...overrides }, global: true, ephemeral: false });
}

function fieldOf(tools: ToolSet, tool: ToolName, field: string): z.core.$ZodType {
  const schema = tools[tool].args[field];
  if (!schema) throw new Error(`${tool} has no ${field} argument`);
  return schema;
}

function jsonPropertyOf(tools: ToolSet, tool: ToolName, field: string): JsonSchema {
  const json = z.object(tools[tool].args)["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
  const property = (json.properties as Record<string, JsonSchema> | undefined)?.[field];
  if (!property) throw new Error(`${tool}'s JSON Schema has no ${field} property`);
  return property;
}

/** The limits that set an argument's upper bound. */
type BoundLimit = "maxSessions" | "maxResults" | "maxWindow" | "maxMessages" | "maxSessionList";

/** Every argument whose upper bound comes from a limit, with the lower bound
 *  it keeps regardless of the limit. */
const LIMIT_FIELDS: ReadonlyArray<{
  tool: ToolName;
  field: string;
  limit: BoundLimit;
  min: number;
}> = [
  { tool: "recall", field: "sessionLimit", limit: "maxSessions", min: 1 },
  { tool: "recall", field: "results", limit: "maxResults", min: 1 },
  { tool: "recall_context", field: "window", limit: "maxWindow", min: 0 },
  { tool: "recall_context", field: "before", limit: "maxWindow", min: 0 },
  { tool: "recall_context", field: "after", limit: "maxWindow", min: 0 },
  { tool: "recall_messages", field: "limit", limit: "maxMessages", min: 1 },
  { tool: "recall_sessions", field: "limit", limit: "maxSessionList", min: 1 },
];

/** The options whose values reach a tool schema as a bound or a default. */
const SCHEMA_OPTIONS = [
  "maxSessions",
  "maxResults",
  "maxWindow",
  "maxMessages",
  "maxSessionList",
  "defaultWidth",
] as const;

function everySchemaOption(value: unknown): Record<string, unknown> {
  return Object.fromEntries(SCHEMA_OPTIONS.map((option) => [option, value]));
}

describe("tool input schemas converted to JSON Schema", () => {
  it.each([
    ["the default options", {}],
    ["ephemeral mode", { mode: "ephemeral" }],
    ["every schema-facing option configured as Infinity", everySchemaOption(Infinity)],
    ["every schema-facing option configured as a non-numeric string", everySchemaOption("lots")],
  ])("hold only finite numbers in numeric keywords under %s", (_label, raw) => {
    const tools = toolsFromOptions(raw);
    for (const name of TOOLS) {
      for (const [how, convert] of CONVERTERS) {
        const json = convert(z.object(tools[name].args));
        expect(schemaProblems(json), `${name} via ${how}`).toEqual([]);
        expect(JSON.parse(JSON.stringify(json)), `${name} via ${how}`).toEqual(json);
      }
    }
  });
});

describe("limit-driven upper bounds", () => {
  it("advertise and enforce a finite limit as the maximum", () => {
    const limits: Pick<Limits, BoundLimit> = {
      maxSessions: 7,
      maxResults: 9,
      maxWindow: 4,
      maxMessages: 6,
      maxSessionList: 8,
    };
    const tools = toolsFromLimits(limits);
    for (const { tool, field, limit } of LIMIT_FIELDS) {
      const max = limits[limit];
      const label = `${tool}.${field}`;
      expect(jsonPropertyOf(tools, tool, field).maximum, label).toBe(max);
      const schema = fieldOf(tools, tool, field);
      expect(z.safeParse(schema, max).success, label).toBe(true);
      expect(z.safeParse(schema, max + 1).success, label).toBe(false);
    }
  });

  it("are left off for an Infinity limit, keeping the minimum", () => {
    const tools = toolsFromLimits({
      maxSessions: Infinity,
      maxResults: Infinity,
      maxWindow: Infinity,
      maxMessages: Infinity,
      maxSessionList: Infinity,
    });
    for (const { tool, field, min } of LIMIT_FIELDS) {
      const label = `${tool}.${field}`;
      const property = jsonPropertyOf(tools, tool, field);
      expect(property, label).not.toHaveProperty("maximum");
      expect(property.minimum, label).toBe(min);
      const schema = fieldOf(tools, tool, field);
      expect(z.safeParse(schema, 1e9).success, label).toBe(true);
      expect(z.safeParse(schema, min - 1).success, label).toBe(false);
    }
  });
});
