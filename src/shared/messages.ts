import { t } from "./i18n";
import { supportedLanguage } from "./languages";
import type { Language } from "./languages";
import type { PlaybackCue } from "./playback-plan";
import { UnsupportedLanguageError } from "./provider-error";
import type { TranslateFailure } from "./provider-error";
import type { PublicSettings } from "./settings";
import type { TraceRequest } from "./trace";
import { planLookaheadCues } from "./tuning";

export const PAGE_STATUSES = [
  "disabled",
  "site-disabled",
  "not-configured",
  "no-video",
  "waiting",
  "source-error",
  "source-unavailable",
  "loading",
  "bilingual",
  "translation-only",
  "original",
  "error",
  "unsupported-language",
] as const;
export type PageStatus = (typeof PAGE_STATUSES)[number];

export type Reply<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: TranslateFailure };

export interface TranslateRequest {
  type: "translate";
  text: string;
  captionLanguage: Language;
  pageTitle: string;
  cacheOnly?: boolean;
  landing?: boolean;
}

export interface PrefetchRequest {
  type: "prefetch";
  captionLanguage: Language | null;
  pageTitle: string;
  time: number;
  rate: number;
  cues: readonly PlaybackCue[];
}

export interface PrefetchHoldRequest {
  type: "prefetch-hold";
  time: number;
}

export type ContentRequest =
  | { type: "settings" }
  | TranslateRequest
  | PrefetchRequest
  | PrefetchHoldRequest
  | TraceRequest
  | { type: "prefetch-pause" }
  | { type: "prefetch-resume" };

export interface ProviderCheckRequest {
  type: "models" | "test";
  settings: unknown;
}

export interface SettingsUpdated {
  type: "settings-updated";
  settings: PublicSettings;
}

export const requestType = (message: unknown): string | undefined => {
  if (message === null || typeof message !== "object" || !("type" in message)) {
    return undefined;
  }
  return typeof message.type === "string" ? message.type : undefined;
};

const isValidText = (value: unknown): value is string =>
  typeof value === "string" && Boolean(value.trim()) && value.length <= 5000;

const captionLanguageOf = (message: object): Language => {
  const captionLanguage =
    "captionLanguage" in message ? message.captionLanguage : undefined;
  const language =
    typeof captionLanguage === "string"
      ? supportedLanguage(captionLanguage)
      : null;
  if (!language) {
    throw new UnsupportedLanguageError();
  }
  return language;
};

const pageTitleOf = (message: object): string => {
  const pageTitle = "pageTitle" in message ? message.pageTitle : undefined;
  if (typeof pageTitle !== "string") {
    throw new TypeError(
      t(
        "页面标题无效。",
        "Invalid page title.",
        "頁面標題無效。",
        "ページタイトルが無効です。"
      )
    );
  }
  return pageTitle;
};

export const readTranslateRequest = (
  message: object
): TranslateRequest & { cacheOnly: boolean; landing: boolean } => {
  const text = "text" in message ? message.text : undefined;
  const cacheOnly = "cacheOnly" in message ? message.cacheOnly : undefined;
  const landing = "landing" in message ? message.landing : undefined;
  if (!isValidText(text)) {
    throw new Error(
      t(
        "字幕内容无效。",
        "Invalid subtitle text.",
        "字幕內容無效。",
        "字幕の内容が無効です。"
      )
    );
  }
  return {
    type: "translate",
    text,
    cacheOnly: cacheOnly === true,
    landing: landing === true,
    captionLanguage: captionLanguageOf(message),
    pageTitle: pageTitleOf(message),
  };
};

const isFiniteTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export const readHoldRequest = (message: object): PrefetchHoldRequest => {
  const time = "time" in message ? message.time : undefined;
  if (!isFiniteTime(time)) {
    throw new Error(
      t(
        "预加载字幕内容无效。",
        "Invalid subtitle prefetch data.",
        "預先載入的字幕內容無效。",
        "先読みした字幕の内容が無効です。"
      )
    );
  }
  return { type: "prefetch-hold", time };
};

export const readPrefetchRequest = (message: object): PrefetchRequest => {
  const time = "time" in message ? message.time : undefined;
  const rate = "rate" in message ? message.rate : undefined;
  const cues = "cues" in message ? message.cues : undefined;
  if (
    !isFiniteTime(time) ||
    !isFiniteTime(rate) ||
    rate === 0 ||
    !Array.isArray(cues)
  ) {
    throw new Error(
      t(
        "预加载字幕内容无效。",
        "Invalid subtitle prefetch data.",
        "預先載入的字幕內容無效。",
        "先読みした字幕の内容が無効です。"
      )
    );
  }
  if (cues.length > planLookaheadCues) {
    throw new Error(
      t(
        "预加载字幕内容无效。",
        "Invalid subtitle prefetch data.",
        "預先載入的字幕內容無效。",
        "先読みした字幕の内容が無効です。"
      )
    );
  }
  return {
    type: "prefetch",
    captionLanguage: cues.length ? captionLanguageOf(message) : null,
    pageTitle: cues.length ? pageTitleOf(message) : "",
    time,
    rate,
    cues: cues.map((cue: unknown): PlaybackCue => {
      if (cue === null || typeof cue !== "object") {
        throw new Error(
          t(
            "预加载字幕内容无效。",
            "Invalid subtitle prefetch data.",
            "預先載入的字幕內容無效。",
            "先読みした字幕の内容が無効です。"
          )
        );
      }
      const text = "text" in cue ? cue.text : undefined;
      const start = "start" in cue ? cue.start : undefined;
      const end = "end" in cue ? cue.end : undefined;
      if (
        !isValidText(text) ||
        !isFiniteTime(start) ||
        !isFiniteTime(end) ||
        end <= start
      ) {
        throw new Error(
          t(
            "预加载字幕内容无效。",
            "Invalid subtitle prefetch data.",
            "預先載入的字幕內容無效。",
            "先読みした字幕の内容が無効です。"
          )
        );
      }
      return { text, start, end };
    }),
  };
};
