import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TranslationStore } from "../src/extension/translation-store";
import { planPlayback } from "../src/shared/playback-plan";
import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { CaptionTranslationSettings } from "../src/shared/settings";
import type { TraceEvent } from "../src/shared/trace";
import {
  providerSendWindowMs,
  translationBatchLimit,
  translationSendsPerSecond,
} from "../src/shared/tuning";
import { required } from "./fixtures/assert";
import { sessionStorage } from "./fixtures/extension-storage";
import {
  packedCues,
  prefetchItems,
  providerReply,
  requestedTexts,
  translationReply,
} from "./fixtures/provider";

type FetchMock = (url: string, init: RequestInit) => Promise<Response>;

let TranslationQueue: typeof import("../src/extension/queue").TranslationQueue;
let failureOf: typeof import("../src/shared/provider-error").failureOf;

const flush = async () => await vi.advanceTimersByTimeAsync(0);

const deferredGate = () => {
  let finish!: () => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, resolve: finish };
};

const pendingProvider = () => {
  const requests: {
    texts: string[];
    signal: AbortSignal;
    resolve: (value: Response) => void;
  }[] = [];
  const fetch = vi.fn<FetchMock>(
    async (_url, init) =>
      // oxlint-disable-next-line promise/avoid-new -- deferred fetch response controlled by test
      await new Promise<Response>((resolve) => {
        requests.push({
          texts: requestedTexts(init),
          signal: required(init.signal, "fetch signal"),
          resolve,
        });
      })
  );
  vi.stubGlobal("fetch", fetch);
  const batches = () => requests.map((request) => request.texts);
  const reply = (index: number) => {
    requests[index].resolve(
      providerReply(requests[index].texts, (text) => `${text} 译文`)
    );
  };
  return { fetch, requests, batches, reply };
};

const settings: CaptionTranslationSettings = {
  ...DEFAULT_SETTINGS,
  provider: "openai",
  captionLanguage: "en" as const,
  pageTitle: "",
  apiKey: "test-key",
  model: "test-model",
};

describe("translation queue", () => {
  beforeEach(async () => {
    vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
    vi.useFakeTimers();
    vi.resetModules();
    ({ TranslationQueue } = await import("../src/extension/queue"));
    ({ failureOf } = await import("../src/shared/provider-error"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("fails one caption without retrying and keeps its neighbors cached", async () => {
    const { fetch, requests } = pendingProvider();
    const queue = new TranslationQueue();
    const cues = [
      { text: "Before.", start: 0, end: 3 },
      { text: "Middle.", start: 3, end: 14 },
      { text: "After.", start: 14, end: 25 },
    ];
    const pending = queue.prefetch("tab", settings, cues);
    await flush();
    requests[0].resolve(translationReply("之前。"));
    requests[1].resolve(translationReply(""));
    requests[2].resolve(translationReply("之后。"));
    await expect(pending).resolves.toStrictEqual(["之前。", null, "之后。"]);
    await expect(
      Promise.all([
        queue.lookup(settings, "Before."),
        queue.lookup(settings, "After."),
      ])
    ).resolves.toStrictEqual(["之前。", "之后。"]);
    await expect(queue.prefetch("tab", settings, cues)).resolves.toStrictEqual([
      "之前。",
      null,
      "之后。",
    ]);
    await expect(queue.request("tab", settings, "Middle.")).rejects.toThrow(
      "invalid response"
    );
    await vi.advanceTimersByTimeAsync(16_000);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("caches content the Provider leaves unchanged", async () => {
    const { fetch, requests } = pendingProvider();
    const queue = new TranslationQueue();
    const pending = queue.request("tab", settings, "OpenAI");
    await flush();
    requests[0].resolve(translationReply("OpenAI"));
    await expect(pending).resolves.toBe("OpenAI");
    await expect(queue.request("other-tab", settings, "OpenAI")).resolves.toBe(
      "OpenAI"
    );
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects an invalid result without retrying or caching it in English and Chinese", async () => {
    for (const { language, message } of [
      {
        language: "en-US",
        message:
          "Provider returned an invalid response stream. Unable to translate.",
      },
      { language: "zh-CN", message: "Provider 回复非法信息流，无法翻译" },
    ]) {
      vi.resetModules();
      vi.stubGlobal("navigator", { language });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      ({ TranslationQueue } = await import("../src/extension/queue"));
      const fetch = vi.fn<FetchMock>(async () => {
        await Promise.resolve();
        return translationReply("");
      });
      vi.stubGlobal("fetch", fetch);
      const queue = new TranslationQueue();
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(queue.request("tab", settings, "Broken.")).rejects.toThrow(
        message
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetch).toHaveBeenCalledOnce();
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(queue.lookup(settings, "Broken.")).resolves.toBeNull();
    }
  });

  it("shares pending work within the send budget and serves a completed cue from the cache", async () => {
    const { fetch, requests, batches } = pendingProvider();
    const queue = new TranslationQueue();
    const first = queue.request("tab-1", settings, "First");
    await flush();
    const second = queue.request("tab-2", settings, "Second");
    await flush();
    const third = queue.request("tab-extra", settings, "Third");
    await flush();
    const current = queue.request("tab-1", settings, "Current");
    await flush();
    const shared = queue.request("tab-3", settings, "Current");
    await flush();
    expect({
      batches: batches(),
      aborted: requests.map((request) => request.signal.aborted),
    }).toStrictEqual({
      batches: [["First"], ["Second"], ["Third"]],
      aborted: [false, false, false],
    });
    for (const request of requests) {
      request.resolve(providerReply(request.texts, (text) => `${text} 译文`));
    }
    await vi.advanceTimersByTimeAsync(1000);
    expect(batches()).toStrictEqual([
      ["First"],
      ["Second"],
      ["Third"],
      ["Current"],
    ]);
    requests[3].resolve(providerReply(["Current"], () => "Current 译文"));
    await expect(
      Promise.all([first, second, third, current, shared])
    ).resolves.toStrictEqual([
      "First 译文",
      "Second 译文",
      "Third 译文",
      "Current 译文",
      "Current 译文",
    ]);
    await expect(queue.request("tab-4", settings, "Current")).resolves.toBe(
      "Current 译文"
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("translates the next caption after a timeout without pausing or retrying that batch", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      const texts = requestedTexts(init);
      if (texts.includes("Stale")) {
        const timeout = new Error("The operation was aborted due to timeout");
        timeout.name = "TimeoutError";
        throw timeout;
      }
      return providerReply(texts, (text) => `${text} 译文`);
    });
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    const failed = queue.prefetch(
      "tab",
      settings,
      prefetchItems(["Stale", "Passed"])
    );
    await flush();
    const failedResult = await failed;
    const callsAfterFirst = fetch.mock.calls.length;
    void queue.prefetch("tab", settings, prefetchItems(["Stale", "Passed"]));
    await flush();
    await flush();
    expect({
      failedResult,
      callsAfterFirst,
      callsAfterDuplicate: fetch.mock.calls.length,
    }).toStrictEqual({
      failedResult: [null, "Passed 译文"],
      callsAfterFirst: 2,
      callsAfterDuplicate: 2,
    });
    await expect(queue.request("tab", settings, "Stale")).rejects.toThrow(
      "The request timed out"
    );
    const callsAfterStale = fetch.mock.calls.length;
    const next = queue.prefetch("tab", settings, prefetchItems(["Later"], 1));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect({
      callsAfterStale,
      nextResult: await next,
      finalCalls: fetch.mock.calls.length,
    }).toStrictEqual({
      callsAfterStale: 2,
      nextResult: ["Later 译文"],
      finalCalls: 3,
    });
  });

  it("keeps HTTP 401 and 500 failures while backing off after a prefetch", async () => {
    const readFailure = failureOf;
    for (const { status, message } of [
      { status: 401, message: "The API Key is invalid or expired." },
      { status: 500, message: "Provider request failed" },
    ]) {
      vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
      const fetch = vi
        .fn<FetchMock>()
        .mockResolvedValue(new Response("", { status }));
      vi.stubGlobal("fetch", fetch);
      const queue = new TranslationQueue();
      const ahead = queue.prefetch("tab", settings, prefetchItems(["Ahead"]));
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
      const failure = { kind: "http", status, message };
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(
        queue
          .request("tab", settings, "Ahead")
          .catch((error: unknown) => readFailure(error, "Request failed"))
      ).resolves.toStrictEqual(failure);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(ahead).resolves.toStrictEqual([null]);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(
        queue
          .request("tab", settings, "Visible")
          .catch((error: unknown) => readFailure(error, "Request failed"))
      ).resolves.toStrictEqual(failure);
      expect(fetch).toHaveBeenCalledOnce();
      queue.reset();
      fetch.mockResolvedValue(providerReply(["Visible"], () => "可见"));
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(queue.request("tab", settings, "Visible")).resolves.toBe(
        "可见"
      );
    }
  });

  it("does not cache a failed request, but still serves cached cues while the provider backs off", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValueOnce(providerReply(["Cached"], () => "已缓存"))
      .mockResolvedValue(new Response("", { status: 429 }));
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    const initialCached = await queue.request("tab", settings, "Cached");
    await expect(queue.request("tab", settings, "First")).rejects.toThrow(
      "Rate limit"
    );
    await expect(queue.request("tab", settings, "Second")).rejects.toThrow(
      "Rate limit"
    );
    const replayCached = await queue.request("tab", settings, "Cached");
    const prefetched = await queue.prefetch(
      "tab",
      settings,
      packedCues(["Cached", "First"])
    );
    expect({
      initialCached,
      replayCached,
      prefetched,
      callsBeforeBackoff: fetch.mock.calls.length,
    }).toStrictEqual({
      initialCached: "已缓存",
      replayCached: "已缓存",
      prefetched: ["已缓存", null],
      callsBeforeBackoff: 2,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(queue.request("tab", settings, "First")).rejects.toThrow(
      "Rate limit"
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps finished translations through a settings reset and requests again only for other provider settings", async () => {
    const { fetch, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const first = queue.request("tab", settings, "Cue");
    await flush();
    reply(0);
    await expect(first).resolves.toBe("Cue 译文");
    queue.reset();
    await expect(queue.request("tab", settings, "Cue")).resolves.toBe(
      "Cue 译文"
    );
    expect(fetch).toHaveBeenCalledOnce();
    queue.reset();
    const changed = queue.request(
      "tab",
      { ...settings, model: "other-model" },
      "Cue"
    );
    await flush();
    expect(fetch).toHaveBeenCalledTimes(2);
    reply(1);
    await expect(changed).resolves.toBe("Cue 译文");
  });

  it("forgets the oldest translations beyond the cache limit", async () => {
    const { fetch, reply } = pendingProvider();
    let queue = new TranslationQueue(new TranslationStore(2));
    for (const [index, text] of ["A", "B", "C"].entries()) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(1000);
      const done = queue.request("tab", settings, text);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
      reply(index);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await done;
      if (index === 1) {
        queue = new TranslationQueue(new TranslationStore(2));
      }
    }
    await expect(queue.request("tab", settings, "C")).resolves.toBe("C 译文");
    await expect(queue.request("tab", settings, "B")).resolves.toBe("B 译文");
    expect(fetch).toHaveBeenCalledTimes(3);
    void queue.request("tab", settings, "A");
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("finishes a sent batch in order after its window changes and reuses the cache", async () => {
    const { batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const opening = queue.prefetch("tab", settings, packedCues(["A", "B"]));
    await flush();
    const sliding = queue.prefetch("tab", settings, packedCues(["B", "C"]));
    await flush();
    expect(batches()).toStrictEqual([["A", "B"], ["C"]]);
    reply(0);
    reply(1);
    await expect(opening).resolves.toStrictEqual(["A 译文", "B 译文"]);
    await expect(sliding).resolves.toStrictEqual(["B 译文", "C 译文"]);
    const replay = queue.prefetch("tab", settings, packedCues(["A", "C"]));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await expect(replay).resolves.toStrictEqual(["A 译文", "C 译文"]);
    expect(batches()).toHaveLength(2);
  });

  it("keeps sending with earlier requests pending and prioritizes a visible caption", async () => {
    const { batches, requests } = pendingProvider();
    const queue = new TranslationQueue();
    const cues = prefetchItems(
      Array.from({ length: 12 }, (_, index) => `Cue ${index + 1}`)
    );
    const planned = planPlayback({ time: 0, rate: 1.5, cues }).map((request) =>
      request.cues.map((cue) => cue.text)
    );
    void queue.prefetch("tab", settings, cues, 0, 1.5);
    await flush();
    const openingBatches = batches();
    const visible = queue.request("tab", settings, "Visible now");
    await flush();
    const batchesAfterVisible = batches();
    const firstAborted = requests[0].signal.aborted;
    await vi.advanceTimersByTimeAsync(999);
    const batchesAt999 = batches();
    const expectedOpening = planned.slice(0, translationSendsPerSecond);
    expect({
      plannedExceedsBudget: planned.length > translationSendsPerSecond,
      openingBatches,
      batchesAfterVisible,
      firstAborted,
      batchesAt999,
    }).toStrictEqual({
      plannedExceedsBudget: true,
      openingBatches: expectedOpening,
      batchesAfterVisible: expectedOpening,
      firstAborted: false,
      batchesAt999: expectedOpening,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect({
      prioritizedBatch: batches()[translationSendsPerSecond],
      totalBatches: batches().length,
      noneAborted: requests.every((request) => !request.signal.aborted),
    }).toStrictEqual({
      prioritizedBatch: ["Visible now"],
      totalBatches: translationSendsPerSecond * 2,
      noneAborted: true,
    });
    requests[translationSendsPerSecond].resolve(
      providerReply(["Visible now"], () => "可见")
    );
    expect({
      visibleResult: await visible,
      nextBatch: batches()[translationSendsPerSecond + 1],
    }).toStrictEqual({
      visibleResult: "可见",
      nextBatch: planned[translationSendsPerSecond],
    });
  });

  it("sends a newly near cue without waiting for the pack already in flight", async () => {
    const { batches, requests } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.prefetch("tab", settings, packedCues(["Cue 1", "Cue 2"]));
    await flush();
    void queue.prefetch("tab", settings, packedCues(["Cue 2", "Cue 3"]));
    await flush();
    expect(batches()).toStrictEqual([["Cue 1", "Cue 2"], ["Cue 3"]]);
    expect(requests[0].signal.aborted).toBeFalsy();
    expect(requests[1].signal.aborted).toBeFalsy();
  });

  it("keeps sent packs in the budget and sends the landing when a slot opens", async () => {
    const { batches, requests, reply } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.prefetch(
      "tab",
      settings,
      prefetchItems(["Now", "Soon", "Later", "After", "Last"])
    );
    await flush();
    const openingBatches = batches();
    queue.hold("tab", 50);
    const countAfterHold = batches().length;
    void queue.prefetch("tab", settings, prefetchItems(["Landed"], 50), 50);
    await flush();
    const countAfterLandPrefetch = batches().length;
    await vi.advanceTimersByTimeAsync(providerSendWindowMs - 1);
    expect({
      openingBatches,
      openingCount: openingBatches.length,
      countAfterHold,
      countAfterLandPrefetch,
      countBeforeWindow: batches().length,
    }).toStrictEqual({
      openingBatches: [["Now"], ["Soon", "Later"], ["After", "Last"]],
      openingCount: translationSendsPerSecond,
      countAfterHold: 3,
      countAfterLandPrefetch: translationSendsPerSecond,
      countBeforeWindow: translationSendsPerSecond,
    });
    await vi.advanceTimersByTimeAsync(1);
    const landedBatch = batches().at(-1);
    const anyAborted = requests.some((request) => request.signal.aborted);
    reply(1);
    await vi.advanceTimersByTimeAsync(0);
    expect({
      landedBatch,
      anyAborted,
      cachedLater: await queue.lookup(settings, "Later"),
    }).toStrictEqual({
      landedBatch: ["Landed"],
      anyAborted: false,
      cachedLater: "Later 译文",
    });
  });

  it("drops an unsent pack at the seek position until a settled snapshot arrives", async () => {
    const { batches } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.request("other", settings, "Other");
    await flush();
    void queue.request("another", settings, "Another");
    await flush();
    const cues = prefetchItems(["Now", "Soon", "Landing", "After"]);
    void queue.prefetch("tab", settings, cues, 0, 1.5);
    await flush();
    expect(batches()).toStrictEqual([["Other"], ["Another"], ["Now"]]);
    queue.hold("tab", 8.6);
    await vi.advanceTimersByTimeAsync(1000);
    expect(batches()).toHaveLength(3);
    void queue.prefetch("tab", settings, cues, 8.6, 1.5);
    await flush();
    expect(batches().slice(3)).toStrictEqual([["Landing"], ["After"]]);
  });

  it("reuses whole in-flight batches and keeps the send budget through single, stepped, and return seeks", async () => {
    for (const { jumps, interval } of [
      { jumps: [5], interval: 0 },
      { jumps: [5, 10, 15, 20, 25], interval: 400 },
      { jumps: [30, 25, 0], interval: 0 },
    ]) {
      vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      const sends: { at: number; texts: string[]; signal: AbortSignal }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<FetchMock>(async (_url, init) => {
          const texts = requestedTexts(init);
          sends.push({
            at: Date.now(),
            texts,
            signal: required(init.signal, "fetch signal"),
          });
          // oxlint-disable-next-line promise/avoid-new -- delayed fetch response controlled by fake timers
          return await new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(providerReply(texts, (text) => `${text} 译文`));
            }, 2500);
          });
        })
      );
      const queue = new TranslationQueue();
      const cues = Array.from({ length: 40 }, (_, index) => ({
        text: `Cue ${index}`,
        start: index * 3,
        end: (index + 1) * 3,
      }));
      void queue.prefetch("tab", settings, cues);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
      expect(sends).toHaveLength(translationSendsPerSecond);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(100);
      for (const [index, time] of jumps.entries()) {
        if (index) {
          // oxlint-disable-next-line no-await-in-loop -- sequential test step
          await vi.advanceTimersByTimeAsync(interval);
        }
        queue.hold("tab", time);
        void queue.request("tab", settings, `Cue ${Math.floor(time / 3)}`);
        void queue.prefetch(
          "tab",
          settings,
          cues.filter((cue) => cue.end > time),
          time
        );
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await flush();
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(6000);
      const texts = sends.flatMap((send) => send.texts);
      expect(texts).toContain(
        `Cue ${Math.floor(required(jumps.at(-1), "last jump") / 3)}`
      );
      expect(texts).toHaveLength(new Set(texts).size);
      expect(sends.every((send) => !send.signal.aborted)).toBeTruthy();
      for (const { at } of sends) {
        expect(
          sends.filter(
            (send) => at <= send.at && send.at < at + providerSendWindowMs
          ).length
        ).toBeLessThanOrEqual(translationSendsPerSecond);
      }
      queue.reset();
    }
  });

  it("reuses a sent landing batch and resolves every member from the original response", async () => {
    const { batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const cues = prefetchItems(["Now", "Soon", "Later", "After", "Last"]);
    void queue.prefetch("tab", settings, cues);
    await flush();
    queue.hold("tab", 5);
    const landing = queue.request("tab", settings, "Soon");
    void queue.prefetch("tab", settings, cues.slice(1), 5);
    const neighbor = queue.request("tab", settings, "Later");
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(batches()).toStrictEqual([
      ["Now"],
      ["Soon", "Later"],
      ["After", "Last"],
    ]);
    reply(1);
    await expect(landing).resolves.toBe("Soon 译文");
    await expect(neighbor).resolves.toBe("Later 译文");
    queue.reset();
  });

  it("does not retain an old caption failure after its window has already left", async () => {
    const { requests, reply } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.prefetch("tab", settings, prefetchItems(["Old"]));
    await flush();
    queue.hold("tab", 50);
    void queue.prefetch("tab", settings, prefetchItems(["Landing"], 50), 50);
    await flush();
    requests[0].resolve(translationReply(""));
    await flush();
    queue.hold("tab", 0);
    const returned = queue.request("tab", settings, "Old");
    await flush();
    expect(requests).toHaveLength(3);
    reply(2);
    await expect(returned).resolves.toBe("Old 译文");
    queue.reset();
  });

  it("resumes a DOM-only caption after holding a seek without requiring a timeline snapshot", async () => {
    const { batches } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.request("tab", settings, "Old DOM caption").catch(() => {});
    await flush();
    queue.hold("tab", 20);
    void queue.request("tab", settings, "Landed DOM caption");
    await flush();
    expect(batches()).toStrictEqual([
      ["Old DOM caption"],
      ["Landed DOM caption"],
    ]);
  });

  it("keeps sent captions reusable after a new snapshot leaves them behind", async () => {
    const { batches, requests } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.prefetch(
      "tab",
      settings,
      prefetchItems(["Old", "Soon", "Later"])
    );
    await flush();
    void queue.request("tab", settings, "Old").catch(() => {});
    await flush();
    void queue.prefetch("tab", settings, prefetchItems(["Landed"], 20), 20);
    await flush();
    expect(requests[0].signal.aborted).toBeFalsy();
    expect(requests[1].signal.aborted).toBeFalsy();
    await vi.advanceTimersByTimeAsync(1000);
    expect(batches().at(-1)).toStrictEqual(["Landed"]);
  });

  it("does not let another playing tab send a paused tab's transport-pending pack", async () => {
    const { batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    for (const text of ["A", "B", "C"]) {
      void queue.request(text, settings, text);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
    }
    reply(0);
    reply(1);
    await flush();
    void queue.prefetch("paused-tab", settings, packedCues(["Paused cue"], 2));
    await flush();
    queue.pause("paused-tab");
    void queue.request("playing-tab", settings, "Playing cue");
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(batches()).toStrictEqual([["A"], ["B"], ["C"], ["Playing cue"]]);
    queue.resume("paused-tab");
    await vi.advanceTimersByTimeAsync(1000);
    expect(batches().at(-1)).toStrictEqual(["Paused cue"]);
  });

  it("does not send a cue outside the buffer or a cue that is already translated", async () => {
    const { batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const cues = prefetchItems(
      Array.from({ length: 16 }, (_, index) => `Cue ${index + 1}`)
    );
    const shuffled = cues.map((cue, index) => ({ ...cue, segment: index }));
    const planned = planPlayback({ time: 0, rate: 1, cues }).map((request) =>
      request.cues.map((cue) => cue.text)
    );
    void queue.prefetch("tab", settings, shuffled);
    await flush();
    expect(batches()).toStrictEqual(
      planned.slice(0, translationSendsPerSecond)
    );
    for (let index = 0; index < planned.length; index += 1) {
      reply(index);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(batches()).toStrictEqual(planned);
    expect(planned.flat()).not.toContain("Cue 10");
    void queue.prefetch("tab", settings, cues, 4);
    await flush();
    expect(
      batches()
        .flat()
        .filter((text) => text === "Cue 2")
    ).toHaveLength(1);
    void queue.prefetch("tab", settings, prefetchItems(["Cue 16"], 60), 60);
    await flush();
    expect(batches().at(-1)).toStrictEqual(["Cue 16"]);
  });

  it("keeps a shared caption running until every consumer leaves", async () => {
    const { requests, reply } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.prefetch(
      "tab",
      settings,
      packedCues(["Shared cue", "Next cue"])
    );
    await flush();
    void queue.prefetch("other-tab", settings, packedCues(["Shared cue"]));
    await flush();
    const visible = queue.request("other-tab", settings, "Shared cue");
    await flush();
    void queue.prefetch("tab", settings, []);
    await flush();
    expect(requests[0].signal.aborted).toBeFalsy();
    expect(requests).toHaveLength(1);
    reply(0);
    await expect(visible).resolves.toBe("Shared cue 译文");
    await expect(queue.lookup(settings, "Next cue")).resolves.toBe(
      "Next cue 译文"
    );
  });

  it("finishes sent requests while paused and does not send the rest until playback resumes", async () => {
    const { fetch, requests, batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const cues = prefetchItems(
      Array.from({ length: 8 }, (_, index) => `Cue ${index + 1}`)
    );
    const planned = planPlayback({ time: 0, rate: 1.5, cues }).map((request) =>
      request.cues.map((cue) => cue.text)
    );
    void queue.prefetch("tab", settings, cues, 0, 1.5);
    await flush();
    const visible = queue.request("tab", settings, cues[0].text);
    await flush();
    expect(batches().slice(0, translationSendsPerSecond)).toStrictEqual(
      planned.slice(0, translationSendsPerSecond)
    );
    queue.pause("tab");
    await vi.advanceTimersByTimeAsync(5000);
    expect({
      fetchCalls: fetch.mock.calls.length,
      noneAborted: requests
        .slice(0, translationSendsPerSecond)
        .every((request) => !request.signal.aborted),
    }).toStrictEqual({
      fetchCalls: translationSendsPerSecond,
      noneAborted: true,
    });
    reply(0);
    await expect(visible).resolves.toBe("Cue 1 译文");
    expect(fetch).toHaveBeenCalledTimes(translationSendsPerSecond);
    queue.resume("tab");
    expect(batches()[translationSendsPerSecond]).toStrictEqual(
      planned[translationSendsPerSecond]
    );
  });

  it("keeps queued packs parked through a provider backoff", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(new Response("", { status: 429 }));
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    const cues = prefetchItems(
      Array.from({ length: 12 }, (_, index) => `Cue ${index + 1}`)
    );
    void queue.prefetch("tab", settings, cues, 0, 1.5);
    await flush();
    await flush();
    expect(fetch).toHaveBeenCalledTimes(translationSendsPerSecond);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(fetch).toHaveBeenCalledTimes(translationSendsPerSecond);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(translationSendsPerSecond * 2);
  });

  it("does not send a pack that leaves the plan before a slot opens", async () => {
    const { fetch, batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const cues = prefetchItems(
      Array.from({ length: 8 }, (_, index) => `Cue ${index + 1}`)
    );
    const planned = planPlayback({ time: 0, rate: 1.5, cues }).map((request) =>
      request.cues.map((cue) => cue.text)
    );
    void queue.prefetch("tab", settings, cues, 0, 1.5);
    await flush();
    void queue.prefetch("tab", settings, prefetchItems(planned[0]));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetch).toHaveBeenCalledTimes(translationSendsPerSecond);
    expect(batches()).toStrictEqual(
      planned.slice(0, translationSendsPerSecond)
    );
    reply(0);
    await flush();
    expect(fetch).toHaveBeenCalledTimes(translationSendsPerSecond);
    expect(batches()).toStrictEqual(
      planned.slice(0, translationSendsPerSecond)
    );
  });

  it("cancels an in-flight batch when playback leaves and does not retry it", async () => {
    const { fetch, requests } = pendingProvider();
    const queue = new TranslationQueue();
    const pending = queue.prefetch(
      "tab",
      settings,
      packedCues(["First", "Second"])
    );
    await flush();
    const first = queue.request("tab", settings, "First");
    await flush();
    const second = queue.request("tab", settings, "Second");
    await flush();
    await flush();
    expect(fetch).toHaveBeenCalledOnce();
    void queue.prefetch("tab", settings, []);
    await flush();
    expect(requests[0].signal.aborted).toBeTruthy();
    await expect(first).rejects.toThrow("Subtitles have changed");
    await expect(second).rejects.toThrow("Subtitles have changed");
    const pendingResult = await pending;
    for (const request of requests) {
      request.resolve(providerReply(request.texts, () => "过期译文"));
    }
    await flush();
    const [firstCached, secondCached] = await Promise.all([
      queue.lookup(settings, "First"),
      queue.lookup(settings, "Second"),
    ]);
    await vi.advanceTimersByTimeAsync(1000);
    expect({
      pendingResult,
      firstCached,
      secondCached,
      fetchCalls: fetch.mock.calls.length,
    }).toStrictEqual({
      pendingResult: [null, null],
      firstCached: null,
      secondCached: null,
      fetchCalls: 1,
    });
  });

  it("resolves captions independently and replays each from cache", async () => {
    const { fetch, requests, batches } = pendingProvider();
    const queue = new TranslationQueue();
    const pending = queue.prefetch(
      "tab",
      settings,
      packedCues(["First", "Second"])
    );
    await flush();
    expect(batches()).toStrictEqual([["First", "Second"]]);
    const first = queue.request("tab", settings, "First");
    await flush();
    requests[0].resolve(
      providerReply(["First", "Second"], (text) =>
        text === "First" ? "第一句" : "第二句"
      )
    );
    expect({
      first: await first,
      lookup: await queue.lookup(settings, "First"),
      pending: await pending,
      replay: await queue.request("tab", settings, "First"),
      fetchCalls: fetch.mock.calls.length,
    }).toStrictEqual({
      first: "第一句",
      lookup: "第一句",
      pending: ["第一句", "第二句"],
      replay: "第一句",
      fetchCalls: 1,
    });
  });

  it("packs a short list without padding it to the batch limit and never mixes tabs", async () => {
    const { batches } = pendingProvider();
    const queue = new TranslationQueue();
    void queue.prefetch("tab", settings, packedCues(["Cue 1", "Cue 2"]));
    await flush();
    void queue.prefetch("other-tab", settings, packedCues(["Other 1"]));
    await flush();
    expect(batches()).toStrictEqual([["Cue 1", "Cue 2"], ["Other 1"]]);
    expect(
      batches().every((batch) => batch.length <= translationBatchLimit)
    ).toBeTruthy();
  });

  it("traces each batch by tab without its keys, texts or error messages, excluding send-budget wait from duration", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      const texts = requestedTexts(init);
      if (texts.includes("Slow")) {
        const timeout = new Error("The operation was aborted due to timeout");
        timeout.name = "TimeoutError";
        throw timeout;
      }
      return providerReply(texts, (text) => `${text} 译文`);
    });
    vi.stubGlobal("fetch", fetch);
    const events: TraceEvent[] = [];
    const queue = new TranslationQueue(undefined, (event) => {
      events.push(event);
    });
    const prefetched = await queue.prefetch(
      "7:0",
      settings,
      prefetchItems(["First", "Second"])
    );
    const slow = queue.prefetch("7:0", settings, prefetchItems(["Slow"], 1));
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await slow;
    const current = queue.request("7:0", settings, "Current");
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    const currentResult = await current;
    const printed = JSON.stringify(events);
    const hiddenLeaks = [
      settings.apiKey,
      "First",
      "Slow",
      "Current",
      "aborted due to timeout",
    ].filter((hidden) => printed.includes(hidden));
    const timedEvents = events.filter(
      (event) => event.e === "first" || event.e === "done"
    );
    expect({
      prefetched,
      currentResult,
      events: events.map(
        ({
          ms: _ms,
          start: _start,
          end: _end,
          predictedMs: _prediction,
          ...event
        }) => event
      ),
      allTimedNonNegative:
        timedEvents.length > 0 &&
        timedEvents.every(
          (event) => typeof event.ms === "number" && event.ms >= 0
        ),
      predictedMs: events
        .filter((event) => event.e === "batch")
        .map((event) => event.predictedMs),
      hiddenLeaks,
    }).toStrictEqual({
      prefetched: ["First 译文", "Second 译文"],
      currentResult: "Current 译文",
      events: [
        {
          e: "batch",
          id: 1,
          provider: "openai",
          tab: "7:0",
          size: 1,
          videoTime: 0,
          playbackRate: 1,
          slack: 0,
          inFlight: 1,
          blocked: false,
          atRisk: true,
        },
        { e: "sent", id: 1 },
        {
          e: "batch",
          id: 2,
          provider: "openai",
          tab: "7:0",
          size: 1,
          videoTime: 0,
          playbackRate: 1,
          slack: 4,
          inFlight: 2,
          blocked: false,
          atRisk: false,
        },
        { e: "sent", id: 2 },
        { e: "first", id: 1 },
        { e: "first", id: 2 },
        { e: "done", id: 1, result: "ok" },
        { e: "done", id: 2, result: "ok" },
        {
          e: "batch",
          id: 3,
          provider: "openai",
          tab: "7:0",
          size: 1,
          videoTime: 0,
          playbackRate: 1,
          slack: 1,
          inFlight: 1,
          blocked: false,
          atRisk: true,
        },
        { e: "sent", id: 3 },
        { e: "done", id: 3, result: "timeout" },
        {
          e: "batch",
          id: 4,
          provider: "openai",
          tab: "7:0",
          size: 1,
          videoTime: 0,
          playbackRate: 1,
          slack: 0,
          inFlight: 1,
          blocked: false,
          atRisk: true,
        },
        { e: "sent", id: 4 },
        { e: "first", id: 4 },
        { e: "done", id: 4, result: "ok" },
      ],
      allTimedNonNegative: true,
      predictedMs: [4000, 4000, 2000, 2000],
      hiddenLeaks: [],
    });

    queue.reset();
    events.length = 0;
    const delayed = pendingProvider();
    await vi.advanceTimersByTimeAsync(1000);
    for (const text of ["A", "B", "C"]) {
      const done = queue.request(text, settings, text);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
      delayed.reply(delayed.requests.length - 1);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await done;
    }
    const created = Date.now();
    const measured = queue.request("measured", settings, "Delayed");
    await flush();
    const batchesBeforeWindow = delayed.batches();
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    const batchesAfterWindow = delayed.batches();
    const measuredBatch = required(
      events.find((event) => event.e === "batch" && event.tab === "measured"),
      "measured batch event"
    );
    const elapsedAtSend = Date.now() - created;
    await vi.advanceTimersByTimeAsync(250);
    delayed.reply(3);
    const measuredResult = await measured;
    await flush();
    expect({
      batchesBeforeWindow,
      batchesAfterWindow,
      hasSentEvent: events.some(
        (event) => event.e === "sent" && event.id === measuredBatch.id
      ),
      elapsedAtSend,
      measuredResult,
      doneEvents: events.filter(
        (event) => event.id === measuredBatch.id && event.e === "done"
      ),
    }).toStrictEqual({
      batchesBeforeWindow: [["A"], ["B"], ["C"]],
      batchesAfterWindow: [["A"], ["B"], ["C"], ["Delayed"]],
      hasSentEvent: true,
      elapsedAtSend: providerSendWindowMs,
      measuredResult: "Delayed 译文",
      doneEvents: [{ e: "done", id: measuredBatch.id, ms: 250, result: "ok" }],
    });
  });

  it("reads session storage for every lookup and replay, including after a worker restart", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      return providerReply(requestedTexts(init), (text) => `${text} 译文`);
    });
    vi.stubGlobal("fetch", fetch);
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const queue = new TranslationQueue();
    await expect(queue.request("tab", settings, "One")).resolves.toBe(
      "One 译文"
    );
    const key = required(
      [...session.stored.keys()].find((entryKey) =>
        entryKey.startsWith("subline.translation.v3:")
      ),
      "translation session key"
    );
    session.stored.set(key, "会话中的新译文");
    const restarted = new TranslationQueue();
    expect({
      lookup: await queue.lookup(settings, "One"),
      request: await queue.request("tab", settings, "One"),
      restarted: await restarted.request("tab", settings, "One"),
      fetchCalls: fetch.mock.calls.length,
    }).toStrictEqual({
      lookup: "会话中的新译文",
      request: "会话中的新译文",
      restarted: "会话中的新译文",
      fetchCalls: 1,
    });
    session.stored.delete(key);
    expect({
      lookupAfterDelete: await queue.lookup(settings, "One"),
      requestAfterDelete: await queue.request("tab", settings, "One"),
      fetchCalls: fetch.mock.calls.length,
      containsApiKey: JSON.stringify([...session.stored]).includes(
        settings.apiKey
      ),
    }).toStrictEqual({
      lookupAfterDelete: null,
      requestAfterDelete: "One 译文",
      fetchCalls: 2,
      containsApiKey: false,
    });
  });

  it("keeps whole sent packs through snapshot refreshes even after their cues leave", async () => {
    const { batches, reply, requests } = pendingProvider();
    const queue = new TranslationQueue();
    const list = Array.from({ length: 8 }, (_, index) => `Cue ${index + 1}`);
    void queue.prefetch("tab", settings, prefetchItems(list));
    await flush();
    expect(batches()).toStrictEqual([
      ["Cue 1"],
      ["Cue 2", "Cue 3"],
      ["Cue 4", "Cue 5"],
    ]);
    void queue.prefetch("tab", settings, prefetchItems(list), 1);
    await flush();
    expect({
      aborted: requests.map((request) => request.signal.aborted),
      batchCount: batches().length,
    }).toStrictEqual({
      aborted: [false, false, false],
      batchCount: 3,
    });
    void queue.prefetch("tab", settings, prefetchItems(list.slice(1), 4), 5);
    await flush();
    expect({
      firstAborted: requests[0].signal.aborted,
      secondAborted: requests[1].signal.aborted,
    }).toStrictEqual({
      firstAborted: false,
      secondAborted: false,
    });
    reply(1);
    await vi.advanceTimersByTimeAsync(0);
    const again = queue.prefetch(
      "tab",
      settings,
      prefetchItems(["Cue 2"], 4),
      5
    );
    await flush();
    expect({
      again: await again,
      cue2Count: batches()
        .flat()
        .filter((text) => text === "Cue 2").length,
    }).toStrictEqual({
      again: ["Cue 2 译文"],
      cue2Count: 1,
    });
  });

  it("drops requests and prefetches cancelled by hold, release, or reset during a session lookup", async () => {
    for (const kind of ["request", "prefetch"] as const) {
      for (const action of ["hold", "release", "reset"] as const) {
        const { fetch } = pendingProvider();
        const session = sessionStorage();
        vi.stubGlobal("chrome", { storage: { session } });
        const read = required(
          session.get.getMockImplementation(),
          "session.get implementation"
        );
        const gate = deferredGate();
        session.get.mockImplementationOnce(async (keys) => {
          await gate.promise;
          return await read(keys);
        });
        const queue = new TranslationQueue();
        const pending =
          kind === "request"
            ? queue.request("tab", settings, "Old").catch(() => null)
            : queue.prefetch("tab", settings, packedCues(["Old"]));
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await flush();
        expect(session.get).toHaveBeenCalledOnce();
        if (action === "hold") {
          queue.hold("tab", 20);
        } else if (action === "release") {
          queue.release(["tab"]);
        } else {
          queue.reset();
        }
        gate.resolve();
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await expect(pending, `${kind}/${action}`).resolves.toStrictEqual(
          kind === "request" ? null : [null]
        );
        expect(fetch).not.toHaveBeenCalled();
      }
    }
  });

  it("keeps a caption paused when the session lookup finishes, then sends it on resume", async () => {
    const { batches, reply } = pendingProvider();
    const queue = new TranslationQueue();
    const pending = queue.request("tab", settings, "Paused");
    queue.pause("tab");
    await flush();
    expect(batches()).toStrictEqual([]);
    queue.resume("tab");
    expect(batches()).toStrictEqual([["Paused"]]);
    reply(0);
    await expect(pending).resolves.toBe("Paused 译文");
  });

  it("ignores a stale session lookup after a newer prefetch window arrives", async () => {
    const { batches, reply } = pendingProvider();
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const read = required(
      session.get.getMockImplementation(),
      "session.get implementation"
    );
    const gate = deferredGate();
    session.get.mockImplementationOnce(async (keys) => {
      await gate.promise;
      return await read(keys);
    });
    const queue = new TranslationQueue();
    const old = queue.prefetch("tab", settings, packedCues(["Old"]));
    await flush();
    const current = queue.prefetch("tab", settings, packedCues(["Current"]));
    await flush();
    expect(batches()).toStrictEqual([["Current"]]);
    gate.resolve();
    await expect(old).resolves.toStrictEqual([null]);
    reply(0);
    await expect(current).resolves.toStrictEqual(["Current 译文"]);
    expect(batches()).toStrictEqual([["Current"]]);
  });

  it("applies the session cache limit separately to each provider", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<FetchMock>(async (url, init) => {
        await Promise.resolve();
        return url.startsWith("https://edge.microsoft.com")
          ? Response.json([
              { translations: [{ text: "微软译文", to: "zh-Hans" }] },
            ])
          : providerReply(requestedTexts(init), (text) => `${text} 译文`);
      })
    );
    const microsoft: CaptionTranslationSettings = {
      ...settings,
      provider: "microsoft",
    };
    const queue = new TranslationQueue(new TranslationStore(1));
    const first = await queue.request("tab", settings, "First");
    const msResult = await queue.request("tab", microsoft, "Microsoft");
    const second = await queue.request("tab", settings, "Second");
    expect([first, msResult, second]).toStrictEqual([
      "First 译文",
      "微软译文",
      "Second 译文",
    ]);
    await expect(
      Promise.all([
        queue.lookup(settings, "First"),
        queue.lookup(microsoft, "Microsoft"),
        queue.lookup(settings, "Second"),
      ])
    ).resolves.toStrictEqual([null, "微软译文", "Second 译文"]);
  });

  it("removes temporary session translations when their window leaves and fetches them again", async () => {
    const fetch = vi.fn<FetchMock>(async () => {
      await Promise.resolve();
      return Response.json([
        { translations: [{ text: "临时译文", to: "zh-Hans" }] },
      ]);
    });
    vi.stubGlobal("fetch", fetch);
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const microsoft: CaptionTranslationSettings = {
      ...settings,
      provider: "microsoft",
    };
    const queue = new TranslationQueue();
    await expect(
      queue.prefetch("tab", microsoft, packedCues(["First"]), 0, 1, {
        fallback: settings,
      })
    ).resolves.toStrictEqual(["临时译文"]);
    expect([...session.stored.values()]).toContain("临时译文");
    queue.hold("tab", 20);
    await flush();
    expect([...session.stored.values()]).not.toContain("临时译文");
    await expect(
      queue.request("tab", microsoft, "First", { fallback: settings })
    ).resolves.toBe("临时译文");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("uses a translation completed by another consumer while a session lookup was pending", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      return providerReply(requestedTexts(init), () => "共享译文");
    });
    vi.stubGlobal("fetch", fetch);
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const gate = deferredGate();
    session.get.mockImplementationOnce(async () => {
      await gate.promise;
      return {};
    });
    const queue = new TranslationQueue();
    const pending = queue.prefetch(
      "first-tab",
      settings,
      packedCues(["Shared"])
    );
    await flush();
    await expect(queue.request("second-tab", settings, "Shared")).resolves.toBe(
      "共享译文"
    );
    gate.resolve();
    await expect(pending).resolves.toStrictEqual(["共享译文"]);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
