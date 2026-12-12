import { readProviderKind } from './caption-translation';
import { t } from './i18n';
import { supportedLanguage, type Language } from './languages';
import type { ProviderKind } from './settings';
export const TRACE_ATTRIBUTE = 'data-subline-trace';
export const TRACE_REFRESH_ATTRIBUTE = 'data-subline-trace-refresh';
export const TRACE_WORKER_ATTRIBUTE = 'data-subline-trace-worker';
export const TRACE_PREFIX = '[subline] ';
export const TRACE_TEXT_LIMIT = 40;

export type ViewState = 'empty' | 'loading' | 'ready' | 'timeout' | 'error';
const VIEW_STATES: readonly string[] = ['empty', 'loading', 'ready', 'timeout', 'error'];

export interface TraceRequest {
  type: 'trace';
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
  language?: Language;
  targetLanguage?: string;
  provider?: ProviderKind;
}

export type TraceEvent = Record<string, string | number | boolean | null>;

export function printTrace(event: TraceEvent): void {
  console.debug(TRACE_PREFIX + JSON.stringify(event));
}

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function readTraceRequest(message: object): TraceEvent {
  const run = 'run' in message ? message.run : undefined;
  const time = 'time' in message ? message.time : undefined;
  const paused = 'paused' in message ? message.paused : undefined;
  const seeking = 'seeking' in message ? message.seeking : undefined;
  const state = 'state' in message ? message.state : undefined;
  const cue = 'cue' in message ? message.cue : undefined;
  const start = 'start' in message ? message.start : undefined;
  const end = 'end' in message ? message.end : undefined;
  const segment = 'segment' in message ? message.segment : undefined;
  const text = 'text' in message ? message.text : undefined;
  if (
    typeof run !== 'string' ||
    !run ||
    run.length > 64 ||
    !isFiniteNonNegative(time) ||
    typeof paused !== 'boolean' ||
    typeof seeking !== 'boolean' ||
    typeof state !== 'string' ||
    !VIEW_STATES.includes(state)
  )
    throw new Error(
      t('调试事件无效。', 'Invalid debug event.', '偵錯事件無效。', 'デバッグイベントが無効です。'),
    );
  const event: TraceEvent = { run, t: time, state, paused, seeking };
  if (typeof cue === 'number' && Number.isSafeInteger(cue) && cue >= 0) event.cue = cue;
  if (isFiniteNonNegative(start)) event.start = start;
  if (isFiniteNonNegative(end)) event.end = end;
  if (typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0)
    event.seg = segment;
  if (typeof text === 'string' && text) event.text = text.slice(0, TRACE_TEXT_LIMIT);
  if ('language' in message && typeof message.language === 'string') {
    const language = supportedLanguage(message.language);
    if (language) event.language = language;
  }
  if ('targetLanguage' in message && typeof message.targetLanguage === 'string') {
    const language = supportedLanguage(message.targetLanguage);
    if (language) event.targetLanguage = language;
  }
  if ('provider' in message) {
    const provider = readProviderKind(message.provider);
    if (provider) event.provider = provider;
  }
  return event;
}
