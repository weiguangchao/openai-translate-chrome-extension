import { servePageTimeline } from "../../core/bridge/page";
import { mediaIdentity } from "../../core/bridge/source-cache";
import { authoredSubtitleCaptions } from "../../core/sentences";
import { fetchSubtitleText, loadWebVtt } from "../../core/webvtt";
import { supportedLanguage } from "../../shared/languages";
import { parseXSubtitlePlaylist, xMediaUrl } from "./captions";
import { activeXVideo, xVideoId } from "./player";

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const readHlsJs = (fiber: object): object | undefined => {
  if (!("memoizedProps" in fiber) || !isObject(fiber.memoizedProps)) {
    return undefined;
  }
  const props = fiber.memoizedProps;
  if (!("value" in props) || !isObject(props.value)) {
    return undefined;
  }
  const { value } = props;
  if (!("playerApi" in value) || !isObject(value.playerApi)) {
    return undefined;
  }
  const api = value.playerApi;
  if (!("video" in api) || !isObject(api.video)) {
    return undefined;
  }
  const { video } = api;
  if (!("hlsJs" in video) || !isObject(video.hlsJs)) {
    return undefined;
  }
  return video.hlsJs;
};

const hlsPlayer = (video: HTMLVideoElement): object | undefined => {
  let element = video.parentElement;
  let fiber: unknown;
  for (
    let depth = 0;
    element && depth < 12;
    depth += 1, element = element.parentElement
  ) {
    const key = Object.keys(element).find((name) =>
      name.startsWith("__reactFiber$")
    );
    if (key !== undefined) {
      fiber = Reflect.get(element, key);
      break;
    }
  }
  for (let depth = 0; isObject(fiber) && depth < 40; depth += 1) {
    const hls = readHlsJs(fiber);
    if (hls && "media" in hls && hls.media === video) {
      return hls;
    }
    fiber = "return" in fiber ? fiber.return : undefined;
  }
  return undefined;
};

const playerState = () => {
  const video = activeXVideo();
  const hls = video && hlsPlayer(video);
  if (!hls || !("url" in hls) || typeof hls.url !== "string") {
    return null;
  }
  const url = xMediaUrl(hls.url);
  if (url === undefined) {
    return null;
  }
  const tracks = "subtitleTracks" in hls ? hls.subtitleTracks : undefined;
  const index = "subtitleTrack" in hls ? hls.subtitleTrack : undefined;
  const selected: unknown =
    Array.isArray(tracks) &&
    typeof index === "number" &&
    Number.isInteger(index) &&
    index >= 0 &&
    index < tracks.length
      ? tracks[index]
      : undefined;
  if (!isObject(selected)) {
    return { url, playlist: undefined, language: null };
  }
  const playlist =
    "url" in selected && typeof selected.url === "string"
      ? xMediaUrl(selected.url)
      : undefined;
  const language =
    "lang" in selected && typeof selected.lang === "string"
      ? selected.lang
      : "";
  return { url, playlist, language };
};

servePageTimeline("x", {
  videoId: xVideoId,
  update(request, cache) {
    let player: ReturnType<typeof playerState> = null;
    try {
      player = playerState();
    } catch {
      // Ignore transient React fiber read errors.
    }
    const videoId = JSON.stringify([
      request.videoId,
      player ? mediaIdentity(player.url) : null,
    ]);
    const playlist = player?.playlist;
    const language = player?.language;
    cache.select(
      videoId,
      playlist === undefined ? "" : mediaIdentity(playlist),
      language ?? null
    );
    if (
      language !== null &&
      language !== undefined &&
      !supportedLanguage(language)
    ) {
      if (cache.state.mode !== "model") {
        cache.update({ mode: "model", source: [] });
      }
      return;
    }
    if (!player && cache.state.mode !== "model") {
      cache.update({ mode: "model" });
    } else if (
      player &&
      playlist === undefined &&
      cache.state.source === null
    ) {
      cache.update({ source: [] });
    }
    if (playlist !== undefined && language !== null && language !== undefined) {
      cache.load(playlist, async (signal) => {
        const files = parseXSubtitlePlaylist(
          await fetchSubtitleText(playlist, signal),
          playlist
        );
        if (!files.length) {
          throw new Error("Empty subtitle playlist");
        }
        return await authoredSubtitleCaptions(
          await loadWebVtt(
            files.map((url) => ({ url, offset: 0 })),
            signal
          ),
          language
        );
      });
    }
  },
});
