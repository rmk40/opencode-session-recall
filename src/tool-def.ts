import { z } from "zod";
import type { ToolContext, ToolResult } from "./host/opencode-v1-types.js";

/**
 * Local drop-in for `tool()` from `@opencode-ai/plugin`: an identity function
 * that types a tool definition, with `tool.schema` exposing zod. Built on this
 * package's own `zod` dependency so the bundle imports no host package at
 * runtime.
 */
export function tool<Args extends z.ZodRawShape>(input: {
  description: string;
  args: Args;
  execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<ToolResult>;
}): {
  description: string;
  args: Args;
  execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<ToolResult>;
} {
  return input;
}
tool.schema = z;

/**
 * `schema.max(limit)` when `limit` is finite, otherwise `schema` with no upper
 * bound. zod writes a non-finite bound into the JSON Schema as
 * `"maximum": null`, which model providers reject as an invalid tool schema,
 * so a configured limit of `Infinity` (the default `maxSessions`) must leave
 * the bound off rather than pass it through.
 */
export function atMost(schema: z.ZodNumber, limit: number): z.ZodNumber {
  return Number.isFinite(limit) ? schema.max(limit) : schema;
}
