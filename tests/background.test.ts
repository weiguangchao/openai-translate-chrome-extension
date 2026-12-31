import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../src/shared/settings";
import type { Settings } from "../src/shared/settings";
import { bodyText, fakeTab, parseJson, required } from "./fixtures/assert";
import { extensionStorage, sessionStorage } from "./fixtures/extension-storage";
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

const loadBackground = async (
  saved: Settings,
  session = new Map<string, unknown>()
) => {
  let listener!: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (value: Reply) => void
  ) => boolean | undefined;
  const { local, onChanged } = extensionStorage();
  vi.stubGlobal("chrome", {
    runtime: {
      id: "extension-id",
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
    storage: {
      local,
      session: sessionStorage(session),
      onChanged,
    },
  });
  const storage = await import("../src/shared/storage");
  await storage.saveSettings(saved);
  await import("../src/extension/background");
  const sender: chrome.runtime.MessageSender = {
    id: "extension-id",
    url: "https://www.youtube.com/watch?v=example",
    frameId: 0,
    tab: fakeTab({ id: 1 }),
  };
  const send = async (
    message: unknown,
    override: Partial<chrome.runtime.MessageSender> = {}
  ) => {
    const reply = deferred<Reply>();
    listener(message, { ...sender, ...override }, reply.resolve);
    return await reply.promise;
  };
  await send({ type: "settings" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  return send;
};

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

describe("background", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await waitTick();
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

  it.each(["", "https://edge.microsoft.com"])(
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
    { name: "credentials", patch: { apiKey: "new-secret" } },
    { name: "withdrawn consent", patch: { providerConsent: "" } },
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
});
