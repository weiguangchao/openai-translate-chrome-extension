import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { CaptionTranslationSettings } from "../src/shared/settings";
import { providerSendWindowMs } from "../src/shared/tuning";
import { bodyText } from "./fixtures/assert";
import { translationReply } from "./fixtures/provider";

const settings: CaptionTranslationSettings = {
  ...DEFAULT_SETTINGS,
  provider: "openai",
  captionLanguage: "en" as const,
  pageTitle: "",
  apiKey: "key",
  model: "test",
};

type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;
type PublishMock = (index: number, text: string) => void;

let translateCaptionBatch: typeof import("../src/shared/api").translateCaptionBatch;

describe("provider responses", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    ({ translateCaptionBatch } = await import("../src/shared/api"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    "第一行\n\n第二段",
    "OpenAI",
    "[[placeholder]]\n保留占位符",
    "Use <think> and </think> tags.",
    '```ts\nconst value = "{{text}}";\n```',
    '{"results":[{"id":0,"translation":"literal JSON"}]}',
  ])(
    "preserves translated content and meaningful formatting (%j)",
    async (translation) => {
      vi.stubGlobal(
        "fetch",
        vi.fn<FetchMock>().mockResolvedValue(translationReply(translation))
      );
      const published = vi.fn<PublishMock>();
      const pending = translateCaptionBatch(
        settings,
        ["OpenAI"],
        undefined,
        published
      );
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      await expect(pending).resolves.toStrictEqual([translation]);
      expect(published.mock.calls).toStrictEqual([[0, translation]]);
    }
  );

  it("reads text content parts without displaying or substituting reasoning", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<FetchMock>()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                message: {
                  content: [
                    { type: "thinking", text: "draft" },
                    { type: "text", text: "第一行\n" },
                    { type: "text", text: "第二行" },
                  ],
                  reasoning_content: "draft",
                },
              },
            ],
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                message: { content: null, reasoning_content: "[[p0]]\n草稿" },
              },
            ],
          })
        )
    );
    await expect(
      translateCaptionBatch(settings, ["One."])
    ).resolves.toStrictEqual(["第一行\n第二行"]);
    await expect(translateCaptionBatch(settings, ["One."])).resolves.toBeNull();
  });

  it("translates a full batch of independent captions in one request and maps out-of-order ids", async () => {
    const sources = ["First\nline", 'Say "hi"', "<b>three</b>"];
    const reversed = Object.fromEntries(
      Array.from({ length: sources.length }, (_, index) => {
        const id = sources.length - 1 - index;
        return [String(id), `译文 ${id}`];
      })
    );
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(translationReply(JSON.stringify(reversed)));
    vi.stubGlobal("fetch", fetch);
    const published = vi.fn<PublishMock>();
    const translations = Array.from(
      { length: sources.length },
      (_, index) => `译文 ${index}`
    );
    await expect(
      translateCaptionBatch(settings, sources, undefined, published)
    ).resolves.toStrictEqual(translations);
    expect(fetch).toHaveBeenCalledOnce();
    const [[, requestInit]] = fetch.mock.calls;
    const rawBody: unknown = JSON.parse(bodyText(requestInit));
    if (
      rawBody === null ||
      typeof rawBody !== "object" ||
      !("messages" in rawBody) ||
      !Array.isArray(rawBody.messages)
    ) {
      throw new Error("Expected messages array");
    }
    const messages: readonly unknown[] = rawBody.messages;
    const [first, second] = messages;
    if (
      first === null ||
      typeof first !== "object" ||
      !("content" in first) ||
      typeof first.content !== "string"
    ) {
      throw new Error("Expected system message");
    }
    expect(first.content).toContain("JSON object");
    expect(second).toMatchObject({
      content: `Translate to Simplified Chinese:\n\n${JSON.stringify(
        Object.fromEntries(sources.map((text, index) => [String(index), text]))
      )}`,
    });
    expect(published.mock.calls).toStrictEqual(
      translations.map((text, index) => [index, text])
    );
  });

  it("accepts fenced JSON multi-item replies and plain replies for single captions", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<FetchMock>()
        .mockResolvedValueOnce(
          translationReply('```json\n{"1":"第二项","0":"第一项"}\n```')
        )
        .mockResolvedValueOnce(translationReply("标准-6导弹解决了这个问题。"))
    );
    const published = vi.fn<PublishMock>();
    const pairResult = await translateCaptionBatch(
      settings,
      ["One", "Two"],
      undefined,
      published
    );
    const single = vi.fn<PublishMock>();
    const singleResult = await translateCaptionBatch(
      settings,
      ["The Standard Missile 6 solves this problem."],
      undefined,
      single
    );
    expect({
      pairResult,
      publishedCalls: published.mock.calls,
      singleResult,
      singleCalls: single.mock.calls,
    }).toStrictEqual({
      pairResult: ["第一项", "第二项"],
      publishedCalls: [
        [0, "第一项"],
        [1, "第二项"],
      ],
      singleResult: ["标准-6导弹解决了这个问题。"],
      singleCalls: [[0, "标准-6导弹解决了这个问题。"]],
    });
  });

  it.each([
    [["One."], ""],
    [["One."], " "],
    [["One."], "字".repeat(5001)],
    [["One", "Two"], "第一项\n第二项"],
    [["One", "Two"], '["第一项", "第二项"]'],
    [["One", "Two"], '{"0": "第一项"}'],
    [["One", "Two"], '{"0": "第一项", "1": "第二项", "2": "多余"}'],
    [["One", "Two"], '{"0": "第一项", "0": "重复"}'],
    [["One", "Two"], '{"0": "第一项", "2": "未知"}'],
    [["One", "Two"], '{"00": "第一项", "1": "第二项"}'],
    [["One", "Two"], '说明\n{"0": "第一项", "1": "第二项"}'],
    [["One", "Two"], '{"0": "第一项", "1": ""}'],
    [["One", "Two"], '{"0": "第一项", "1": 123}'],
    [["One", "Two"], JSON.stringify({ "0": "第一项", "1": "字".repeat(5001) })],
  ] as const)(
    "rejects malformed reply without publishing partial captions or retrying (%j)",
    async (sources, content) => {
      const fetch = vi
        .fn<FetchMock>()
        .mockResolvedValue(translationReply(content));
      vi.stubGlobal("fetch", fetch);
      const published = vi.fn<PublishMock>();
      const pending = translateCaptionBatch(
        settings,
        [...sources],
        undefined,
        published
      );
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      await expect(pending).resolves.toBeNull();
      expect(published).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
    }
  );
});
