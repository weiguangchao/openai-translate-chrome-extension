import { readProviderKind } from "./caption-translation";
import { t } from "./i18n";
import { supportedLanguage } from "./languages";
import type { Language } from "./languages";
import type { ProviderKind } from "./settings";

export const TRACE_ATTRIBUTE = "data-subline-trace";
export const TRACE_REFRESH_ATTRIBUTE = "data-subline-trace-refresh";
export const TRACE_WORKER_ATTRIBUTE = "data-subline-trace-worker";
export const TRACE_PREFIX = "[subline] ";
export const TRACE_TEXT_LIMIT = 40;
export const TRACE_CAPTION_LIMIT = 5000;

export type ViewState = "empty" | "loading" | "ready" | "timeout" | "error";
const VIEW_STATES: ReadonlySet<string> = new Set([
  "empty",
  "loading",
  "ready",
  "timeout",
  "error",
]);

export interface TraceRequest {
  type: "trace";
  run: string;
  time: number;
  paused: boolean;
  seeking: boolean;
  state: ViewState;
  cue?: number;
  start?: number;
  end?: number;
  segment?: number;
  text?: string;
  source?: string;
  translation?: string;
  language?: Language;
  targetLanguage?: string;
  provider?: ProviderKind;
}

export type TraceEvent = Record<string, string | number | boolean | null>;

export const printTrace = (event: TraceEvent): void => {
  console.debug(TRACE_PREFIX + JSON.stringify(event));
};

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const isNonNegativeSafeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const addOptionalTimingFields = (event: TraceEvent, message: object): void => {
  const cue = "cue" in message ? message.cue : undefined;
  if (isNonNegativeSafeInteger(cue)) {
    event.cue = cue;
  }
  const start = "start" in message ? message.start : undefined;
  if (isFiniteNonNegative(start)) {
    event.start = start;
  }
  const end = "end" in message ? message.end : undefined;
  if (isFiniteNonNegative(end)) {
    event.end = end;
  }
  const segment = "segment" in message ? message.segment : undefined;
  if (isNonNegativeSafeInteger(segment)) {
    event.seg = segment;
  }
};

const readTraceCaptionText = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, TRACE_CAPTION_LIMIT) : null;
};

const addOptionalMetadataFields = (
  event: TraceEvent,
  message: object
): void => {
  const text = "text" in message ? message.text : undefined;
  if (typeof text === "string" && text) {
    event.text = text.slice(0, TRACE_TEXT_LIMIT);
  }
  const source = readTraceCaptionText(
    "source" in message ? message.source : undefined
  );
  if (source !== null) {
    event.source = source;
  }
  const translation = readTraceCaptionText(
    "translation" in message ? message.translation : undefined
  );
  if (translation !== null) {
    event.translation = translation;
  }
  if ("language" in message && typeof message.language === "string") {
    const language = supportedLanguage(message.language);
    if (language) {
      event.language = language;
    }
  }
  if (
    "targetLanguage" in message &&
    typeof message.targetLanguage === "string"
  ) {
    const language = supportedLanguage(message.targetLanguage);
    if (language) {
      event.targetLanguage = language;
    }
  }
  if ("provider" in message) {
    const provider = readProviderKind(message.provider);
    if (provider) {
      event.provider = provider;
    }
  }
};

export const readTraceRequest = (message: object): TraceEvent => {
  const run = "run" in message ? message.run : undefined;
  const time = "time" in message ? message.time : undefined;
  const paused = "paused" in message ? message.paused : undefined;
  const seeking = "seeking" in message ? message.seeking : undefined;
  const state = "state" in message ? message.state : undefined;
  if (
    typeof run !== "string" ||
    !run ||
    run.length > 64 ||
    !isFiniteNonNegative(time) ||
    typeof paused !== "boolean" ||
    typeof seeking !== "boolean" ||
    typeof state !== "string" ||
    !VIEW_STATES.has(state)
  ) {
    throw new Error(
      t(
        "调试事件无效。",
        "Invalid debug event.",
        "偵錯事件無效。",
        "デバッグイベントが無効です。"
      )
    );
  }
  const event: TraceEvent = { run, t: time, state, paused, seeking };
  addOptionalTimingFields(event, message);
  addOptionalMetadataFields(event, message);
  return event;
};
