import { servePageTimeline } from "../../core/bridge/page";
import type { SourceCache } from "../../core/bridge/source-cache";
import { supportedLanguage } from "../../shared/languages";
import { parseYoutubeCaptions } from "./captions";
import type { YoutubeCaptionKind } from "./captions";
import { PLAYER, subtitlesHidden, youtubeVideoId } from "./player";

interface Track {
  baseUrl?: string;
  languageCode?: string;
  vssId?: string;
  vss_id?: string;
  kind?: string;
}
interface YoutubePlayer extends HTMLElement {
  getPlayerResponse?: () => {
    videoDetails?: { videoId?: string };
    captions?: {
      playerCaptionsTracklistRenderer?: { captionTracks?: Track[] };
    };
  };
  getOption?: (module: string, option: string) => Track | undefined;
}
interface CaptionResource {
  id: string;
  url?: string;
  kind: YoutubeCaptionKind;
  language: string;
}

const contextParameters = ["pot", "potc", "c", "cver"] as const;
const requestContexts = new Map<
  string,
  { startedAt: number; parameters: URLSearchParams }
>();
let currentVideo = "";

const hasText = (value: string | null | undefined): value is string =>
  value !== null && value !== undefined && value.length > 0;

const timedtextUrl = (value: string): URL | undefined => {
  try {
    const url = new URL(value, location.origin);
    if (
      url.protocol === "https:" &&
      /(?:^|\.)youtube\.com$/u.test(url.hostname) &&
      url.pathname === "/api/timedtext"
    ) {
      return url;
    }
  } catch {
    // Ignore malformed timedtext URLs.
  }
  return undefined;
};

const contextKey = (url: URL): string =>
  JSON.stringify([url.searchParams.get("v"), url.searchParams.get("ei")]);

const captionKind = (track: Track): YoutubeCaptionKind =>
  track.kind === "asr" || track.vssId?.startsWith("a.") === true
    ? "asr"
    : "authored";

const trackResource = (
  track: Track | undefined
): CaptionResource | undefined => {
  if (!track) {
    return undefined;
  }
  const url = hasText(track.baseUrl) ? timedtextUrl(track.baseUrl) : undefined;
  if (url) {
    const context = requestContexts.get(contextKey(url));
    if (context) {
      for (const [name, value] of context.parameters) {
        url.searchParams.set(name, value);
      }
    }
    url.searchParams.set("fmt", "json3");
    url.searchParams.delete("tlang");
  }
  const kind = captionKind(track);
  return {
    id: JSON.stringify([
      track.vssId ?? null,
      track.languageCode ?? url?.searchParams.get("lang"),
      kind,
      url?.searchParams.get("name"),
    ]),
    url: url?.href,
    kind,
    language: track.languageCode ?? url?.searchParams.get("lang") ?? "",
  };
};

const findActiveTrack = (
  tracks: readonly Track[],
  selected: Track | undefined
): Track | undefined => {
  const selectedId = selected?.vssId ?? selected?.vss_id;
  if (hasText(selectedId)) {
    const byId = tracks.find((track) => track.vssId === selectedId);
    if (byId) {
      return byId;
    }
  }
  if (!hasText(selected?.languageCode)) {
    return undefined;
  }
  return tracks.find(
    (track) =>
      selected.languageCode === track.languageCode &&
      selected.kind === track.kind
  );
};

const isSelectedTrackMissing = (
  tracks: readonly Track[],
  selected: Track | undefined,
  active: Track | undefined
): boolean => {
  const selectedId = selected?.vssId ?? selected?.vss_id;
  return (
    !active &&
    tracks.length > 0 &&
    (hasText(selectedId) || hasText(selected?.languageCode))
  );
};

const select = (videoId: string): CaptionResource | null | undefined => {
  const player = document.querySelector<YoutubePlayer>(PLAYER);
  const response = player?.getPlayerResponse?.();
  const tracks =
    response?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  if (
    !player ||
    subtitlesHidden(player) ||
    response?.videoDetails?.videoId !== videoId ||
    !Array.isArray(tracks)
  ) {
    return undefined;
  }
  const selected = player.getOption?.("captions", "track");
  const active = findActiveTrack(tracks, selected);
  if (isSelectedTrackMissing(tracks, selected, active)) {
    return null;
  }
  return trackResource(active);
};

const isSourceUnavailable = (
  selected: CaptionResource | null | undefined,
  cache: SourceCache
): boolean =>
  selected === null ||
  (selected !== undefined &&
    !hasText(selected.url) &&
    !cache.state.source &&
    Boolean(supportedLanguage(selected.language)));

const loadCaptionTrack = (
  source: CaptionResource,
  url: string,
  cache: SourceCache
): void => {
  cache.load(url, async (signal) => {
    const response = await fetch(url, {
      credentials: "same-origin",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) {
      throw new Error("Caption track unavailable");
    }
    const cues = await parseYoutubeCaptions(
      await response.json(),
      source.kind,
      source.language
    );
    if (!cues.length) {
      throw new Error("Empty caption track");
    }
    return cues;
  });
};

const refresh = servePageTimeline("youtube", {
  videoId: youtubeVideoId,
  update({ videoId }, cache) {
    if (currentVideo !== videoId) {
      cache.clear();
      currentVideo = videoId;
    }
    const player = document.querySelector(PLAYER);
    if (player && subtitlesHidden(player)) {
      return;
    }
    let selected: CaptionResource | null | undefined;
    try {
      selected = select(videoId);
    } catch {
      // Ignore transient player API errors.
    }
    const source = selected;
    cache.select(videoId, source?.id ?? "", source?.language ?? null);
    if (isSourceUnavailable(selected, cache)) {
      if (cache.state.failure !== "unavailable") {
        cache.update({ failure: "unavailable" });
      }
      return;
    }
    if (cache.state.failure === "unavailable") {
      cache.update({ failure: undefined });
    }
    if (source && !supportedLanguage(source.language)) {
      if (cache.state.mode !== "model") {
        cache.update({ mode: "model", source: [] });
      }
      return;
    }
    if (source && hasText(source.url)) {
      loadCaptionTrack(source, source.url, cache);
    }
  },
});

const observeRequests = (entries: PerformanceEntry[]): void => {
  for (const entry of entries) {
    const url = timedtextUrl(entry.name);
    if (
      !url ||
      !hasText(url.searchParams.get("v")) ||
      !hasText(url.searchParams.get("pot"))
    ) {
      continue;
    }
    const key = contextKey(url);
    const previous = requestContexts.get(key);
    if ((previous?.startedAt ?? -1) >= entry.startTime) {
      continue;
    }
    const parameters = new URLSearchParams();
    for (const name of contextParameters) {
      const value = url.searchParams.get(name);
      if (hasText(value)) {
        parameters.set(name, value);
      }
    }
    requestContexts.set(key, { startedAt: entry.startTime, parameters });
    if (requestContexts.size > 8) {
      const oldest = requestContexts.keys().next().value;
      if (oldest !== undefined) {
        requestContexts.delete(oldest);
      }
    }
    if (previous?.parameters.toString() !== parameters.toString()) {
      refresh();
    }
  }
};

if (typeof PerformanceObserver !== "undefined") {
  const observer = new PerformanceObserver((list) => {
    observeRequests(list.getEntries());
  });
  observer.observe({ type: "resource", buffered: true });
}

window.addEventListener("pagehide", () => {
  requestContexts.clear();
  currentVideo = "";
});
