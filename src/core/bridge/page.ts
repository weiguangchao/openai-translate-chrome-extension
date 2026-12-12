import type { PlatformId } from '../../shared/platforms';
import { bridgeMessages, type TimelineRequest } from './protocol';
import { SourceCache } from './source-cache';

export interface PageTimeline {
  videoId(): string;
  update(request: TimelineRequest, cache: SourceCache): void;
}

export function servePageTimeline(channel: PlatformId, timeline: PageTimeline): () => void {
  const messages = bridgeMessages(channel);
  let latest: { requestId: number; revision: unknown; videoId: string } | undefined;
  const cache = new SourceCache(publish);

  function publish(): void {
    if (!latest || latest.videoId !== timeline.videoId()) return;
    window.postMessage(
      {
        type: messages.response,
        requestId: latest.requestId,
        revision: cache.revision,
        ...(latest.revision === cache.revision ? { unchanged: true } : { state: cache.state }),
      },
      location.origin,
    );
  }

  window.addEventListener('message', (event: MessageEvent) => {
    const data: unknown = event.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      !data ||
      typeof data !== 'object' ||
      !('type' in data)
    )
      return;
    if (
      data.type === messages.stop &&
      'requestId' in data &&
      data.requestId === latest?.requestId
    ) {
      latest = undefined;
      cache.stop();
      return;
    }
    if (
      data.type !== messages.request ||
      !('requestId' in data) ||
      typeof data.requestId !== 'number' ||
      !Number.isSafeInteger(data.requestId) ||
      !('videoId' in data) ||
      typeof data.videoId !== 'string' ||
      data.videoId !== timeline.videoId()
    )
      return;
    const revision = 'revision' in data ? data.revision : undefined;
    latest = { requestId: data.requestId, revision, videoId: data.videoId };
    timeline.update({ videoId: data.videoId }, cache);
    publish();
  });

  window.addEventListener('pagehide', () => {
    latest = undefined;
    cache.clear();
  });

  return () => {
    if (!latest || latest.videoId !== timeline.videoId()) return;
    const revision = cache.revision;
    timeline.update({ videoId: latest.videoId }, cache);
    if (revision !== cache.revision) publish();
  };
}
