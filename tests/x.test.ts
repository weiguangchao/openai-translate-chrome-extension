import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CaptionController } from "../src/core/controller";
import { TranslationQueue } from "../src/extension/queue";
import { parseXSubtitlePlaylist, xMediaUrl } from "../src/platforms/x/captions";
import { createXPlatform } from "../src/platforms/x/platform";
import type { Language } from "../src/shared/languages";
import { publicSettings } from "../src/shared/settings";
import { required } from "./fixtures/assert";
import { sessionStorage } from "./fixtures/extension-storage";
import { providerReply, requestedTexts } from "./fixtures/provider";
import { consentedSettings } from "./fixtures/settings";

const media = "https://video.twimg.com/amplify_video/100";
const settings = { ...consentedSettings, apiKey: "test", model: "model" };

interface Track {
  name: string;
  lang: string;
  url: string;
}
interface Hls {
  url: string;
  media: HTMLVideoElement;
  subtitleTracks: Track[];
  subtitleTrack: number;
}
interface Rect {
  top: number;
  bottom: number;
}

let controller: CaptionController | undefined;
let queue: TranslationQueue;
let testTime = Date.now();
const requested: { at: number; texts: string[]; signal: AbortSignal }[] = [];

const track = (id: string, lang: string): Track => ({
  name: `captions.${lang}.srt`,
  lang,
  url: `${media}/${id}/pl/s0/${lang}.m3u8`,
});

const stamp = (seconds: number): string =>
  `00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.000`;

const vtt = (part: number, label: string): string => {
  const cues = Array.from(
    { length: 10 },
    (_, index) => (part - 1) * 10 + index + 1
  );
  if (part > 1) {
    cues.unshift((part - 1) * 10);
  }
  return `WEBVTT\n\n${cues
    .map((cue) => {
      const time = cue * 3;
      return `${stamp(time)} --> ${stamp(time + 2)}\n${label} ${cue}\n`;
    })
    .join("\n")}`;
};

const playlist = (id: string, lang: string): string =>
  `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:30\n#EXT-X-MEDIA-SEQUENCE:0\n${[
    1, 2, 3,
  ]
    .map(
      (part) =>
        `#EXTINF:30.000,\n/subtitles/amplify_video/100/${id}/${lang}/${part}-segment.vtt`
    )
    .join("\n")}\n#EXT-X-ENDLIST\n`;

const addPlayer = (
  id: string,
  rect: Rect,
  paused: boolean,
  tracks = [track(id, "EN")]
) => {
  const player = document.createElement("div");
  player.dataset.testid = "videoPlayer";
  player.innerHTML =
    '<div data-testid="videoComponent"><div><video></video></div></div>';
  document.body.append(player);
  const video = required(player.querySelector("video"), "video");
  Object.defineProperties(video, {
    readyState: { value: 1 },
    paused: { value: paused, configurable: true },
    textTracks: { value: [], configurable: true },
    currentSrc: { value: `blob:https://x.com/${id}`, configurable: true },
  });
  const box = { left: 0, right: 640, ...rect };
  video.getBoundingClientRect = () =>
    new DOMRect(box.left, box.top, 640, box.bottom - box.top);
  const hls: Hls = {
    url: `${media}/${id}/pl/master.m3u8?tag=14`,
    media: video,
    subtitleTracks: tracks,
    subtitleTrack: 0,
  };
  Object.assign(required(video.parentElement, "video parent"), {
    __reactFiber$test: {
      return: {
        return: {
          memoizedProps: { value: { playerApi: { video: { hlsJs: hls } } } },
        },
      },
    },
  });
  return {
    player,
    video,
    hls,
    move(next: Rect) {
      Object.assign(box, next);
    },
  };
};

const lines = () =>
  document
    .querySelector("[data-subline-overlay]")
    ?.shadowRoot?.querySelectorAll<HTMLElement>(".line");

const shown = () =>
  [...(lines() ?? [])].slice(0, 2).map((line) => line.textContent);

const hiddenLines = () =>
  [...(lines() ?? [])].slice(0, 2).map((line) => line.hidden);

const sentTexts = () => requested.flatMap((request) => request.texts);

const downloads = (pattern: RegExp) =>
  vi
    .mocked(fetch)
    .mock.calls.map(([url]) =>
      url instanceof Request ? url.url : url.toString()
    )
    .filter((url) => pattern.test(url));

const unexpectedRead = () => {
  throw new Error("Unexpected property read");
};

const captionSource = (kind: "HLS" | "native") => {
  if (kind === "HLS") {
    const { video, hls } = addPlayer("a", { top: 0, bottom: 360 }, false, [
      track("a", "zh-Hans"),
      track("a", "EN"),
    ]);
    return {
      video,
      targetLanguage: "ja",
      downloads: 4,
      captions: ["字幕 1", "Cue 1", "字幕 11"],
      select(index: number) {
        hls.subtitleTrack = index;
      },
    };
  }
  const { video } = addPlayer("a", { top: 0, bottom: 360 }, false);
  Reflect.deleteProperty(
    required(video.parentElement, "video parent"),
    "__reactFiber$test"
  );
  const tracks = [
    [
      { startTime: 3, endTime: 9, text: "English caption." },
      { startTime: 33, endTime: 35, text: "Later English caption." },
    ],
    [{ startTime: 3, endTime: 9, text: "日本語の字幕。" }],
  ].map((cues, index) => ({
    kind: "subtitles",
    language: index ? "ja" : "en",
    mode: index ? "disabled" : "showing",
    activeCues: [],
    cues,
  }));
  Object.defineProperty(video, "textTracks", { value: tracks });
  return {
    video,
    targetLanguage: settings.targetLanguage,
    downloads: 0,
    captions: ["English caption.", "日本語の字幕。", "Later English caption."],
    select(index: number) {
      for (const [at, textTrack] of tracks.entries()) {
        textTrack.mode = at === index ? "showing" : "disabled";
      }
    },
  };
};

const playTo = async (video: HTMLVideoElement, time: number): Promise<void> => {
  while (video.currentTime < time) {
    video.currentTime = Math.min(time, video.currentTime + 1);
    video.dispatchEvent(new Event("timeupdate"));
    // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
    await vi.advanceTimersByTimeAsync(1000);
  }
};

describe("x platform", () => {
  beforeEach(async () => {
    testTime += 600_000;
    vi.useFakeTimers({ now: testTime });
    requested.length = 0;
    history.replaceState(null, "", "/NASA/status/1");
    document.body.innerHTML = "";
    vi.spyOn(window, "postMessage").mockImplementation((data: unknown) => {
      const copy: unknown = structuredClone(data);
      queueMicrotask(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: window,
            origin: location.origin,
            data: copy,
          })
        );
      });
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        const subtitle = /\/pl\/s0\/(?<lang>[\w-]+)\.m3u8$/u.exec(path);
        if (subtitle?.groups) {
          return new Response(
            playlist(path.split("/")[3], required(subtitle.groups.lang, "lang"))
          );
        }
        const file = /\/\w+\/(?<lang>[\w-]+)\/(?<part>\d)-segment\.vtt$/u.exec(
          path
        );
        if (file?.groups) {
          return new Response(
            vtt(
              Number(file.groups.part),
              file.groups.lang === "EN" ? "Cue" : "字幕"
            )
          );
        }
        const texts = requestedTexts(init);
        requested.push({
          at: 0,
          texts,
          signal: required(init.signal, "fetch signal"),
        });
        // oxlint-disable-next-line promise/avoid-new -- provider reply settles on a fake timer or abort
        return await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            resolve(providerReply(texts, (text) => `译文 ${text}`));
          }, 2000);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      })
    );
    queue = new TranslationQueue();
    vi.stubGlobal("chrome", {
      storage: { session: sessionStorage() },
      runtime: {
        id: "extension-id",
        sendMessage: async (message: {
          type: string;
          captionLanguage?: Language | null;
          pageTitle?: string;
          text?: string;
          time?: number;
          rate?: number;
          cues?: {
            text: string;
            needsSplit: boolean;
            start: number;
            end: number;
          }[];
          cacheOnly?: boolean;
        }) => {
          if (message.type === "prefetch-pause") {
            queue.pause("x");
          }
          if (message.type === "prefetch-resume") {
            queue.resume("x");
          }
          if (message.type === "prefetch-hold") {
            queue.hold("x", message.time ?? 0);
            return { ok: true };
          }
          if (message.type === "prefetch") {
            if (message.cues === undefined || message.cues.length === 0) {
              queue.release(["x"]);
              return { ok: true, data: [] };
            }
            return {
              ok: true,
              data: await queue.prefetch(
                "x",
                {
                  ...settings,
                  captionLanguage: required(
                    message.captionLanguage,
                    "captionLanguage"
                  ),
                  pageTitle: required(message.pageTitle, "pageTitle"),
                },
                message.cues,
                message.time ?? 0,
                message.rate ?? 1
              ),
            };
          }
          if (message.type === "translate" && message.text !== undefined) {
            const translation = await (message.cacheOnly === true
              ? queue.lookup(
                  {
                    ...settings,
                    captionLanguage: required(
                      message.captionLanguage,
                      "captionLanguage"
                    ),
                    pageTitle: required(message.pageTitle, "pageTitle"),
                  },
                  message.text
                )
              : queue.request(
                  "x",
                  {
                    ...settings,
                    captionLanguage: required(
                      message.captionLanguage,
                      "captionLanguage"
                    ),
                    pageTitle: required(message.pageTitle, "pageTitle"),
                  },
                  message.text
                ));
            return {
              ok: true,
              data:
                translation === null
                  ? null
                  : { translation, provider: settings.provider },
            };
          }
          return { ok: true };
        },
      },
    });
    await import("../src/platforms/x/page");
  });

  afterEach(async () => {
    controller?.destroy();
    controller = undefined;
    queue.reset();
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
    Reflect.deleteProperty(document, "fullscreenElement");
  });

  it("prefetches from the selected HLS subtitle playlist before any cue is shown", async () => {
    const { player, video } = addPlayer("a", { top: 0, bottom: 360 }, false);
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect({
      playlists: downloads(/\.m3u8/u),
      segments: downloads(/\.vtt/u),
      prefetched: sentTexts().includes("Cue 1"),
      overlays: player.querySelectorAll("[data-subline-overlay]").length,
    }).toStrictEqual({
      playlists: [`${media}/a/pl/s0/EN.m3u8`],
      segments: [1, 2, 3].map(
        (part) =>
          `${media.replace("/amplify_video", "/subtitles/amplify_video")}/a/EN/${part}-segment.vtt`
      ),
      prefetched: true,
      overlays: 1,
    });
    await playTo(video, 3);
    expect({
      shown: shown(),
      native: video.classList.contains("subline-native"),
    }).toStrictEqual({ shown: ["Cue 1", "译文 Cue 1"], native: true });
    await playTo(video, 33);
    expect({
      translation: shown()[1],
      requested: requested.some((request) => request.texts.includes("Cue 11")),
    }).toStrictEqual({ translation: "译文 Cue 11", requested: true });
  });

  it.each(["null", "hole", "inactive getter", "parent getter"])(
    "reads only the selected HLS track at its original index with a %s",
    async (scenario) => {
      const { hls, video } = addPlayer("a", { top: 0, bottom: 360 }, false, [
        track("a", "zh-Hans"),
        track("a", "EN"),
        track("a", "ja"),
      ]);
      hls.subtitleTrack = 1;
      if (scenario === "null") {
        Object.defineProperty(hls.subtitleTracks, "0", { value: null });
      }
      if (scenario === "hole") {
        Reflect.deleteProperty(hls.subtitleTracks, "0");
      }
      if (scenario === "inactive getter") {
        Object.defineProperty(hls.subtitleTracks[0], "url", {
          get: unexpectedRead,
        });
      }
      if (scenario === "parent getter") {
        Object.defineProperty(
          required(video.parentElement, "video parent"),
          "unrelated",
          {
            enumerable: true,
            get: unexpectedRead,
          }
        );
      }
      controller = new CaptionController(
        createXPlatform,
        publicSettings(settings)
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(downloads(/\.m3u8/u)).toStrictEqual([`${media}/a/pl/s0/EN.m3u8`]);
    }
  );

  it("follows track switches and hides lines while captions are off on both HLS and native sources", async () => {
    const seen = [];
    const wanted = [];
    for (const kind of ["HLS", "native"] as const) {
      controller?.destroy();
      controller = undefined;
      document.body.innerHTML = "";
      requested.length = 0;
      vi.mocked(fetch).mockClear();
      const source = captionSource(kind);
      const [first, second, later] = source.captions;
      controller = new CaptionController(
        createXPlatform,
        publicSettings({ ...settings, targetLanguage: source.targetLanguage })
      );
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await playTo(source.video, 3);
      const opening = {
        translation: shown()[1],
        downloads: downloads(/\.m3u8|\.vtt/u).length,
      };
      source.select(1);
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await vi.advanceTimersByTimeAsync(5000);
      const switched = shown();

      source.select(0);
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await vi.advanceTimersByTimeAsync(1200);
      const [, switchedBack] = shown();
      source.select(-1);
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await vi.advanceTimersByTimeAsync(1200);
      const hidden = hiddenLines();
      const count = requested.length;
      source.video.currentTime = 33;
      source.video.dispatchEvent(new Event("timeupdate"));
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await vi.advanceTimersByTimeAsync(5000);
      const whileOff = {
        newRequests: requested.length - count,
        later: sentTexts().includes(later),
      };
      source.select(0);
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await vi.advanceTimersByTimeAsync(4000);
      seen.push({
        kind,
        opening,
        switched,
        switchedBack,
        hidden,
        whileOff,
        laterRequested: sentTexts().includes(later),
        resumed: shown(),
      });
      wanted.push({
        kind,
        opening: { translation: `译文 ${first}`, downloads: source.downloads },
        switched: [second, `译文 ${second}`],
        switchedBack: `译文 ${first}`,
        hidden: [true, true],
        whileOff: { newRequests: 0, later: false },
        laterRequested: true,
        resumed: [later, `译文 ${later}`],
      });
    }
    expect(seen).toStrictEqual(wanted);
  });

  it("honors initial HLS selection (-1 or 0) before prefetching a conflicting native track", async () => {
    const seen = [];
    for (const selection of [-1, 0]) {
      controller?.destroy();
      controller = undefined;
      document.body.innerHTML = "";
      requested.length = 0;
      const { video, hls } = addPlayer("a", { top: 0, bottom: 360 }, false, [
        track("a", "zh-Hans"),
      ]);
      hls.subtitleTrack = selection;
      Object.defineProperty(video, "textTracks", {
        value: [
          {
            kind: "subtitles",
            language: "en",
            mode: "showing",
            activeCues: [],
            cues: [
              { startTime: 3, endTime: 5, text: "Unselected native caption." },
            ],
          },
        ],
      });
      controller = new CaptionController(
        createXPlatform,
        publicSettings({ ...settings, targetLanguage: "ja" })
      );
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await playTo(video, 3);
      const nativeRequested = sentTexts().includes(
        "Unselected native caption."
      );
      seen.push(
        selection === -1
          ? {
              selection,
              nativeRequested,
              requests: requested.length,
              hidden: hiddenLines(),
            }
          : {
              selection,
              nativeRequested,
              subtitleRequested: sentTexts().includes("字幕 1"),
              shown: shown(),
            }
      );
    }
    expect(seen).toStrictEqual([
      {
        selection: -1,
        nativeRequested: false,
        requests: 0,
        hidden: [true, true],
      },
      {
        selection: 0,
        nativeRequested: false,
        subtitleRequested: true,
        shown: ["字幕 1", "译文 字幕 1"],
      },
    ]);
  });

  it("follows the playing, most visible video and moves the overlay when another one takes over", async () => {
    const first = addPlayer("a", { top: -200, bottom: 160 }, true);
    const second = addPlayer("b", { top: 200, bottom: 560 }, false);
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await playTo(second.video, 3);
    expect({
      overlayOnSecond:
        second.player.querySelector("[data-subline-overlay]") !== null,
      overlayOnFirst:
        first.player.querySelector("[data-subline-overlay]") !== null,
      translation: shown()[1],
      firstDownloads: downloads(/\/a\//u),
    }).toStrictEqual({
      overlayOnSecond: true,
      overlayOnFirst: false,
      translation: "译文 Cue 1",
      firstDownloads: [],
    });
    Object.defineProperty(second.video, "paused", { value: true });
    second.move({ top: 900, bottom: 1260 });
    first.move({ top: 0, bottom: 360 });
    Object.defineProperty(first.video, "paused", { value: false });
    await playTo(first.video, 4);
    expect({
      overlayOnFirst:
        first.player.querySelector("[data-subline-overlay]") !== null,
      overlayOnSecond:
        second.player.querySelector("[data-subline-overlay]") !== null,
      playlists: downloads(/\.m3u8/u),
      shown: shown(),
    }).toStrictEqual({
      overlayOnFirst: true,
      overlayOnSecond: false,
      playlists: [`${media}/b/pl/s0/EN.m3u8`, `${media}/a/pl/s0/EN.m3u8`],
      shown: ["Cue 1", "译文 Cue 1"],
    });
  });

  it("keeps the videos inside a fullscreen player and ignores ended ones", async () => {
    const outside = addPlayer("a", { top: 0, bottom: 360 }, false);
    const inside = addPlayer("b", { top: 0, bottom: 360 }, true);
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: inside.player,
    });
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(
      inside.player.querySelector("[data-subline-overlay]")
    ).not.toBeNull();
    Reflect.deleteProperty(document, "fullscreenElement");
    Object.defineProperty(outside.video, "ended", { value: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(
      inside.player.querySelector("[data-subline-overlay]")
    ).not.toBeNull();
    expect(outside.player.querySelector("[data-subline-overlay]")).toBeNull();
  });

  it("aborts subtitle downloads when the video changes or the X toggle is turned off", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        signals.push(required(init.signal, "fetch signal"));
        // oxlint-disable-next-line promise/avoid-new -- download stays pending until aborted
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      })
    );
    const { video, hls } = addPlayer("a", { top: 0, bottom: 360 }, false);
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(1);
    Object.defineProperty(video, "currentSrc", {
      value: "blob:https://x.com/next",
    });
    hls.url = `${media}/next/pl/master.m3u8`;
    hls.subtitleTracks = [track("next", "EN")];
    await vi.advanceTimersByTimeAsync(1200);
    expect(signals[0].aborted).toBeTruthy();
    expect(signals).toHaveLength(2);
    controller.update({ ...publicSettings(settings), x: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[1].aborted).toBeTruthy();
    expect(lines()).toBeUndefined();
  });

  it("uses the selected HLS language for hidden live cues when the playlist cannot provide a timeline", async () => {
    const originalFetch = fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) =>
        url.endsWith(".m3u8")
          ? await Promise.resolve(
              new Response("#EXTM3U\n#EXT-X-TARGETDURATION:30\n")
            )
          : await originalFetch(url, init)
      )
    );
    const { video } = addPlayer("a", { top: 0, bottom: 360 }, false);
    Object.defineProperty(video, "textTracks", {
      value: [
        {
          kind: "subtitles",
          language: "zh-Hans",
          mode: "hidden",
          activeCues: [{ text: "其他字幕" }],
        },
        {
          kind: "subtitles",
          language: "EN",
          mode: "hidden",
          activeCues: [{ text: "Live cue" }],
        },
      ],
    });
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await vi.advanceTimersByTimeAsync(4000);
    expect(requested.map((request) => request.texts)).toStrictEqual([
      ["Live cue"],
    ]);
    expect(shown()).toStrictEqual(["Live cue", "译文 Live cue"]);
  });

  it("uses the showing native track when the X player adapter is unavailable across empty and supported languages", async () => {
    for (const { language, original, translated, texts } of [
      {
        language: "",
        original: null,
        translated: "Unsupported subtitle language",
        texts: [],
      },
      {
        language: "EN",
        original: "Live cue",
        translated: "译文 Live cue",
        texts: [["Live cue"]],
      },
    ]) {
      controller?.destroy();
      controller = undefined;
      document.body.innerHTML = "";
      requested.length = 0;
      const { video } = addPlayer("a", { top: 0, bottom: 360 }, false);
      Reflect.deleteProperty(
        required(video.parentElement, "video parent"),
        "__reactFiber$test"
      );
      Object.defineProperty(video, "textTracks", {
        value: [
          {
            kind: "subtitles",
            language: "EN",
            mode: "hidden",
            activeCues: [{ text: "Old hidden cue" }],
          },
          {
            kind: "subtitles",
            language: "zh-Hans",
            mode: "hidden",
            activeCues: [{ text: "中文" }],
          },
          {
            kind: "captions",
            language,
            mode: "showing",
            activeCues: [{ text: "Live cue" }],
          },
        ],
      });
      controller = new CaptionController(
        createXPlatform,
        publicSettings(settings)
      );
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await vi.advanceTimersByTimeAsync(3000);
      expect(requested.map((request) => request.texts)).toStrictEqual(texts);
      const first = lines()?.[0];
      expect(first?.hidden === true ? null : first?.textContent).toBe(original);
      expect(lines()?.[1].textContent).toBe(translated);
      expect(video.classList.contains("subline-native")).toBeTruthy();
      expect(downloads(/\.m3u8|\.vtt/u)).toStrictEqual([]);
    }
  });

  it("prefetches loaded native X captions before they appear and after seeking without an HLS controller", async () => {
    const { video } = addPlayer("a", { top: 0, bottom: 360 }, false);
    Reflect.deleteProperty(
      required(video.parentElement, "video parent"),
      "__reactFiber$test"
    );
    Object.defineProperty(video, "textTracks", {
      value: [
        {
          kind: "subtitles",
          language: "en",
          mode: "showing",
          activeCues: [],
          cues: [
            { startTime: 3, endTime: 5, text: "Native opening." },
            { startTime: 6, endTime: 8, text: "Native upcoming." },
            { startTime: 80, endTime: 83, text: "Native landing." },
            { startTime: 84, endTime: 87, text: "Native after landing." },
          ],
        },
      ],
    });
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await vi.advanceTimersByTimeAsync(0);
    expect({
      upcoming: sentTexts().includes("Native upcoming."),
      landing: sentTexts().includes("Native landing."),
    }).toStrictEqual({ upcoming: true, landing: false });
    await playTo(video, 3);
    expect(shown()).toStrictEqual(["Native opening.", "译文 Native opening."]);
    video.currentTime = 80;
    video.dispatchEvent(new Event("seeked"));
    await playTo(video, 81);
    await vi.advanceTimersByTimeAsync(3000);
    expect({
      afterLanding: sentTexts().includes("Native after landing."),
      shown: shown(),
      downloads: downloads(/\.m3u8|\.vtt/u),
    }).toStrictEqual({
      afterLanding: true,
      shown: ["Native landing.", "译文 Native landing."],
      downloads: [],
    });
  });

  it("keeps the previous native timeline active without live flicker while a sliding cue window re-segments", async () => {
    const { video } = addPlayer("a", { top: 0, bottom: 360 }, false);
    Reflect.deleteProperty(
      required(video.parentElement, "video parent"),
      "__reactFiber$test"
    );
    const textTrack = {
      kind: "subtitles",
      language: "en",
      mode: "showing",
      activeCues: [{ startTime: 6, endTime: 8, text: "start of that now." }],
      cues: [
        { startTime: 0, endTime: 3, text: "Earlier cue." },
        { startTime: 4, endTime: 6, text: "And it seems like we are at the" },
        { startTime: 6, endTime: 8, text: "start of that now." },
      ],
    };
    Object.defineProperty(video, "textTracks", { value: [textTrack] });
    controller = new CaptionController(
      createXPlatform,
      publicSettings(settings)
    );
    await vi.advanceTimersByTimeAsync(0);
    await playTo(video, 6.5);
    const sentence = "And it seems like we are at the start of that now.";
    const before = shown();

    textTrack.cues = [
      { startTime: 4, endTime: 6, text: "And it seems like we are at the" },
      { startTime: 6, endTime: 8, text: "start of that now." },
      { startTime: 9, endTime: 11, text: "Next segment cue." },
    ];
    video.currentTime = 7;
    video.dispatchEvent(new Event("timeupdate"));
    const during = shown();
    await vi.advanceTimersByTimeAsync(0);
    expect({
      before,
      during,
      after: shown(),
      fragmentRequested: sentTexts().includes("start of that now."),
    }).toStrictEqual({
      before: [sentence, `译文 ${sentence}`],
      during: [sentence, `译文 ${sentence}`],
      after: [sentence, `译文 ${sentence}`],
      fragmentRequested: false,
    });
  });

  it("names the page without its notification count or X suffix", () => {
    document.title = '(2) Someone on X: "A post" / X';
    const platform = createXPlatform(() => {});
    expect(platform.title()).toBe('Someone on X: "A post"');
    platform.destroy();
  });

  it("accepts only X video CDN URLs and finished subtitle playlists", () => {
    expect(xMediaUrl("/subtitles/a.vtt", `${media}/pl/s0/a.m3u8`)).toBe(
      "https://video.twimg.com/subtitles/a.vtt"
    );
    const rejected = [
      "http://video.twimg.com/a.m3u8",
      "https://video.twimg.com.evil.example/a.m3u8",
      "https://pbs.twimg.com/a.m3u8",
      "https://user:password@video.twimg.com/a.m3u8",
      "not a url",
    ];
    expect(
      rejected.filter((url) => xMediaUrl(url) !== undefined)
    ).toStrictEqual([]);
    const url = `${media}/a/pl/s0/EN.m3u8`;
    expect(
      parseXSubtitlePlaylist(
        `\uFEFF${playlist("a", "EN").replaceAll("\n", "\r\n")}`,
        url
      )
    ).toStrictEqual(
      [1, 2, 3].map(
        (part) =>
          `https://video.twimg.com/subtitles/amplify_video/100/a/EN/${part}-segment.vtt`
      )
    );
    expect(
      [
        "#EXTM3U\n#EXTINF:30,\nrelative.vtt\n#EXTINF:30,\nhttps://untrusted.example/b.vtt\n#EXT-X-ENDLIST",
        playlist("a", "EN").replace("#EXT-X-ENDLIST", ""),
        "WEBVTT\n\n00:00.000 --> 00:01.000\nHi",
        `#EXTM3U\n${"#EXTINF:1,\na.vtt\n".repeat(257)}#EXT-X-ENDLIST`,
      ].map((text) => parseXSubtitlePlaylist(text, url))
    ).toStrictEqual([[`${media}/a/pl/s0/relative.vtt`], [], [], []]);
  });
});
