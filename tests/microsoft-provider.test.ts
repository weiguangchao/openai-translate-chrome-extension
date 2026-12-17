import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { CaptionTranslationSettings } from "../src/shared/settings";
import { providerSendWindowMs, providerTimeoutMs } from "../src/shared/tuning";
import { sessionStorage } from "./fixtures/extension-storage";
import { providerReply } from "./fixtures/provider";

let translateCaptionBatch: (typeof import("../src/shared/api"))["translateCaptionBatch"];
let translate: (typeof import("../src/shared/api"))["translate"];
let TranslationQueue: (typeof import("../src/extension/queue"))["TranslationQueue"];

const settings: CaptionTranslationSettings = {
  ...DEFAULT_SETTINGS,
  provider: "microsoft",
  captionLanguage: "en",
  pageTitle: "",
};

const reply = (texts: string[], to = "zh-Hans") =>
  Response.json(
    texts.map((text) => ({ translations: [{ text, to }] })),
    {
      headers: { "Content-Type": "text/plain" },
    }
  );

const captureRejection = async (
  promise: Promise<unknown>
): Promise<unknown> => {
  try {
    await promise;
    return undefined;
  } catch (error: unknown) {
    return error;
  }
};

type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;

describe("microsoft provider", () => {
  beforeEach(async () => {
    vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
    vi.useFakeTimers();
    vi.resetModules();
    ({ translate, translateCaptionBatch } = await import("../src/shared/api"));
    ({ TranslationQueue } = await import("../src/extension/queue"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("translates captions in one unauthenticated POST and supports single-text translate", async () => {
    const texts = [
      "One.",
      "Two.",
      "Three.",
      "Four.",
      "Five.",
      "Six.",
      "Seven.",
      "2026",
    ];
    const translations = [
      "一。",
      "二。",
      "三。",
      "四。",
      "五。",
      "六。",
      "七。",
      "2026",
    ];
    const fetch = vi.fn<FetchMock>().mockResolvedValue(reply(translations));
    vi.stubGlobal("fetch", fetch);
    const published = vi.fn<(index: number, text: string) => void>();
    const batchResult = await translateCaptionBatch(
      { ...settings, apiKey: "unused-secret", model: "unused" },
      texts,
      undefined,
      published
    );
    const [[url, init]] = fetch.mock.calls;
    expect({
      batchResult,
      callCount: fetch.mock.calls.length,
      url,
      publishedCalls: published.mock.calls,
    }).toStrictEqual({
      batchResult: translations,
      callCount: 1,
      url: "https://edge.microsoft.com/translate/translatetext?from=en&to=zh-Hans&isEnterpriseClient=false",
      publishedCalls: translations.map((text, index) => [index, text]),
    });
    expect(init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(texts),
      credentials: "omit",
      redirect: "error",
    });
    expect(JSON.stringify(init)).not.toContain("unused-secret");

    vi.stubGlobal(
      "fetch",
      vi.fn<FetchMock>().mockResolvedValue(reply(["你好。"]))
    );
    const single = translate(
      { ...DEFAULT_SETTINGS, provider: "microsoft" },
      "Hello."
    );
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await expect(single).resolves.toBe("你好。");
  });

  it.each([
    ["en", "en"],
    ["zh-CN", "zh-Hans"],
    ["zh-TW", "zh-Hant"],
    ["ja", "ja"],
    ["ko", "ko"],
  ] as const)(
    "maps language %s to Microsoft code %s",
    async (language, code) => {
      const langFetch = vi
        .fn<FetchMock>()
        .mockResolvedValue(reply(["Translation"], code));
      vi.stubGlobal("fetch", langFetch);
      const pending = translateCaptionBatch(
        { ...settings, captionLanguage: language, targetLanguage: language },
        ["Source"]
      );
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      const parsed = new URL(langFetch.mock.calls[0][0]);
      expect({
        result: await pending,
        from: parsed.searchParams.get("from"),
        to: parsed.searchParams.get("to"),
      }).toStrictEqual({
        result: ["Translation"],
        from: code,
        to: code,
      });
    }
  );

  it.each([
    [[]],
    [[{ translations: [{ text: "一", to: "zh-Hans" }] }]],
    [
      [
        { translations: [{ text: "一", to: "zh-Hans" }] },
        { translations: [{ text: "", to: "zh-Hans" }] },
      ],
    ],
    [
      [
        { translations: [{ text: "一", to: "zh-Hans" }] },
        { translations: [{ text: "字".repeat(5001), to: "zh-Hans" }] },
      ],
    ],
    [
      [
        { translations: [{ text: "一", to: "zh-Hans" }] },
        { translations: [{ text: "二", to: "ja" }] },
      ],
    ],
    [[{ translations: [{ text: "一", to: "zh-Hans" }] }, null]],
  ])(
    "fails malformed batch without publishing or retrying",
    async (payload) => {
      const fetch = vi
        .fn<FetchMock>()
        .mockResolvedValue(Response.json(payload));
      vi.stubGlobal("fetch", fetch);
      const published = vi.fn<(index: number, text: string) => void>();
      const pending = translateCaptionBatch(
        settings,
        ["One.", "Two."],
        undefined,
        published
      );
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      await expect(pending).resolves.toBeNull();
      expect(published).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
    }
  );

  it("reports HTTP errors safely without retrying", async () => {
    const failFetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(
        new Response("private upstream details", { status: 429 })
      );
    vi.stubGlobal("fetch", failFetch);
    const result = captureRejection(translateCaptionBatch(settings, ["One."]));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await expect(result).resolves.toMatchObject({
      status: 429,
      message: "Provider request failed",
    });
    expect(failFetch).toHaveBeenCalledOnce();
  });

  it("keeps the deadline while reading the body", async () => {
    const stream = new ReadableStream();
    vi.stubGlobal(
      "fetch",
      vi.fn<FetchMock>().mockResolvedValue(new Response(stream))
    );
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new DOMException("Timeout", "TimeoutError"));
      }, ms);
      return controller.signal;
    });
    const result = captureRejection(translateCaptionBatch(settings, ["One."]));
    await vi.advanceTimersByTimeAsync(providerTimeoutMs);
    await expect(result).resolves.toMatchObject({
      failure: { kind: "timeout" },
    });
  });

  it("isolates cached translations by provider and reuses each one when switching back", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValueOnce(providerReply(["Source."], () => "OpenAI译文"))
      .mockResolvedValueOnce(reply(["微软译文"]));
    vi.stubGlobal("fetch", fetch);
    const queue = new TranslationQueue();
    const openai: CaptionTranslationSettings = {
      ...settings,
      provider: "openai",
      apiKey: "key",
      model: "model",
    };
    await expect(queue.request("tab", openai, "Source.")).resolves.toBe(
      "OpenAI译文"
    );
    await expect(queue.lookup(settings, "Source.")).resolves.toBeNull();
    await expect(queue.request("tab", settings, "Source.")).resolves.toBe(
      "微软译文"
    );
    await expect(queue.lookup(openai, "Source.")).resolves.toBe("OpenAI译文");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
