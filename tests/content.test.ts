import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import { publicSettings } from "../src/shared/settings";
import { required } from "./fixtures/assert";
import { createChromeEvent } from "./fixtures/chrome-event";
import { createTestPlatform } from "./fixtures/platform";
import { consentedSettings } from "./fixtures/settings";

type MessageListener = (message: unknown) => void;
type ConnectListener = (port: {
  name: string;
  postMessage: Mock<(status: string) => void>;
  onDisconnect: ReturnType<typeof createChromeEvent<[]>>;
}) => void;

const settings = publicSettings({
  ...consentedSettings,
  apiKey: "key",
  model: "model",
});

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

const translated = (): string | null | undefined =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelector(".translation")?.textContent;

describe("content script lifecycle", () => {
  let runtime: {
    id: string | undefined;
    sendMessage: Mock<(message: { type: string }) => Promise<unknown>>;
    onMessage: { addListener: Mock<(listener: MessageListener) => void> };
    onConnect: { addListener: Mock<(listener: ConnectListener) => void> };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
    document.body.innerHTML =
      "<div data-player><video></video><div data-caption-layer>First cue</div></div>";
    Object.defineProperty(document.querySelector("video"), "textTracks", {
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
      value: false,
    });
    runtime = {
      id: "extension-id",
      sendMessage: vi.fn<(message: { type: string }) => Promise<unknown>>(
        async (message) => {
          await Promise.resolve();
          return {
            ok: true,
            data:
              message.type === "settings"
                ? settings
                : { translation: "第一句译文", provider: "openai" },
          };
        }
      ),
      onMessage: { addListener: vi.fn<(listener: MessageListener) => void>() },
      onConnect: { addListener: vi.fn<(listener: ConnectListener) => void>() },
    };
    vi.stubGlobal("chrome", { runtime });
  });

  afterEach(async () => {
    runtime.id = undefined;
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true })
    );
    await vi.advanceTimersByTimeAsync(150);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it.each(["initial", "restore"])(
    "handles synchronous invalidation during %s settings loading and starts again only in a fresh content script",
    async (stage) => {
      let invalidated = stage === "initial";
      const send = required(
        runtime.sendMessage.getMockImplementation(),
        "sendMessage"
      );
      runtime.sendMessage.mockImplementation(async (message) => {
        if (invalidated) {
          throw new Error("Extension context invalidated.");
        }
        return await send(message);
      });
      const { startContentScript } = await import("../src/core/content");
      startContentScript(createTestPlatform);
      await vi.advanceTimersByTimeAsync(450);
      let translationBeforeHide: string | null | undefined;
      if (stage === "restore") {
        translationBeforeHide = translated();
        window.dispatchEvent(
          new PageTransitionEvent("pagehide", { persisted: true })
        );
        await vi.advanceTimersByTimeAsync(0);
        invalidated = true;
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true })
        );
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(translationBeforeHide).toBe(
        stage === "restore" ? "第一句译文" : undefined
      );
      expect([
        document.querySelector("[data-subline-overlay]"),
        document.querySelector(".subline-player"),
      ]).toStrictEqual([null, null]);
      invalidated = false;
      window.dispatchEvent(
        new PageTransitionEvent("pageshow", { persisted: true })
      );
      runtime.onMessage.addListener.mock.calls[0][0]({
        type: "settings-updated",
        settings,
      });
      await vi.advanceTimersByTimeAsync(450);
      expect(document.querySelector("[data-subline-overlay]")).toBeNull();
      vi.resetModules();
      startContentScript(createTestPlatform);
      await vi.advanceTimersByTimeAsync(450);
      expect([
        translated(),
        document.querySelectorAll("[data-subline-overlay]").length,
      ]).toStrictEqual(["第一句译文", 1]);
    }
  );

  it("discards settings replies from before pagehide and loads current settings on browser history restoration", async () => {
    const replies: ((value: unknown) => void)[] = [];
    const send = required(
      runtime.sendMessage.getMockImplementation(),
      "sendMessage"
    );
    runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "settings") {
        const deferred = deferredPromise<unknown>();
        replies.push(deferred.resolve);
        return await deferred.promise;
      }
      return await send(message);
    });
    const { startContentScript } = await import("../src/core/content");
    startContentScript(createTestPlatform);
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(
      new PageTransitionEvent("pagehide", { persisted: true })
    );
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true })
    );
    await vi.advanceTimersByTimeAsync(0);
    replies[0]({
      ok: true,
      data: { ...settings, original: { color: "#FFFFFF", size: 48 } },
    });
    await vi.advanceTimersByTimeAsync(450);
    expect(document.querySelector("[data-subline-overlay]")).toBeNull();
    replies[1]({ ok: true, data: settings });
    await vi.advanceTimersByTimeAsync(450);
    expect(translated()).toBe("第一句译文");
    const original = required(
      document
        .querySelector("[data-subline-overlay]")
        ?.shadowRoot?.querySelector<HTMLElement>(".original"),
      ".original"
    );
    expect(original.style.fontSize).toBe("clamp(14px, 3.4375cqw, 22px)");
  });

  it("streams the displayed caption state while the popup stays connected", async () => {
    const { startContentScript } = await import("../src/core/content");
    startContentScript(createTestPlatform);
    const port = {
      name: "page-status",
      postMessage: vi.fn<(status: string) => void>(),
      onDisconnect: createChromeEvent<[]>(),
    };
    const lastStatus = (): string | undefined =>
      port.postMessage.mock.calls.at(-1)?.[0];
    runtime.onConnect.addListener.mock.calls[0][0](port);
    const initialStatus = lastStatus();
    await vi.advanceTimersByTimeAsync(450);
    const bilingual = { status: lastStatus(), text: translated() };
    const [[listener]] = runtime.onMessage.addListener.mock.calls;
    listener({
      type: "settings-updated",
      settings: { ...settings, translationOnly: true },
    });
    const translationOnly = { status: lastStatus(), text: translated() };
    listener({
      type: "settings-updated",
      settings: { ...settings, enabled: false },
    });
    const disabled = {
      status: lastStatus(),
      overlay: document.querySelector("[data-subline-overlay]"),
    };
    listener({ type: "settings-updated", settings });
    const waitingAgain = lastStatus();
    await vi.advanceTimersByTimeAsync(450);
    const restored = { status: lastStatus(), text: translated() };
    expect({
      initialStatus,
      bilingual,
      translationOnly,
      disabled,
      waitingAgain,
      restored,
    }).toStrictEqual({
      initialStatus: "waiting",
      bilingual: { status: "bilingual", text: "第一句译文" },
      translationOnly: { status: "translation-only", text: "第一句译文" },
      disabled: { status: "disabled", overlay: null },
      waitingAgain: "waiting",
      restored: { status: "bilingual", text: "第一句译文" },
    });
    port.onDisconnect.emit();
    port.postMessage.mockClear();
    listener({
      type: "settings-updated",
      settings: { ...settings, enabled: false },
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(port.postMessage).not.toHaveBeenCalled();
  });

  it("shows video-page text in the interface language from settings", async () => {
    const send = required(
      runtime.sendMessage.getMockImplementation(),
      "sendMessage"
    );
    runtime.sendMessage.mockImplementation(async (message) => {
      if (message.type === "settings") {
        await Promise.resolve();
        return {
          ok: true,
          data: { ...settings, uiLanguage: "ja" },
        };
      }
      if (message.type === "translate") {
        return await deferredPromise<never>().promise;
      }
      return await send(message);
    });
    const { startContentScript } = await import("../src/core/content");
    startContentScript(createTestPlatform);
    await vi.advanceTimersByTimeAsync(3000);
    expect(translated()).toBe("翻訳中");
    const [[listener]] = runtime.onMessage.addListener.mock.calls;
    listener({
      type: "settings-updated",
      settings: { ...settings, uiLanguage: "zh-TW" },
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(translated()).toBe("翻譯中");
  });
});
