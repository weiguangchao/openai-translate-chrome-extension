import { afterEach, describe, expect, it, vi } from "vitest";

import { RECOVERY_PORT } from "../src/shared/recovery";
import { DEFAULT_SETTINGS, MICROSOFT_ORIGIN } from "../src/shared/settings";
import type {
  CaptionTranslationSettings,
  Settings,
} from "../src/shared/settings";
import {
  providerSendWindowMs,
  translationBatchLimit,
  translationSendsPerSecond,
} from "../src/shared/tuning";
import { bodyText, fakeTab, parseJson, required } from "./fixtures/assert";
import {
  extensionStorage,
  sessionStorage,
  extensionPermissions,
} from "./fixtures/extension-storage";
import { portPair } from "./fixtures/ports";
import {
  packedCues,
  providerReply,
  requestedTexts,
  translationReply,
} from "./fixtures/provider";
import { consentedSettings } from "./fixtures/settings";

type FetchMock = (url: string, init?: RequestInit) => Promise<Response>;

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: string;
}

const wait = { timeout: 3000, interval: 1 };

const deferred = <T = void>() => {
  let done!: (value: T) => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
  const promise = new Promise<T>((resolve) => {
    done = resolve;
  });
  return { promise, resolve: done };
};

const neverResolves = async <T>(): Promise<T> =>
  // oxlint-disable-next-line promise/avoid-new -- intentionally pending response in test
  await new Promise<T>(() => {});

const waitTick = async () => {
  // oxlint-disable-next-line promise/avoid-new -- macrotask flush in test cleanup
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
};

const waitImmediate = async () => {
  // oxlint-disable-next-line promise/avoid-new -- immediate turn flush in polling test
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

const postPortMessage = (port: chrome.runtime.Port, message: unknown) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- chrome.runtime.Port.postMessage takes only a message argument
  port.postMessage(message);
};

const translationRevisionOf = (data: unknown): string => {
  if (
    data === null ||
    typeof data !== "object" ||
    !("translationRevision" in data) ||
    typeof data.translationRevision !== "string"
  ) {
    throw new Error("Expected translationRevision");
  }
  return data.translationRevision;
};

let lastOnConnect: ((port: chrome.runtime.Port) => void) | undefined;

const loadBackground = async (
  saved: Settings,
  session = new Map<string, unknown>()
) => {
  let listener!: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (value: Reply) => void
  ) => boolean | undefined;
  lastOnConnect = undefined;
  const { local, onChanged } = extensionStorage();
  vi.stubGlobal("chrome", {
    runtime: {
      id: "extension-id",
      onConnect: {
        addListener: vi.fn<
          (callback: (port: chrome.runtime.Port) => void) => void
        >(
          // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Chrome event listener registration
          (callback) => {
            lastOnConnect = callback;
          }
        ),
      },
      getURL: (path: string) => `chrome-extension://extension-id/${path}`,
      onMessage: {
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Chrome event listener registration
        addListener: (callback: typeof listener) => {
          listener = callback;
        },
      },
    },
    tabs: {
      query: vi
        .fn<() => Promise<{ id: number }[]>>()
        .mockResolvedValue([{ id: 1 }]),
      sendMessage: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    },
    permissions: extensionPermissions(),
    storage: {
      local,
      session: sessionStorage(session),
      onChanged,
    },
  });
  const storage = await import("../src/shared/storage");
  await storage.saveSettings(saved);
  await import("../src/extension/background");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const sender: chrome.runtime.MessageSender = {
    id: "extension-id",
    url: "https://www.youtube.com/watch?v=example",
    frameId: 0,
    tab: fakeTab({ id: 1 }),
  };
  return async (
    message: unknown,
    override: Partial<chrome.runtime.MessageSender> = {}
  ) => {
    const reply = deferred<Reply>();
    listener(message, { ...sender, ...override }, reply.resolve);
    return await reply.promise;
  };
};

const microsoftTexts = (init: RequestInit): string[] => {
  const parsed = parseJson(bodyText(init));
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === "string")
    : [];
};

const dualProvider = () => {
  const pending: {
    microsoft: boolean;
    texts: string[];
    resolve: (value: Response) => void;
  }[] = [];
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    async (url, init) => {
      const microsoft = url.startsWith(MICROSOFT_ORIGIN);
      const texts = microsoft ? microsoftTexts(init) : requestedTexts(init);
      const request = deferred<Response>();
      pending.push({ microsoft, texts, resolve: request.resolve });
      return await request.promise;
    }
  );
  vi.stubGlobal("fetch", fetch);
  const sent = (microsoft: boolean) =>
    pending
      .filter((request) => request.microsoft === microsoft)
      .flatMap(({ texts }) => texts);
  const posts = (microsoft: boolean) =>
    pending.filter((request) => request.microsoft === microsoft).length;
  const answer = (microsoft: boolean) => {
    for (const request of pending.filter(
      (item) => item.microsoft === microsoft
    )) {
      request.resolve(
        microsoft
          ? Response.json(
              request.texts.map((text) => ({
                translations: [{ text: `微软 ${text}`, to: "zh-Hans" }],
              }))
            )
          : providerReply(request.texts, (text) => `OpenAI ${text}`)
      );
    }
  };
  return { sent, posts, answer };
};

const dualSettings: Settings = {
  ...consentedSettings,
  providerConsent: `https://api.openai.com,${MICROSOFT_ORIGIN}`,
  apiKey: "key",
  model: "model",
};
const prefetchWindow = (time: number, texts: string[]) => ({
  type: "prefetch",
  captionLanguage: "en",
  pageTitle: "Video title",
  time,
  rate: 1,
  cues: packedCues(texts, time + 5),
});
const batch = (prefix: string) =>
  Array.from(
    { length: translationBatchLimit },
    (_, index) => `${prefix}${index}`
  );
const openai = (texts: string[]) => texts.map((text) => `OpenAI ${text}`);

const runSettingScopeChange = async (patch: Partial<Settings>) => {
  const initial = {
    ...consentedSettings,
    apiKey: "old-secret",
    model: "model",
  };
  let signal!: AbortSignal;
  const response = deferred<Response>();
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    async (_url, init) => {
      signal = required(init.signal, "fetch signal");
      return await response.promise;
    }
  );
  vi.stubGlobal("fetch", fetch);
  const send = await loadBackground(initial);
  const pending = send({
    type: "translate",
    captionLanguage: "en",
    pageTitle: "Video title",
    text: "Original.",
  });
  await vi.waitFor(() => {
    expect(fetch).toHaveBeenCalledOnce();
  }, wait);
  const { saveSettings } = await import("../src/shared/storage");
  await saveSettings({ ...initial, ...patch });
  await vi.waitFor(() => {
    expect(chrome.tabs.sendMessage).toHaveBeenCalledOnce();
  }, wait);
  const { aborted } = signal;
  response.resolve(providerReply(["Original."], () => "原来的译文"));
  const pendingReply = await pending;
  const cachedReply = await send({
    type: "translate",
    captionLanguage: "en",
    pageTitle: "Video title",
    text: "Original.",
    cacheOnly: true,
  });
  const update = JSON.stringify(vi.mocked(chrome.tabs.sendMessage).mock.calls);
  return {
    aborted,
    pendingReply,
    cachedReply,
    fetchCount: fetch.mock.calls.length,
    update,
  };
};

const runSlidingWindow = async (
  rate: number,
  openaiDelayMs: number,
  checkPreviewReuse: boolean
) => {
  const { playbackCues, timedCaptions } = await import("../src/core/timeline");
  const cues = timedCaptions(
    Array.from({ length: 120 }, (_, index) => ({
      startTime: index * 2.5,
      endTime: (index + 1) * 2.5,
      text: `Rate ${rate} Cue ${index + 1}.`,
    }))
  );
  const session = new Map<string, unknown>();
  let openaiRequests = 0;
  let microsoftRequests = 0;
  let steadyMicrosoftRequests = 0;
  let phase: "opening" | "steady" | "seek" = "opening";
  const openaiDone = new Set<string>();
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    async (url, init) => {
      const microsoft = url.startsWith(MICROSOFT_ORIGIN);
      const texts = microsoft ? microsoftTexts(init) : requestedTexts(init);
      if (microsoft) {
        microsoftRequests += 1;
        if (phase === "steady") {
          steadyMicrosoftRequests += 1;
        }
      } else {
        openaiRequests += 1;
      }
      const delay = microsoft ? 200 : openaiDelayMs;
      // oxlint-disable-next-line promise/avoid-new -- simulated delayed abortable fetch in test
      return await new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!microsoft) {
            for (const text of texts) {
              openaiDone.add(text);
            }
          }
          resolve(
            microsoft
              ? Response.json(
                  texts.map((text) => ({
                    translations: [{ text: `微软 ${text}`, to: "zh-Hans" }],
                  }))
                )
              : providerReply(texts, (text) => `OpenAI ${text}`)
          );
        }, delay);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }
  );
  vi.stubGlobal("fetch", fetch);
  const send = await loadBackground(dualSettings, session);
  const stepWallMs = Math.round(1000 / rate);
  let previewReuse:
    | {
        text: string;
        hadCue3Preview: boolean;
        received: unknown[];
        translateReply: Reply;
        microsoftDelta: number;
      }
    | undefined;
  for (let videoTime = 0; videoTime <= 120; videoTime += 1) {
    if (videoTime === 45) {
      phase = "steady";
    }
    void send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: videoTime,
      rate,
      cues: playbackCues(cues, videoTime),
    });
    // oxlint-disable-next-line no-await-in-loop -- sequential test step
    await vi.advanceTimersByTimeAsync(stepWallMs);
    if (
      checkPreviewReuse &&
      previewReuse === undefined &&
      openaiDone.size >= 15
    ) {
      const previewEntry = [...session.entries()].find(
        (entry): entry is [string, string] =>
          entry[0].startsWith("subline.translation.preview:") &&
          typeof entry[1] === "string" &&
          entry[1].startsWith("微软 ")
      );
      if (previewEntry !== undefined) {
        const text = previewEntry[1].slice("微软 ".length);
        if (!openaiDone.has(text)) {
          const hadCue3Preview = [...session.values()].includes(
            "微软 Rate 2 Cue 3."
          );
          const beforeReuseMicrosoft = microsoftRequests;
          // oxlint-disable-next-line no-await-in-loop -- sequential test step
          const state = await send({ type: "settings" });
          const revision = translationRevisionOf(state.data);
          const pair = portPair(
            RECOVERY_PORT +
              JSON.stringify({
                type: "translate",
                text,
                captionLanguage: "en",
                pageTitle: "Video title",
                revision,
                paused: false,
              }),
            {
              id: "extension-id",
              url: "https://www.youtube.com/watch?v=example",
              frameId: 0,
              tab: fakeTab({ id: 1 }),
            }
          );
          const received: unknown[] = [];
          pair.client.onMessage.addListener((message: unknown) => {
            received.push(message);
            if (
              message !== null &&
              typeof message === "object" &&
              "type" in message &&
              message.type === "sync"
            ) {
              postPortMessage(pair.client, {
                type: "sync-state",
                paused: false,
              });
            }
          });
          required(lastOnConnect, "onConnect listener")(pair.server);
          // oxlint-disable-next-line no-await-in-loop -- sequential test step
          await vi.advanceTimersByTimeAsync(0);
          // oxlint-disable-next-line no-await-in-loop -- sequential test step
          const translateReply = await send({
            type: "translate",
            captionLanguage: "en",
            pageTitle: "Video title",
            text,
          });
          previewReuse = {
            text,
            hadCue3Preview,
            received,
            translateReply,
            microsoftDelta: microsoftRequests - beforeReuseMicrosoft,
          };
        }
      }
    }
  }
  const sessionAfterOpening = [...session.values()];
  const openingSummary = {
    microsoftRequests,
    openaiRequests,
    steadyMicrosoftRequests,
  };

  phase = "seek";
  const beforeSeekMicrosoft = microsoftRequests;
  await send({ type: "prefetch-hold", time: 200 });
  void send({
    type: "prefetch",
    captionLanguage: "en",
    pageTitle: "Video title",
    time: 200,
    rate,
    cues: playbackCues(cues, 200),
  });
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  const afterSeekMicrosoft = microsoftRequests;
  for (let videoTime = 201; videoTime <= 270; videoTime += 1) {
    if (videoTime === 245) {
      phase = "steady";
    }
    void send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: videoTime,
      rate,
      cues: playbackCues(cues, videoTime),
    });
    // oxlint-disable-next-line no-await-in-loop -- sequential test step
    await vi.advanceTimersByTimeAsync(stepWallMs);
  }
  return {
    openingSummary,
    beforeSeekMicrosoft,
    afterSeekMicrosoft,
    finalSteadyMicrosoftRequests: steadyMicrosoftRequests,
    previewReuse,
    sessionAfterOpening,
  };
};

describe("background", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await waitTick();
    lastOnConnect = undefined;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("answers cache-only lookups without starting model work and reuses background translations", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(providerReply(["Hello"], () => "你好"));
    vi.stubGlobal("fetch", fetch);
    const send = await loadBackground({
      ...consentedSettings,
      apiKey: "key",
      model: "model",
    });
    await expect(
      send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Hello",
        cacheOnly: true,
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: null,
    });
    expect(fetch).not.toHaveBeenCalled();
    await expect(
      send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Hello",
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: { translation: "你好", provider: "openai" },
    });
    await expect(
      send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Hello",
        cacheOnly: true,
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: { translation: "你好", provider: "openai" },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    {
      label: "caption language",
      first: { captionLanguage: "en" },
      second: { captionLanguage: "ja" },
      titles: ["Video title", "Video title"],
    },
    {
      label: "page title",
      first: { pageTitle: "First video" },
      second: { pageTitle: "Second video" },
      titles: ["First video", "Second video"],
    },
  ])(
    "keeps translations of identical text apart by $label and sends the page title",
    async ({ first, second, titles }) => {
      const fetch = vi
        .fn<FetchMock>()
        .mockResolvedValueOnce(providerReply(["Hello"], () => "第一译文"))
        .mockResolvedValueOnce(providerReply(["Hello"], () => "第二译文"));
      vi.stubGlobal("fetch", fetch);
      const send = await loadBackground({
        ...consentedSettings,
        apiKey: "key",
        model: "model",
      });
      const translate = async (identity: object, cacheOnly = false) =>
        await send({
          type: "translate",
          captionLanguage: "en",
          pageTitle: "Video title",
          text: "Hello",
          cacheOnly,
          ...identity,
        });
      const firstReply = await translate(first);
      const missSecond = await translate(second, true);
      const secondReply = await translate(second);
      const hitFirst = await translate(first, true);
      expect({
        firstReply,
        missSecond,
        secondReply,
        hitFirst,
        fetchCalls: fetch.mock.calls.length,
      }).toStrictEqual({
        firstReply: {
          ok: true,
          data: { translation: "第一译文", provider: "openai" },
        },
        missSecond: { ok: true, data: null },
        secondReply: {
          ok: true,
          data: { translation: "第二译文", provider: "openai" },
        },
        hitFirst: {
          ok: true,
          data: { translation: "第一译文", provider: "openai" },
        },
        fetchCalls: 2,
      });
      const prompts = fetch.mock.calls.map(([, init]) => {
        const parsed = parseJson(bodyText(init));
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          !("messages" in parsed) ||
          !Array.isArray(parsed.messages)
        ) {
          return "";
        }
        const [firstMessage] = parsed.messages as unknown[];
        return firstMessage !== null &&
          typeof firstMessage === "object" &&
          "content" in firstMessage &&
          typeof firstMessage.content === "string"
          ? firstMessage.content
          : "";
      });
      expect(prompts).toHaveLength(titles.length);
      expect(
        titles.map((title, index) => prompts[index].includes(title))
      ).toStrictEqual(titles.map(() => true));
    }
  );

  it.each([undefined, "fr"])(
    "rejects unsupported caption language %s before Provider traffic",
    async (captionLanguage) => {
      const fetch = vi.fn<FetchMock>();
      vi.stubGlobal("fetch", fetch);
      const send = await loadBackground({
        ...consentedSettings,
        apiKey: "key",
        model: "model",
      });
      const failure = { ok: false, failure: { kind: "unsupported-language" } };
      await expect(
        send({
          type: "translate",
          captionLanguage,
          pageTitle: "Video title",
          text: "Caption.",
        })
      ).resolves.toStrictEqual(failure);
      await expect(
        send({
          type: "prefetch",
          captionLanguage,
          pageTitle: "Video title",
          time: 0,
          rate: 1,
          cues: packedCues(["Caption."]),
        })
      ).resolves.toStrictEqual(failure);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("keeps credentials in the background and rejects content-script requests to use draft API settings", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(providerReply(["Hello"], () => "你好"));
    vi.stubGlobal("fetch", fetch);
    const send = await loadBackground({
      ...structuredClone(consentedSettings),
      apiKey: "trusted-secret",
      model: "saved-model",
    });
    const publicReply = await send({ type: "settings" });
    expect(publicReply.data).not.toHaveProperty("apiKey");
    expect(JSON.stringify(publicReply)).not.toContain("trusted-secret");
    const forbidden = await send({
      type: "models",
      settings: { apiKey: "page-key", baseUrl: "https://untrusted.example" },
    });
    const fetchCallsBeforeTranslate = fetch.mock.calls.length;
    const translated = await send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "Hello",
      settings: { apiKey: "page-key", baseUrl: "https://untrusted.example" },
    });
    expect({
      publicOk: publicReply.ok,
      forbiddenOk: forbidden.ok,
      fetchCallsBeforeTranslate,
      translated,
      url: fetch.mock.calls[0][0],
      authorization: new Headers(fetch.mock.calls[0][1]?.headers).get(
        "Authorization"
      ),
    }).toStrictEqual({
      publicOk: true,
      forbiddenOk: false,
      fetchCallsBeforeTranslate: 0,
      translated: {
        ok: true,
        data: { translation: "你好", provider: "openai" },
      },
      url: "https://api.openai.com/v1/chat/completions",
      authorization: "Bearer trusted-secret",
    });
  });

  it.each(["", "https://other.example", MICROSOFT_ORIGIN])(
    "sends no captions without consent to the OpenAI origin (consent=%j)",
    async (consent) => {
      const refused = {
        ok: false,
        failure: {
          kind: "error",
          message:
            "Allow subtitles to be sent to your provider in settings first.",
        },
      };
      const fetch = vi.fn<FetchMock>();
      vi.stubGlobal("fetch", fetch);
      const send = await loadBackground({
        ...consentedSettings,
        apiKey: "key",
        model: "model",
        providerConsent: consent,
      });
      await expect(send({ type: "settings" })).resolves.toMatchObject({
        data: { configured: false },
      });
      await expect(
        send({
          type: "translate",
          captionLanguage: "en",
          pageTitle: "Video title",
          text: "Hello",
        })
      ).resolves.toStrictEqual(refused);
      await expect(
        send({
          type: "prefetch",
          captionLanguage: "en",
          pageTitle: "Video title",
          time: 0,
          rate: 1,
          cues: packedCues(["Hello"]),
        })
      ).resolves.toStrictEqual(refused);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("starts a new page in the same tab without the pause the previous page left", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async (_url, init) => {
        await Promise.resolve();
        return providerReply(requestedTexts(init), (text) => `${text} 译文`);
      }
    );
    vi.stubGlobal("fetch", fetch);
    const send = await loadBackground({
      ...structuredClone(consentedSettings),
      apiKey: "key",
      model: "model",
    });
    const first = { documentId: "first-page" };
    await send(
      {
        type: "prefetch",
        captionLanguage: "en",
        pageTitle: "Video title",
        time: 0,
        rate: 1,
        cues: packedCues(["Old."], 2),
      },
      first
    );
    await expect(
      send({ type: "prefetch-pause" }, first)
    ).resolves.toStrictEqual({
      ok: true,
      data: undefined,
    });
    const next = send(
      {
        type: "prefetch",
        captionLanguage: "en",
        pageTitle: "Video title",
        time: 0,
        rate: 1,
        cues: packedCues(["New."], 2),
      },
      { url: "https://www.youtube.com/watch?v=next", documentId: "next-page" }
    );
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    await expect(next).resolves.toStrictEqual({
      ok: true,
      data: ["New. 译文"],
    });
  });

  it("packs a prefetch by its time span and rejects a snapshot without usable times", async () => {
    const pending: string[][] = [];
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async (_url, init) => {
        pending.push(requestedTexts(init));
        return await neverResolves<Response>();
      }
    );
    vi.stubGlobal("fetch", fetch);
    const send = await loadBackground({
      ...structuredClone(consentedSettings),
      apiKey: "key",
      model: "model",
    });
    const invalidReply = {
      ok: false,
      failure: { kind: "error", message: "Invalid subtitle prefetch data." },
    };
    const invalidResults = await Promise.all([
      ...[
        ["A"],
        [{ text: "A", start: -1, end: 1 }],
        [{ text: "A", start: 2, end: 2 }],
      ].map(
        async (cues) =>
          await send({
            type: "prefetch",
            captionLanguage: "en",
            pageTitle: "Video title",
            time: 0,
            rate: 1,
            cues,
          })
      ),
      send({
        type: "prefetch",
        captionLanguage: "en",
        pageTitle: "Video title",
        time: 0,
        rate: 0,
        cues: packedCues(["A"]),
      }),
    ]);
    expect(invalidResults).toStrictEqual([
      invalidReply,
      invalidReply,
      invalidReply,
      invalidReply,
    ]);
    expect(fetch).not.toHaveBeenCalled();
    void send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 0,
      rate: 1,
      cues: [...packedCues(["A", "B"]), { text: "C", start: 80, end: 81 }],
    });
    await vi.waitFor(() => {
      expect(pending).toStrictEqual([["A", "B"]]);
    });
  });

  it("shares one translation between duplicate captions across messages", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(translationReply("完整译文"));
    vi.stubGlobal("fetch", fetch);
    const send = await loadBackground({
      ...consentedSettings,
      apiKey: "key",
      model: "model",
    });
    await expect(
      send({
        type: "prefetch",
        captionLanguage: "en",
        pageTitle: "Video title",
        time: 0,
        rate: 1,
        cues: packedCues(["Same.", "Same.", "Same."]),
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: ["完整译文", "完整译文", "完整译文"],
    });
    await expect(
      send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Same.",
        cacheOnly: true,
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: { translation: "完整译文", provider: "openai" },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    {
      name: "font size",
      patch: { original: { color: "#FFFFFF", size: 36 } },
    },
    {
      name: "text color",
      patch: { translation: { color: "#000000", size: 20 } },
    },
    { name: "background", patch: { backgroundOpacity: 70 } },
    { name: "gap", patch: { subtitleGap: 16 } },
    { name: "other platform disabled", patch: { x: false } },
  ])("keeps in-flight work when changing $name", async ({ patch }) => {
    const result = await runSettingScopeChange(patch);
    expect({
      aborted: result.aborted,
      pendingReply: result.pendingReply,
      cachedReply: result.cachedReply,
      fetchCount: result.fetchCount,
    }).toStrictEqual({
      aborted: false,
      pendingReply: {
        ok: true,
        data: { translation: "原来的译文", provider: "openai" },
      },
      cachedReply: {
        ok: true,
        data: { translation: "原来的译文", provider: "openai" },
      },
      fetchCount: 1,
    });
    expect(result.update).not.toMatch(
      /old-secret|new-secret|other\.example|baseUrl|apiKey/u
    );
  });

  it.each([
    { name: "target language", patch: { targetLanguage: "zh-TW" as const } },
    { name: "model", patch: { model: "new-model" } },
    { name: "credentials", patch: { apiKey: "new-secret" } },
    { name: "provider", patch: { baseUrl: "https://other.example/v1" } },
    { name: "withdrawn consent", patch: { providerConsent: "" } },
    { name: "extension disabled", patch: { enabled: false } },
    { name: "active platform disabled", patch: { youtube: false } },
  ])("aborts in-flight work when changing $name", async ({ patch }) => {
    const result = await runSettingScopeChange(patch);
    expect({
      aborted: result.aborted,
      pendingOk: result.pendingReply.ok,
      fetchCount: result.fetchCount,
    }).toStrictEqual({
      aborted: true,
      pendingOk: false,
      fetchCount: 1,
    });
    expect(result.update).not.toMatch(
      /old-secret|new-secret|other\.example|baseUrl|apiKey/u
    );
  });

  it("retains shared work when only one consuming platform is disabled", async () => {
    let signal!: AbortSignal;
    const response = deferred<Response>();
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async (_url, init) => {
        signal = required(init.signal, "fetch signal");
        return await response.promise;
      }
    );
    vi.stubGlobal("fetch", fetch);
    const initial = { ...consentedSettings, apiKey: "key", model: "model" };
    const send = await loadBackground(initial);
    const youtube = send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "Shared.",
    });
    const x = send(
      {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Shared.",
      },
      { url: "https://x.com/example/status/episode", tab: fakeTab({ id: 2 }) }
    );
    await vi.waitFor(() => {
      expect(fetch).toHaveBeenCalledOnce();
    }, wait);
    const { saveSettings } = await import("../src/shared/storage");
    await saveSettings({ ...initial, youtube: false });
    await vi.waitFor(() => {
      expect(chrome.tabs.sendMessage).toHaveBeenCalledOnce();
    }, wait);
    expect(signal.aborted).toBeFalsy();
    response.resolve(providerReply(["Shared."], () => "共享译文"));
    await expect(x).resolves.toStrictEqual({
      ok: true,
      data: { translation: "共享译文", provider: "openai" },
    });
    await youtube;
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("sends only an opaque translation revision, retaining it for style changes", async () => {
    const initial = {
      ...consentedSettings,
      apiKey: "secret-key",
      model: "private-model",
    };
    const send = await loadBackground(initial);
    const before = await send({ type: "settings" });
    const { saveSettings } = await import("../src/shared/storage");
    await saveSettings({ ...initial, subtitleGap: 16 });
    await vi.waitFor(() => {
      expect(chrome.tabs.sendMessage).toHaveBeenCalledOnce();
    }, wait);
    const style = await send({ type: "settings" });
    const beforeRevision = translationRevisionOf(before.data);
    expect(style.data).toMatchObject({
      translationRevision: beforeRevision,
    });
    await saveSettings({ ...initial, model: "other-private-model" });
    await vi.waitFor(() => {
      expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2);
    }, wait);
    const provider = await send({ type: "settings" });
    expect(provider.data).not.toMatchObject({
      translationRevision: beforeRevision,
    });
    expect(JSON.stringify(provider)).not.toMatch(
      /secret-key|private-model|api\.openai/u
    );
  });

  it("prints a page trace event with its tab and only the known fields", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const send = await loadBackground({
      ...consentedSettings,
      apiKey: "trusted-secret",
      model: "m",
    });
    const event = {
      type: "trace",
      run: "run-1",
      time: 12.5,
      paused: false,
      seeking: false,
      state: "loading",
      cue: 4,
      start: 12,
      end: 15,
      segment: 0,
      text: "Hello",
      apiKey: "page-supplied",
    };
    await expect(send(event)).resolves.toStrictEqual({
      ok: true,
      data: undefined,
    });
    await expect(send({ ...event, time: -1 })).resolves.toMatchObject({
      ok: false,
    });
    expect(debug.mock.calls).toStrictEqual([
      [
        '[subline] {"e":"view","tab":"1:0","run":"run-1","t":12.5,"state":"loading","paused":false,"seeking":false,"cue":4,"start":12,"end":15,"seg":0,"text":"Hello"}',
      ],
    ]);
    debug.mockRestore();
  });

  it("keeps translations in session storage, without the API key, for a restarted worker", async () => {
    const fetch = vi
      .fn<FetchMock>()
      .mockResolvedValue(providerReply(["Hello"], () => "你好"));
    vi.stubGlobal("fetch", fetch);
    const session = new Map<string, unknown>();
    const saved = {
      ...consentedSettings,
      apiKey: "trusted-secret",
      model: "model",
    };
    let send = await loadBackground(saved, session);
    await expect(
      send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Hello",
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: { translation: "你好", provider: "openai" },
    });
    await vi.waitFor(() => {
      expect([...session.values()]).toContain("你好");
    });
    expect(JSON.stringify([...session])).not.toContain("trusted-secret");
    const prefix = "subline.translation.v3:";
    const storedKey = required(
      [...session.keys()].find((key) => key.startsWith(prefix)),
      "stored translation key"
    );
    const parsedIdentity = parseJson(storedKey.slice(prefix.length));
    if (!Array.isArray(parsedIdentity)) {
      throw new TypeError("Expected identity array");
    }
    const identity: readonly unknown[] = parsedIdentity;
    const invalid = [
      { text: "Blank.", value: " " },
      { text: "Oversized.", value: "字".repeat(5001) },
      { text: "Legacy parts.", value: { parts: ["整句译文"] } },
      { text: "Null.", value: null },
    ];
    session.set(storedKey, " 你好 ");
    for (const { text, value } of invalid) {
      session.set(
        prefix + JSON.stringify([...identity.slice(0, -1), text]),
        value
      );
    }

    vi.resetModules();
    send = await loadBackground(saved, session);
    const hitReply = await send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "Hello",
      cacheOnly: true,
    });
    const invalidReplies = await Promise.all(
      invalid.map(
        async ({ text }) =>
          await send({
            type: "translate",
            captionLanguage: "en",
            pageTitle: "Video title",
            text,
            cacheOnly: true,
          })
      )
    );
    expect({ hitReply, invalidReplies }).toStrictEqual({
      hitReply: {
        ok: true,
        data: { translation: "你好", provider: "openai" },
      },
      invalidReplies: invalid.map(() => ({ ok: true, data: null })),
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "recovers the stopped current caption while its old request waits (cacheOnly=%s)",
    async (cacheOnly) => {
      const { sent, answer } = dualProvider();
      const send = await loadBackground(dualSettings);
      const opening = send(prefetchWindow(0, batch("A")));
      await vi.waitFor(() => {
        expect(sent(true)).toStrictEqual(batch("A"));
      }, wait);
      answer(false);
      answer(true);
      await opening;
      let original: Reply | undefined;
      const work = send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Current",
      });
      await vi.waitFor(() => {
        expect(sent(false)).toContain("Current");
      }, wait);
      const lookup = cacheOnly
        ? send({
            type: "translate",
            captionLanguage: "en",
            pageTitle: "Video title",
            text: "Current",
            cacheOnly: true,
          })
        : work;
      const trackOriginal = async () => {
        original = await lookup;
      };
      const tracked = trackOriginal();
      const state = await send({ type: "settings" });
      const revision = translationRevisionOf(state.data);
      const pair = portPair(
        RECOVERY_PORT +
          JSON.stringify({
            type: "translate",
            text: "Current",
            captionLanguage: "en",
            pageTitle: "Video title",
            revision,
            paused: false,
          }),
        {
          id: "extension-id",
          url: "https://www.youtube.com/watch?v=example",
          frameId: 0,
          tab: fakeTab({ id: 1 }),
        }
      );
      const received: unknown[] = [];
      pair.client.onMessage.addListener((message: unknown) => {
        received.push(message);
        if (
          message !== null &&
          typeof message === "object" &&
          "type" in message &&
          message.type === "sync"
        ) {
          postPortMessage(pair.client, { type: "sync-state", paused: false });
        }
      });
      required(lastOnConnect, "onConnect listener")(pair.server);
      await vi.waitFor(() => {
        expect(sent(true)).toContain("Current");
      }, wait);
      answer(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toContainEqual({
        type: "translation",
        translation: "微软 Current",
        provider: "microsoft",
      });
      expect(original).toBeUndefined();
      answer(false);
      await Promise.all([work, tracked]);
      expect(original).toStrictEqual({
        ok: true,
        data: { translation: "OpenAI Current", provider: "openai" },
      });
      const next = send(prefetchWindow(10, batch("B")));
      await vi.waitFor(() => {
        expect(sent(false)).toContain("B0");
      }, wait);
      expect(sent(true)).toStrictEqual([...batch("A"), "Current"]);
      expect(sent(false).filter((text) => text === "Current")).toHaveLength(1);
      answer(false);
      await next;
    }
  );

  it("runs Microsoft beside OpenAI again after a seek until OpenAI covers the new window", async () => {
    const session = new Map<string, unknown>();
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings, session);
    const opening = send(prefetchWindow(0, batch("A")));
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual(batch("A"));
    }, wait);
    answer(false);
    answer(true);
    const openingReply = await opening;

    const caughtUp = send(prefetchWindow(0, batch("B")));
    await vi.waitFor(() => {
      expect(sent(false)).toStrictEqual([...batch("A"), ...batch("B")]);
    }, wait);
    answer(false);
    await caughtUp;
    const microsoftAfterCatchUp = sent(true);

    await send({ type: "prefetch-hold", time: 600 });
    const seeked = send(prefetchWindow(600, batch("X")));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual([...batch("A"), ...batch("X")]);
    }, wait);
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    const v3DuringPreview = [...session]
      .filter(([key]) => key.startsWith("subline.translation.v3:"))
      .map(([, value]) => value);
    const sessionHasPreview = [...session.values()].includes("微软 X0");
    await vi.waitFor(() => {
      expect(sent(false)).toStrictEqual([
        ...batch("A"),
        ...batch("B"),
        ...batch("X"),
      ]);
    }, wait);
    answer(false);
    const seekedReply = await seeked;
    const cachedX0 = await send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "X0",
      cacheOnly: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    const valuesAfterOpenAI = new Set(session.values());

    const steady = send(prefetchWindow(600, batch("Y")));
    await vi.waitFor(() => {
      expect(sent(false)).toContain("Y0");
    }, wait);
    answer(false);
    await steady;

    expect({
      openingReply,
      microsoftAfterCatchUp,
      v3HasPreview: v3DuringPreview.includes("微软 X0"),
      sessionHasPreview,
      seekedReply,
      cachedX0,
      hasOpenAIX0: valuesAfterOpenAI.has("OpenAI X0"),
      stillHasPreviewX0: valuesAfterOpenAI.has("微软 X0"),
      finalMicrosoft: sent(true),
    }).toStrictEqual({
      openingReply: { ok: true, data: openai(batch("A")) },
      microsoftAfterCatchUp: batch("A"),
      v3HasPreview: false,
      sessionHasPreview: true,
      seekedReply: { ok: true, data: openai(batch("X")) },
      cachedX0: {
        ok: true,
        data: { translation: "OpenAI X0", provider: "openai" },
      },
      hasOpenAIX0: true,
      stillHasPreviewX0: false,
      finalMicrosoft: [...batch("A"), ...batch("X")],
    });
  });

  it("stops Microsoft during sliding-window playback once OpenAI catches up at 1x", async () => {
    const result = await runSlidingWindow(1, 3000, false);
    expect(result.openingSummary.microsoftRequests).toBeGreaterThan(0);
    expect(result.openingSummary.openaiRequests).toBeGreaterThan(0);
    expect(result.afterSeekMicrosoft).toBeGreaterThan(
      result.beforeSeekMicrosoft
    );
    expect({
      openingSteady: result.openingSummary.steadyMicrosoftRequests,
      postSeekSteady: result.finalSteadyMicrosoftRequests,
    }).toStrictEqual({
      openingSteady: 0,
      postSeekSteady: 0,
    });
  });

  it("stops Microsoft during sliding-window playback once OpenAI catches up and reuses preview at 2x", async () => {
    const result = await runSlidingWindow(2, 5000, true);
    const reuse = required(result.previewReuse, "reused preview entry");
    expect(result.openingSummary.microsoftRequests).toBeGreaterThan(0);
    expect(result.openingSummary.openaiRequests).toBeGreaterThan(0);
    expect(result.afterSeekMicrosoft).toBeGreaterThan(
      result.beforeSeekMicrosoft
    );
    expect(reuse.received).toContainEqual({
      type: "translation",
      translation: `微软 ${reuse.text}`,
      provider: "microsoft",
    });
    expect({
      openingSteady: result.openingSummary.steadyMicrosoftRequests,
      postSeekSteady: result.finalSteadyMicrosoftRequests,
      hadCue3Preview: reuse.hadCue3Preview,
      translateReply: reuse.translateReply,
      microsoftDelta: reuse.microsoftDelta,
      previewRemovedAfterOpenAI: !result.sessionAfterOpening.includes(
        `微软 ${reuse.text}`
      ),
      openaiSavedAfterOpenAI: result.sessionAfterOpening.includes(
        `OpenAI ${reuse.text}`
      ),
    }).toStrictEqual({
      openingSteady: 0,
      postSeekSteady: 0,
      hadCue3Preview: false,
      translateReply: {
        ok: true,
        data: { translation: `微软 ${reuse.text}`, provider: "microsoft" },
      },
      microsoftDelta: 0,
      previewRemovedAfterOpenAI: true,
      openaiSavedAfterOpenAI: true,
    });
  });

  it("keeps Microsoft active across silent intros, OpenAI failures, and partial post-seek completion", async () => {
    const { playbackCues, timedCaptions } =
      await import("../src/core/timeline");
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings);

    const introCues = timedCaptions([
      { startTime: 45, endTime: 48, text: "After intro." },
    ]);
    await send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 0,
      rate: 1,
      cues: playbackCues(introCues, 0),
    });
    expect(sent(true)).toStrictEqual([]);
    const entered = send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 30,
      rate: 1,
      cues: playbackCues(introCues, 30),
    });
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual(["After intro."]);
    }, wait);
    answer(false);
    answer(true);
    await entered;

    await send({ type: "prefetch-hold", time: 100 });
    const pendingOpenAI: {
      texts: string[];
      resolve: (response: Response) => void;
    }[] = [];
    const microsoftSent: string[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
        async (url, init) => {
          if (url.startsWith(MICROSOFT_ORIGIN)) {
            const texts = microsoftTexts(init);
            microsoftSent.push(texts);
            return Response.json(
              texts.map((text) => ({
                translations: [{ text: `微软 ${text}`, to: "zh-Hans" }],
              }))
            );
          }
          const texts = requestedTexts(init);
          const request = deferred<Response>();
          pendingOpenAI.push({ texts, resolve: request.resolve });
          return await request.promise;
        }
      )
    );

    const failBatch = send(prefetchWindow(100, batch("F")));
    await vi.waitFor(() => {
      expect(pendingOpenAI).toHaveLength(1);
    }, wait);
    await vi.waitFor(() => {
      expect(microsoftSent).toStrictEqual([batch("F")]);
    }, wait);
    pendingOpenAI[0].resolve(new Response("", { status: 500 }));
    await failBatch;

    const afterFail = send(prefetchWindow(100, [...batch("F"), ...batch("G")]));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await vi.waitFor(() => {
      expect(microsoftSent.flat()).toContain("G0");
    }, wait);
    await afterFail;

    await vi.advanceTimersByTimeAsync(15_000);
    const recovered = send(prefetchWindow(120, batch("R")));
    await vi.waitFor(() => {
      expect(pendingOpenAI).toHaveLength(2);
    }, wait);
    await vi.waitFor(() => {
      expect(microsoftSent.flat()).toContain("R0");
    }, wait);
    pendingOpenAI[1].resolve(
      providerReply(pendingOpenAI[1].texts, (text) => `OpenAI ${text}`)
    );
    await recovered;

    const postRecovery = send(prefetchWindow(120, batch("S")));
    await vi.waitFor(() => {
      expect(pendingOpenAI).toHaveLength(3);
    }, wait);
    const microsoftBeforePostRecovery = microsoftSent.length;
    pendingOpenAI[2].resolve(
      providerReply(pendingOpenAI[2].texts, (text) => `OpenAI ${text}`)
    );
    await postRecovery;
    expect(microsoftSent).toHaveLength(microsoftBeforePostRecovery);

    await send({ type: "prefetch-hold", time: 300 });
    const imminent = { text: "P-now", start: 300.5, end: 302 };
    const partialCues = [imminent, ...packedCues(batch("P"), 305)];
    const postSeek = send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 300,
      rate: 1,
      cues: partialCues,
    });
    await vi.waitFor(() => {
      expect(pendingOpenAI).toHaveLength(5);
    }, wait);
    await vi.waitFor(() => {
      expect(microsoftSent.flat()).toContain("P0");
    }, wait);
    const imminentOpenAI = required(
      pendingOpenAI.find((item) => item.texts.includes("P-now")),
      "imminent OpenAI batch"
    );
    const restOpenAI = required(
      pendingOpenAI.find((item) => item.texts.includes("P0")),
      "remaining OpenAI batch"
    );
    imminentOpenAI.resolve(
      providerReply(imminentOpenAI.texts, (text) => `OpenAI ${text}`)
    );
    await vi.advanceTimersByTimeAsync(0);
    const nextWhilePartial = send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 300,
      rate: 1,
      cues: [...partialCues, ...packedCues(batch("Q"), 310)],
    });
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await vi.waitFor(() => {
      expect(microsoftSent.flat()).toContain("Q0");
    }, wait);
    restOpenAI.resolve(
      providerReply(restOpenAI.texts, (text) => `OpenAI ${text}`)
    );
    const extraOpenAI = required(
      pendingOpenAI.find((item) => item.texts.includes("Q0")),
      "extra OpenAI batch"
    );
    extraOpenAI.resolve(
      providerReply(extraOpenAI.texts, (text) => `OpenAI ${text}`)
    );
    await Promise.all([postSeek, nextWhilePartial]);
    const microsoftBeforeAfterPostSeek = microsoftSent.length;
    const steadyAfterPostSeek = send(prefetchWindow(300, batch("Z")));
    await vi.waitFor(() => {
      expect(
        pendingOpenAI.some((item) => item.texts.includes("Z0"))
      ).toBeTruthy();
    }, wait);
    const steadyOpenAI = required(
      pendingOpenAI.find((item) => item.texts.includes("Z0")),
      "steady OpenAI batch"
    );
    steadyOpenAI.resolve(
      providerReply(steadyOpenAI.texts, (text) => `OpenAI ${text}`)
    );
    await steadyAfterPostSeek;
    expect(microsoftSent).toHaveLength(microsoftBeforeAfterPostSeek);
  });

  it.each([false, true])(
    "keeps Microsoft for the new window when the landing finishes before the seek ends (inFlight=%s)",
    async (inFlight) => {
      const { sent, answer } = dualProvider();
      const send = await loadBackground(dualSettings);
      const opening = send(prefetchWindow(0, batch("A")));
      await vi.waitFor(() => {
        expect(sent(true)).toStrictEqual(batch("A"));
      }, wait);
      answer(false);
      answer(true);
      await opening;

      const landing = {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Landing",
      };
      if (inFlight) {
        void send(landing);
        await vi.waitFor(() => {
          if (!sent(false).includes("Landing")) {
            throw new Error("Waiting for in-flight landing request");
          }
        }, wait);
      }
      await send({ type: "prefetch-hold", time: 600 });
      const prepared = send({ ...landing, landing: true });
      await vi.waitFor(() => {
        expect(sent(false)).toContain("Landing");
      }, wait);
      answer(false);
      await expect(prepared).resolves.toStrictEqual({
        ok: true,
        data: { translation: "OpenAI Landing", provider: "openai" },
      });

      await expect(send(landing)).resolves.toStrictEqual({
        ok: true,
        data: { translation: "OpenAI Landing", provider: "openai" },
      });
      const seeked = send(prefetchWindow(600, batch("X")));
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      await vi.waitFor(() => {
        expect(sent(true)).toStrictEqual([...batch("A"), ...batch("X")]);
      }, wait);
      answer(true);
      await vi.waitFor(() => {
        expect(sent(false)).toStrictEqual(expect.arrayContaining(batch("X")));
      }, wait);
      answer(false);
      await expect(seeked).resolves.toStrictEqual({
        ok: true,
        data: openai(batch("X")),
      });
    }
  );

  it("takes OpenAI translations from the cache after a seek and asks Microsoft only for the rest", async () => {
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings);
    const opening = send(prefetchWindow(0, batch("A")));
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual(batch("A"));
    }, wait);
    answer(false);
    answer(true);
    await opening;
    const caughtUp = send(prefetchWindow(0, batch("B")));
    await vi.waitFor(() => {
      expect(sent(false)).toStrictEqual([...batch("A"), ...batch("B")]);
    }, wait);
    answer(false);
    await caughtUp;

    await send({ type: "prefetch-hold", time: 0 });
    await expect(
      send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "B0",
      })
    ).resolves.toStrictEqual({
      ok: true,
      data: { translation: "OpenAI B0", provider: "openai" },
    });
    const cached = batch("B").slice(0, 4);
    const back = send(prefetchWindow(0, [...cached, ...batch("C")]));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual([...batch("A"), ...batch("C")]);
    }, wait);
    await vi.waitFor(() => {
      expect(sent(false)).toStrictEqual([
        ...batch("A"),
        ...batch("B"),
        ...batch("C"),
      ]);
    }, wait);
    answer(false);
    answer(true);
    await expect(back).resolves.toStrictEqual({
      ok: true,
      data: openai([...cached, ...batch("C")]),
    });
    expect(sent(true)).toStrictEqual([...batch("A"), ...batch("C")]);
  });

  it("keeps a Microsoft translation only in temporary session entries until OpenAI finishes", async () => {
    const session = new Map<string, unknown>();
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings, session);
    const pending = send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "Hello",
    });
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual(["Hello"]);
    }, wait);
    answer(true);
    const pendingReply = await pending;
    await vi.advanceTimersByTimeAsync(0);
    const v3DuringPreview = [...session]
      .filter(([key]) => key.startsWith("subline.translation.v3:"))
      .map(([, value]) => value);
    const hasPreviewBeforeOpenAI = [...session.values()].includes("微软 Hello");
    let cached: Reply | undefined;
    const trackLookup = async () => {
      cached = await send({
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Hello",
        cacheOnly: true,
      });
    };
    const lookup = trackLookup();
    await vi.advanceTimersByTimeAsync(0);
    const cachedBeforeOpenAI = cached;
    answer(false);
    await lookup;
    await vi.advanceTimersByTimeAsync(0);
    const finalSessionValues = new Set(session.values());
    expect({
      pendingReply,
      v3HasPreview: v3DuringPreview.includes("微软 Hello"),
      hasPreviewBeforeOpenAI,
      cachedBeforeOpenAI,
      cachedAfterOpenAI: cached,
      hasOpenAI: finalSessionValues.has("OpenAI Hello"),
      stillHasPreview: finalSessionValues.has("微软 Hello"),
      microsoftSent: sent(true),
    }).toStrictEqual({
      pendingReply: {
        ok: true,
        data: { translation: "微软 Hello", provider: "microsoft" },
      },
      v3HasPreview: false,
      hasPreviewBeforeOpenAI: true,
      cachedBeforeOpenAI: undefined,
      cachedAfterOpenAI: {
        ok: true,
        data: { translation: "OpenAI Hello", provider: "openai" },
      },
      hasOpenAI: true,
      stillHasPreview: false,
      microsoftSent: ["Hello"],
    });
  });

  it("reuses a Microsoft fallback from session storage only within the current window", async () => {
    const session = new Map<string, unknown>();
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings, session);
    const first = send(prefetchWindow(0, batch("A")));
    await vi.waitFor(() => {
      expect(sent(true)).toStrictEqual(batch("A"));
    }, wait);
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    const v3DuringPreview = [...session]
      .filter(([key]) => key.startsWith("subline.translation.v3:"))
      .map(([, value]) => value);
    const hasPreviewBeforeReuse = [...session.values()].includes("微软 A0");
    const again = send(prefetchWindow(0, batch("A")));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    const microsoftAfterSecondPrefetch = sent(true);
    const previewKey = required(
      [...session.keys()].find(
        (key) =>
          key.startsWith("subline.translation.preview:") &&
          session.get(key) === "微软 A0"
      ),
      "preview key"
    );
    session.set(previewKey, "会话中的临时译文");
    const reusedReply = await send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "A0",
    });
    const microsoftAfterReuse = sent(true);
    answer(false);
    const [firstReply, againReply] = await Promise.all([first, again]);
    await vi.advanceTimersByTimeAsync(0);
    const finalSessionValues = new Set(session.values());
    expect({
      v3HasPreview: v3DuringPreview.includes("微软 A0"),
      hasPreviewBeforeReuse,
      microsoftAfterSecondPrefetch,
      reusedReply,
      microsoftAfterReuse,
      firstReply,
      againReply,
      hasOpenAI: finalSessionValues.has("OpenAI A0"),
      stillHasOriginalPreview: finalSessionValues.has("微软 A0"),
      stillHasMutatedPreview: finalSessionValues.has("会话中的临时译文"),
    }).toStrictEqual({
      v3HasPreview: false,
      hasPreviewBeforeReuse: true,
      microsoftAfterSecondPrefetch: batch("A"),
      reusedReply: {
        ok: true,
        data: { translation: "会话中的临时译文", provider: "microsoft" },
      },
      microsoftAfterReuse: batch("A"),
      firstReply: { ok: true, data: openai(batch("A")) },
      againReply: { ok: true, data: openai(batch("A")) },
      hasOpenAI: true,
      stillHasOriginalPreview: false,
      stillHasMutatedPreview: false,
    });
  });

  it("shows the Microsoft translation while the OpenAI send window is full", async () => {
    const { sent, posts, answer } = dualProvider();
    const send = await loadBackground(dualSettings);
    const cues = [
      { text: "Now", start: 600.5, end: 602 },
      { text: "Soon", start: 605, end: 606 },
      { text: "Later", start: 615.1, end: 616 },
    ];
    const prefetched = send({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 600,
      rate: 1,
      cues,
    });
    await vi.waitFor(() => {
      expect(sent(false)).toStrictEqual(["Now", "Soon", "Later"]);
    }, wait);
    const openAIPosts = posts(false);
    const microsoftPosts = posts(true);
    const microsoftInitial = sent(true);
    const shown = send({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "Now",
    });
    answer(true);
    const shownReply = await shown;
    const openAIBeforeAnswer = sent(false);
    answer(false);
    const prefetchedReply = await prefetched;
    expect({
      openAIPosts,
      microsoftPosts,
      microsoftInitial,
      shownReply,
      openAIBeforeAnswer,
      prefetchedReply,
    }).toStrictEqual({
      openAIPosts: translationSendsPerSecond,
      microsoftPosts: translationSendsPerSecond,
      microsoftInitial: ["Now", "Soon", "Later"],
      shownReply: {
        ok: true,
        data: { translation: "微软 Now", provider: "microsoft" },
      },
      openAIBeforeAnswer: ["Now", "Soon", "Later"],
      prefetchedReply: {
        ok: true,
        data: ["OpenAI Now", "OpenAI Soon", "OpenAI Later"],
      },
    });
  });

  it.each(["OpenAI", "Microsoft"] as const)(
    "keeps Microsoft enabled after an abandoned %s cache lookup finishes",
    async (provider) => {
      vi.useFakeTimers();
      const session = sessionStorage();
      vi.stubGlobal("chrome", { storage: { session } });
      const { HybridTranslationQueue } = await import("../src/extension/queue");
      const queue = new HybridTranslationQueue();
      const settings: CaptionTranslationSettings = {
        ...dualSettings,
        captionLanguage: "en",
        pageTitle: "Video title",
      };
      const { sent, answer } = dualProvider();
      const opening = queue.prefetch("tab", settings, packedCues(batch("A")));
      await vi.advanceTimersByTimeAsync(0);
      answer(false);
      answer(true);
      await opening;
      queue.hold("tab", 0);

      const read = required(
        session.get.getMockImplementation(),
        "session.get implementation"
      );
      const blocked = deferred();
      let waiting = false;
      session.get.mockImplementation(async (keys) => {
        const stored = await read(keys);
        if (
          !waiting &&
          Array.isArray(keys) &&
          keys.some((key) =>
            key.startsWith('subline.translation.v3:["microsoft",')
          ) ===
            (provider === "Microsoft")
        ) {
          waiting = true;
          await blocked.promise;
        }
        return stored;
      });
      const abandoned = queue.prefetch("tab", settings, packedCues(batch("A")));
      await vi.advanceTimersByTimeAsync(0);
      expect(waiting).toBeTruthy();
      queue.hold("tab", 600);
      const landing = queue.prefetch(
        "tab",
        settings,
        packedCues(batch("X"), 605),
        600
      );
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      expect(sent(true)).toContain("X0");
      blocked.resolve();
      await abandoned;
      const following = queue.prefetch(
        "tab",
        settings,
        packedCues(batch("Y"), 605),
        600
      );
      await vi.advanceTimersByTimeAsync(providerSendWindowMs);
      expect(sent(true)).toContain("Y0");
      answer(false);
      answer(true);
      await Promise.all([landing, following]);
    }
  );

  it("keeps the DOM landing fallback queued when a pre-seek OpenAI result finishes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
    const { HybridTranslationQueue } = await import("../src/extension/queue");
    const queue = new HybridTranslationQueue();
    const settings: CaptionTranslationSettings = {
      ...dualSettings,
      captionLanguage: "en",
      pageTitle: "Video title",
    };
    const { sent, answer } = dualProvider();
    for (const consumer of ["busy-1", "busy-2", "tab"]) {
      void queue.request(consumer, settings, consumer);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(sent(true)).toStrictEqual(["busy-1", "busy-2", "tab"]);
    queue.hold("tab", 50);
    const landing = queue.request("tab", settings, "Landing");
    await vi.advanceTimersByTimeAsync(0);
    answer(false);
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(sent(true)).toContain("Landing");
    answer(true);
    await expect(landing).resolves.toStrictEqual({
      translation: "微软 Landing",
      provider: "microsoft",
    });
    queue.reset();
  });

  it("keeps Microsoft enabled when a visible result finishes during a prefetch lookup", async () => {
    vi.useFakeTimers();
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const { HybridTranslationQueue } = await import("../src/extension/queue");
    const queue = new HybridTranslationQueue();
    const settings: CaptionTranslationSettings = {
      ...dualSettings,
      captionLanguage: "en",
      pageTitle: "Video title",
    };
    const { sent, answer } = dualProvider();
    const visible = { text: "Visible", start: 0, end: 3 };
    const opening = queue.prefetch("tab", settings, [visible]);
    await vi.advanceTimersByTimeAsync(0);
    const shown = queue.request("tab", settings, "Visible");
    await vi.advanceTimersByTimeAsync(0);

    const read = required(
      session.get.getMockImplementation(),
      "session.get implementation"
    );
    const blocked = deferred();
    session.get.mockImplementation(async (keys) => {
      const stored = await read(keys);
      if (
        Array.isArray(keys) &&
        keys.some((key) => key.startsWith("subline.translation.v3:"))
      ) {
        await blocked.promise;
      }
      return stored;
    });
    const refreshed = queue.prefetch("tab", settings, [
      visible,
      { text: "Upcoming", start: 3, end: 7 },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    answer(false);
    await expect(shown).resolves.toStrictEqual({
      translation: "OpenAI Visible",
      provider: "openai",
    });
    blocked.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(true)).toContain("Upcoming");
    answer(false);
    answer(true);
    await expect(refreshed).resolves.toStrictEqual([
      "OpenAI Visible",
      "OpenAI Upcoming",
    ]);
    await opening;
  });

  it("replies with errors in the saved interface language and follows its changes", async () => {
    const send = await loadBackground({
      ...DEFAULT_SETTINGS,
      enabled: false,
      uiLanguage: "ja",
    });
    const request = {
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Video title",
      text: "A",
    };
    await expect(send(request)).resolves.toStrictEqual({
      ok: false,
      failure: { kind: "error", message: "バイリンガル字幕はオフです。" },
    });
    const storage = await import("../src/shared/storage");
    await storage.saveSettings({ uiLanguage: "zh-TW" });
    const expected = {
      ok: false,
      failure: { kind: "error", message: "雙語字幕已關閉。" },
    };
    for (let attempt = 0; attempt < 50; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      if (JSON.stringify(await send(request)) === JSON.stringify(expected)) {
        break;
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await waitImmediate();
    }
    await expect(send(request)).resolves.toStrictEqual(expected);
  });

  it("assigns distinct batch IDs and providers across OpenAI and Microsoft queues", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("chrome", { storage: { session: sessionStorage() } });
    const { HybridTranslationQueue } = await import("../src/extension/queue");
    const events: Record<string, unknown>[] = [];
    const queue = new HybridTranslationQueue(undefined, (event) => {
      events.push(event);
    });
    const settings: CaptionTranslationSettings = {
      ...dualSettings,
      captionLanguage: "en",
      pageTitle: "Video title",
    };
    const { answer } = dualProvider();
    const pending = queue.request("1:0", settings, "Hybrid");
    await vi.advanceTimersByTimeAsync(0);
    answer(true);
    await expect(pending).resolves.toStrictEqual({
      translation: "微软 Hybrid",
      provider: "microsoft",
    });
    answer(false);
    await vi.advanceTimersByTimeAsync(0);
    const batches = events.filter((event) => event.e === "batch");
    const providers = batches.map((event) => String(event.provider));
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
    providers.sort((left, right) => left.localeCompare(right));
    expect(providers).toStrictEqual(["microsoft", "openai"]);
    expect(new Set(batches.map((event) => event.id)).size).toBe(2);
    queue.reset();
  });
});
