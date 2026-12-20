import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import manifest from "../public/manifest.json";
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  publicSettings,
} from "../src/shared/settings";
import type { CaptionTranslationSettings } from "../src/shared/settings";
import { TOKEN_USAGE_KEY } from "../src/shared/token-usage";
import { providerSendWindowMs } from "../src/shared/tuning";
import { bodyText, parseJson, required } from "./fixtures/assert";

const config = (): CaptionTranslationSettings => ({
  ...structuredClone(DEFAULT_SETTINGS),
  provider: "openai",
  captionLanguage: "en",
  pageTitle: "Video title",
  baseUrl: "https://provider.example/api/v1/",
  apiKey: "private-test-key",
  model: "subtitle-model",
});
const settleError = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    return await promise;
  } catch (error: unknown) {
    return error;
  }
};

const localHttpProviders = [
  "http://localhost:11434/api/v1",
  "http://127.0.0.1:59271/v1",
];

describe("OpenAI-compatible provider contract", () => {
  let fetchModels: typeof import("../src/shared/api").fetchModels;
  let translate: typeof import("../src/shared/api").translate;
  let translateCaptionBatch: typeof import("../src/shared/api").translateCaptionBatch;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    ({ fetchModels, translate, translateCaptionBatch } =
      await import("../src/shared/api"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const expectHttpFailure = async (status: number) => {
    const fail = vi
      .fn<() => Promise<Response>>()
      .mockImplementation(async () => {
        await Promise.resolve();
        return new Response("", { status });
      });
    vi.stubGlobal("fetch", fail);
    const failure = { failure: { kind: "http", status } };
    const p1 = settleError(translate(config(), "Hello"));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await expect(p1).resolves.toMatchObject(failure);
    expect(fail).toHaveBeenCalledOnce();
    const p2 = settleError(translateCaptionBatch(config(), ["Hello"]));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await expect(p2).resolves.toMatchObject(failure);
    expect(fail).toHaveBeenCalledTimes(2);
  };

  it("validates Base URLs and restricts plain HTTP host permissions to localhost/127.0.0.1", async () => {
    expect(
      manifest.optional_host_permissions.filter((origin) =>
        origin.startsWith("http:")
      )
    ).toStrictEqual(
      localHttpProviders.map(
        (baseUrl) => `http://${new URL(baseUrl).hostname}/*`
      )
    );
    const expectedRequestInit: unknown = expect.objectContaining({
      method: "GET",
      headers: { Authorization: "Bearer private-test-key" },
    });
    for (const [baseUrl, accepted] of [
      ...localHttpProviders.map((url) => [url, true] as const),
      ...[
        "ftp://provider.example/v1",
        "file:///v1",
        "https://provider.example/v1?token=oops",
        "https://user:password@provider.example/v1",
        "https://provider.example/v1/chat/completions",
        "http://provider.example:8080/api/v1",
        "http://192.168.1.10:11434/v1",
        "http://localhost.provider.example/v1",
      ].map((url) => [url, false] as const),
    ]) {
      const fetch = vi
        .fn<(url: string, init?: RequestInit) => Promise<Response>>()
        .mockResolvedValue(Response.json({ data: [{ id: "subtitle-model" }] }));
      vi.stubGlobal("fetch", fetch);
      const models = fetchModels({ ...config(), baseUrl, model: "" });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(models.catch(() => null)).resolves.toStrictEqual(
        accepted ? ["subtitle-model"] : null
      );
      expect(fetch.mock.calls).toStrictEqual(
        accepted ? [[`${baseUrl}/models`, expectedRequestInit]] : []
      );
    }
  });

  it("fetches and deduplicates model IDs with /model fallback, and reports auth errors safely", async () => {
    const fetch = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({
          data: [{ id: "model-b" }, { id: "model-a" }, { id: "model-a" }, {}],
        })
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: { message: "Your private-test-key is invalid" } },
          { status: 401 }
        )
      );
    vi.stubGlobal("fetch", fetch);
    await expect(fetchModels(config())).resolves.toStrictEqual([
      "model-a",
      "model-b",
    ]);
    expect(fetch.mock.calls.map((call) => call[0])).toStrictEqual([
      "https://provider.example/api/v1/models",
      "https://provider.example/api/v1/model",
    ]);
    expect(
      new Headers(fetch.mock.calls[1][1]?.headers).get("Authorization")
    ).toBe("Bearer private-test-key");
    await expect(fetchModels(config())).rejects.toThrow(
      "The API Key is invalid or expired."
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("frames translate and translateCaptionBatch chat completions with literal content", async () => {
    for (const row of [
      {
        name: "translate",
        send: async (text: string) => await translate(config(), text),
        reply: "  保留字幕中的变量。  ",
        result: "保留字幕中的变量。",
        instructions:
          /^You are a professional native Simplified Chinese translator\./u,
        titled: false,
        user: (text: string) => `Translate to Simplified Chinese:\n\n${text}`,
      },
      {
        name: "translateCaptionBatch",
        send: async (text: string) =>
          await translateCaptionBatch(config(), [text]),
        reply: "[[p0]]\n保留字幕中的变量。",
        result: ["保留字幕中的变量。"],
        instructions:
          /^You are a professional native Simplified Chinese translator\.[\s\S]*Video title/u,
        titled: true,
        user: (text: string) =>
          `Translate to Simplified Chinese:\n\n[[p0]]\n${text}\n[[source_end]]`,
      },
    ]) {
      const fetch = vi
        .fn<(url: string, init?: RequestInit) => Promise<Response>>()
        .mockResolvedValue(
          Response.json({ choices: [{ message: { content: row.reply } }] })
        );
      vi.stubGlobal("fetch", fetch);
      const text =
        'Keep {{target_language}} and $& literal.\nSecond "quoted" line.';
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(row.send(text)).resolves.toStrictEqual(row.result);
      const [[url, init]] = fetch.mock.calls;
      const requestInit = required(init, "fetch init");
      expect({
        calls: fetch.mock.calls.length,
        url,
        method: requestInit.method,
        redirect: requestInit.redirect,
        credentials: requestInit.credentials,
      }).toStrictEqual({
        calls: 1,
        url: "https://provider.example/api/v1/chat/completions",
        method: "POST",
        redirect: "error",
        credentials: "omit",
      });
      const body = parseJson(bodyText(requestInit));
      expect(body).toMatchObject({
        model: "subtitle-model",
        stream: false,
        max_tokens: 65_536,
        thinking: { type: "disabled" },
        reasoning_effort: "none",
      });
      if (
        body === null ||
        typeof body !== "object" ||
        !("messages" in body) ||
        !Array.isArray(body.messages)
      ) {
        throw new Error("Expected messages array");
      }
      const messages: readonly unknown[] = body.messages;
      const [first, second] = messages;
      if (
        first === null ||
        typeof first !== "object" ||
        !("content" in first) ||
        typeof first.content !== "string"
      ) {
        throw new Error("Expected system message content");
      }
      expect(first.content).toMatch(row.instructions);
      expect({
        first,
        second,
        titled: first.content.includes("titled"),
        forbidden: ["prompt", "response_format", "temperature"].filter(
          (key) => key in body
        ),
      }).toStrictEqual({
        first: { role: "system", content: first.content },
        second: { role: "user", content: row.user(text) },
        titled: row.titled,
        forbidden: [],
      });
    }
  });

  it("refuses oversized batches before network and reports HTTP failures without retrying", async () => {
    const fetch =
      vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    vi.stubGlobal("fetch", fetch);
    await expect(
      translateCaptionBatch(
        config(),
        Array.from({ length: 9 }, (_, index) => `${index}`)
      )
    ).rejects.toThrow("Too many subtitles in one translation request.");
    expect(fetch).not.toHaveBeenCalled();

    for (const status of [400, 401, 422, 429, 500]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expectHttpFailure(status);
    }
  });

  it("records input, output, and cache tokens for each provider response", async () => {
    const values: Record<string, unknown> = {};
    vi.stubGlobal("chrome", {
      runtime: { id: "extension-id" },
      storage: {
        local: {
          get: vi.fn<(key: string) => Promise<object>>(async (key) => {
            await Promise.resolve();
            return { [key]: values[key] };
          }),
          set: vi.fn<(items: object) => Promise<void>>(async (items) => {
            await Promise.resolve();
            Object.assign(values, items);
          }),
        },
      },
    });
    const usage = {
      prompt_tokens: 1800,
      completion_tokens: 260,
      total_tokens: 2060,
      prompt_tokens_details: { cached_tokens: 900 },
    };
    const fetch = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response("<html>login</html>"))
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: "   " } }],
          usage: {
            ...usage,
            prompt_tokens: 11,
            completion_tokens: 1,
            prompt_tokens_details: { cached_tokens: 4 },
          },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: "  第一句  " } }],
          usage,
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: "第二句" } }],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 5,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        })
      );
    vi.stubGlobal("fetch", fetch);
    await expect(translate(config(), "Hello")).rejects.toThrow("invalid JSON");
    const usageAfterInvalidJson = values[TOKEN_USAGE_KEY];
    await expect(translate(config(), "Hello")).rejects.toThrow(
      "The model returned no translation"
    );
    const firstReply = await translate(config(), "Hello");
    const next = translate(config(), "Next");
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    const secondReply = await next;
    expect({
      usageAfterInvalidJson,
      firstReply,
      secondReply,
      usage: values[TOKEN_USAGE_KEY],
    }).toStrictEqual({
      usageAfterInvalidJson: undefined,
      firstReply: "第一句",
      secondReply: "第二句",
      usage: {
        input: 1831,
        output: 266,
        cache: 906,
      },
    });
  });
});

describe("saved configuration contract", () => {
  it("bounds persisted styles, strips secrets from publicSettings, and migrates legacy language settings", () => {
    const settings = normalizeSettings({
      ...config(),
      providerConsent: "https://provider.example",
      original: { color: "url(https://tracker.example)", size: 999 },
      translation: { color: "#ffe3a3", size: 0 },
      backgroundOpacity: 1000,
      enabled: "false",
      sourceLanguage: "invalid",
      prompt: "A custom prompt saved by an earlier version",
      apiFormat: "completions",
    });
    expect({
      original: settings.original,
      translation: settings.translation,
      backgroundOpacity: settings.backgroundOpacity,
      enabled: settings.enabled,
      stripped: ["prompt", "apiFormat", "sourceLanguage"].filter(
        (key) => key in settings
      ),
    }).toStrictEqual({
      original: { color: "#FFFFFF", size: 48 },
      translation: { color: "#ffe3a3", size: 12 },
      backgroundOpacity: 90,
      enabled: true,
      stripped: [],
    });
    const exposed = publicSettings(settings);
    expect({
      configured: exposed.configured,
      leakedKeys: [
        "apiKey",
        "baseUrl",
        "model",
        "providerConsent",
        "apiFormat",
      ].filter((key) => key in exposed),
    }).toStrictEqual({
      configured: true,
      leakedKeys: [],
    });
    expect(JSON.stringify(exposed)).not.toMatch(
      /private-test-key|provider\.example/u
    );

    const migrations = [
      [{ sourceLanguage: "ja", targetLanguage: "ko" }, "ko"],
      [{ sourceLanguage: "ja", targetLanguage: "fr" }, "zh-CN"],
      [{ sourceLanguage: "zh-CN", targetLanguage: "ja" }, "ja"],
      [{ sourceLanguage: "fr", targetLanguage: "en" }, "en"],
      [{ sourceLanguage: "zh-TW", targetLanguage: "zh-TW" }, "zh-TW"],
    ] as const;
    expect(
      migrations.map(([saved]) => {
        const migrated = normalizeSettings({ ...config(), ...saved });
        return [migrated.targetLanguage, "sourceLanguage" in migrated] as const;
      })
    ).toStrictEqual(migrations.map(([, target]) => [target, false]));
  });
});
