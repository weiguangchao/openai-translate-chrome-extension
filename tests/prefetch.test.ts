import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CaptionController } from "../src/core/controller";
import type { TimedCue } from "../src/core/cues";
import { publicSettings } from "../src/shared/settings";
import {
  translationBatchLimit,
  translationSendsPerSecond,
} from "../src/shared/tuning";
import { fakeTab, required } from "./fixtures/assert";
import {
  extensionPermissions,
  extensionStorage,
  sessionStorage,
} from "./fixtures/extension-storage";
import {
  longCaption,
  longCaptionParts,
  longTranslations,
} from "./fixtures/long-caption";
import { createTestPlatform } from "./fixtures/platform";
import { providerReply, requestedTexts } from "./fixtures/provider";
import { consentedSettings } from "./fixtures/settings";

interface Reply {
  ok: boolean;
  data?: unknown;
  error?: string;
}

let controller: CaptionController | undefined;
let video: HTMLVideoElement;
const saved = { ...consentedSettings, apiKey: "test-key", model: "test-model" };
const pending: {
  texts: string[];
  signal: AbortSignal;
  resolve: (value: Response) => void;
  reject: (error: unknown) => void;
}[] = [];
const requested: string[][] = [];
const messages: string[] = [];

const cues = [
  { startTime: 2, endTime: 4, text: "First cue." },
  { startTime: 4, endTime: 6, text: "Second cue." },
  { startTime: 6, endTime: 8, text: "Third cue." },
  { startTime: 80, endTime: 82, text: "After seeking." },
];

const setCues = (trackCues: readonly TimedCue[]): void => {
  Object.defineProperty(video, "textTracks", {
    configurable: true,
    value: [
      {
        mode: "showing",
        kind: "subtitles",
        language: "en",
        cues: trackCues,
        activeCues: [],
      },
    ],
  });
};

const translated = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelectorAll<HTMLElement>(".line")[1];

const original = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelector<HTMLElement>(".original");

const firstOverlayLine = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelectorAll<HTMLElement>(".line")[0];

const sourceText = () => original()?.textContent;

const finish = async (translations: Record<string, string>) => {
  const keys = new Set(Object.keys(translations));
  for (const request of pending) {
    if (
      request.signal.aborted ||
      !request.texts.some((text) => keys.has(text))
    ) {
      continue;
    }
    request.resolve(
      providerReply(
        request.texts,
        (source) => translations[source] ?? `${source} 译文`
      )
    );
  }
  await vi.advanceTimersByTimeAsync(0);
};

const advance = async (time: number) => {
  const origin = video.currentTime;
  const step = time >= origin ? 1 : -1;
  const steps = Math.max(0, Math.ceil(Math.abs(time - origin)) - 1);
  for (let i = 1; i <= steps; i += 1) {
    video.currentTime = origin + step * i;
    video.dispatchEvent(new Event("timeupdate"));
    // oxlint-disable-next-line no-await-in-loop -- sequential test step
    await vi.advanceTimersByTimeAsync(0);
  }
  await vi.advanceTimersByTimeAsync(Math.abs(time - origin) * 1000);
  video.currentTime = time;
  video.dispatchEvent(new Event("timeupdate"));
  await vi.advanceTimersByTimeAsync(150);
};

const setPaused = async (paused: boolean) => {
  Object.defineProperty(video, "paused", { value: paused });
  video.dispatchEvent(new Event(paused ? "pause" : "play"));
  await vi.advanceTimersByTimeAsync(150);
};

const resetPrefetchEnv = async () => {
  controller?.destroy();
  controller = undefined;
  pending.length = 0;
  requested.length = 0;
  messages.length = 0;
  vi.useRealTimers();
  vi.resetModules();
  document.body.innerHTML = "<div data-player><video></video></div>";
  video = required(document.querySelector("video"), "video");
  Object.defineProperty(video, "readyState", { value: 1 });
  Object.defineProperty(video, "paused", { configurable: true, value: false });
  setCues(cues);
  let listener!: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (value: Reply) => void
  ) => unknown;
  const sender: chrome.runtime.MessageSender = {
    id: "extension-id",
    url: "https://www.youtube.com/watch?v=example",
    frameId: 0,
    tab: fakeTab({ id: 1 }),
  };
  const deliver = async (message: unknown): Promise<Reply> =>
    // oxlint-disable-next-line promise/avoid-new -- Chrome runtime.onMessage listener replies via callback
    await new Promise<Reply>((resolve) => {
      listener(message, sender, resolve);
    });
  const { local, onChanged } = extensionStorage();
  vi.stubGlobal("chrome", {
    runtime: {
      id: "extension-id",
      onConnect: { addListener: vi.fn<() => void>() },
      getURL: (path: string) => `chrome-extension://extension-id/${path}`,
      onMessage: {
        addListener: (handler: typeof listener) => {
          listener = handler;
        },
      },
      sendMessage: async (message: { type: string }) => {
        messages.push(message.type);
        return await deliver(message);
      },
    },
    storage: {
      local,
      session: sessionStorage(),
      onChanged,
    },
    permissions: extensionPermissions(),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const texts = requestedTexts(init);
      requested.push(texts);
      // oxlint-disable-next-line promise/avoid-new -- deferred fetch response controlled by test
      return await new Promise<Response>((resolve, reject) => {
        pending.push({
          texts,
          signal: required(init.signal, "fetch signal"),
          resolve,
          reject,
        });
        init.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    })
  );
  const { saveSettings } = await import("../src/shared/storage");
  await saveSettings(saved);
  await import("../src/extension/background");
  await deliver({ type: "settings" });
  vi.useFakeTimers();
};

describe("prefetch", () => {
  beforeEach(resetPrefetchEnv);

  afterEach(() => {
    controller?.destroy();
    controller = undefined;
    pending.length = 0;
    requested.length = 0;
    messages.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
    document.body.innerHTML = "";
  });

  it("ignores native target tracks and keeps translating the source track", async () => {
    const [sourceTrack] = video.textTracks;
    const targetTrack = {
      mode: "disabled",
      kind: "subtitles",
      language: "zh-Hans",
      get cues() {
        throw new Error("Target subtitles must not be read");
      },
    };
    Object.defineProperty(video, "textTracks", {
      value: [sourceTrack, targetTrack],
    });
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await advance(2);
    expect(targetTrack.mode).toBe("disabled");
    expect(sourceTrack.mode).toBe("showing");
    expect(requested).toStrictEqual([
      ["First cue."],
      ["Second cue."],
      ["Third cue."],
    ]);
    await finish({ "First cue.": "Provider 译文" });
    expect(translated()?.textContent).toBe("Provider 译文");
  });

  it("cuts a long cue into captions, translates each on its own, and shows each on time after a seek", async () => {
    setCues([
      { text: longCaption, startTime: 2, endTime: 14 },
      { text: "After.", startTime: 16, endTime: 18 },
    ]);
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    await advance(8);
    expect({
      requestedLongWhole: requested.flat().includes(longCaption),
      translated: translated()?.textContent,
      originalHidden: original()?.hidden,
    }).toStrictEqual({
      requestedLongWhole: false,
      translated: "Translating",
      originalHidden: true,
    });
    const translations = {
      ...Object.fromEntries(
        longCaptionParts.map((part, index) => [part, longTranslations[index]])
      ),
      "After.": "之后。",
    };
    await finish(translations);
    const at8 = {
      source: sourceText(),
      translated: translated()?.textContent,
    };
    const boundary =
      2 + 12 * (longCaption.indexOf(longCaptionParts[2]) / longCaption.length);
    await advance(boundary - 0.01);
    expect({
      at8,
      beforeBoundarySource: sourceText(),
    }).toStrictEqual({
      at8: {
        source: longCaptionParts[1],
        translated: longTranslations[1],
      },
      beforeBoundarySource: longCaptionParts[1],
    });
    await finish(translations);
    video.currentTime = boundary;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
    expect({
      source: sourceText(),
      translated: translated()?.textContent,
    }).toStrictEqual({
      source: longCaptionParts[2],
      translated: longTranslations[2],
    });
    await advance(16);
    await finish(translations);
    const at16 = translated()?.textContent;
    video.currentTime = 3;
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(500);
    await finish(translations);
    expect({
      at16,
      at3Source: sourceText(),
      at3Translated: translated()?.textContent,
      requestedSet: new Set(requested.flat()),
    }).toStrictEqual({
      at16: "之后。",
      at3Source: longCaptionParts[0],
      at3Translated: longTranslations[0],
      requestedSet: new Set([...longCaptionParts, "After."]),
    });
  });

  it("preloads in the background and queries it at caption boundaries without another provider request", async () => {
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    const opening = [["First cue."], ["Second cue.", "Third cue."]];
    expect(requested).toStrictEqual(opening);
    await finish({
      "First cue.": "第一句",
      "Second cue.": "第二句",
      "Third cue.": "第三句",
    });
    expect(translated()?.hidden).toBeTruthy();
    const boundaries: {
      beforeMatches: boolean;
      text: string | null | undefined;
      hidden: boolean | undefined;
    }[] = [];
    for (const [time, text] of [
      [2, "第一句"],
      [4, "第二句"],
      [6, "第三句"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await advance(time - 0.1);
      const beforeMatches = translated()?.textContent === text;
      video.currentTime = time;
      video.dispatchEvent(new Event("timeupdate"));
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
      boundaries.push({
        beforeMatches,
        text: translated()?.textContent,
        hidden: translated()?.hidden,
      });
    }
    expect(boundaries).toStrictEqual([
      { beforeMatches: false, text: "第一句", hidden: false },
      { beforeMatches: false, text: "第二句", hidden: false },
      { beforeMatches: false, text: "第三句", hidden: false },
    ]);
    await advance(9);
    expect({
      hidden: translated()?.hidden,
      requested,
      queriedTranslate: messages.includes("translate"),
    }).toStrictEqual({
      hidden: true,
      requested: opening,
      queriedTranslate: true,
    });
  });

  it("keeps prefetch running through fast advances and stretches ahead under mixed response latencies", async () => {
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    const hadPrefetch = messages.includes("prefetch");
    video.playbackRate = 2;
    await vi.advanceTimersByTimeAsync(1000);
    video.currentTime = 2;
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
    const hadHold = messages.includes("prefetch-hold");
    await finish({ "First cue.": "第一句" });
    expect({
      hadPrefetch,
      hadHold,
      translated: translated()?.textContent,
    }).toStrictEqual({
      hadPrefetch: true,
      hadHold: false,
      translated: "第一句",
    });

    await resetPrefetchEnv();
    const dense = Array.from({ length: 20 }, (_, index) => ({
      startTime: index * 4,
      endTime: (index + 1) * 4,
      text: `Steady ${index + 1}.`,
    }));
    setCues(dense);
    let postIndex = 0;
    let aborted = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const texts = requestedTexts(init);
        requested.push(texts);
        const currentPost = postIndex;
        postIndex += 1;
        const delay = currentPost % 4 === 3 ? 15_000 : 3000;
        // oxlint-disable-next-line promise/avoid-new -- delayed fetch response controlled by fake timers
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(providerReply(texts, (source) => `${source} 译文`));
          }, delay);
          init.signal?.addEventListener("abort", () => {
            aborted += 1;
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      })
    );
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    const events: { time: number; text: string; hidden: boolean }[] = [];
    const record = () => {
      const line = translated();
      if (line) {
        events.push({
          time: video.currentTime,
          text: line.textContent ?? "",
          hidden: line.hidden,
        });
      }
    };
    const observer = new MutationObserver(record);
    observer.observe(
      required(
        document.querySelector("[data-subline-overlay]")?.shadowRoot,
        "overlay shadowRoot"
      ),
      {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      }
    );
    let cue15AtStart: { text: string; hidden: boolean } | undefined;
    for (let step = 1; step <= 240; step += 1) {
      video.currentTime = step * 0.25;
      video.dispatchEvent(new Event("timeupdate"));
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
      record();
      if (video.currentTime === 56) {
        const line = translated();
        cue15AtStart = {
          text: line?.textContent ?? "",
          hidden: line?.hidden ?? true,
        };
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(250);
      record();
    }
    observer.disconnect();
    expect({
      batched: requested.some((batch) => batch.length > 1),
      withinBatchLimit: requested.every(
        (batch) => batch.length <= translationBatchLimit
      ),
      aborted,
      lateTranslatingEvents: events.filter(
        (event) =>
          event.time >= 20 && !event.hidden && event.text === "Translating"
      ),
      cue15AtStart,
    }).toStrictEqual({
      batched: true,
      withinBatchLimit: true,
      aborted: 0,
      lateTranslatingEvents: [],
      cue15AtStart: { text: "Steady 15. 译文", hidden: false },
    });
  });

  it("lets the opening window finish during a scrub and requests only the cues at the new position", async () => {
    const dense = Array.from({ length: 30 }, (_, index) => ({
      startTime: 2 + index * 2,
      endTime: 4 + index * 2,
      text: `Cue ${index + 1}.`,
    }));
    setCues([...dense, { startTime: 80, endTime: 82, text: "After seeking." }]);
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    const opening = [
      ["Cue 1."],
      ["Cue 2.", "Cue 3.", "Cue 4.", "Cue 5.", "Cue 6."],
      ["Cue 7.", "Cue 8.", "Cue 9.", "Cue 10.", "Cue 11."],
    ];
    expect(requested).toStrictEqual(opening);
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.currentTime = 40;
    video.dispatchEvent(new Event("seeking"));
    await vi.advanceTimersByTimeAsync(200);
    expect({
      hidden: translated()?.hidden,
      anyAborted: pending.some((request) => request.signal.aborted),
      requested: [...requested],
    }).toStrictEqual({
      hidden: true,
      anyAborted: false,
      requested: opening,
    });
    video.currentTime = 80;
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    const requestedAtSeeked = [...requested];
    await vi.advanceTimersByTimeAsync(800);
    expect({
      requestedAtSeeked,
      afterSeekWindow: requested.slice(opening.length),
    }).toStrictEqual({
      requestedAtSeeked: opening,
      afterSeekWindow: [["After seeking."]],
    });
    await finish({ "After seeking.": "跳转后的字幕" });
    const afterLanding = translated()?.textContent;
    await finish({ "Cue 1.": "迟到的旧字幕" });
    expect({
      afterLanding,
      afterLateOld: translated()?.textContent,
    }).toStrictEqual({
      afterLanding: "跳转后的字幕",
      afterLateOld: "跳转后的字幕",
    });
  });

  it("shows timeout and HTTP 500 without source, skips that batch, and translates the later segment", async () => {
    for (const [index, failure] of (["timeout", "500"] as const).entries()) {
      if (index) {
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await resetPrefetchEnv();
      }
      const dense = Array.from({ length: 30 }, (_, cueIndex) => ({
        startTime: 2 + cueIndex * 2,
        endTime: 4 + cueIndex * 2,
        text: `${failure} Cue ${cueIndex + 1}.`,
      }));
      setCues(dense);
      controller = new CaptionController(
        createTestPlatform,
        publicSettings(saved)
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
      const opening = [
        [`${failure} Cue 1.`],
        [
          `${failure} Cue 2.`,
          `${failure} Cue 3.`,
          `${failure} Cue 4.`,
          `${failure} Cue 5.`,
          `${failure} Cue 6.`,
        ],
        [
          `${failure} Cue 7.`,
          `${failure} Cue 8.`,
          `${failure} Cue 9.`,
          `${failure} Cue 10.`,
          `${failure} Cue 11.`,
        ],
      ];
      const requestedAtOpen = [...requested];
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await advance(3);
      expect({
        requestedAtOpen,
        requestedMore: requested.length > opening.length,
        translated: translated()?.textContent,
      }).toStrictEqual({
        requestedAtOpen: opening,
        requestedMore: true,
        translated: "Translating",
      });
      const request = required(
        pending.find((entry) => entry.texts.includes(`${failure} Cue 1.`)),
        `pending request for ${failure}`
      );
      const message =
        failure === "timeout" ? "Request timed out" : "Provider request failed";
      if (failure === "timeout") {
        const timeout = new Error("The operation was aborted due to timeout");
        timeout.name = "TimeoutError";
        request.reject(timeout);
      } else {
        request.resolve(new Response("", { status: 500 }));
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
      const translation = translated();
      expect({
        text: translation?.textContent,
        translationHidden: translation?.hidden,
        originalHidden: original()?.hidden,
      }).toStrictEqual({
        text: message,
        translationHidden: false,
        originalHidden: true,
      });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(20_000);
      expect({
        cue1Attempts: requested.filter((batch) =>
          batch.includes(`${failure} Cue 1.`)
        ).length,
        text: translated()?.textContent,
      }).toStrictEqual({
        cue1Attempts: 1,
        text: message,
      });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await advance(12);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await finish({ [`${failure} Cue 6.`]: "第六句" });
      expect({
        text: translated()?.textContent,
        requestedCue6: requested.some((batch) =>
          batch.includes(`${failure} Cue 6.`)
        ),
      }).toStrictEqual({
        text: "第六句",
        requestedCue6: true,
      });
    }
  });

  it("sends the landing caption while the player is still seeking and reuses it after landing", async () => {
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await advance(3);
    const sent = requested.length;
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.currentTime = 80;
    video.dispatchEvent(new Event("seeking"));
    await vi.advanceTimersByTimeAsync(150);
    expect(requested.slice(sent)).toStrictEqual([["After seeking."]]);
    expect(original()?.hidden).toBeTruthy();
    expect(translated()?.hidden).toBeTruthy();
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    expect(requested.slice(sent)).toStrictEqual([["After seeking."]]);
    await finish({ "After seeking.": "跳转后的字幕" });
    expect(translated()?.textContent).toBe("跳转后的字幕");
  });

  it("does not send the landing caption while a paused player seeks", async () => {
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await advance(3);
    const sent = requested.length;
    Object.defineProperty(video, "paused", { value: true });
    video.dispatchEvent(new Event("pause"));
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.currentTime = 80;
    video.dispatchEvent(new Event("seeking"));
    await vi.advanceTimersByTimeAsync(150);
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(requested.slice(sent)).toStrictEqual([]);
  });

  it("keeps sent requests running and prioritizes the landing when the send window opens", async () => {
    const dense = Array.from({ length: 30 }, (_, index) => ({
      startTime: 2 + index * 2,
      endTime: 4 + index * 2,
      text: `Cue ${index + 1}.`,
    }));
    setCues(dense);
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    const started = requested.length;
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.currentTime = 42;
    video.dispatchEvent(new Event("seeking"));
    await vi.advanceTimersByTimeAsync(150);
    expect({
      started,
      requestedAfterHold: requested.length,
      holdCount: messages.filter((type) => type === "prefetch-hold").length,
    }).toStrictEqual({
      started: translationSendsPerSecond,
      requestedAfterHold: started,
      holdCount: 1,
    });
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    const requestedAtSeeked = requested.length;
    await vi.advanceTimersByTimeAsync(850);
    expect({
      requestedAtSeeked,
      firstAfterWindow: requested[started],
      hasCue22AfterLanding: requested
        .slice(started + 1)
        .flat()
        .includes("Cue 22."),
      totalRequested: requested.length,
      anyOpeningAborted: pending
        .slice(0, started)
        .some((request) => request.signal.aborted),
    }).toStrictEqual({
      requestedAtSeeked: started,
      firstAfterWindow: ["Cue 21."],
      hasCue22AfterLanding: true,
      totalRequested: translationSendsPerSecond * 2,
      anyOpeningAborted: false,
    });
    await finish({ "Cue 1.": "第一句" });
    const sent = requested.length;
    Object.defineProperty(video, "seeking", { value: true });
    video.currentTime = 2.5;
    video.dispatchEvent(new Event("seeking"));
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    expect({
      translated: translated()?.textContent,
      resentCue1: requested.slice(sent).flat().includes("Cue 1."),
    }).toStrictEqual({
      translated: "第一句",
      resentCue1: false,
    });
  });

  it("keeps untranslated short sources hidden and sends the short landing before upcoming captions", async () => {
    const shortCues = [
      { startTime: 0, endTime: 0.6, text: "Opening." },
      { startTime: 0.6, endTime: 4, text: "Stay." },
      { startTime: 4, endTime: 6, text: "Next." },
      { startTime: 14, endTime: 16, text: "Third." },
      { startTime: 40, endTime: 40.3, text: "Seek tail." },
      { startTime: 40.3, endTime: 44, text: "After." },
    ];
    setCues(shortCues);
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    const opening = [["Stay."], ["Next."], ["Third."]];
    expect({
      requested: [...requested],
      hasOpening: requested.flat().includes("Opening."),
      hasSeekTail: requested.flat().includes("Seek tail."),
      originalHidden: firstOverlayLine()?.hidden,
      translatedHidden: translated()?.hidden,
    }).toStrictEqual({
      requested: opening,
      hasOpening: false,
      hasSeekTail: false,
      originalHidden: true,
      translatedHidden: true,
    });
    await advance(3.2);
    const sent = requested.length;
    expect({
      stayAborted: pending.find((request) => request.texts.includes("Stay."))
        ?.signal.aborted,
      originalHidden: firstOverlayLine()?.hidden,
      translated: translated()?.textContent,
    }).toStrictEqual({
      stayAborted: false,
      originalHidden: true,
      translated: "Translating",
    });
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.currentTime = 40;
    video.dispatchEvent(new Event("seeking"));
    await vi.advanceTimersByTimeAsync(0);
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    expect({
      requestedAfterSeek: requested.slice(sent),
      originalHidden: firstOverlayLine()?.hidden,
    }).toStrictEqual({
      requestedAfterSeek: [["Seek tail."], ["After."]],
      originalHidden: true,
    });
    await finish({ "Seek tail.": "落点译文" });
    expect({
      originalText: firstOverlayLine()?.textContent,
      translatedHidden: translated()?.hidden,
      translatedText: translated()?.textContent,
    }).toStrictEqual({
      originalText: "Seek tail.",
      translatedHidden: false,
      translatedText: "落点译文",
    });
  });

  it("finishes in-flight prefetch while paused and recovers pause/resume across control faults", async () => {
    for (const fault of [
      "none",
      "dropped",
      "reply-lost",
      "empty",
      "failure",
    ] as const) {
      controller?.destroy();
      controller = undefined;
      pending.length = 0;
      requested.length = 0;
      messages.length = 0;
      video.currentTime = 0;
      Object.defineProperty(video, "paused", {
        configurable: true,
        value: false,
      });
      setCues(
        Array.from({ length: 25 }, (_, index) => ({
          startTime: 2 + index * 2,
          endTime: 4 + index * 2,
          text: `${fault} Cue ${index + 1}.`,
        }))
      );
      controller = new CaptionController(
        createTestPlatform,
        publicSettings(saved)
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await advance(2);
      const openingCount = requested.length;
      const { sendMessage } = chrome.runtime;
      let failType = fault === "none" ? "" : "prefetch-pause";
      const faultySend = async (message: {
        type: string;
      }): Promise<unknown> => {
        if (message.type !== failType) {
          return await sendMessage(message);
        }
        failType = "";
        if (fault === "dropped") {
          throw new Error("Receiving end does not exist.");
        }
        await sendMessage(message);
        if (fault === "reply-lost") {
          throw new Error("Message port closed before a response.");
        }
        return fault === "empty"
          ? undefined
          : {
              ok: false,
              failure: { kind: "error", message: "Control failed." },
            };
      };
      vi.stubGlobal("chrome", {
        ...chrome,
        runtime: { ...chrome.runtime, sendMessage: faultySend },
      });
      const resent = fault === "none" || fault === "dropped" ? 1 : 2;
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await setPaused(true);
      expect({
        openingAboveLimit: openingCount > translationSendsPerSecond,
        pauseMessages: messages.filter((type) => type === "prefetch-pause")
          .length,
        noneAborted: pending.every((request) => !request.signal.aborted),
      }).toStrictEqual({
        openingAboveLimit: true,
        pauseMessages: resent,
        noneAborted: true,
      });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await finish({ [`${fault} Cue 1.`]: "第一句" });
      const firstTranslated = translated()?.textContent;
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(5000);
      const countAfterFirst5s = requested.length;
      video.currentTime = 12;
      video.dispatchEvent(new Event("timeupdate"));
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(5000);
      expect({
        firstTranslated,
        countAfterFirst5s,
        countAfterSecond5s: requested.length,
      }).toStrictEqual({
        firstTranslated: "第一句",
        countAfterFirst5s: openingCount,
        countAfterSecond5s: openingCount,
      });
      if (fault !== "none") {
        failType = "prefetch-resume";
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await setPaused(false);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(1000);
      const resumedMore = requested.length > openingCount;
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await finish({ [`${fault} Cue 6.`]: "第六句" });
      expect({
        resumeMessages: messages.filter((type) => type === "prefetch-resume")
          .length,
        resumedMore,
        translated: translated()?.textContent,
      }).toStrictEqual({
        resumeMessages: resent,
        resumedMore: true,
        translated: "第六句",
      });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await setPaused(true);
      const sent = requested.length;
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(5000);
      expect({
        requestedCount: requested.length,
        lastAborted: pending.at(-1)?.signal.aborted,
      }).toStrictEqual({
        requestedCount: sent,
        lastAborted: false,
      });
      vi.stubGlobal("chrome", {
        ...chrome,
        runtime: { ...chrome.runtime, sendMessage },
      });
    }
  });

  it("invalidates the old translation when the same video element loads a different source", async () => {
    let title = "Old video";
    controller = new CaptionController(
      (changed) => ({ ...createTestPlatform(changed), title: () => title }),
      publicSettings(saved)
    );
    await advance(2);
    expect(requested).toStrictEqual([
      ["First cue."],
      ["Second cue."],
      ["Third cue."],
    ]);
    Object.defineProperty(video, "currentSrc", {
      value: "https://media.example/next.mp4",
    });
    title = "New video";
    video.dispatchEvent(new Event("loadedmetadata"));
    await vi.advanceTimersByTimeAsync(0);
    const [old] = pending.splice(0, 3);
    old.resolve(providerReply(old.texts, () => "旧视频字幕"));
    await vi.advanceTimersByTimeAsync(0);
    expect(translated()?.textContent).not.toContain("旧视频字幕");
    await vi.advanceTimersByTimeAsync(400);
    expect(requested.slice(3).flat()).toContain("First cue.");
    await finish({ "First cue.": "新视频字幕" });
    expect(translated()?.textContent).toBe("新视频字幕");
  });

  it("queries the background again on a repeated caption while keeping the displayed caption between ticks", async () => {
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    await finish({ "First cue.": "第一句", "Second cue.": "第二句" });
    await advance(2);
    const firstMessages = messages.filter(
      (type) => type === "translate"
    ).length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(messages.filter((type) => type === "translate")).toHaveLength(
      firstMessages
    );
    expect(translated()?.textContent).toBe("第一句");
    await advance(4);
    await advance(2);
    expect(translated()?.textContent).toBe("第一句");
    expect(
      messages.filter((type) => type === "translate").length
    ).toBeGreaterThan(firstMessages + 1);
    expect(requested).toStrictEqual([
      ["First cue."],
      ["Second cue.", "Third cue."],
    ]);
  });

  it("translates the displayed overlap together with the cues around it", async () => {
    const first =
      "When I first moved to the city, I didn’t know anyone at all,";
    const second = "and every night I walked along the river, wondering why.";
    const joined = `${first}\n${second}`;
    setCues([
      { startTime: 2, endTime: 6, text: first },
      { startTime: 4, endTime: 8, text: second },
    ]);
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(saved)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(requested).toStrictEqual([[first], [joined, second]]);
    for (const request of pending) {
      request.resolve(providerReply(request.texts, (text) => `${text} 译文`));
    }
    await vi.advanceTimersByTimeAsync(0);
    for (const [time, text] of [
      [2, `${first} 译文`],
      [4, `${joined} 译文`],
      [6, `${second} 译文`],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await advance(time);
      expect(translated()?.textContent).toBe(text);
    }
  });

  it("prioritizes the confirmed short landing whether transport is idle or occupied", async () => {
    for (const [index, occupied] of [false, true].entries()) {
      if (index) {
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await resetPrefetchEnv();
      }
      setCues([
        { startTime: 40, endTime: 40.3, text: `${occupied} Landing.` },
        { startTime: 40.3, endTime: 44, text: `${occupied} Upcoming.` },
      ]);
      controller = new CaptionController(
        createTestPlatform,
        publicSettings(saved)
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
      Object.defineProperty(video, "seeking", {
        configurable: true,
        value: true,
      });
      video.currentTime = 35;
      video.dispatchEvent(new Event("seeking"));
      if (occupied) {
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        const { translateCaptionBatch } = await import("../src/shared/api");
        for (let slot = 0; slot < translationSendsPerSecond; slot += 1) {
          void translateCaptionBatch(
            { ...saved, captionLanguage: "en", pageTitle: "" },
            [`Other tab ${slot}.`]
          );
        }
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await vi.advanceTimersByTimeAsync(0);
      }
      const before = requested.length;
      for (const time of [36, 37, 38]) {
        video.currentTime = time;
        video.dispatchEvent(new Event("timeupdate"));
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await vi.advanceTimersByTimeAsync(150);
        expect(requested).toHaveLength(before);
      }
      video.currentTime = 40;
      Object.defineProperty(video, "seeking", { value: false });
      video.dispatchEvent(new Event("seeked"));
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(0);
      expect(requested.length - before).toBe(occupied ? 0 : 2);
      if (occupied) {
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await vi.advanceTimersByTimeAsync(550);
      }
      expect(requested.slice(before)).toStrictEqual([
        [`${occupied} Landing.`],
        [`${occupied} Upcoming.`],
      ]);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await finish({ [`${occupied} Landing.`]: "落点译文" });
      expect(translated()?.textContent).toBe("落点译文");
    }
  });
});
