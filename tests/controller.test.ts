import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CaptionController } from "../src/core/controller";
import type { CaptionSource, Platform } from "../src/core/platform";
import type { TranslatedCaption } from "../src/shared/caption-translation";
import type { Reply } from "../src/shared/messages";
import type { TranslateFailure } from "../src/shared/provider-error";
import { publicSettings } from "../src/shared/settings";
import { required } from "./fixtures/assert";
import { consentedSettings } from "./fixtures/settings";

interface SendMessageArg {
  type: string;
  text?: string;
  pageTitle?: string;
}

const deferredPromise = <T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} => {
  let settle!: (value: T) => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: settle };
};

const translated = (translation: string): TranslatedCaption => ({
  translation,
  provider: "openai",
});

const lines = () =>
  [
    ...required(
      document.querySelector("[data-subline-overlay]")?.shadowRoot,
      "overlay shadowRoot"
    ).querySelectorAll<HTMLElement>(".line"),
  ].map((line) => (line.hidden === true ? null : line.textContent));

describe("caption controller behavior", () => {
  let controller: CaptionController | undefined;
  let source: CaptionSource;
  let platform: Platform;
  const getPlatform = () => platform;
  const sendMessage = vi.fn<
    (message: SendMessageArg) => Promise<Reply<TranslatedCaption | null>>
  >(async (message) => {
    await Promise.resolve();
    return {
      ok: true,
      data:
        message.type === "translate"
          ? translated(`译文 ${message.text}`)
          : null,
    };
  });

  const traces = () =>
    sendMessage.mock.calls
      .map(([message]) => message)
      .filter(({ type }) => type === "trace");

  const runIdentityChangeCase = async (change: "translation" | "source") => {
    controller?.destroy();
    sendMessage.mockClear();
    const settings = { ...consentedSettings, apiKey: "key", model: "model" };
    const replies: ((value: Reply<TranslatedCaption | null>) => void)[] = [];
    sendMessage.mockImplementation(async (message) => {
      if (message.type === "translate") {
        const deferred = deferredPromise<Reply<TranslatedCaption | null>>();
        replies.push(deferred.resolve);
        return await deferred.promise;
      }
      await Promise.resolve();
      return { ok: true, data: null };
    });
    const video = required(document.querySelector("video"), "video");
    Object.defineProperty(video, "paused", { value: true });
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      id: "old-track",
      cues: [{ startTime: 0, endTime: 10, text: "Same source." }],
      layers: () => [],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings(settings, "old-version")
    );
    await vi.advanceTimersByTimeAsync(0);
    source = {
      ...source,
      id: change === "source" ? "new-track" : "old-track",
      cues: [{ startTime: 0, endTime: 10, text: "Same source." }],
    };
    controller.update(
      publicSettings(
        settings,
        change === "translation" ? "new-version" : "old-version"
      )
    );
    await vi.advanceTimersByTimeAsync(0);
    replies[1]({ ok: true, data: translated("新的译文") });
    await vi.advanceTimersByTimeAsync(0);
    const afterNewReply = lines();
    replies[0]({ ok: true, data: translated("旧的译文") });
    await vi.advanceTimersByTimeAsync(0);
    return {
      afterNewReply,
      afterOldReply: lines(),
      translateCalls: sendMessage.mock.calls.filter(
        ([message]) => message.type === "translate"
      ).length,
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    sendMessage.mockReset().mockImplementation(async (message) => {
      await Promise.resolve();
      return {
        ok: true,
        data:
          message.type === "translate"
            ? translated(`译文 ${message.text}`)
            : null,
      };
    });
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    document.body.innerHTML =
      '<div id="player"><video></video><div id="layer">Native</div></div>';
    const video = required(document.querySelector("video"), "video");
    Object.defineProperties(video, {
      textTracks: { value: [] },
      readyState: { value: 1 },
      paused: { value: false, configurable: true },
    });
    source = { kind: "waiting", language: null, mode: "checking" };
    platform = {
      id: "x",
      toolbar: () => null,
      style: ".subline-player #layer { opacity: 0 !important; }",
      videoId: () => "video",
      title: () => "Video title",
      findPlayer: (element) => element.parentElement,
      source: () => source,
      reset: vi.fn<() => void>(),
      destroy: vi.fn<() => void>(),
    };
  });

  afterEach(() => {
    controller?.destroy();
    controller = undefined;
    delete document.documentElement.dataset.sublineTrace;
    delete document.documentElement.dataset.sublineTraceWorker;
    Reflect.deleteProperty(document, "fullscreenElement");
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows only the error text for every failure kind without its source or a prefix", async () => {
    for (const { failure, text } of [
      { failure: { kind: "timeout" }, text: "Request timed out" },
      {
        failure: { kind: "unsupported-language" },
        text: "Unsupported subtitle language",
      },
      {
        failure: { kind: "http", status: 401, message: "Invalid key." },
        text: "Invalid key.",
      },
      {
        failure: { kind: "http", status: 429, message: "Rate limited." },
        text: "Rate limited.",
      },
      {
        failure: { kind: "http", status: 500, message: "Provider failed." },
        text: "Provider failed.",
      },
      {
        failure: { kind: "error", message: "Invalid response." },
        text: "Invalid response.",
      },
    ] satisfies { failure: TranslateFailure; text: string }[]) {
      controller?.destroy();
      sendMessage.mockImplementation(async (message) => {
        await Promise.resolve();
        return message.type === "translate"
          ? { ok: false, failure }
          : { ok: true, data: null };
      });
      source = {
        kind: "live",
        language: "en",
        mode: "model",
        read: () => ({
          text: "Source caption",
          layers: [],
          nativeTrack: false,
        }),
      };
      controller = new CaptionController(
        getPlatform,
        publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(450);
      expect(lines()).toStrictEqual([null, text]);
    }
  });

  it("releases a DOM-only consumer when the controller is destroyed", async () => {
    source = {
      kind: "live",
      language: "en",
      mode: "model",
      read: () => ({ text: "DOM caption", layers: [], nativeTrack: false }),
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["DOM caption", "译文 DOM caption"]);
    sendMessage.mockClear();
    controller.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendMessage).toHaveBeenCalledWith({
      type: "prefetch",
      captionLanguage: null,
      pageTitle: "",
      time: 0,
      rate: 1,
      cues: [],
    });
  });

  it("replaces a live translation when its language changes but its text stays the same", async () => {
    source = {
      kind: "live",
      language: "en",
      mode: "model",
      read: () => ({ text: "Same text", layers: [], nativeTrack: false }),
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["Same text", "译文 Same text"]);
    sendMessage.mockResolvedValue({
      ok: true,
      data: translated("日语译文"),
    });
    source = { ...source, language: "ja" };
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["Same text", "日语译文"]);
  });

  it("replaces the visible caption when only the page title changes", async () => {
    let title = "Old title";
    platform.title = () => title;
    source = {
      kind: "live",
      language: "en",
      mode: "model",
      read: () => ({ text: "Same text", layers: [], nativeTrack: false }),
    };
    sendMessage.mockImplementation(async (message) => {
      await Promise.resolve();
      if (message.type !== "translate") {
        return { ok: true, data: null };
      }
      if (message.pageTitle === "Old title") {
        return {
          ok: false,
          failure: { kind: "error", message: "Subtitles have changed." },
        };
      }
      return { ok: true, data: translated(`译文 ${message.pageTitle}`) };
    });
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual([null, "Subtitles have changed."]);
    title = "New title";
    await vi.advanceTimersByTimeAsync(450);
    expect(sendMessage).toHaveBeenCalledWith({
      type: "translate",
      text: "Same text",
      captionLanguage: "en",
      pageTitle: "New title",
    });
    expect(lines()).toStrictEqual(["Same text", "译文 New title"]);
    title = "Final title";
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["Same text", "译文 Final title"]);
  });

  it("drives any platform through the waiting, live and timeline caption sources", async () => {
    const layer = required(
      document.querySelector<HTMLElement>("#layer"),
      "#layer"
    );
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    const waitingState = {
      lines: lines(),
      opacity: getComputedStyle(layer).opacity,
      calls: sendMessage.mock.calls.length,
    };

    source = {
      kind: "live",
      language: "en",
      mode: "model",
      read: () => ({ text: "Live cue", layers: [layer], nativeTrack: false }),
    };
    await vi.advanceTimersByTimeAsync(450);
    const liveState = {
      lines: lines(),
      tagged: Object.hasOwn(layer.dataset, "sublineCaption"),
    };
    expect({ waitingState, liveState }).toStrictEqual({
      waitingState: { lines: [null, null], opacity: "0", calls: 0 },
      liveState: { lines: ["Live cue", "译文 Live cue"], tagged: true },
    });

    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      id: "track",
      cues: [{ startTime: 0, endTime: 10, text: "Timed cue." }],
      layers: () => [],
    };
    await vi.advanceTimersByTimeAsync(150);
    expect({
      lines: lines(),
      tagged: Object.hasOwn(layer.dataset, "sublineCaption"),
    }).toStrictEqual({
      lines: ["Timed cue.", "译文 Timed cue."],
      tagged: false,
    });
    expect(sendMessage).toHaveBeenCalledWith({
      type: "prefetch",
      captionLanguage: "en",
      pageTitle: "Video title",
      time: 0,
      rate: 1,
      cues: [{ text: "Timed cue.", start: 0, end: 10 }],
    });

    controller.destroy();
    expect(platform.destroy).toHaveBeenCalledOnce();
    expect({
      overlay: document.querySelector("[data-subline-overlay]"),
      stillHidden: getComputedStyle(layer).opacity === "0",
    }).toStrictEqual({
      overlay: null,
      stillHidden: false,
    });
  });

  it("shows no source while the caption source is still being checked", async () => {
    const layer = required(
      document.querySelector<HTMLElement>("#layer"),
      "#layer"
    );
    const checking: CaptionSource[] = [
      {
        kind: "live",
        language: "en",
        mode: "checking",
        read: () => ({ text: "Live cue", layers: [layer], nativeTrack: false }),
      },
      {
        kind: "timeline",
        language: "en",
        mode: "checking",
        cues: [{ startTime: 0, endTime: 10, text: "Timed cue." }],
        layers: () => [layer],
      },
    ];
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    for (const next of checking) {
      source = next;
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(450);
      expect({
        lines: lines(),
        tagged: Object.hasOwn(layer.dataset, "sublineCaption"),
      }).toStrictEqual({
        lines: [null, null],
        tagged: true,
      });
    }
    expect(sendMessage).not.toHaveBeenCalled();
    source = { ...checking[0], mode: "model" };
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["Live cue", "译文 Live cue"]);
  });

  it("updates styles in place while a translation is pending and shows its original result", async () => {
    const settings = { ...consentedSettings, apiKey: "key", model: "model" };
    let finish!: (value: Reply<TranslatedCaption | null>) => void;
    sendMessage.mockResolvedValueOnce({
      ok: true,
      data: null,
    });
    sendMessage.mockImplementationOnce(async () => {
      const deferred = deferredPromise<Reply<TranslatedCaption | null>>();
      finish = deferred.resolve;
      return await deferred.promise;
    });
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      cues: [{ startTime: 0, endTime: 10, text: "Still waiting." }],
      layers: () => [],
    };
    controller = new CaptionController(getPlatform, publicSettings(settings));
    await vi.advanceTimersByTimeAsync(0);
    const host = document.querySelector("[data-subline-overlay]");
    const calls = sendMessage.mock.calls.length;
    controller.update(
      publicSettings({
        ...settings,
        original: { color: "#FF0000", size: 36 },
        backgroundOpacity: 60,
        subtitleGap: 16,
      })
    );
    expect(document.querySelector("[data-subline-overlay]")).toBe(host);
    expect(sendMessage).toHaveBeenCalledTimes(calls);
    expect(
      host?.shadowRoot?.querySelector<HTMLElement>(".original")?.style.fontSize
    ).toBe("clamp(14px, 5.625cqw, 36px)");
    finish({ ok: true, data: translated("等待后的译文") });
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual(["Still waiting.", "等待后的译文"]);
  });

  it("applies 1px backdrop blur and 4% border highlight only while subtitle background opacity is above zero", async () => {
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      cues: [{ startTime: 0, endTime: 10, text: "Hello." }],
      layers: () => [],
    };
    const settings = { ...consentedSettings, apiKey: "key", model: "model" };
    controller = new CaptionController(getPlatform, publicSettings(settings));
    await vi.advanceTimersByTimeAsync(0);
    const stack = document
      .querySelector("[data-subline-overlay]")
      ?.shadowRoot?.querySelector<HTMLElement>(".stack");
    expect({
      backgroundColor: stack?.style.backgroundColor,
      backdropFilter: stack?.style.backdropFilter,
      boxShadow: stack?.style.boxShadow,
    }).toStrictEqual({
      backgroundColor: "rgba(0, 0, 0, 0.8)",
      backdropFilter: "blur(1px)",
      boxShadow: "inset 0 0 0 1px rgba(255, 255, 255, 0.04)",
    });
    controller.update(publicSettings({ ...settings, backgroundOpacity: 0 }));
    expect({
      backdropFilter: stack?.style.backdropFilter,
      boxShadow: stack?.style.boxShadow,
    }).toStrictEqual({
      backdropFilter: "none",
      boxShadow: "none",
    });
  });

  it("tracks the YouTube progress bar height and updates --subline-controls-height on resize", async () => {
    let triggerResize: (() => void) | undefined;
    const observed = new Set<Element>();
    const onDisconnect = vi.fn<() => void>();
    vi.stubGlobal(
      "ResizeObserver",
      class implements ResizeObserver {
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- ResizeObserver API shape
        constructor(callback: ResizeObserverCallback) {
          triggerResize = () => {
            // oxlint-disable-next-line promise/prefer-await-to-callbacks -- ResizeObserver API shape
            callback([], this);
          };
        }
        // oxlint-disable-next-line class-methods-use-this -- ResizeObserver API shape
        observe(target: Element) {
          observed.add(target);
        }
        // oxlint-disable-next-line class-methods-use-this -- ResizeObserver API shape
        unobserve(target: Element) {
          observed.delete(target);
        }
        // oxlint-disable-next-line class-methods-use-this -- ResizeObserver API shape
        disconnect() {
          onDisconnect();
        }
      }
    );
    const player = required(
      document.querySelector<HTMLElement>("#player"),
      "#player"
    );
    player.className = "html5-video-player";
    const chrome = document.createElement("div");
    chrome.className = "ytp-chrome-bottom";
    const progress = document.createElement("div");
    progress.className = "ytp-progress-bar-container";
    chrome.append(progress);
    player.append(chrome);
    let progressFromBottom = 62;
    player.getBoundingClientRect = () => new DOMRect(0, 0, 1440, 900);
    progress.getBoundingClientRect = () =>
      new DOMRect(12, 900 - progressFromBottom, 1416, 6);

    const settings = { ...consentedSettings, apiKey: "key", model: "model" };
    controller = new CaptionController(getPlatform, publicSettings(settings));
    await vi.advanceTimersByTimeAsync(0);

    const host = required(
      document.querySelector<HTMLElement>("[data-subline-overlay]"),
      "overlay host"
    );
    const initial = host.style.getPropertyValue("--subline-controls-height");
    const observedAll =
      observed.has(player) && observed.has(chrome) && observed.has(progress);

    progressFromBottom = 78;
    triggerResize?.();
    const afterBigMode = host.style.getPropertyValue(
      "--subline-controls-height"
    );

    progress.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    triggerResize?.();
    const afterZeroRect = host.style.getPropertyValue(
      "--subline-controls-height"
    );

    controller.destroy();
    controller = undefined;

    expect({
      initial,
      observedAll,
      afterBigMode,
      afterZeroRect,
    }).toStrictEqual({
      initial: "62px",
      observedAll: true,
      afterBigMode: "78px",
      afterZeroRect: "78px",
    });
    expect(onDisconnect).toHaveBeenCalledOnce();
  });

  it("shows only the translation when translation-only is on and switches in place", async () => {
    const settings = {
      ...consentedSettings,
      apiKey: "key",
      model: "model",
      translationOnly: true,
    };
    source = {
      kind: "live",
      language: "en",
      mode: "model",
      read: () => ({ text: "DOM caption", layers: [], nativeTrack: false }),
    };
    controller = new CaptionController(getPlatform, publicSettings(settings));
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual([null, "译文 DOM caption"]);
    const host = document.querySelector("[data-subline-overlay]");
    const calls = sendMessage.mock.calls.length;
    controller.update(publicSettings({ ...settings, translationOnly: false }));
    expect(document.querySelector("[data-subline-overlay]")).toBe(host);
    expect(sendMessage).toHaveBeenCalledTimes(calls);
    expect(lines()).toStrictEqual(["DOM caption", "译文 DOM caption"]);
  });

  it("discards a late cached response after translation or source identity changes", async () => {
    for (const change of ["translation", "source"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      const result = await runIdentityChangeCase(change);
      expect(result).toStrictEqual({
        afterNewReply: ["Same source.", "新的译文"],
        afterOldReply: ["Same source.", "新的译文"],
        translateCalls: 2,
      });
    }
  });

  it("retries a paused cache lookup invalidated by a later seek event", async () => {
    const replies: ((value: Reply<TranslatedCaption | null>) => void)[] = [];
    sendMessage.mockImplementation(async (message) => {
      if (message.type === "translate") {
        const deferred = deferredPromise<Reply<TranslatedCaption | null>>();
        replies.push(deferred.resolve);
        return await deferred.promise;
      }
      await Promise.resolve();
      return { ok: true, data: null };
    });
    const video = required(document.querySelector("video"), "video");
    Object.defineProperty(video, "paused", { value: true });
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      cues: [{ startTime: 0, endTime: 90, text: "Cached source." }],
      layers: () => [],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(1);
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(0);
    expect(replies).toHaveLength(2);
    replies[0]({ ok: true, data: translated("旧查询") });
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual([null, null]);
    replies[1]({ ok: true, data: translated("缓存译文") });
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual(["Cached source.", "缓存译文"]);
    expect(
      sendMessage.mock.calls
        .filter(([m]) => m.type === "translate")
        .map(([m]) => m)
    ).toStrictEqual([
      {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Cached source.",
        cacheOnly: true,
      },
      {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Video title",
        text: "Cached source.",
        cacheOnly: true,
      },
    ]);
  });

  it("keeps a displayed translation when playback resumes through a rebuffer seek", async () => {
    let responded = false;
    sendMessage.mockImplementation(async (message) => {
      if (message.type !== "translate") {
        await Promise.resolve();
        return { ok: true, data: null };
      }
      if (!responded) {
        responded = true;
        await Promise.resolve();
        return { ok: true, data: translated(`译文 ${message.text}`) };
      }
      return await deferredPromise<never>().promise;
    });
    const video = required(document.querySelector("video"), "video");
    video.currentTime = 2;
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      id: "track",
      cues: [{ startTime: 0, endTime: 10, text: "Already translated." }],
      layers: () => [],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual([
      "Already translated.",
      "译文 Already translated.",
    ]);
    const translates = () =>
      sendMessage.mock.calls.filter(
        ([message]) => message.type === "translate"
      );
    expect(translates()).toHaveLength(1);
    Object.defineProperty(video, "paused", { value: true });
    video.dispatchEvent(new Event("pause"));
    Object.defineProperty(video, "paused", { value: false });
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.dispatchEvent(new Event("seeking"));
    Object.defineProperty(video, "seeking", { value: false });
    video.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual([
      "Already translated.",
      "译文 Already translated.",
    ]);
    expect(translates()).toHaveLength(1);
  });

  it("reports what the viewer sees only while the page asks for a trace", async () => {
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      id: "track",
      cues: [{ startTime: 0, endTime: 10, text: "Timed cue." }],
      layers: () => [],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["Timed cue.", "译文 Timed cue."]);
    expect(traces()).toStrictEqual([]);

    document.documentElement.dataset.sublineTrace = "run-1";
    await vi.advanceTimersByTimeAsync(300);
    expect(traces()).toStrictEqual([
      {
        type: "trace",
        run: "run-1",
        time: 0,
        paused: false,
        seeking: false,
        state: "ready",
        provider: "openai",
        source: "Timed cue.",
        translation: "译文 Timed cue.",
        text: "Timed cue.",
        language: "en",
        targetLanguage: "zh-CN",
        cue: 0,
        start: 0,
        end: 10,
        segment: 0,
      },
    ]);
    expect(document.documentElement.dataset.sublineTraceWorker).toBe(
      "extension-id"
    );
  });

  it("treats a translation that reads like the loading placeholder as a translation", async () => {
    sendMessage.mockImplementation(async (message) => {
      await Promise.resolve();
      return {
        ok: true,
        data: message.type === "translate" ? translated("Translating") : null,
      };
    });
    document.documentElement.dataset.sublineTrace = "run";
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      id: "track",
      cues: [{ startTime: 0, endTime: 10, text: "Translating." }],
      layers: () => [],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    const traced = () =>
      sendMessage.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === "trace")
        .map((message) =>
          "state" in message && typeof message.state === "string"
            ? message.state
            : undefined
        )
        .at(-1);
    expect(lines()).toStrictEqual(["Translating.", "Translating"]);
    expect(traced()).toBe("ready");

    const video = required(document.querySelector("video"), "video");
    Object.defineProperty(video, "seeking", {
      configurable: true,
      value: true,
    });
    video.dispatchEvent(new Event("seeking"));
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual(["Translating.", "Translating"]);
    expect(traced()).toBe("ready");
  });

  it("shows only the source when the translation copies it and does not ask again", async () => {
    sendMessage.mockImplementation(async (message) => {
      await Promise.resolve();
      return message.type === "translate"
        ? { ok: false as const, failure: { kind: "copied-source" as const } }
        : { ok: true as const, data: null };
    });
    source = {
      kind: "live",
      language: "en",
      mode: "model",
      read: () => ({ text: "Live cue", layers: [], nativeTrack: false }),
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toStrictEqual(["Live cue", null]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(
      sendMessage.mock.calls.filter(([message]) => message.type === "translate")
    ).toHaveLength(1);
  });

  it("shows a caption already in the target language without asking the Provider in either display mode", async () => {
    for (const translationOnly of [false, true]) {
      controller?.destroy();
      sendMessage.mockClear();
      source = {
        kind: "timeline",
        language: "zh-Hans",
        mode: "model",
        id: "track",
        cues: [
          { startTime: 0, endTime: 10, text: "已经是中文。" },
          { startTime: 10, endTime: 20, text: "下一句中文。" },
        ],
        layers: () => [],
      };
      controller = new CaptionController(
        getPlatform,
        publicSettings({
          ...consentedSettings,
          apiKey: "key",
          model: "model",
          targetLanguage: "zh-CN",
          translationOnly,
        })
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(450);
      expect(lines()).toStrictEqual(["已经是中文。", null]);
      expect(sendMessage).not.toHaveBeenCalled();
    }
  });

  it("keeps ready captions when the playback rate changes and plans at the new rate", async () => {
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      id: "track",
      cues: [
        { startTime: 0, endTime: 10, text: "Current caption." },
        { startTime: 10, endTime: 20, text: "Upcoming caption." },
      ],
      layers: () => [],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual([
      "Current caption.",
      "译文 Current caption.",
    ]);
    sendMessage.mockClear();
    const video = required(document.querySelector("video"), "video");
    video.playbackRate = 1.5;
    video.dispatchEvent(new Event("ratechange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual([
      "Current caption.",
      "译文 Current caption.",
    ]);
    expect(sendMessage.mock.calls.map(([message]) => message)).toStrictEqual([
      {
        type: "prefetch",
        captionLanguage: "en",
        pageTitle: "Video title",
        time: 0,
        rate: 1.5,
        cues: [
          { start: 0, end: 10, text: "Current caption." },
          { start: 10, end: 20, text: "Upcoming caption." },
        ],
      },
    ]);
  });

  it("keeps captions inside a fullscreen ancestor and restores native layers for video-only fullscreen", async () => {
    const player = required(document.querySelector("#player"), "#player");
    const layer = required(
      document.querySelector<HTMLElement>("#layer"),
      "#layer"
    );
    const video = required(document.querySelector("video"), "video");
    const fullscreen = document.createElement("div");
    player.replaceWith(fullscreen);
    fullscreen.append(player);
    source = {
      kind: "timeline",
      language: "en",
      mode: "model",
      cues: [{ startTime: 0, endTime: 10, text: "Visible caption." }],
      layers: () => [layer],
    };
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toStrictEqual([
      "Visible caption.",
      "译文 Visible caption.",
    ]);
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: fullscreen,
    });
    video.dispatchEvent(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(0);
    expect(
      fullscreen
        .querySelector(":scope > [data-subline-overlay]")
        ?.shadowRoot?.querySelector(".original")?.textContent
    ).toBe("Visible caption.");
    expect(getComputedStyle(layer).opacity).toBe("0");
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: video,
    });
    video.dispatchEvent(new Event("timeupdate"));
    expect(document.querySelector("[data-subline-overlay]")).toBeNull();
    expect(getComputedStyle(layer).opacity).not.toBe("0");
  });

  it("keeps the overlay in the player when the whole document is fullscreen", async () => {
    controller = new CaptionController(
      getPlatform,
      publicSettings({ ...consentedSettings, apiKey: "key", model: "model" })
    );
    const host = document.querySelector("#player > [data-subline-overlay]");
    expect(host).not.toBeNull();
    for (const root of [document.documentElement, document.body]) {
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        value: root,
      });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await vi.advanceTimersByTimeAsync(150);
      expect({
        overlays: [...document.querySelectorAll("[data-subline-overlay]")],
        hasClass: root.classList.contains("subline-player"),
      }).toStrictEqual({
        overlays: [host],
        hasClass: false,
      });
    }
  });
});
