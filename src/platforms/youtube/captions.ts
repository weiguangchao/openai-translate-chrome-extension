import type { TimedCue } from "../../core/cues";
import {
  authoredSubtitleCaptions,
  subtitleCaptions,
} from "../../core/sentences";

export type YoutubeCaptionKind = "authored" | "asr";

interface Segment {
  utf8: string;
  tOffsetMs?: number;
}
interface CaptionEvent extends TimedCue {
  segments: Segment[];
}

const clean = (text: string) => text.replaceAll("\u200B", "");

const readSegments = (value: unknown): Segment[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  const raw: readonly unknown[] = value;
  const segments: Segment[] = [];
  for (const item of raw) {
    if (
      item === null ||
      typeof item !== "object" ||
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- YouTube json3 segment property name is literally "utf8"
      !("utf8" in item) ||
      typeof item.utf8 !== "string"
    ) {
      continue;
    }
    const offset =
      "tOffsetMs" in item && typeof item.tOffsetMs === "number"
        ? item.tOffsetMs
        : undefined;
    segments.push(
      offset === undefined
        ? { utf8: item.utf8 }
        : { utf8: item.utf8, tOffsetMs: offset }
    );
  }
  return segments;
};

const readCaptionEvent = (event: unknown): CaptionEvent | null => {
  if (
    event === null ||
    typeof event !== "object" ||
    !("segs" in event) ||
    !Array.isArray(event.segs) ||
    !("tStartMs" in event) ||
    typeof event.tStartMs !== "number" ||
    !Number.isFinite(event.tStartMs) ||
    !("dDurationMs" in event) ||
    typeof event.dDurationMs !== "number" ||
    !Number.isFinite(event.dDurationMs)
  ) {
    return null;
  }
  const segments = readSegments(event.segs);
  const text = clean(segments.map((segment) => segment.utf8).join(""))
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .trim();
  if (!text || text.length > 5000) {
    return null;
  }
  const startTime = event.tStartMs / 1000;
  const endTime = startTime + event.dDurationMs / 1000;
  if (startTime < 0 || endTime <= startTime) {
    return null;
  }
  return { startTime, endTime, text, segments };
};

const readEvents = (value: unknown): CaptionEvent[] => {
  if (
    value === null ||
    typeof value !== "object" ||
    !("events" in value) ||
    !Array.isArray(value.events)
  ) {
    return [];
  }
  const events: readonly unknown[] = value.events;
  const cues: CaptionEvent[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    const parsed = readCaptionEvent(event);
    if (!parsed) {
      continue;
    }
    const key = JSON.stringify([parsed.startTime, parsed.endTime, parsed.text]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    cues.push(parsed);
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
  return cues.sort((a, b) => a.startTime - b.startTime).slice(0, 30_000);
};

const timedParts = (event: CaptionEvent, endTime: number): TimedCue[] => {
  const parts: TimedCue[] = [];
  for (const segment of event.segments) {
    const text = clean(segment.utf8);
    const offset = segment.tOffsetMs;
    const timestamp = event.startTime + (offset ?? Number.NaN) / 1000;
    const startTime =
      Number.isFinite(timestamp) &&
      timestamp >= event.startTime &&
      timestamp < endTime
        ? timestamp
        : undefined;
    const previous = parts.at(-1);
    if (!previous) {
      parts.push({ text, startTime: startTime ?? event.startTime, endTime });
    } else if (
      startTime !== undefined &&
      startTime > previous.startTime &&
      startTime < endTime
    ) {
      previous.endTime = startTime;
      parts.push({ text, startTime, endTime });
    } else {
      previous.text += text;
    }
  }
  return parts;
};

export const parseYoutubeCaptions = async (
  value: unknown,
  kind: YoutubeCaptionKind,
  language: string
): Promise<TimedCue[]> => {
  const events = readEvents(value);
  const grouped: CaptionEvent[] = [];
  for (const event of events) {
    const previous = grouped.at(-1);
    if (kind === "authored" && previous?.startTime === event.startTime) {
      if (previous.text !== event.text) {
        previous.text += ` ${event.text}`;
      }
      previous.endTime = Math.max(previous.endTime, event.endTime);
      previous.segments = [{ utf8: previous.text }];
    } else {
      grouped.push(event);
    }
  }
  const cues = grouped.flatMap((event, index) => {
    const endTime =
      kind === "asr"
        ? Math.min(event.endTime, grouped[index + 1]?.startTime ?? Infinity)
        : event.endTime;
    if (endTime <= event.startTime) {
      return [];
    }
    const parts = timedParts(event, endTime);
    return [
      {
        ...event,
        endTime,
        parts,
        wordTimed:
          parts.length > 1 ||
          event.segments.some((segment) => Number.isFinite(segment.tOffsetMs)),
      },
    ];
  });
  if (kind === "authored") {
    const authored = await authoredSubtitleCaptions(cues, language);
    return authored.map(({ startTime, endTime, text }) => ({
      startTime,
      endTime,
      text,
    }));
  }
  return await subtitleCaptions(cues, language, true);
};
