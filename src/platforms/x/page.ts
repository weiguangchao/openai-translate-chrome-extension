import { servePageTimeline } from '../../core/bridge/page';
import { mediaIdentity } from '../../core/bridge/source-cache';
import { supportedLanguage } from '../../shared/languages';
import { authoredSubtitleCaptions } from '../../core/sentences';
import { fetchSubtitleText, loadWebVtt } from '../../core/webvtt';
import { parseXSubtitlePlaylist, xMediaUrl } from './captions';
import { activeXVideo, xVideoId } from './player';

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function readHlsJs(fiber: object): object | undefined {
  if (!('memoizedProps' in fiber) || !isObject(fiber.memoizedProps)) return;
  const props = fiber.memoizedProps;
  if (!('value' in props) || !isObject(props.value)) return;
  const value = props.value;
  if (!('playerApi' in value) || !isObject(value.playerApi)) return;
  const api = value.playerApi;
  if (!('video' in api) || !isObject(api.video)) return;
  const video = api.video;
  if (!('hlsJs' in video) || !isObject(video.hlsJs)) return;
  return video.hlsJs;
}

function hlsPlayer(video: HTMLVideoElement): object | undefined {
  let element = video.parentElement;
  let fiber: unknown;
  for (let depth = 0; element && depth < 12; depth++, element = element.parentElement) {
    const key = Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
    if (key) {
      fiber = Reflect.get(element, key);
      break;
    }
  }
  for (let depth = 0; isObject(fiber) && depth < 40; depth++) {
    const hls = readHlsJs(fiber);
    if (hls && 'media' in hls && hls.media === video) return hls;
    fiber = 'return' in fiber ? fiber.return : undefined;
  }
}

function playerState() {
  const video = activeXVideo();
  const hls = video && hlsPlayer(video);
  if (!hls || !('url' in hls) || typeof hls.url !== 'string') return null;
  const url = xMediaUrl(hls.url);
  if (!url) return null;
  const tracks = 'subtitleTracks' in hls ? hls.subtitleTracks : undefined;
  const index = 'subtitleTrack' in hls ? hls.subtitleTrack : undefined;
  const selected: unknown =
    Array.isArray(tracks) &&
    typeof index === 'number' &&
    Number.isInteger(index) &&
    index >= 0 &&
    index < tracks.length
      ? tracks[index]
      : undefined;
  if (!isObject(selected)) return { url, playlist: undefined, language: null };
  const playlist =
    'url' in selected && typeof selected.url === 'string' ? xMediaUrl(selected.url) : undefined;
  const language = 'lang' in selected && typeof selected.lang === 'string' ? selected.lang : '';
  return { url, playlist, language };
}

servePageTimeline('x', {
  videoId: xVideoId,
  update(request, cache) {
    let player: ReturnType<typeof playerState> = null;
    try {
      player = playerState();
    } catch {}
    const videoId = JSON.stringify([request.videoId, player ? mediaIdentity(player.url) : null]);
    const playlist = player?.playlist;
    const language = player?.language;
    cache.select(videoId, playlist ? mediaIdentity(playlist) : '', language ?? null);
    if (language !== null && language !== undefined && !supportedLanguage(language)) {
      if (cache.state.mode !== 'model') cache.update({ mode: 'model', source: [] });
      return;
    }
    if (!player && cache.state.mode !== 'model') cache.update({ mode: 'model' });
    else if (player && !playlist && cache.state.source === null) cache.update({ source: [] });
    if (playlist && language !== null && language !== undefined)
      cache.load(playlist, async (signal) => {
        const files = parseXSubtitlePlaylist(await fetchSubtitleText(playlist, signal), playlist);
        if (!files.length) throw new Error('Empty subtitle playlist');
        return authoredSubtitleCaptions(
          await loadWebVtt(
            files.map((url) => ({ url, offset: 0 })),
            signal,
          ),
          language,
        );
      });
  },
});
