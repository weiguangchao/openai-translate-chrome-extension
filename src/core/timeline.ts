import type { PlaybackCue } from "../shared/playback-plan";
import {
  behindGraceSeconds,
  planLookaheadCues,
  planLookaheadSeconds,
  segmentCaptions,
} from "../shared/tuning";
import type { TimedCue } from "./cues";

export type TimedCaption = Readonly<TimedCue> & { readonly segment: number };

const captionCache = new WeakMap<readonly TimedCue[], TimedCaption[]>();

export const timedCaptions = (
  cues: readonly TimedCue[]
): readonly TimedCaption[] => {
  const cached = captionCache.get(cues);
  if (cached) {
    return cached;
  }
  const captions = cues
    .filter((cue) => cue.text)
    .map((cue, index) => ({
      ...cue,
      segment: Math.floor(index / segmentCaptions),
    }));
  captionCache.set(cues, captions);
  return captions;
};

const activeAt = <T extends TimedCue>(cues: readonly T[], at: number): T[] =>
  cues.filter(
    (cue) => cue.startTime <= at && at < cue.endTime && cue.text.length > 0
  );

const joinedText = (cues: readonly TimedCue[]): string =>
  cues
    .map((cue) => cue.text)
    .join("\n")
    .trim();

export const captionAt = (cues: readonly TimedCue[], time: number): string =>
  joinedText(activeAt(cues, time));

export const playbackCues = (
  captions: readonly TimedCaption[],
  time: number
): PlaybackCue[] => {
  const first = captions.findIndex(
    (caption) => caption.endTime > time - behindGraceSeconds
  );
  if (first === -1) {
    return [];
  }
  const horizon = time + planLookaheadSeconds;
  const pool = captions
    .slice(first)
    .filter(
      (caption) =>
        caption.endTime > time - behindGraceSeconds &&
        caption.startTime < horizon
    )
    .slice(0, planLookaheadCues);
  if (!pool.length) {
    return [];
  }
  const points = [
    ...new Set([
      time,
      ...pool.flatMap((caption) => [caption.startTime, caption.endTime]),
    ]),
  ]
    .filter((at) => at <= horizon)
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
    .sort((left, right) => left - right);
  const units: PlaybackCue[] = [];
  for (let index = 0; index < points.length; index += 1) {
    const at = points[index];
    const active = activeAt(pool, at);
    const text = joinedText(active);
    if (!text) {
      continue;
    }
    const next =
      points[index + 1] ?? Math.max(...active.map((cue) => cue.endTime));
    const end = Math.min(next, ...active.map((cue) => cue.endTime));
    const start = at;
    const previous = units.at(-1);
    if (previous && previous.end === start && previous.text === text) {
      units[units.length - 1] = {
        ...previous,
        end: Math.max(previous.end, end),
      };
      continue;
    }
    if (end <= time - behindGraceSeconds) {
      continue;
    }
    units.push({ text, start, end });
    if (units.length >= planLookaheadCues) {
      break;
    }
  }
  return units;
};
