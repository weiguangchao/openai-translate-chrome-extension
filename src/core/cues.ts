export interface TimedCue {
  startTime: number;
  endTime: number;
  text: string;
}

export interface CaptionInput extends TimedCue {
  parts?: TimedCue[];
  wordTimed?: boolean;
}

export const cueLimit = 30000;
export const cueTextLimit = 5000;

function validCue(cue: unknown): cue is TimedCue {
  const item = cue as TimedCue | null;
  return Boolean(
    item &&
    Number.isFinite(item.startTime) &&
    Number.isFinite(item.endTime) &&
    item.startTime >= 0 &&
    item.endTime > item.startTime &&
    typeof item.text === 'string' &&
    item.text.length <= cueTextLimit,
  );
}

function validCueList(value: unknown, limit: number): value is TimedCue[] {
  return Array.isArray(value) && value.length <= limit && value.every(validCue);
}

export function validCues(value: unknown): value is TimedCue[] {
  return validCueList(value, cueLimit);
}

export function validCaptionInputs(value: unknown): value is CaptionInput[] {
  return (
    Array.isArray(value) &&
    value.length <= cueLimit &&
    value.every((cue: CaptionInput) => {
      if (!validCue(cue)) return false;
      if (cue.parts !== undefined && !validCueList(cue.parts, cueTextLimit)) return false;
      if (cue.wordTimed !== undefined && typeof cue.wordTimed !== 'boolean') return false;
      return true;
    })
  );
}

export function copyCues(cues: readonly TimedCue[]): TimedCue[] {
  return cues
    .map(({ startTime, endTime, text }) => ({ startTime, endTime, text }))
    .sort((a, b) => a.startTime - b.startTime);
}

export function copyCaptionInputs(cues: readonly CaptionInput[]): CaptionInput[] {
  return cues
    .map(({ startTime, endTime, text, parts, wordTimed }) => ({
      startTime,
      endTime,
      text,
      ...(parts
        ? {
            parts: parts.map((part) => ({
              startTime: part.startTime,
              endTime: part.endTime,
              text: part.text,
            })),
          }
        : {}),
      ...(wordTimed !== undefined ? { wordTimed } : {}),
    }))
    .sort((a, b) => a.startTime - b.startTime);
}
