import type { Plugin } from "./host/opencode-v1-types.js";
import type { V2Cleanup, V2PluginContext } from "./host/opencode-v2-types.js";
import { server } from "./host/v1.js";
import { setup } from "./host/v2.js";

/**
 * The published type of the default export. It is spelled out from the
 * vendored host types alone, so the emitted declarations reach no other
 * module and no package beyond `zod`.
 */
type SessionRecallPlugin = {
  id: string;
  server: Plugin;
  setup: (ctx: V2PluginContext) => Promise<V2Cleanup | undefined> | undefined;
};

/**
 * One default export for both opencode hosts:
 *
 * - v1 (`@opencode-ai/plugin` 1.3.4+) reads `id` and calls `server(ctx,
 *   options)`; it ignores `setup`.
 * - v2 (`@opencode/plugin` 2.0.x) decodes `{ id, setup }` and ignores
 *   `server`.
 *
 * v1.18+ additionally calls `setup` with a partial context; `setup` detects
 * that and stays inert (see `host/v2.ts`).
 */
const plugin: SessionRecallPlugin = {
  id: "opencode-session-recall",
  server,
  setup,
};

export default plugin;
