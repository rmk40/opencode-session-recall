/**
 * Vendored opencode v1 plugin types (`@opencode-ai/plugin`), checked against
 * 1.18.23.
 *
 * Only the surface `src/` touches is copied, member for member, so the host's
 * own declarations stay assignable to these (the host passes a richer
 * `PluginInput` and `ToolContext`). Vendoring keeps the emitted `.d.ts` free of
 * a package that a v2-only install does not have. One deliberate difference:
 * `ToolDefinition.args` is typed over this package's `zod`, not the `zod`
 * version `@opencode-ai/plugin` pins, so tests type tools against these types
 * rather than the upstream ones (two zod versions' types are not mutually
 * assignable).
 *
 * The hooks receive values typed in `@opencode-ai/sdk`, a dev dependency whose
 * client the build bundles. The types below stand in for them with only the
 * members `src/` reads. Each is a supertype of its SDK type, so the host's
 * values stay assignable (test/host-v1-types.test.ts checks this), and the
 * published declarations need no SDK.
 */
import type { z } from "zod";

/** A bus event. The `event` hook hands it to the v2-vintage event mapper. */
export type Event = { type: string };

/** A message part. `chat.message` reads the parts and appends one. */
export type Part = { id: string; sessionID: string; messageID: string; type: string };

/** The user message `chat.message` receives. Only its id is read. */
export type UserMessage = { id: string };

/** The model `experimental.chat.system.transform` receives. It is not read. */
export type Model = { id: string; providerID: string };

type AskInput = {
  permission: string;
  patterns: string[];
  always: string[];
  metadata: { [key: string]: unknown };
};

export type ToolContext = {
  sessionID: string;
  messageID: string;
  agent: string;
  /** Current project directory for this session. */
  directory: string;
  /** Project worktree root for this session. */
  worktree: string;
  abort: AbortSignal;
  metadata(input: { title?: string; metadata?: { [key: string]: unknown } }): void;
  ask(input: AskInput): Promise<void>;
};

export type ToolAttachment = {
  type: "file";
  mime: string;
  url: string;
  filename?: string;
};

export type ToolResult =
  | string
  | {
      title?: string;
      output: string;
      metadata?: { [key: string]: unknown };
      attachments?: ToolAttachment[];
    };

/** A tool as the v1 host consumes it (what `tool()` returns). */
export type ToolDefinition = {
  description: string;
  args: z.ZodRawShape;
  execute(args: z.infer<z.ZodObject<z.ZodRawShape>>, context: ToolContext): Promise<ToolResult>;
};

/** The plugin context fields this plugin reads. The host passes more. */
export type PluginInput = {
  /** The host's default-vintage SDK client; read only by `createV1Clients`. */
  client: unknown;
  directory: string;
};

export type PluginOptions = Record<string, unknown>;

/** The host config object the `config` hook mutates: it adds the recall tools
 *  to `experimental.primary_tools`. */
export type Config = { experimental?: { primary_tools?: string[] } };

/** The hooks this plugin registers. */
export interface Hooks {
  dispose?: () => Promise<void>;
  event?: (input: { event: Event }) => Promise<void>;
  config?: (input: Config) => Promise<void>;
  tool?: { [key: string]: ToolDefinition };
  /** Called when a new message is received. */
  "chat.message"?: (
    input: {
      sessionID: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      messageID?: string;
      variant?: string;
    },
    output: { message: UserMessage; parts: Part[] },
  ) => Promise<void>;
  "experimental.chat.system.transform"?: (
    input: { sessionID?: string; model: Model },
    output: { system: string[] },
  ) => Promise<void>;
  /** Called before session compaction starts. */
  "experimental.session.compacting"?: (
    input: { sessionID: string },
    output: { context: string[]; prompt?: string },
  ) => Promise<void>;
}

export type Plugin = (input: PluginInput, options?: PluginOptions) => Promise<Hooks>;
