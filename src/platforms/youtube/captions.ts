import type { TimedCue } from '../../core/cues';
import { authoredSubtitleCaptions, subtitleCaptions } from '../../core/sentences';

export type YoutubeCaptionKind = 'authored' | 'asr';

interface Segment {
  utf8: string;
  tOffsetMs?: number;
}
interface CaptionEvent extends TimedCue {
  segments: Segment[];
}

const clean = (text: string) => text.replace(/\u200b/g, '');

function readSegments(value: unknown): Segment[] {
  if (!Array.isArray(value)) return [];
  const raw: readonly unknown[] = value;
  const segments: Segment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || !('utf8' in item) || typeof item.utf8 !== 'string')
      continue;
    const offset =
      'tOffsetMs' in item && typeof item.tOffsetMs === 'number' ? item.tOffsetMs : undefined;
    segments.push(
      offset === undefined ? { utf8: item.utf8 } : { utf8: item.utf8, tOffsetMs: offset },
    );
  }
  return segments;
}

function readEvents(value: unknown): CaptionEvent[] {
  if (!value || typeof value !== 'object' || !('events' in value) || !Array.isArray(value.events))
    return [];
  const events: readonly unknown[] = value.events;
  const cues: CaptionEvent[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (
      !event ||
      typeof event !== 'object' ||
      !('segs' in event) ||
      !Array.isArray(event.segs) ||
      !('tStartMs' in event) ||
      typeof event.tStartMs !== 'number' ||
      !Number.isFinite(event.tStartMs)
    )
      continue;
    const segments = readSegments(event.segs);
    const text = clean(segments.map((segment) => segment.utf8).join(''))
      .split('\n')
      .map((line) => line.trim())
      .join('\n')
      .trim();
    if (
      !text ||
      text.length > 5000 ||
      !('dDurationMs' in event) ||
      typeof event.dDurationMs !== 'number' ||
      !Number.isFinite(event.dDurationMs)
    )
      continue;
    const startTime = event.tStartMs / 1000;
    const endTime = startTime + event.dDurationMs / 1000;
    if (startTime < 0 || endTime <= startTime) continue;
    const key = JSON.stringify([startTime, endTime, text]);
    if (seen.has(key)) continue;
    seen.add(key);
    cues.push({ startTime, endTime, text, segments });
  }
  return cues.sort((a, b) => a.startTime - b.startTime).slice(0, 30000);
}

function timedParts(event: CaptionEvent, endTime: number): TimedCue[] {
  const parts: TimedCue[] = [];
  for (const segment of event.segments) {
    const text = clean(segment.utf8);
    const offset = segment.tOffsetMs;
    const timestamp = event.startTime + (offset ?? NaN) / 1000;
    const startTime =
      Number.isFinite(timestamp) && timestamp >= event.startTime && timestamp < endTime
        ? timestamp
        : undefined;
    const previous = parts.at(-1);
    if (!previous) {
      parts.push({ text, startTime: startTime ?? event.startTime, endTime });
    } else if (startTime !== undefined && startTime > previous.startTime && startTime < endTime) {
      previous.endTime = startTime;
      parts.push({ text, startTime, endTime });
    } else previous.text += text;
  }
  return parts;
}

export async function parseYoutubeCaptions(
  value: unknown,
  kind: YoutubeCaptionKind,
  language: string,
): Promise<TimedCue[]> {
  const events = readEvents(value);
  const grouped: CaptionEvent[] = [];
  for (const event of events) {
    const previous = grouped.at(-1);
    if (kind === 'authored' && previous?.startTime === event.startTime) {
      if (previous.text !== event.text) previous.text += ` ${event.text}`;
      previous.endTime = Math.max(previous.endTime, event.endTime);
      previous.segments = [{ utf8: previous.text }];
    } else grouped.push(event);
  }
  const cues = grouped.flatMap((event, index) => {
    const endTime =
      kind === 'asr'
        ? Math.min(event.endTime, grouped[index + 1]?.startTime ?? Infinity)
        : event.endTime;
    if (endTime <= event.startTime) return [];
    const parts = timedParts(event, endTime);
    return [
      {
        ...event,
        endTime,
        parts,
        wordTimed:
          parts.length > 1 || event.segments.some((segment) => Number.isFinite(segment.tOffsetMs)),
      },
    ];
  });
  return kind === 'authored'
    ? (await authoredSubtitleCaptions(cues, language)).map(({ startTime, endTime, text }) => ({
        startTime,
        endTime,
        text,
      }))
    : subtitleCaptions(cues, language, true);
}
