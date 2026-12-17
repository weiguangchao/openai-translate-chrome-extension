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
                    { type: "text", text: "[[p0]]\n第一行\n" },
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

  it("translates eight independent captions in one request and maps out-of-order ids", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(
        translationReply(
          Array.from(
            { length: 8 },
            (_, index) => `[[p${7 - index}]]\n译文 ${7 - index}`
          ).join("\n"),
          false
        )
      );
    vi.stubGlobal("fetch", fetch);
    const published = vi.fn<PublishMock>();
    const sources = [
      "First\nline",
      "OpenAI",
      "<b>three</b>",
      "{{four}}",
      "five",
      "six",
      "seven",
      "eight",
    ];
    const translations = Array.from(
      { length: 8 },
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
    expect(first.content).toContain("[[source_end]]");
    expect(second).toMatchObject({
      content: `Translate to Simplified Chinese:\n\n${sources
        .map((text, index) => `[[p${index}]]\n${text}`)
        .join("\n")}\n[[source_end]]`,
    });
    expect(published.mock.calls).toStrictEqual(
      translations.map((text, index) => [index, text])
    );
  });

  it("accepts echoed [[source_end]] and single-caption replies without an id line", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<FetchMock>()
        .mockResolvedValueOnce(
          translationReply(
            "[[p1]]\n第二项\n[[p0]]\n第一项\n[[source_end]]",
            false
          )
        )
        .mockResolvedValueOnce(
          translationReply("标准-6导弹解决了这个问题。", false)
        )
        .mockResolvedValueOnce(
          translationReply("标准-6导弹解决了这个问题。\n[[source_end]]", false)
        )
    );
    const published = vi.fn<PublishMock>();
    const pairResult = await translateCaptionBatch(
      settings,
      ["One", "Two"],
      undefined,
      published
    );
    const singleOne = vi.fn<PublishMock>();
    const singleOneResult = await translateCaptionBatch(
      settings,
      ["The Standard Missile 6 solves this problem."],
      undefined,
      singleOne
    );
    const singleTwo = vi.fn<PublishMock>();
    const singleTwoResult = await translateCaptionBatch(
      settings,
      ["The Standard Missile 6 solves this problem."],
      undefined,
      singleTwo
    );
    expect({
      pairResult,
      publishedCalls: published.mock.calls,
      singleOneResult,
      singleOneCalls: singleOne.mock.calls,
      singleTwoResult,
      singleTwoCalls: singleTwo.mock.calls,
    }).toStrictEqual({
      pairResult: ["第一项", "第二项"],
      publishedCalls: [
        [0, "第一项"],
        [1, "第二项"],
      ],
      singleOneResult: ["标准-6导弹解决了这个问题。"],
      singleOneCalls: [[0, "标准-6导弹解决了这个问题。"]],
      singleTwoResult: ["标准-6导弹解决了这个问题。"],
      singleTwoCalls: [[0, "标准-6导弹解决了这个问题。"]],
    });
  });

  it.each([
    [["One."], "[[p0]]\n"],
    [["One."], " "],
    [["One."], "字".repeat(5001)],
    [["One."], "[[p1]]\n第一项"],
    [["One", "Two"], "第一项\n第二项"],
    [["One."], "[[p0]]\n "],
    [["One."], `[[p0]]\n${"字".repeat(5001)}`],
    [["One", "Two"], "[[p0]]\n第一项"],
    [["One", "Two"], "[[p0]]\n第一项\n[[source_end]]\n[[p1]]\n第二项"],
    [
      ["One", "Two"],
      "[[p0]]\n第一项\n[[p1]]\n第二项\n[[source_end]]\n[[source_end]]",
    ],
    [["One", "Two"], "[[p0]]\n第一项\n[[p0]]\n重复"],
    [["One", "Two"], "[[p0]]\n第一项\n[[p2]]\n未知"],
    [["One", "Two"], "[[p00]]\n第一项\n[[p1]]\n第二项"],
    [["One", "Two"], "说明\n[[p0]]\n第一项\n[[p1]]\n第二项"],
    [["One", "Two"], "```\n[[p0]]\n第一项\n[[p1]]\n第二项\n```"],
    [["One", "Two"], "[[p0]]\n第一项\n[[p1]]\n"],
    [["One", "Two"], `[[p0]]\n第一项\n[[p1]]\n${"字".repeat(5001)}`],
  ] as const)(
    "rejects malformed reply without publishing partial captions or retrying (%j)",
    async (sources, content) => {
      const fetch = vi
        .fn<FetchMock>()
        .mockResolvedValue(translationReply(content, false));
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
