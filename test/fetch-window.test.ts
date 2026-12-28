import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { fetchMessageWindow } from "../src/fetch-window.js";
import type { HistorySource } from "../src/history/source.js";
import { createV1HistorySource } from "../src/history/v1.js";
import { createV2HistorySource, openOpencodeDb } from "../src/history/v2.js";
import { context } from "../src/context.js";
import { createFetchGate } from "../src/fetch-gate.js";
import type { ContextOutput, ErrorOutput } from "../src/types.js";
import {
  bundle,
  messagesResponse,
  paginateBundles,
  runTool,
  TEST_LIMITS,
  textPart,
  userMessage,
  type FakeHarness,
} from "./helpers.js";
import { insertMessage, insertProject, insertSession, limitSpy, makeV2PartsDb } from "./v2-db.js";

type MessageBundle = FakeHarness["messagesBySession"][string][number];

function fakeSource(all: MessageBundle[]): HistorySource {
  const client = {
    session: {
      messages: async (p: { sessionID: string; limit?: number; before?: string }) => {
        const { items, nextCursor } = paginateBundles(all, p.limit ?? all.length, p.before);
        return messagesResponse(items, nextCursor);
      },
    },
  } as unknown as OpencodeClient;
  return createV1HistorySource({ scoped: client, unscoped: client });
}

describe("fetchMessageWindow cap adherence", () => {
  it("never retains more than maxMessages with a non-dividing page size", async () => {
    // 250 messages, cap 200, page size 7 (200 % 7 !== 0). The target is the
    // OLDEST message, so paging runs newest-first straight into the cap; the
    // final clamped page must land collected on exactly 200, not overshoot.
    const all: MessageBundle[] = Array.from({ length: 250 }, (_, i) =>
      bundle(userMessage(`m-${i}`, "s", 1_000 + i), [
        textPart(`p-${i}`, "s", `m-${i}`, `context line ${i}`),
      ]),
    );

    const win = await fetchMessageWindow(fakeSource(all), {
      sessionID: "s",
      messageID: "m-0",
      before: 5,
      after: 5,
      pageMessages: 7,
      maxMessages: 200,
    });

    // The oldest target is unreachable within the cap: fetched stops at exactly
    // maxMessages (never 203, which a full non-dividing page append would give).
    expect(win.fetched).toBe(200);
    expect(win.centerIndex).toBe(-1);
    expect(win.hasMoreBefore).toBe(true);
    expect(win.missing).toMatch(/^Message m-0 is not among the newest 200 messages/);
    expect(win).not.toHaveProperty("emptySession");
  });

  it("calls a message not found only once it has read the whole session, and tells an empty one apart", async () => {
    const opts = {
      sessionID: "s",
      messageID: "gone",
      before: 2,
      after: 2,
      pageMessages: 7,
      maxMessages: 200,
    };
    const one = [bundle(userMessage("m-0", "s", 1_000), [textPart("p-0", "s", "m-0", "hi")])];
    const read = await fetchMessageWindow(fakeSource(one), opts);
    expect(read).toMatchObject({ centerIndex: -1, missing: "Message not found: gone" });
    expect(read).not.toHaveProperty("emptySession");
    const empty = await fetchMessageWindow(fakeSource([]), opts);
    expect(empty).toMatchObject({ centerIndex: -1, emptySession: true });
  });

  it("stops early (well under the cap) when the target is recent", async () => {
    const all: MessageBundle[] = Array.from({ length: 250 }, (_, i) =>
      bundle(userMessage(`m-${i}`, "s", 1_000 + i), [
        textPart(`p-${i}`, "s", `m-${i}`, `context line ${i}`),
      ]),
    );

    const win = await fetchMessageWindow(fakeSource(all), {
      sessionID: "s",
      messageID: "m-249", // newest
      before: 2,
      after: 2,
      pageMessages: 7,
      maxMessages: 200,
    });

    expect(win.fetched).toBeLessThanOrEqual(7);
    expect(win.messages.some((m) => m.info.id === "m-249")).toBe(true);
  });
});

describe("a window on a source that can name a message's position", () => {
  const COUNT = 600;
  const id = (n: number): string => `msg_${String(n).padStart(4, "0")}`;
  let source: HistorySource;
  /** Messages each page read returned. */
  const pages: number[] = [];
  let cleanup = (): void => {};

  beforeAll(async () => {
    const t = await makeV2PartsDb();
    insertProject(t.db, { id: "prj", worktree: "/w" });
    insertSession(t.db, {
      id: "ses_a",
      project_id: "prj",
      directory: "/w",
      time_created: 1,
      time_updated: COUNT,
    });
    t.db.tx(() => {
      for (let n = 1; n <= COUNT; n++) {
        insertMessage(t.db, {
          id: id(n),
          session_id: "ses_a",
          type: "user",
          seq: n * 3,
          time_created: n,
          data: { text: `line ${n}`, time: { created: n } },
        });
      }
    });
    const opened = await openOpencodeDb(t.path);
    if (!opened.ok) throw new Error(opened.reason);
    const inner = createV2HistorySource(limitSpy(opened.db));
    source = {
      ...inner,
      messagePage: async (o) => {
        const page = await inner.messagePage(o);
        pages.push(page.items.length);
        return page;
      },
      messagePageAscending: async (o) => {
        const page = await inner.messagePageAscending!(o);
        pages.push(page.items.length);
        return page;
      },
    };
    cleanup = () => {
      opened.db.close();
      t.cleanup();
    };
  });
  afterAll(() => cleanup());

  const window = (n: number | string, over: object = {}, from: HistorySource = source) => {
    pages.length = 0;
    return fetchMessageWindow(from, {
      sessionID: "ses_a",
      messageID: typeof n === "number" ? id(n) : n,
      before: 2,
      after: 2,
      pageMessages: 25,
      maxMessages: 200,
      ...over,
    });
  };
  const shown = (win: { messages: Array<{ info: { id: string } }> }) =>
    win.messages.map((m) => m.info.id);

  it.each([
    {
      where: "far from the session's end",
      n: 10,
      ids: [8, 9, 10, 11, 12],
      before: true,
      after: true,
    },
    { where: "at the start", n: 1, ids: [1, 2, 3], before: false, after: true },
    { where: "at the end", n: COUNT, ids: [598, 599, 600], before: true, after: false },
    {
      where: "whose window ends at the start",
      n: 3,
      ids: [1, 2, 3, 4, 5],
      before: false,
      after: true,
    },
  ])("reads outward from a message $where", async ({ n, ids, before, after }) => {
    const win = await window(n);
    expect(shown(win)).toEqual(ids.map(id));
    expect(win.messages[win.centerIndex]?.info.id).toBe(id(n));
    expect(win).toMatchObject({ hasMoreBefore: before, hasMoreAfter: after });
    expect(win.missing).toBeUndefined();
    expect(pages.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(5);
  });

  it("knows whether a newer message exists although none was asked for", async () => {
    const inner = await window(10, { before: 0, after: 0 });
    expect(shown(inner)).toEqual([id(10)]);
    expect(inner).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });
    const last = await window(COUNT, { before: 0, after: 0 });
    expect(last).toMatchObject({ hasMoreBefore: true, hasMoreAfter: false });
  });

  it("gathers a window over several pages and never reads more than maxMessages", async () => {
    const paged = await window(300, { before: 5, after: 5, pageMessages: 2 });
    expect(shown(paged)).toEqual(Array.from({ length: 11 }, (_, i) => id(295 + i)));
    const capped = await window(300, { before: 10, after: 10, maxMessages: 6 });
    expect(pages.reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(6);
    expect(shown(capped)).toContain(id(300));
    expect(capped).toMatchObject({ hasMoreBefore: true, hasMoreAfter: true });
  });

  it("says a message is not found without reading a page", async () => {
    expect(await window("gone")).toMatchObject({
      centerIndex: -1,
      missing: "Message not found: gone",
    });
    expect(pages).toEqual([]);
  });

  it("walks from the session's end when the source cannot name this message's position", async () => {
    const unnamed: HistorySource = {
      ...source,
      cursorsAt: async () => ({ ok: false, reason: "unsupported", error: "no cursor" }),
    };
    const win = await window(COUNT - 1, {}, unnamed);
    expect(shown(win)).toEqual([597, 598, 599, 600].map(id));
  });

  it("reports a failed read as a load error, not as a missing message", async () => {
    const fail = async () => {
      throw new Error("disk gone");
    };
    const failing: Array<Partial<HistorySource>> = [
      { cursorsAt: fail },
      { cursorsAt: async () => ({ ok: false, reason: "error", error: "disk gone" }) },
      { messagePage: fail },
      { messagePageAscending: fail },
    ];
    for (const over of failing) {
      const win = await window(10, {}, { ...source, ...over });
      expect(win.loadError).toBe("disk gone");
      expect(win.missing).toBeUndefined();
    }
  });

  it("lets recall_context show a message hundreds back, and say why it cannot on a source without cursors", async () => {
    const gate = createFetchGate({ concurrency: 2 });
    const args = { sessionID: "ses_a", messageID: id(5), window: 1 };
    const out = await runTool<ContextOutput>(context(source, gate, TEST_LIMITS), args);
    expect(out.messages.map((m) => m.message.id)).toEqual([4, 5, 6].map(id));

    const walked = { ...source, cursorsAt: undefined };
    const error = await runTool<ErrorOutput>(context(walked, gate, TEST_LIMITS), args);
    expect(error.ok).toBe(false);
    expect(error.error).toMatch(/not among the newest 200 messages .* recall_get can still open/);
  });
});
