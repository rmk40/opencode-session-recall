import type { FetchRunner } from "./fetch-window.js";
import type { HistorySource } from "./history/source.js";
import type { Card } from "./store.js";

/** The project opencode files every folder outside a repository under. Its
 *  sessions share nothing, so it never ties two of them together. */
const NO_REPOSITORY = "global";

/**
 * The opencode project the calling session belongs to, by its live record or
 * else its card. Project scope covers every session of that project wherever
 * its folder is (a worktree kept outside the repository, or where the
 * repository used to be), which comparing folders cannot see. Undefined when
 * the session has no project of its own or nothing says which.
 */
export async function callerProject(
  source: HistorySource,
  sessionID: string | undefined,
  card: Pick<Card, "projectId"> | undefined,
  run: FetchRunner = (fn) => fn(),
): Promise<string | undefined> {
  let project: unknown = card?.projectId;
  if (sessionID && source.unavailable === undefined) {
    try {
      const live = await run(() => source.getSession(sessionID, { scope: "project" }));
      // Host rows are not validated against their type.
      if (live.ok && live.value.projectID) project = live.value.projectID;
    } catch {
      // The card's project stands in.
    }
  }
  return typeof project === "string" && project !== "" && project !== NO_REPOSITORY
    ? project
    : undefined;
}
