import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CaptionController } from "../src/core/controller";
import { DEFAULT_SETTINGS, publicSettings } from "../src/shared/settings";
import { required } from "./fixtures/assert";
import { createTestPlatform } from "./fixtures/platform";
import { consentedSettings } from "./fixtures/settings";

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

const settings = () =>
  publicSettings({
    ...structuredClone(consentedSettings),
    apiKey: "secret",
    model: "test",
  });

const captionLayer = () =>
  required(
    document.querySelector<HTMLElement>("[data-caption-layer]"),
    "[data-caption-layer]"
  );

const originalNode = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelector<HTMLElement>(".original");

const translationNode = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelectorAll<HTMLElement>(".line")[1];

const box = (top: number, height: number, width = 640): DOMRect =>
  new DOMRect(80, top, width, height);

const stubBox = (element: HTMLElement, value: DOMRect): void => {
  element.getBoundingClientRect = () => value;
};

const stackNode = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelector<HTMLElement>(".stack");

describe("caption overlay behavior", () => {
  let controller: CaptionController | undefined;

  const playCaptions = async (html: string) => {
    document.body.innerHTML = html;
    const video = required(document.querySelector("video"), "video");
    Object.defineProperty(video, "textTracks", {
      configurable: true,
      value: [
        {
          mode: "showing",
          kind: "subtitles",
          language: "en",
          cues: null,
          activeCues: [],
        },
      ],
    });
    Object.defineProperty(video, "readyState", {
      configurable: true,
      value: 1,
    });
    Object.defineProperty(video, "paused", {
      configurable: true,
      value: false,
    });
    const sendMessage = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      ok: true,
      data: { translation: "是吗?", provider: "openai" },
    });
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    return sendMessage;
  };

  const runInvalidContextCase = async (failure: "throw" | "reject") => {
    let obsoleteRequests = 0;
    const sendMessage = vi.fn<() => Promise<unknown>>().mockResolvedValueOnce({
      ok: true,
      data: { translation: "第一句译文", provider: "openai" },
    });
    if (failure === "throw") {
      sendMessage.mockImplementation(() => {
        obsoleteRequests += 1;
        throw new Error("Extension context invalidated.");
      });
    } else {
      sendMessage.mockImplementation(async () => {
        obsoleteRequests += 1;
        await Promise.resolve();
        throw new Error("Extension context invalidated.");
      });
    }
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    required(document.querySelector("#cue"), "#cue").textContent = "First cue";
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    const original = captionLayer();
    const beforeInvalidation = {
      translation: translationNode()?.textContent,
      opacity: getComputedStyle(original).opacity,
    };
    required(document.querySelector("#cue"), "#cue").textContent = "Second cue";
    await vi.advanceTimersByTimeAsync(450);
    const afterInvalidation = {
      overlay: document.querySelector("[data-subline-overlay]"),
      text: original.textContent,
      hidden: getComputedStyle(original).opacity === "0",
    };
    await vi.advanceTimersByTimeAsync(3000);
    required(document.querySelector("video"), "video").dispatchEvent(
      new Event("timeupdate")
    );
    controller.update(settings());
    const result = {
      beforeInvalidation,
      afterInvalidation,
      overlayAfterUpdate: document.querySelector("[data-subline-overlay]"),
      obsoleteRequests,
    };
    controller.destroy();
    controller = undefined;
    return result;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(window, "postMessage").mockImplementation(() => {});
    document.body.innerHTML =
      '<div data-player><video></video><div data-caption-layer><div id="cue">First cue</div></div></div>';
    Object.defineProperty(document.querySelector("video"), "textTracks", {
      configurable: true,
      value: [
        {
          mode: "showing",
          kind: "subtitles",
          language: "en",
          cues: null,
          activeCues: [],
        },
      ],
    });
    Object.defineProperty(document.querySelector("video"), "readyState", {
      value: 1,
    });
    Object.defineProperty(document.querySelector("video"), "paused", {
      configurable: true,
      value: false,
    });
  });

  afterEach(() => {
    controller?.destroy();
    controller = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("shows the current translation, ignores a late reply, clears a missing cue and restores captions when disabled", async () => {
    const replies: ((value: unknown) => void)[] = [];
    const sendMessage = vi.fn<() => Promise<unknown>>(async () => {
      const deferred = deferredPromise<unknown>();
      replies.push(deferred.resolve);
      return await deferred.promise;
    });
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    expect(sendMessage).toHaveBeenCalledWith({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Fixture video",
      text: "First cue",
    });
    expect({
      translation: translationNode()?.textContent,
      translationHidden: translationNode()?.hidden,
      originalHidden: originalNode()?.hidden,
    }).toStrictEqual({
      translation: "Translating",
      translationHidden: false,
      originalHidden: true,
    });
    required(document.querySelector("#cue"), "#cue").textContent = "Second cue";
    await vi.advanceTimersByTimeAsync(450);
    replies[0]({
      ok: true,
      data: { translation: "过时译文", provider: "openai" },
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(translationNode()?.textContent).not.toContain("过时译文");
    replies[1]({
      ok: true,
      data: { translation: "第二句译文", provider: "openai" },
    });
    await vi.advanceTimersByTimeAsync(1);
    const activeState = {
      translation: translationNode()?.textContent,
      translationHidden: translationNode()?.hidden,
      original: originalNode()?.textContent,
      layerOpacity: getComputedStyle(captionLayer()).opacity,
      stackBottom: stackNode()?.style.bottom,
    };
    required(document.querySelector("#cue"), "#cue").textContent = "";
    await vi.advanceTimersByTimeAsync(150);
    const clearedHidden = translationNode()?.hidden;
    controller.update({ ...settings(), enabled: false });
    expect({
      activeState,
      clearedHidden,
      overlay: document.querySelector("[data-subline-overlay]"),
      caption: document.querySelector("[data-subline-caption]"),
      player: document.querySelector(".subline-player"),
      layerHiddenAfterDisable: getComputedStyle(captionLayer()).opacity === "0",
    }).toStrictEqual({
      activeState: {
        translation: "第二句译文",
        translationHidden: false,
        original: "Second cue",
        layerOpacity: "0",
        stackBottom: "9%",
      },
      clearedHidden: true,
      overlay: null,
      caption: null,
      player: null,
      layerHiddenAfterDisable: false,
    });
  });

  it("follows a replaced source captions while keeping plugin placement and restores site styles when disabled", async () => {
    await playCaptions(
      '<div id="player" data-player><video></video><div id="overlay" data-caption-layer style="color:red;font-size:40px;background:blue">First cue</div></div>'
    );
    const player = required(
      document.querySelector<HTMLElement>("#player"),
      "#player"
    );
    const overlay = required(
      document.querySelector<HTMLElement>("#overlay"),
      "#overlay"
    );
    const originalStyle = overlay.style.cssText;
    const replacement = overlay.cloneNode();
    if (!(replacement instanceof HTMLElement)) {
      throw new TypeError("Expected cloned HTMLElement");
    }
    replacement.textContent = "Second cue";
    overlay.replaceWith(replacement);
    stubBox(player, box(0, 900, 1600));
    stubBox(replacement, box(750, 40));
    await vi.advanceTimersByTimeAsync(450);
    expect({
      stackBottom: stackNode()?.style.bottom,
      original: stackNode()?.querySelector(".original")?.textContent,
      oldTagged: Object.hasOwn(overlay.dataset, "sublineCaption"),
      replacementOpacity: getComputedStyle(replacement).opacity,
      replacementStyle: replacement.style.cssText,
    }).toStrictEqual({
      stackBottom: "9%",
      original: "Second cue",
      oldTagged: false,
      replacementOpacity: "0",
      replacementStyle: originalStyle,
    });
    replacement.style.display = "none";
    await vi.advanceTimersByTimeAsync(150);
    const hiddenWhenLayerHidden =
      stackNode()?.querySelector<HTMLElement>(".original")?.hidden;
    replacement.style.display = "";
    await vi.advanceTimersByTimeAsync(450);
    const hiddenWhenLayerRestored =
      stackNode()?.querySelector<HTMLElement>(".original")?.hidden;
    expect([hiddenWhenLayerHidden, hiddenWhenLayerRestored]).toStrictEqual([
      true,
      false,
    ]);
    required(controller, "controller").update({
      ...settings(),
      enabled: false,
    });
    expect({
      tagged: Object.hasOwn(replacement.dataset, "sublineCaption"),
      stillHidden: getComputedStyle(replacement).opacity === "0",
      style: replacement.style.cssText,
      overlay: document.querySelector("[data-subline-overlay]"),
    }).toStrictEqual({
      tagged: false,
      stillHidden: false,
      style: originalStyle,
      overlay: null,
    });
  });

  it("does not contact the service or modify the player before API setup is complete", async () => {
    const sendMessage = vi.fn<() => Promise<unknown>>();
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    controller = new CaptionController(
      createTestPlatform,
      publicSettings(structuredClone(DEFAULT_SETTINGS))
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(document.querySelector("[data-subline-overlay]")).toBeNull();
    expect(document.querySelector(".subline-player")).toBeNull();
  });

  it("restores website captions and stops the old controller when messaging fails with an invalid context", async () => {
    for (const failure of ["throw", "reject"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      const result = await runInvalidContextCase(failure);
      expect(result).toStrictEqual({
        beforeInvalidation: { translation: "第一句译文", opacity: "0" },
        afterInvalidation: {
          overlay: null,
          text: "Second cue",
          hidden: false,
        },
        overlayAfterUpdate: null,
        obsoleteRequests: 1,
      });
    }
  });

  it("stops a cached caption when Chrome removes the runtime ID, even without another translation request", async () => {
    const runtime: {
      id: string | undefined;
      sendMessage: ReturnType<
        typeof vi.fn<(message: unknown) => Promise<unknown>>
      >;
    } = {
      id: "extension-id",
      sendMessage: vi
        .fn<(message: unknown) => Promise<unknown>>()
        .mockResolvedValue({
          ok: true,
          data: { translation: "第一句译文", provider: "openai" },
        }),
    };
    vi.stubGlobal("chrome", { runtime });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    expect(translationNode()?.textContent).toBe("第一句译文");
    runtime.id = undefined;
    await vi.advanceTimersByTimeAsync(150);
    expect({
      overlay: document.querySelector("[data-subline-overlay]"),
      text: captionLayer().textContent,
      tagged: Object.hasOwn(captionLayer().dataset, "sublineCaption"),
      player: document.querySelector(".subline-player"),
      timers: vi.getTimerCount(),
    }).toStrictEqual({
      overlay: null,
      text: "First cue",
      tagged: false,
      player: null,
      timers: 0,
    });
    expect(
      runtime.sendMessage.mock.calls.map(([message]) => message)
    ).toStrictEqual([
      {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Fixture video",
        text: "First cue",
      },
    ]);
  });

  it("cleans up when prefetch throws during teardown and ignores an in-flight translation reply", async () => {
    let invalidated = false;
    let finish!: (value: unknown) => void;
    const sendMessage = vi.fn<(message: { type: string }) => Promise<unknown>>(
      async (message) => {
        if (invalidated) {
          throw new Error("Extension context invalidated.");
        }
        if (message.type === "translate") {
          const deferred = deferredPromise<unknown>();
          finish = deferred.resolve;
          return await deferred.promise;
        }
        await Promise.resolve();
        return { ok: true };
      }
    );
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    expect(translationNode()?.textContent).toBe("Translating");
    invalidated = true;
    controller.destroy();
    finish({
      ok: true,
      data: { translation: "迟到的译文", provider: "openai" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector("[data-subline-overlay]")).toBeNull();
    expect(document.querySelector("[data-subline-caption]")).toBeNull();
    expect(captionLayer().textContent).toBe("First cue");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the error on its caption without retrying it and translates the next caption", async () => {
    const sendMessage = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("Receiving end does not exist."))
      .mockResolvedValue({
        ok: true,
        data: { translation: "第二句译文", provider: "openai" },
      });
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    expect({
      translation: translationNode()?.textContent,
      originalHidden: originalNode()?.hidden,
    }).toStrictEqual({
      translation: "Receiving end does not exist.",
      originalHidden: true,
    });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(translationNode()?.textContent).toBe(
      "Receiving end does not exist."
    );
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Fixture video",
      text: "First cue",
    });
    required(document.querySelector("#cue"), "#cue").textContent = "Second cue";
    await vi.advanceTimersByTimeAsync(450);
    expect({
      translation: translationNode()?.textContent,
      original: originalNode()?.textContent,
    }).toStrictEqual({
      translation: "第二句译文",
      original: "Second cue",
    });
  });

  it("finishes an in-flight translation while paused and does not start another until playback resumes", async () => {
    const video = required(document.querySelector("video"), "video");
    const replies: ((value: unknown) => void)[] = [];
    const sendMessage = vi.fn<
      (message: { type: string; cacheOnly?: boolean }) => Promise<unknown>
    >(async (message) => {
      if (message.cacheOnly === true) {
        await Promise.resolve();
        return { ok: true, data: null };
      }
      if (message.type === "translate") {
        const deferred = deferredPromise<unknown>();
        replies.push(deferred.resolve);
        return await deferred.promise;
      }
      await Promise.resolve();
      return { ok: true };
    });
    const setPaused = async (paused: boolean) => {
      Object.defineProperty(video, "paused", { value: paused });
      video.dispatchEvent(new Event(paused ? "pause" : "play"));
      await vi.advanceTimersByTimeAsync(0);
    };
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    Object.defineProperty(video, "paused", { value: true });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(3000);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Fixture video",
      text: "First cue",
      cacheOnly: true,
    });
    await setPaused(false);
    expect(sendMessage).toHaveBeenLastCalledWith({
      type: "translate",
      captionLanguage: "en",
      pageTitle: "Fixture video",
      text: "First cue",
    });
    await setPaused(true);
    const pausedBeforeReply = {
      lastMessage: sendMessage.mock.calls.at(-1)?.[0],
      hidden: translationNode()?.hidden,
    };
    replies[0]({
      ok: true,
      data: { translation: "第一句译文", provider: "openai" },
    });
    await vi.advanceTimersByTimeAsync(1);
    const afterReply = {
      text: translationNode()?.textContent,
      hidden: translationNode()?.hidden,
    };
    await vi.advanceTimersByTimeAsync(3000);
    const stillPaused = translationNode()?.textContent;
    await setPaused(false);
    await vi.advanceTimersByTimeAsync(3000);
    const afterResume = translationNode()?.textContent;
    await setPaused(true);
    await vi.advanceTimersByTimeAsync(3000);
    const afterSecondPause = {
      text: translationNode()?.textContent,
      hidden: translationNode()?.hidden,
    };
    expect({
      pausedBeforeReply,
      afterReply,
      stillPaused,
      afterResume,
      afterSecondPause,
    }).toStrictEqual({
      pausedBeforeReply: {
        lastMessage: { type: "prefetch-pause" },
        hidden: true,
      },
      afterReply: { text: "第一句译文", hidden: false },
      stillPaused: "第一句译文",
      afterResume: "第一句译文",
      afterSecondPause: { text: "第一句译文", hidden: false },
    });
    expect(sendMessage.mock.calls.map(([message]) => message)).toStrictEqual([
      {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Fixture video",
        text: "First cue",
        cacheOnly: true,
      },
      {
        type: "translate",
        captionLanguage: "en",
        pageTitle: "Fixture video",
        text: "First cue",
      },
      { type: "prefetch-pause" },
      { type: "prefetch-resume" },
      { type: "prefetch-pause" },
    ]);
  }, 15_000);

  it("serializes playback controls and synchronizes the latest intent after a delayed acknowledgement", async () => {
    const video = required(document.querySelector("video"), "video");
    const controls: string[] = [];
    const replies: ((value: unknown) => void)[] = [];
    const sendMessage = vi.fn<(message: { type: string }) => Promise<unknown>>(
      async (message) => {
        if (message.type === "translate") {
          await Promise.resolve();
          return {
            ok: true,
            data: { translation: "第一句译文", provider: "openai" },
          };
        }
        if (
          message.type !== "prefetch-pause" &&
          message.type !== "prefetch-resume"
        ) {
          await Promise.resolve();
          return { ok: true };
        }
        controls.push(message.type);
        const deferred = deferredPromise<unknown>();
        replies.push(deferred.resolve);
        return await deferred.promise;
      }
    );
    vi.stubGlobal("chrome", { runtime: { id: "extension-id", sendMessage } });
    controller = new CaptionController(createTestPlatform, settings());
    await vi.advanceTimersByTimeAsync(450);
    const setPaused = async (paused: boolean) => {
      Object.defineProperty(video, "paused", { value: paused });
      video.dispatchEvent(new Event(paused ? "pause" : "play"));
      await vi.advanceTimersByTimeAsync(150);
    };
    await setPaused(true);
    await setPaused(false);
    await setPaused(true);
    await setPaused(false);
    expect(controls).toStrictEqual(["prefetch-pause"]);
    replies[0]({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(controls).toStrictEqual(["prefetch-pause", "prefetch-resume"]);
    await setPaused(true);
    expect(controls).toHaveLength(2);
    replies[1]({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(controls).toStrictEqual([
      "prefetch-pause",
      "prefetch-resume",
      "prefetch-pause",
    ]);
    await setPaused(false);
    controller.destroy();
    replies[2]({ ok: true });
    await vi.advanceTimersByTimeAsync(150);
    expect({
      controlsCount: controls.length,
      timers: vi.getTimerCount(),
    }).toStrictEqual({
      controlsCount: 3,
      timers: 0,
    });
  });
});
