import { segmenterFor, subtitleDisplayLength } from "../shared/segmenter";
import type { TextRange } from "../shared/segmenter";
import { captionDisplayLimit, sentencePauseSeconds } from "../shared/tuning";
import type { TimedCue } from "./cues";

interface CaptionInput extends TimedCue {
  parts?: TimedCue[];
  wordTimed?: boolean;
}
interface TextSpan extends TimedCue {
  from: number;
  to: number;
  wordTimed: boolean;
}
const cjk =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const standalone = /^(?:♪[\s\S]*♪|\[[^\]]*\])$/u;

interface TimelineState {
  text: string;
  spans: TextSpan[];
  pauses: number[];
  stops: number[];
  cueStarts: number[];
}

const trimmedRange = (text: string): TextRange => ({
  from: text.length - text.trimStart().length,
  to: text.trimEnd().length,
});

const shouldInsertSpace = (text: string, firstPartText: string): boolean => {
  const lastChar = text.at(-1);
  return (
    lastChar !== undefined &&
    !/\s$/u.test(text) &&
    !/^\s/u.test(firstPartText) &&
    !(cjk.test(lastChar) && cjk.test(firstPartText[0] ?? ""))
  );
};

const appendPart = (
  part: TimedCue,
  wordTimed: boolean,
  automatic: boolean,
  state: TimelineState
): void => {
  const previous = state.spans.at(-1);
  const words = previous?.text.trim().split(/\s+/u).length ?? 0;
  const gap = previous ? part.startTime - previous.endTime : 0;
  const wordPause =
    automatic &&
    previous !== undefined &&
    previous.wordTimed &&
    wordTimed &&
    words === 1 &&
    part.startTime - previous.startTime >= 1.5;
  if (previous && (gap >= 0.8 || wordPause)) {
    state.pauses.push(state.text.length);
    if (wordPause) {
      previous.endTime = Math.min(previous.endTime, previous.startTime + 0.6);
    }
  }
  if (gap >= sentencePauseSeconds) {
    state.stops.push(state.text.length);
  }
  const from = state.text.length;
  state.text += part.text;
  if (part.text.trim()) {
    state.spans.push({ ...part, from, to: state.text.length, wordTimed });
  }
};

const collectTimeline = (
  events: readonly CaptionInput[],
  automatic: boolean
): TimelineState => {
  const state: TimelineState = {
    text: "",
    spans: [],
    pauses: [],
    stops: [],
    cueStarts: [],
  };
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    const parts = event.parts ?? [event];
    if (shouldInsertSpace(state.text, parts[0]?.text ?? "")) {
      state.text += " ";
    }
    if (
      index > 0 &&
      [event, events[index - 1]].some((cue) => standalone.test(cue.text.trim()))
    ) {
      state.stops.push(state.text.length);
    }
    state.cueStarts.push(state.text.length);
    const wordTimed = event.wordTimed === true;
    for (const part of parts) {
      appendPart(part, wordTimed, automatic, state);
    }
  }
  return state;
};

const interpolateTime = (span: TextSpan, position: number): number => {
  const left = span.from + span.text.length - span.text.trimStart().length;
  const right = span.to - (span.text.length - span.text.trimEnd().length);
  const ratio = Math.max(
    0,
    Math.min(1, (position - left) / Math.max(1, right - left))
  );
  return span.startTime + (span.endTime - span.startTime) * ratio;
};

const sliceSentenceCaptions = (
  text: string,
  spans: readonly TextSpan[],
  sentenceFrom: number,
  boundary: number,
  pieces: readonly TextRange[],
  initialSpanIndex: number
): { sentence: TimedCue[]; nextSpanIndex: number } => {
  const sentence: TimedCue[] = [];
  let pieceFrom = sentenceFrom;
  let spanIndex = initialSpanIndex;
  const splitPoints = [
    ...pieces.slice(1).map((piece) => sentenceFrom + piece.from),
    boundary,
  ];
  for (const to of splitPoints) {
    const raw = text.slice(pieceFrom, to);
    const content = raw.replaceAll(/\s+/gu, " ").trim();
    const first = pieceFrom + raw.length - raw.trimStart().length;
    const last = to - (raw.length - raw.trimEnd().length);
    while (spanIndex < spans.length && spans[spanIndex].to <= first) {
      spanIndex += 1;
    }
    const startSpan = spans.at(spanIndex);
    let endIndex = spanIndex;
    while (endIndex + 1 < spans.length && spans[endIndex + 1].from < last) {
      endIndex += 1;
    }
    const endSpan = spans.at(endIndex);
    if (content && startSpan !== undefined && endSpan !== undefined) {
      const startTime = interpolateTime(startSpan, first);
      const endTime = interpolateTime(endSpan, last);
      if (endTime > startTime) {
        sentence.push({ startTime, endTime, text: content });
      }
    }
    pieceFrom = to;
  }
  for (let index = 0; index + 1 < sentence.length; index += 1) {
    const caption = sentence[index];
    const next = sentence[index + 1];
    if (next.startTime > caption.startTime) {
      caption.endTime = next.startTime;
    }
  }
  return { sentence, nextSpanIndex: spanIndex };
};

export const subtitleCaptions = async (
  events: readonly CaptionInput[],
  language: string,
  automatic = false
): Promise<TimedCue[]> => {
  const segmenter = segmenterFor(language);
  const { text, spans, pauses, stops, cueStarts } = collectTimeline(
    events,
    automatic
  );
  const naturalStops = new Set(await segmenter.sentenceEnds(text));
  if (automatic || !naturalStops.size) {
    for (const pause of pauses) {
      naturalStops.add(pause);
    }
  }
  const boundaries = [...new Set([...naturalStops, ...stops, text.length])];
  // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
  boundaries.sort((a, b) => a - b);
  const sentenceRanges = boundaries.map((boundary, index) => ({
    from: index === 0 ? 0 : boundaries[index - 1],
    boundary,
  }));
  const captions: TimedCue[] = [];
  let spanIndex = 0;
  for (const { from, boundary } of sentenceRanges) {
    const starts = cueStarts
      .filter((at) => at > from && at < boundary)
      .map((at) => at - from);
    const sentenceText = text.slice(from, boundary);
    const sentenceRange = trimmedRange(sentenceText);
    const pieces =
      subtitleDisplayLength(
        sentenceText.slice(sentenceRange.from, sentenceRange.to)
      ) <= captionDisplayLimit
        ? [sentenceRange]
        : // oxlint-disable-next-line no-await-in-loop -- sentences are split one at a time, in order
          await segmenter.splitLongSentence(sentenceText, starts);
    const { sentence, nextSpanIndex } = sliceSentenceCaptions(
      text,
      spans,
      from,
      boundary,
      pieces,
      spanIndex
    );
    spanIndex = nextSpanIndex;
    captions.push(...sentence);
  }
  return captions;
};

export const authoredSubtitleCaptions = async (
  cues: readonly TimedCue[],
  language: string
): Promise<TimedCue[]> => {
  const chunks: (
    | { kind: "run"; cues: TimedCue[] }
    | { kind: "overlap"; cue: TimedCue }
  )[] = [];
  let run: TimedCue[] = [];
  let latestEnd = -Infinity;
  for (const [index, cue] of cues.entries()) {
    const overlapping =
      latestEnd > cue.startTime ||
      (cues[index + 1]?.startTime ?? Infinity) < cue.endTime;
    latestEnd = Math.max(latestEnd, cue.endTime);
    if (overlapping) {
      if (run.length > 0) {
        chunks.push({ kind: "run", cues: run });
        run = [];
      }
      chunks.push({
        kind: "overlap",
        cue: { ...cue, text: cue.text.replaceAll(/\s+/gu, " ").trim() },
      });
    } else {
      run.push(cue);
    }
  }
  if (run.length > 0) {
    chunks.push({ kind: "run", cues: run });
  }
  const captions: TimedCue[] = [];
  for (const chunk of chunks) {
    captions.push(
      ...(chunk.kind === "overlap"
        ? [chunk.cue]
        : // oxlint-disable-next-line no-await-in-loop -- runs are captioned one at a time, in order
          await subtitleCaptions(chunk.cues, language))
    );
  }
  return captions;
};
