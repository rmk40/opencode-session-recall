import { errmsg } from "./types.js";
import { compareMessages, type HistoryMessage } from "./history/model.js";
import type { HistorySource, MessagePage } from "./history/source.js";

/**
 * Bounded message-window fetch.
 *
 * The incident path was an unpaginated `session.messages({ sessionID })` that
 * pulled a whole (possibly 77MB) session into memory. Context around a hit is
 * instead assembled from bounded pages, always with an explicit `limit` and
 * under a hard cap on the messages fetched.
 *
 * A source that can name a message's position (`HistorySource.cursorsAt`, v2)
 * is read outward from the target, so the cost does not depend on where in the
 * session it lies.
 *
 * Any other source (v1) is walked newest-first, the SDK's native page order,
 * through the `X-Next-Cursor` `before` cursor. Every message NEWER than the
 * target is then fetched before the target is reached; the `before` (older)
 * side is what paging extends toward. The walk stops once the target plus its
 * requested neighbors are covered, and the cap ends it for a target that lives
 * deep in a giant session, which is then reported as missing.
 */

/** Wrap an SDK call, e.g. through the shared fetch gate. Defaults to a direct
 *  call for the browse tools, which do not share the query-path gate. */
export type FetchRunner = <T>(fn: () => Promise<T>) => Promise<T>;
const directRunner: FetchRunner = (fn) => fn();

export type MessageWindow = {
  /** Window messages, chronological (oldest-first). Empty when the target was
   *  not found within the fetch cap or the session had none. */
  messages: HistoryMessage[];
  /** Index of the target within {@link MessageWindow.messages}, -1 if absent. */
  centerIndex: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  /** Total messages fetched. */
  fetched: number;
  /** Set when a walk read the whole session and it held no message, which
   *  tells a session without data from a target that was not in it. */
  emptySession?: true;
  /** Why the target is absent, as text to show. Set whenever `centerIndex` is
   *  -1 and there is no {@link MessageWindow.loadError}. */
  missing?: string;
  /** Present when a page fetch failed. */
  loadError?: string;
};

export type MessageWindowOptions = {
  sessionID: string;
  messageID: string;
  /** Older neighbors requested (chronologically before the target). */
  before: number;
  /** Newer neighbors requested (chronologically after the target). */
  after: number;
  /** Messages per page fetch. */
  pageMessages: number;
  /** Hard cap on total messages fetched before giving up (safety valve for a
   *  target buried in a huge session). */
  maxMessages: number;
};

/** A source that can start a page at any message. */
type PositionedSource = HistorySource &
  Required<Pick<HistorySource, "cursorsAt" | "messagePageAscending">>;

function isPositioned(source: HistorySource): source is PositionedSource {
  return source.cursorsAt !== undefined && source.messagePageAscending !== undefined;
}

/**
 * Fetch a bounded window of messages around `messageID`, always in pages with a
 * `limit` and never more than `maxMessages` messages: outward from the target
 * where the source can name its position, otherwise newest-first from the
 * session's end until the target plus `before` older neighbors are covered, the
 * session ends, or the cap is reached.
 */
export async function fetchMessageWindow(
  source: HistorySource,
  opts: MessageWindowOptions,
  run: FetchRunner = directRunner,
): Promise<MessageWindow> {
  const direct = isPositioned(source) ? await fetchAround(source, opts, run) : undefined;
  return direct ?? walkToMessage(source, opts, run);
}

function absent(why: { missing: string } | { loadError: string }, fetched = 0): MessageWindow {
  return {
    messages: [],
    centerIndex: -1,
    hasMoreBefore: false,
    hasMoreAfter: false,
    fetched,
    ...why,
  };
}

/** Read outward from the target; undefined when the source has no cursor for
 *  its position. */
async function fetchAround(
  source: PositionedSource,
  opts: MessageWindowOptions,
  run: FetchRunner,
): Promise<MessageWindow | undefined> {
  const { sessionID, messageID } = opts;
  let at;
  try {
    at = await run(() => source.cursorsAt({ sessionID, messageID }));
  } catch (error) {
    return absent({ loadError: errmsg(error) });
  }
  if (!at.ok) {
    if (at.reason === "unsupported") return undefined;
    if (at.reason !== "not-found") return absent({ loadError: at.error });
    return absent({ missing: at.error ?? `Message not found: ${messageID}` });
  }

  // One message of the cap is kept for the newer side, whose read is what
  // tells whether a newer message exists.
  const olderCap = Math.max(1, opts.maxMessages - 1);
  const older = await readSide(
    (limit, before) => run(() => source.messagePage({ sessionID, limit, before })),
    at.value.older,
    Math.min(opts.before + 1, olderCap),
    opts.pageMessages,
  );
  // The message can go away between the two reads.
  if (older.items[0]?.info.id !== messageID) {
    const why =
      older.loadError !== undefined
        ? { loadError: older.loadError }
        : { missing: `Message not found: ${messageID}` };
    return absent(why, older.items.length);
  }
  const newer = await readSide(
    (limit, after) => run(() => source.messagePageAscending({ sessionID, limit, after })),
    at.value.newer,
    Math.min(Math.max(1, opts.after), opts.maxMessages - older.items.length),
    opts.pageMessages,
  );

  const newerItems = newer.items.slice(0, opts.after);
  const loadError = older.loadError ?? newer.loadError;
  return {
    messages: [...older.items.reverse(), ...newerItems],
    centerIndex: older.items.length - 1,
    hasMoreBefore: older.more,
    hasMoreAfter: newer.more || newer.items.length > newerItems.length,
    fetched: older.items.length + newer.items.length,
    ...(loadError !== undefined ? { loadError } : {}),
  };
}

/** Up to `want` messages from `start` on, one page unless a page comes back
 *  short of its limit with more to read. `more` is whether messages lie past
 *  the last one read. */
async function readSide(
  page: (limit: number, cursor: string) => Promise<MessagePage>,
  start: string,
  want: number,
  pageMessages: number,
): Promise<{ items: HistoryMessage[]; more: boolean; loadError?: string }> {
  const items: HistoryMessage[] = [];
  let cursor: string | null = start;
  while (cursor !== null && items.length < want) {
    try {
      const read: MessagePage = await page(Math.min(pageMessages, want - items.length), cursor);
      items.push(...read.items);
      cursor = read.nextCursor;
    } catch (error) {
      return { items, more: true, loadError: errmsg(error) };
    }
  }
  return { items, more: cursor !== null };
}

async function walkToMessage(
  source: HistorySource,
  opts: MessageWindowOptions,
  run: FetchRunner,
): Promise<MessageWindow> {
  const collected: HistoryMessage[] = []; // newest-first accumulation
  const seen = new Set<string>();
  let cursor: string | undefined;
  let reachedEnd = false;
  let loadError: string | undefined;

  for (;;) {
    // Clamp the page request to the remaining cap capacity so a non-dividing
    // page size can never retain more than `maxMessages`; the append is also
    // truncated below as a belt-and-suspenders guarantee.
    const remaining = opts.maxMessages - collected.length;
    if (remaining <= 0) break;
    const limit = Math.min(opts.pageMessages, remaining);
    let page;
    try {
      page = await run(() =>
        source.messagePage({ sessionID: opts.sessionID, limit, before: cursor }),
      );
    } catch (error) {
      loadError = errmsg(error);
      break;
    }
    for (const msg of page.items) {
      if (collected.length >= opts.maxMessages) break;
      if (seen.has(msg.info.id)) continue;
      seen.add(msg.info.id);
      collected.push(msg);
    }
    cursor = page.nextCursor ?? undefined;
    if (!cursor) {
      reachedEnd = true;
      break;
    }
    // Stop once the target is covered with enough older context. In newest-first
    // order, messages after the target index are the OLDER ones.
    const idx = collected.findIndex((m) => m.info.id === opts.messageID);
    if (idx !== -1 && collected.length - 1 - idx >= opts.before) break;
    if (collected.length >= opts.maxMessages) break;
  }

  const chrono = [...collected].sort(compareMessages);
  const centerIndex = chrono.findIndex((m) => m.info.id === opts.messageID);
  if (centerIndex === -1) {
    const missing = reachedEnd
      ? `Message not found: ${opts.messageID}`
      : `Message ${opts.messageID} is not among the newest ${collected.length} messages of the session, which is as far back as this read goes on this host; recall_get can still open the message by its id`;
    return {
      messages: [],
      centerIndex: -1,
      hasMoreBefore: !reachedEnd,
      hasMoreAfter: false,
      fetched: collected.length,
      ...(reachedEnd && collected.length === 0 ? { emptySession: true as const } : {}),
      ...(loadError !== undefined ? { loadError } : { missing }),
    };
  }

  const start = Math.max(0, centerIndex - opts.before);
  const end = Math.min(chrono.length, centerIndex + opts.after + 1);
  const windowMsgs = chrono.slice(start, end);
  // More older messages exist if the window was trimmed at the front, or the cap
  // stopped paging before the requested older neighbors were reached.
  const hasMoreBefore = start > 0 || (!reachedEnd && centerIndex - opts.before < 0);
  const hasMoreAfter = end < chrono.length;

  return {
    messages: windowMsgs,
    centerIndex: centerIndex - start,
    hasMoreBefore,
    hasMoreAfter,
    fetched: collected.length,
    ...(loadError !== undefined ? { loadError } : {}),
  };
}
