import { cueLimit, cueTextLimit } from "./cues";
import type { TimedCue } from "./cues";

export interface SubtitleFile {
  url: string;
  offset: number;
}

const timestamp = (value: string): number => {
  if (!/^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}$/u.test(value)) {
    return Number.NaN;
  }
  const parts = value.split(":").map(Number);
  const seconds = parts.at(-1);
  const minutes = parts.at(-2);
  if (
    seconds === undefined ||
    minutes === undefined ||
    seconds >= 60 ||
    minutes >= 60
  ) {
    return Number.NaN;
  }
  return parts.reduce((total, part) => total * 60 + part, 0);
};

export const parseWebVtt = (value: string, offset = 0): TimedCue[] => {
  const text = value.replace(/^\uFEFF/u, "").replaceAll(/\r\n?/gu, "\n");
  if (!/^WEBVTT(?:[ \t\n]|$)/u.test(text)) {
    throw new Error("Invalid WebVTT");
  }
  const cues: TimedCue[] = [];
  for (const block of text.split(/\n[ \t]*\n/u).slice(1)) {
    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/u.test(block)) {
      continue;
    }
    const lines = block.trim().split("\n");
    const index = lines[0]?.includes("-->") ? 0 : 1;
    const timing = /^(?<start>\S+)\s+-->\s+(?<end>\S+)(?:[ \t].*)?$/u.exec(
      lines[index]
    );
    if (!timing) {
      continue;
    }
    const startTime = timestamp(timing[1]) + offset;
    const endTime = timestamp(timing[2]) + offset;
    const raw = lines
      .slice(index + 1)
      .join("\n")
      .replaceAll(/<[^>]*>/gu, "");
    const entities: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      nbsp: " ",
      lrm: "\u200E",
      rlm: "\u200F",
    };
    const cueText = raw
      .replaceAll(
        /&(?<entity>amp|lt|gt|nbsp|lrm|rlm);/gu,
        (match, entity: string) => entities[entity] ?? match
      )
      .trim();
    if (
      Number.isFinite(startTime) &&
      startTime >= 0 &&
      endTime > startTime &&
      cueText &&
      cueText.length <= cueTextLimit
    ) {
      cues.push({ startTime, endTime, text: cueText });
    }
    if (cues.length > cueLimit) {
      throw new Error("Caption track too large");
    }
  }
  return cues;
};

export const fetchSubtitleText = async (
  url: string,
  signal: AbortSignal
): Promise<string> => {
  const response = await fetch(url, {
    credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (
    !response.ok ||
    Number(response.headers.get("content-length")) > 4_000_000
  ) {
    throw new Error("Subtitle resource unavailable");
  }
  const text = await response.text();
  if (text.length > 4_000_000) {
    throw new Error("Subtitle resource too large");
  }
  return text;
};

export const loadWebVtt = async (
  files: readonly SubtitleFile[],
  signal: AbortSignal
): Promise<TimedCue[]> => {
  const results: TimedCue[][] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, files.length) }, async () => {
      while (next < files.length) {
        const index = next;
        next += 1;
        const file = files[index];
        // oxlint-disable-next-line eslint/no-await-in-loop -- bounded worker pool fetches sequentially per worker
        const subtitleText = await fetchSubtitleText(file.url, signal);
        results[index] = parseWebVtt(subtitleText, file.offset);
      }
    })
  );
  const cues = results
    .flat()
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
    .sort((a, b) => a.startTime - b.startTime || a.endTime - b.endTime);
  if (cues.length > cueLimit) {
    throw new Error("Caption track too large");
  }
  return cues.filter(
    (cue, index) =>
      !index ||
      cue.startTime !== cues[index - 1].startTime ||
      cue.endTime !== cues[index - 1].endTime ||
      cue.text !== cues[index - 1].text
  );
};
