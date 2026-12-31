import type { ProviderKind } from "../shared/settings";
import {
  TRACE_ATTRIBUTE,
  TRACE_CAPTION_LIMIT,
  TRACE_REFRESH_ATTRIBUTE,
  TRACE_TEXT_LIMIT,
  TRACE_WORKER_ATTRIBUTE,
} from "../shared/trace";
import type { TraceRequest, ViewState } from "../shared/trace";

const HEARTBEAT_MS = 2000;

export interface TraceCaption extends Pick<
  TraceRequest,
  "language" | "targetLanguage"
> {
  readonly text: string;
  readonly cue?: number;
  readonly start?: number;
  readonly end?: number;
  readonly segment?: number;
}

export class TraceReporter {
  private last = "";
  private sentAt = 0;

  private readonly send: (message: TraceRequest) => void;
  private readonly extensionId: () => string;

  constructor(
    send: (message: TraceRequest) => void,
    extensionId: () => string
  ) {
    this.send = send;
    this.extensionId = extensionId;
  }

  note(
    video: HTMLVideoElement,
    caption: TraceCaption | null,
    state: ViewState,
    provider: ProviderKind | null = null,
    translation: string | null = null
  ): void {
    const run = document.documentElement.getAttribute(TRACE_ATTRIBUTE);
    if (run === null || run.length === 0) {
      this.last = "";
      return;
    }
    const root = document.documentElement;
    const id = this.extensionId();
    if (root.getAttribute(TRACE_WORKER_ATTRIBUTE) !== id) {
      root.setAttribute(TRACE_WORKER_ATTRIBUTE, id);
    }
    const shownTranslation =
      state === "ready" && translation !== null && translation.trim()
        ? translation.trim().slice(0, TRACE_CAPTION_LIMIT)
        : null;
    const shownSource =
      shownTranslation !== null && caption !== null && caption.text.trim()
        ? caption.text.trim().slice(0, TRACE_CAPTION_LIMIT)
        : null;
    const key = JSON.stringify([
      run,
      root.getAttribute(TRACE_REFRESH_ATTRIBUTE),
      caption,
      state,
      provider,
      shownTranslation,
      video.paused,
      video.seeking,
    ]);
    const now = Date.now();
    if (
      key === this.last &&
      (video.paused || now - this.sentAt < HEARTBEAT_MS)
    ) {
      return;
    }
    this.last = key;
    this.sentAt = now;
    this.send({
      type: "trace",
      run: run.slice(0, 64),
      time: Math.round(video.currentTime * 100) / 100,
      paused: video.paused,
      seeking: video.seeking,
      state,
      ...(provider && { provider }),
      ...(shownSource !== null && { source: shownSource }),
      ...(shownTranslation !== null && { translation: shownTranslation }),
      ...(caption && {
        ...caption,
        text: caption.text.slice(0, TRACE_TEXT_LIMIT),
      }),
    });
  }
}
