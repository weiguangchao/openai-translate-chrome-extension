import type { PlatformId } from '../../shared/platforms';
import { authoredSubtitleCaptions, subtitleCaptions } from '../sentences';
import { bridgeMessages, readTimelineState, type TimelineState } from './protocol';

export class BridgeTimeline {
  private messages: ReturnType<typeof bridgeMessages>;
  private requestId = 0;
  private pendingId = 0;
  private requestedAt = -Infinity;
  private context = '';
  private state: TimelineState | null = null;
  private revision = -1;
  private segmentGeneration = 0;

  constructor(
    channel: PlatformId,
    private changed: () => void,
  ) {
    this.messages = bridgeMessages(channel);
    window.addEventListener('message', this.receive);
  }

  read(videoId: string, refresh = false): TimelineState | null {
    const context = videoId;
    if (context !== this.context) {
      this.reset();
      this.context = context;
    }
    if (refresh) {
      this.state = null;
      this.revision = -1;
      this.requestedAt = -Infinity;
      this.segmentGeneration++;
    }
    if (Date.now() - this.requestedAt >= 1000) {
      this.requestedAt = Date.now();
      this.pendingId = ++this.requestId;
      window.postMessage(
        {
          type: this.messages.request,
          requestId: this.pendingId,
          videoId,
          revision: this.revision,
        },
        location.origin,
      );
    }
    return this.state;
  }

  private receive = (event: MessageEvent) => {
    const data = event.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      data?.type !== this.messages.response ||
      !this.pendingId ||
      data.requestId !== this.pendingId ||
      data.unchanged === true ||
      !Number.isSafeInteger(data.revision)
    )
      return;
    const state = readTimelineState(data.state);
    if (!state) return;
    this.revision = data.revision;
    if (state.captionKind && state.source?.length && state.language) {
      const generation = ++this.segmentGeneration;
      const kind = state.captionKind;
      const raw = state.source;
      const language = state.language;
      this.state = {
        mode: 'checking',
        source: null,
        sourceId: state.sourceId,
        language,
        failure: state.failure,
      };
      void (
        kind === 'authored'
          ? authoredSubtitleCaptions(raw, language)
          : subtitleCaptions(raw, language, true)
      ).then((source) => {
        if (generation !== this.segmentGeneration) return;
        this.state = { ...state, source, captionKind: undefined };
        this.changed();
      });
      return;
    }
    this.segmentGeneration++;
    this.state = { ...state, captionKind: undefined };
    this.changed();
  };

  reset(): void {
    if (this.pendingId)
      window.postMessage({ type: this.messages.stop, requestId: this.pendingId }, location.origin);
    this.context = '';
    this.state = null;
    this.pendingId = 0;
    this.requestedAt = -Infinity;
    this.revision = -1;
    this.segmentGeneration++;
  }

  destroy(): void {
    this.reset();
    window.removeEventListener('message', this.receive);
  }
}
