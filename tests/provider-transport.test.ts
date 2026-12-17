import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { CaptionTranslationSettings } from "../src/shared/settings";
import {
  providerSendWindowMs,
  providerTimeoutMs,
  translationSendsPerSecond,
} from "../src/shared/tuning";
import { required } from "./fixtures/assert";
import { sessionStorage } from "./fixtures/extension-storage";
import {
  prefetchItems,
  providerReply,
  requestedTexts,
} from "./fixtures/provider";

type FetchMock = (url: string, init: RequestInit) => Promise<Response>;

const settings: CaptionTranslationSettings = {
  ...DEFAULT_SETTINGS,
  provider: "openai",
  captionLanguage: "en" as const,
  pageTitle: "",
  apiKey: "key",
  model: "budget-test",
};

const settleOrNull = async <T>(promise: Promise<T>): Promise<T | null> => {
  try {
    return await promise;
  } catch {
    return null;
  }
};

const settleOrErrorMessage = async (
  promise: Promise<unknown>
): Promise<unknown> => {
  try {
    return await promise;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : error;
  }
};

const ignoreRejection = async (promise: Promise<unknown>): Promise<void> => {
  try {
    await promise;
  } catch {
    // Expected abort in test.
  }
};

const rejectOnAbort = async (signal: AbortSignal): Promise<Response> =>
  // oxlint-disable-next-line promise/avoid-new -- resolves/rejects on AbortSignal event
  await new Promise<Response>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error(String(signal.reason))
        );
      },
      { once: true }
    );
  });

let api: typeof import("../src/shared/api");
let TranslationQueue: typeof import("../src/extension/queue").TranslationQueue;

describe("provider transport", () => {
  beforeEach(async () => {
    vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
    vi.useFakeTimers();
    vi.resetModules();
    api = await import("../src/shared/api");
    ({ TranslationQueue } = await import("../src/extension/queue"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps invalid replies in the send budget before admitting fresh captions", async () => {
    const sends: number[] = [];
    const invalid = ["A", "B", "E"];
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      sends.push(Date.now());
      const texts = requestedTexts(init);
      return providerReply(texts, () =>
        invalid.includes(texts[0]) ? "" : `译文 ${texts[0]}`
      );
    });
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    await expect(
      Promise.all(
        invalid.map(
          async (text) =>
            await settleOrNull(queue.request(text, settings, text))
        )
      )
    ).resolves.toStrictEqual([null, null, null]);
    const work = ["C", "D"].map(
      async (text) => await queue.request(text, settings, text)
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(sends).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(Promise.all(work)).resolves.toStrictEqual([
      "译文 C",
      "译文 D",
    ]);
    expect(sends).toHaveLength(5);
    const maxPerSecond = Math.max(
      ...sends.map(
        (at) => sends.filter((time) => at <= time && time < at + 1000).length
      )
    );
    expect(maxPerSecond).toBeLessThanOrEqual(3);
  });

  it("shares the POST budget with connection checks while GET models remain available", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      if (init.method === "GET") {
        return Response.json({ data: [{ id: "model" }] });
      }
      const texts = requestedTexts(init);
      if (texts.length > 0) {
        return providerReply(texts, () => "完成");
      }
      return Response.json({ choices: [{ message: { content: "完成" } }] });
    });
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    const work = ["A", "B", "C"].map(
      async (text) => await queue.request(text, settings, text)
    );
    const check = api.translate(settings, "connection check");
    await expect(api.fetchModels(settings)).resolves.toStrictEqual(["model"]);
    expect(
      fetch.mock.calls.filter(([, init]) => init.method === "POST")
    ).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(Promise.all(work)).resolves.toStrictEqual([
      "完成",
      "完成",
      "完成",
    ]);
    await expect(check).resolves.toContain("完成");
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it("cancels a waiting send without fetching or consuming another consumer’s work", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      return providerReply(requestedTexts(init), () => "完成");
    });
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    await Promise.all(
      ["A", "B", "C"].map(
        async (text) => await queue.request(text, settings, text)
      )
    );
    const dropped = settleOrErrorMessage(queue.request("drop", settings, "D"));
    const shared = settleOrErrorMessage(
      queue.request("one", settings, "Shared")
    );
    const retained = queue.request("two", settings, "Shared");
    void queue.prefetch("drop", settings, []);
    void queue.prefetch("one", settings, []);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(dropped).resolves.toBe("Subtitles have changed.");
    await expect(shared).resolves.toBe("完成");
    await expect(retained).resolves.toBe("完成");
    expect(
      fetch.mock.calls.map(([, init]) => requestedTexts(init))
    ).toStrictEqual([["A"], ["B"], ["C"], ["Shared"]]);
  });

  it("starts each provider deadline only when its HTTP request is sent", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new DOMException("Provider deadline", "TimeoutError"));
      }, milliseconds);
      return controller.signal;
    });
    const sends: { text: string; at: number; signal: AbortSignal }[] = [];
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      const signal = required(init.signal, "fetch signal");
      sends.push({ text: requestedTexts(init)[0], at: Date.now(), signal });
      return await rejectOnAbort(signal);
    });
    vi.stubGlobal("fetch", fetch);
    const started = Date.now();
    const work = ["A", "B", "C", "D"].map(
      async (text) =>
        await settleOrErrorMessage(api.translateCaptionBatch(settings, [text]))
    );
    const initialTexts = sends.map(({ text }) => text);
    await vi.advanceTimersByTimeAsync(providerSendWindowMs - 1);
    const countBeforeWindowEnd = sends.length;
    await vi.advanceTimersByTimeAsync(1);
    const sentAt = sends.map(({ text, at }) => [text, at - started]);
    expect({
      initialTexts,
      countBeforeWindowEnd,
      sentAt,
    }).toStrictEqual({
      initialTexts: ["A", "B", "C"],
      countBeforeWindowEnd: translationSendsPerSecond,
      sentAt: [
        ["A", 0],
        ["B", 0],
        ["C", 0],
        ["D", providerSendWindowMs],
      ],
    });
    await vi.advanceTimersByTimeAsync(providerTimeoutMs - providerSendWindowMs);
    expect(sends.map(({ signal }) => signal.aborted)).toStrictEqual([
      true,
      true,
      true,
      false,
    ]);
    await expect(Promise.all(work.slice(0, 3))).resolves.toStrictEqual(
      Array.from(
        { length: 3 },
        () =>
          "The request timed out. Check your network or choose a faster model."
      )
    );
    await vi.advanceTimersByTimeAsync(providerSendWindowMs - 1);
    const abortedBeforeLastDeadline = sends[3].signal.aborted;
    await vi.advanceTimersByTimeAsync(1);
    const abortedAtLastDeadline = sends[3].signal.aborted;
    expect({
      abortedBeforeLastDeadline,
      abortedAtLastDeadline,
    }).toStrictEqual({
      abortedBeforeLastDeadline: false,
      abortedAtLastDeadline: true,
    });
    await expect(work[3]).resolves.toBe(
      "The request timed out. Check your network or choose a faster model."
    );
  });

  it("replaces unsent work when a consumer moves to a disjoint window", async () => {
    const sent: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FetchMock>(async (_url, init) => {
        await Promise.resolve();
        const texts = requestedTexts(init);
        sent.push(...texts);
        return providerReply(texts, () => "完成");
      })
    );
    const queue = new TranslationQueue();
    await Promise.all(
      ["A", "B", "C"].map(
        async (text) => await queue.request(text, settings, text)
      )
    );
    const old = queue.prefetch("window", settings, prefetchItems(["Obsolete"]));
    const next = queue.prefetch("window", settings, prefetchItems(["Needed"]));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(old).resolves.toStrictEqual([null]);
    await expect(next).resolves.toStrictEqual(["完成"]);
    expect(sent).toStrictEqual(["A", "B", "C", "Needed"]);
  });

  it("keeps the shared send budget across queue resets and configuration changes", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      return providerReply(requestedTexts(init), () => "完成");
    });
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    await Promise.all(
      ["A", "B", "C"].map(
        async (text) => await queue.request(text, settings, text)
      )
    );
    queue.reset();
    const changed = queue.request(
      "next",
      { ...settings, model: "new-model" },
      "D"
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(changed).resolves.toBe("完成");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("releases all disabled consumers before waking any pending provider sends", async () => {
    const fetch = vi.fn<FetchMock>(async (_url, init) => {
      await Promise.resolve();
      return providerReply(requestedTexts(init), () => "完成");
    });
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    await Promise.all(
      ["A", "B", "C"].map(
        async (text) => await queue.request(text, settings, text)
      )
    );
    const waiting = ["one", "two"].map(
      async (consumer) =>
        await settleOrErrorMessage(queue.request(consumer, settings, consumer))
    );
    vi.setSystemTime(Date.now() + 1000);
    queue.release(["one", "two"]);
    await expect(Promise.all(waiting)).resolves.toStrictEqual([
      "Subtitles have changed.",
      "Subtitles have changed.",
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps a rate slot for every POST that was sent, even when it is aborted later", async () => {
    const sends: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<FetchMock>(async (_url, init) => {
        sends.push(Date.now());
        const signal = required(init.signal, "fetch signal");
        return await rejectOnAbort(signal);
      })
    );
    const { providerFetch } = await import("../src/shared/provider/transport");
    const controllers = Array.from(
      { length: translationSendsPerSecond * 2 },
      () => new AbortController()
    );
    const work = controllers.map(async (controller) => {
      await ignoreRejection(
        providerFetch(
          "https://provider.example/v1/chat/completions",
          { method: "POST" },
          controller.signal
        )
      );
    });
    await vi.advanceTimersByTimeAsync(10);
    for (const controller of controllers.slice(0, translationSendsPerSecond)) {
      controller.abort();
    }
    await vi.advanceTimersByTimeAsync(providerSendWindowMs - 11);
    expect(sends).toHaveLength(translationSendsPerSecond);
    await vi.advanceTimersByTimeAsync(1);
    expect(sends).toHaveLength(controllers.length);
    for (const controller of controllers) {
      controller.abort();
    }
    await Promise.all(work);
  });
});
