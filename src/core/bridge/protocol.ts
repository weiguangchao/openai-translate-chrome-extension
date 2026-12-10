import type { PlatformId } from '../../shared/platforms';
import {
  copyCaptionInputs,
  copyCues,
  validCaptionInputs,
  validCues,
  type CaptionInput,
  type TimedCue,
} from '../cues';

export type SourceMode = 'checking' | 'model';
export type SourceFailure = 'download' | 'unavailable';
export type CaptionKind = 'authored' | 'asr';

export interface TimelineState<Cue extends TimedCue = TimedCue> {
  mode: SourceMode;
  source: Cue[] | null;
  sourceId?: string;
  language: string | null;
  failure?: SourceFailure;
  captionKind?: CaptionKind;
}

export interface TimelineRequest {
  videoId: string;
}

export function bridgeMessages(channel: PlatformId) {
  return {
    request: `subline:${channel}-timeline-request`,
    response: `subline:${channel}-timeline-response`,
    stop: `subline:${channel}-timeline-stop`,
  } as const;
}

export function readTimelineState(value: unknown): TimelineState<CaptionInput> | null {
  const state = value as Partial<Record<keyof TimelineState, unknown>> | null;
  if (
    !state ||
    (state.mode !== 'checking' && state.mode !== 'model') ||
    (state.captionKind !== undefined &&
      state.captionKind !== 'authored' &&
      state.captionKind !== 'asr') ||
    (state.language !== null && typeof state.language !== 'string') ||
    (state.failure !== undefined && state.failure !== 'download' && state.failure !== 'unavailable')
  )
    return null;
  const captionKind = state.captionKind;
  if (state.source !== null) {
    if (captionKind ? !validCaptionInputs(state.source) : !validCues(state.source)) return null;
  }
  return {
    mode: state.mode,
    source:
      state.source === null
        ? null
        : captionKind
          ? copyCaptionInputs(state.source as CaptionInput[])
          : copyCues(state.source as TimedCue[]),
    sourceId: typeof state.sourceId === 'string' ? state.sourceId : undefined,
    language: state.language,
    failure: state.failure,
    captionKind,
  };
}
