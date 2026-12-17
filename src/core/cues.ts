export interface TimedCue {
  startTime: number;
  endTime: number;
  text: string;
}

export const cueLimit = 30_000;
export const cueTextLimit = 5000;

const isTimedCue = (value: unknown): value is TimedCue =>
  typeof value === "object" &&
  value !== null &&
  "startTime" in value &&
  "endTime" in value &&
  "text" in value &&
  typeof value.startTime === "number" &&
  typeof value.endTime === "number" &&
  Number.isFinite(value.startTime) &&
  Number.isFinite(value.endTime) &&
  value.startTime >= 0 &&
  value.endTime > value.startTime &&
  typeof value.text === "string" &&
  value.text.length <= cueTextLimit;

export const isValidCues = (value: unknown): value is TimedCue[] =>
  Array.isArray(value) && value.length <= cueLimit && value.every(isTimedCue);

export const copyCues = (cues: readonly TimedCue[]): TimedCue[] =>
  cues
    .map(({ startTime, endTime, text }) => ({ startTime, endTime, text }))
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
    .sort((a, b) => a.startTime - b.startTime);
