import type { PlatformId } from "../../shared/platforms";
import { copyCues, isValidCues } from "../cues";
import type { TimedCue } from "../cues";

export type SourceMode = "checking" | "model";
export type SourceFailure = "download" | "unavailable";

export interface TimelineState {
  mode: SourceMode;
  source: TimedCue[] | null;
  sourceId?: string;
  language: string | null;
  failure?: SourceFailure;
}

export interface TimelineRequest {
  videoId: string;
}

export const bridgeMessages = (channel: PlatformId) =>
  ({
    request: `subline:${channel}-timeline-request`,
    response: `subline:${channel}-timeline-response`,
    stop: `subline:${channel}-timeline-stop`,
  }) as const;

export const readTimelineState = (value: unknown): TimelineState | null => {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const mode = "mode" in value ? value.mode : undefined;
  const source = "source" in value ? value.source : undefined;
  const sourceId = "sourceId" in value ? value.sourceId : undefined;
  const language = "language" in value ? value.language : undefined;
  const failure = "failure" in value ? value.failure : undefined;
  if (
    (mode !== "checking" && mode !== "model") ||
    (source !== null && !isValidCues(source)) ||
    (language !== null && typeof language !== "string") ||
    (failure !== undefined &&
      failure !== "download" &&
      failure !== "unavailable")
  ) {
    return null;
  }
  return {
    mode,
    source: source === null ? null : copyCues(source),
    sourceId: typeof sourceId === "string" ? sourceId : undefined,
    language,
    failure,
  };
};
