export interface TimedCue {
  startTime: number;
  endTime: number;
  text: string;
}

export const cueLimit = 30000;
export const cueTextLimit = 5000;

function isTimedCue(value: unknown): value is TimedCue {
  return (
    typeof value === 'object' &&
    value !== null &&
    'startTime' in value &&
    'endTime' in value &&
    'text' in value &&
    typeof value.startTime === 'number' &&
    typeof value.endTime === 'number' &&
    Number.isFinite(value.startTime) &&
    Number.isFinite(value.endTime) &&
    value.startTime >= 0 &&
    value.endTime > value.startTime &&
    typeof value.text === 'string' &&
    value.text.length <= cueTextLimit
  );
}

export function isValidCues(value: unknown): value is TimedCue[] {
  return Array.isArray(value) && value.length <= cueLimit && value.every(isTimedCue);
}

export function copyCues(cues: readonly TimedCue[]): TimedCue[] {
  return cues
    .map(({ startTime, endTime, text }) => ({ startTime, endTime, text }))
    .sort((a, b) => a.startTime - b.startTime);
}
