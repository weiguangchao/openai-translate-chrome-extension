import { t } from './i18n';
import { supportedLanguage, type Language } from './languages';
import { UnsupportedLanguageError } from './provider-error';
import { planLookaheadCues } from './tuning';
import type { PlaybackCue } from './playback-plan';
import type { TranslateFailure } from './provider-error';
import type { PublicSettings } from './settings';
import type { TraceRequest } from './trace';

export const PAGE_STATUSES = [
  'disabled',
  'site-disabled',
  'not-configured',
  'no-video',
  'waiting',
  'source-error',
  'source-unavailable',
  'loading',
  'bilingual',
  'translation-only',
  'original',
  'error',
  'unsupported-language',
] as const;
export type PageStatus = (typeof PAGE_STATUSES)[number];

export type Reply<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: TranslateFailure };

export interface TranslateRequest {
  type: 'translate';
  text: string;
  captionLanguage: Language;
  pageTitle: string;
  cacheOnly?: boolean;
  landing?: boolean;
}

export interface PrefetchRequest {
  type: 'prefetch';
  captionLanguage: Language | null;
  pageTitle: string;
  time: number;
  rate: number;
  cues: readonly PlaybackCue[];
}

export interface PrefetchHoldRequest {
  type: 'prefetch-hold';
  time: number;
}

export type ContentRequest =
  | { type: 'settings' }
  | TranslateRequest
  | PrefetchRequest
  | PrefetchHoldRequest
  | TraceRequest
  | { type: 'prefetch-pause' }
  | { type: 'prefetch-resume' };

export interface ProviderCheckRequest {
  type: 'models' | 'test';
  settings: unknown;
}

export interface SettingsUpdated {
  type: 'settings-updated';
  settings: PublicSettings;
}

export function requestType(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || !('type' in message)) return;
  return typeof message.type === 'string' ? message.type : undefined;
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= 5000;
}

function captionLanguageOf(message: object): Language {
  const { captionLanguage } = message as Record<string, unknown>;
  const language = typeof captionLanguage === 'string' ? supportedLanguage(captionLanguage) : null;
  if (!language) throw new UnsupportedLanguageError();
  return language;
}

function pageTitleOf(message: object): string {
  const { pageTitle } = message as Record<string, unknown>;
  if (typeof pageTitle !== 'string')
    throw new Error(
      t('页面标题无效。', 'Invalid page title.', '頁面標題無效。', 'ページタイトルが無効です。'),
    );
  return pageTitle;
}

export function readTranslateRequest(
  message: object,
): TranslateRequest & { cacheOnly: boolean; landing: boolean } {
  const { text, cacheOnly, landing } = message as Record<string, unknown>;
  if (!validText(text))
    throw new Error(
      t('字幕内容无效。', 'Invalid subtitle text.', '字幕內容無效。', '字幕の内容が無効です。'),
    );
  return {
    type: 'translate',
    text,
    cacheOnly: cacheOnly === true,
    landing: landing === true,
    captionLanguage: captionLanguageOf(message),
    pageTitle: pageTitleOf(message),
  };
}

function finiteTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function readHoldRequest(message: object): PrefetchHoldRequest {
  const { time } = message as Record<string, unknown>;
  if (!finiteTime(time))
    throw new Error(
      t(
        '预加载字幕内容无效。',
        'Invalid subtitle prefetch data.',
        '預先載入的字幕內容無效。',
        '先読みした字幕の内容が無効です。',
      ),
    );
  return { type: 'prefetch-hold', time };
}

export function readPrefetchRequest(message: object): PrefetchRequest {
  const { time, rate, cues } = message as Record<string, unknown>;
  if (!finiteTime(time) || !finiteTime(rate) || rate === 0 || !Array.isArray(cues))
    throw new Error(
      t(
        '预加载字幕内容无效。',
        'Invalid subtitle prefetch data.',
        '預先載入的字幕內容無效。',
        '先読みした字幕の内容が無効です。',
      ),
    );
  if (cues.length > planLookaheadCues)
    throw new Error(
      t(
        '预加载字幕内容无效。',
        'Invalid subtitle prefetch data.',
        '預先載入的字幕內容無效。',
        '先読みした字幕の内容が無効です。',
      ),
    );
  return {
    type: 'prefetch',
    captionLanguage: cues.length ? captionLanguageOf(message) : null,
    pageTitle: cues.length ? pageTitleOf(message) : '',
    time,
    rate,
    cues: cues.map((cue: unknown): PlaybackCue => {
      if (!cue || typeof cue !== 'object')
        throw new Error(
          t(
            '预加载字幕内容无效。',
            'Invalid subtitle prefetch data.',
            '預先載入的字幕內容無效。',
            '先読みした字幕の内容が無効です。',
          ),
        );
      const { text, start, end } = cue as Record<string, unknown>;
      if (!validText(text) || !finiteTime(start) || !finiteTime(end) || end <= start)
        throw new Error(
          t(
            '预加载字幕内容无效。',
            'Invalid subtitle prefetch data.',
            '預先載入的字幕內容無效。',
            '先読みした字幕の内容が無効です。',
          ),
        );
      return { text, start, end };
    }),
  };
}
