import { captionDisplayLimit } from "../tuning";
import { subtitleDisplayLength } from "./width";

export interface TextRange {
  readonly from: number;
  readonly to: number;
}

export interface LanguageSegmenter {
  sentenceEnds: (text: string) => Promise<readonly number[]>;
  splitLongSentence: (
    text: string,
    cueBreaks?: readonly number[]
  ) => Promise<readonly TextRange[]>;
}

export interface WordBreak {
  readonly at: number;
  readonly cost: number;
}

export interface BreakRules {
  clauseBreaks: (text: string) => number[];
  wordBreaks: (text: string) => WordBreak[];
}

const minClauseColumns = 12;
const lineCost = 1000;
const overflowCost = 100_000;
const balanceCost = 4;

const trimmed = (text: string, from: number, to: number): TextRange => {
  let start = from;
  let end = to;
  while (start < end && /\s/u.test(text[start])) {
    start += 1;
  }
  while (end > start && /\s/u.test(text[end - 1])) {
    end -= 1;
  }
  return { from: start, to: end };
};

const width = (text: string, range: TextRange): number =>
  subtitleDisplayLength(text.slice(range.from, range.to));

const cut = (
  text: string,
  range: TextRange,
  breaks: readonly number[]
): TextRange[] => {
  const lines: TextRange[] = [];
  let { from } = range;
  for (const at of [...breaks, range.to]) {
    const line = trimmed(text, from, at);
    if (line.to > line.from) {
      lines.push(line);
    }
    from = at;
  }
  return lines;
};

const clauses = (
  text: string,
  range: TextRange,
  breaks: readonly number[]
): TextRange[] => {
  const inside = [...new Set(breaks)]
    .filter((at) => at > range.from && at < range.to)
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
    .sort((a, b) => a - b);
  const kept: number[] = [];
  let { from } = range;
  for (const [index, at] of inside.entries()) {
    const next = inside[index + 1] ?? range.to;
    if (
      width(text, trimmed(text, from, at)) >= minClauseColumns &&
      width(text, trimmed(text, at, next)) >= minClauseColumns
    ) {
      kept.push(at);
      from = at;
    }
  }
  return cut(text, range, kept);
};

const fewestPieces = (
  text: string,
  range: TextRange,
  candidates: readonly WordBreak[]
): number[] => {
  const points = [
    { at: range.from, cost: 0 },
    ...candidates.filter(
      (point) => point.at > range.from && point.at < range.to
    ),
    { at: range.to, cost: 0 },
  ];
  const target =
    width(text, range) / Math.ceil(width(text, range) / captionDisplayLimit);
  const best = [0];
  const previous = [0];
  for (let end = 1; end < points.length; end += 1) {
    best[end] = Infinity;
    for (let start = end - 1; start >= 0; start -= 1) {
      const columns = width(
        text,
        trimmed(text, points[start].at, points[end].at)
      );
      if (columns > captionDisplayLimit && start < end - 1) {
        break;
      }
      const cost =
        best[start] +
        lineCost +
        Math.max(0, columns - captionDisplayLimit) * overflowCost +
        balanceCost * ((columns - target) / captionDisplayLimit) ** 2 +
        (end < points.length - 1 ? points[end].cost : 0);
      if (cost < best[end]) {
        best[end] = cost;
        previous[end] = start;
      }
    }
  }
  const breaks: number[] = [];
  for (let end = previous[points.length - 1]; end > 0; end = previous[end]) {
    breaks.unshift(points[end].at);
  }
  return breaks;
};

export const fitCaptions = (
  text: string,
  rules: BreakRules,
  cueBreaks: readonly number[] = []
): TextRange[] => {
  const range = trimmed(text, 0, text.length);
  if (range.to === range.from) {
    return [];
  }
  if (width(text, range) <= captionDisplayLimit) {
    return [range];
  }
  const words = rules.wordBreaks(text);
  const pieces = clauses(text, range, [
    ...rules.clauseBreaks(text),
    ...cueBreaks,
  ]).flatMap((clause) =>
    width(text, clause) > captionDisplayLimit
      ? cut(text, clause, fewestPieces(text, clause, words))
      : [clause]
  );
  const joins = pieces.slice(1).map((piece) => ({ at: piece.from, cost: 0 }));
  return cut(text, range, fewestPieces(text, range, joins));
};
