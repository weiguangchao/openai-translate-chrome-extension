import { servePageTimeline } from '../../core/bridge/page';
import { supportedLanguage } from '../../shared/languages';
import { readYoutubeCues, type YoutubeCaptionKind } from './raw-captions';
import { PLAYER, subtitlesHidden, youtubeVideoId } from './player';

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
    captions?: { playerCaptionsTracklistRenderer?: { captionTracks?: Track[] } };
  };
  getOption?: (module: string, option: string) => Track | undefined;
}
interface CaptionResource {
  id: string;
  url?: string;
  kind: YoutubeCaptionKind;
  language: string;
}

const contextParameters = ['pot', 'potc', 'c', 'cver'] as const;

function timedtextUrl(value: string): URL | undefined {
  try {
    const url = new URL(value, location.origin);
    if (
      url.protocol === 'https:' &&
      /(^|\.)youtube\.com$/.test(url.hostname) &&
      url.pathname === '/api/timedtext'
    )
      return url;
  } catch {}
}

function contextKey(url: URL): string {
  return JSON.stringify([url.searchParams.get('v'), url.searchParams.get('ei')]);
}

function captionKind(track: Track | undefined): YoutubeCaptionKind | null {
  return track
    ? track.kind === 'asr' || track.vssId?.startsWith('a.')
      ? 'asr'
      : 'authored'
    : null;
}

export function startYoutubePage(): void {
  const requestContexts = new Map<string, { startedAt: number; parameters: URLSearchParams }>();
  let refresh: (() => void) | undefined;
  let currentVideo = '';

  function observeRequests(entries: PerformanceEntry[]): void {
    for (const entry of entries) {
      const url = timedtextUrl(entry.name);
      if (!url?.searchParams.get('v') || !url.searchParams.get('pot')) continue;
      const key = contextKey(url);
      const previous = requestContexts.get(key);
      if ((previous?.startedAt ?? -1) >= entry.startTime) continue;
      const parameters = new URLSearchParams();
      for (const name of contextParameters) {
        const value = url.searchParams.get(name);
        if (value) parameters.set(name, value);
      }
      requestContexts.set(key, { startedAt: entry.startTime, parameters });
      if (requestContexts.size > 8) requestContexts.delete(requestContexts.keys().next().value!);
      if (previous?.parameters.toString() !== parameters.toString()) refresh?.();
    }
  }

  if (typeof PerformanceObserver !== 'undefined') {
    const observer = new PerformanceObserver((list) => observeRequests(list.getEntries()));
    observer.observe({ type: 'resource', buffered: true });
  }

  function trackResource(track: Track | undefined): CaptionResource | undefined {
    if (!track) return;
    const url = track.baseUrl ? timedtextUrl(track.baseUrl) : undefined;
    if (url) {
      const context = requestContexts.get(contextKey(url));
      if (context)
        for (const [name, value] of context.parameters) url.searchParams.set(name, value);
      url.searchParams.set('fmt', 'json3');
      url.searchParams.delete('tlang');
    }
    return {
      id: JSON.stringify([
        track.vssId ?? null,
        track.languageCode ?? url?.searchParams.get('lang'),
        captionKind(track),
        url?.searchParams.get('name'),
      ]),
      url: url?.href,
      kind: captionKind(track)!,
      language: track.languageCode ?? url?.searchParams.get('lang') ?? '',
    };
  }

  function select(videoId: string): CaptionResource | null | undefined {
    const player = document.querySelector<YoutubePlayer>(PLAYER);
    const response = player?.getPlayerResponse?.();
    const tracks = response?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (
      !player ||
      subtitlesHidden(player) ||
      response?.videoDetails?.videoId !== videoId ||
      !Array.isArray(tracks)
    )
      return;
    const selected = player.getOption?.('captions', 'track');
    const selectedId = selected?.vssId ?? selected?.vss_id;
    const active =
      tracks.find((track) => selectedId && track.vssId === selectedId) ??
      tracks.find(
        (track) =>
          Boolean(selected?.languageCode) &&
          selected?.languageCode === track.languageCode &&
          selected?.kind === track.kind,
      );
    if (!active && tracks.length && (selectedId || selected?.languageCode)) return null;
    return trackResource(active);
  }

  refresh = servePageTimeline('youtube', {
    videoId: youtubeVideoId,
    update({ videoId }, cache) {
      if (currentVideo !== videoId) {
        cache.clear();
        currentVideo = videoId;
      }
      const player = document.querySelector(PLAYER);
      if (player && subtitlesHidden(player)) return;
      let selected: CaptionResource | null | undefined;
      try {
        selected = select(videoId);
      } catch {}
      const source = selected;
      cache.select(videoId, source?.id ?? '', source?.language ?? null);
      if (
        selected === null ||
        (source && !source.url && !cache.state.source && supportedLanguage(source.language))
      ) {
        if (cache.state.failure !== 'unavailable') cache.update({ failure: 'unavailable' });
        return;
      }
      if (cache.state.failure === 'unavailable') cache.update({ failure: undefined });
      if (source && !supportedLanguage(source.language)) {
        if (cache.state.mode !== 'model') cache.update({ mode: 'model', source: [] });
        return;
      }
      if (source?.url) {
        const url = source.url;
        cache.load(
          url,
          async (signal) => {
            const response = await fetch(url, {
              credentials: 'same-origin',
              signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
            });
            if (!response.ok) throw new Error('Caption track unavailable');
            const cues = readYoutubeCues(await response.json(), source.kind);
            if (!cues.length) throw new Error('Empty caption track');
            return cues;
          },
          null,
          source.kind,
        );
      }
    },
  });

  window.addEventListener('pagehide', () => {
    requestContexts.clear();
    currentVideo = '';
  });
}
