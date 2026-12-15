import { pathToFileURL } from "node:url";

/**
 * Loads the plugin from a built entry the way an opencode v1 host does and
 * calls `server(ctx, options)` in a process of its own: under Node or Bun,
 * from the repository's `server.js` shim or from an installed package. The
 * context's client is a stub whose fetch answers in memory, so `server` loads
 * the v1 history chunk, which bundles the SDK client, and builds its clients
 * over that fetch. `recall_messages` then reads one page of a session, a
 * single request bounded by its `limit`. Prints one JSON line for the check
 * (`bundle.check.ts`) to assert on.
 *
 * Arguments: the entry file, the needle and the session id that holds it. The
 * plugin runs in ephemeral mode, so it writes no store. Built into
 * `test-dist/` by `npm run build:test-worker`, so it imports nothing of the
 * plugin's sources: the plugin under test is the built entry alone.
 */

type ToolDefinition = {
  execute(args: Record<string, unknown>, context: unknown): Promise<unknown>;
};
type Hooks = { tool?: Record<string, ToolDefinition>; dispose?: () => Promise<void> };
type Plugin = { server(ctx: unknown, options?: Record<string, unknown>): Promise<Hooks> };

const BASE_URL = "http://opencode.test";

async function main(): Promise<void> {
  const [entry, needle, sessionID] = process.argv.slice(2);
  if (!entry || !needle || !sessionID) {
    throw new Error("usage: v1-scenario <entry> <needle> <session id>");
  }
  const messagePath = `/session/${sessionID}/message`;
  const message = {
    info: {
      id: "msg_v1",
      sessionID,
      role: "user",
      time: { created: 1_100 },
      agent: "build",
      model: { providerID: "provider", modelID: "model" },
    },
    parts: [
      {
        id: "prt_v1",
        sessionID,
        messageID: "msg_v1",
        type: "text",
        text: `where does the ${needle} cache live`,
      },
    ],
  };
  const requests: string[] = [];
  // The SDK client hands its fetch a Request. Every path but the session's
  // messages answers with an empty list.
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.pathname}${url.search}`);
    const body = url.pathname === messagePath ? [message] : [];
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
  };
  const ctx = {
    client: { _client: { getConfig: () => ({ baseUrl: BASE_URL, fetch, headers: {} }) } },
    directory: "/w",
  };

  const plugin = ((await import(pathToFileURL(entry).href)) as { default: Plugin }).default;
  const hooks = await plugin.server(ctx, { mode: "ephemeral" });
  const tool = hooks.tool?.recall_messages;
  if (!tool) throw new Error("server registered no recall_messages tool");

  const before = requests.length;
  const result = await tool.execute(
    { sessionID, limit: 5 },
    {
      sessionID: "ses_current",
      messageID: "msg_current",
      agent: "build",
      directory: "/w",
      worktree: "/w",
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
    },
  );
  const output = typeof result === "string" ? result : JSON.stringify(result);
  const messageRequests = requests.slice(before).filter((line) => line.includes(messagePath));
  await hooks.dispose?.();
  console.log(JSON.stringify({ found: output.includes(needle), messageRequests }));
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    process.exit(1);
  },
);
