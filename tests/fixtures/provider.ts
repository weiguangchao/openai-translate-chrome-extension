import type { PlaybackCue } from "../../src/shared/playback-plan";
import { bodyText, parseJson, required } from "./assert";

export const prefetchItems = (
  texts: readonly string[],
  startAt = 0
): PlaybackCue[] =>
  texts.map((text, index) => {
    const start = startAt + index * 4;
    return { text, start, end: start + 4 };
  });

export const packedCues = (
  texts: readonly string[],
  start = 5
): PlaybackCue[] =>
  texts.map((text, index) => {
    const at = start + index * 0.5;
    return { text, start: at, end: at + 0.5 };
  });

export const requestedTexts = (init: RequestInit): string[] => {
  const parsed = parseJson(bodyText(init));
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    !("messages" in parsed) ||
    !Array.isArray(parsed.messages)
  ) {
    throw new Error("Expected messages array");
  }
  const second: unknown = parsed.messages[1];
  if (
    second === null ||
    typeof second !== "object" ||
    !("content" in second) ||
    typeof second.content !== "string"
  ) {
    throw new Error("Expected user message content");
  }
  const payload = second.content
    .replace(/^Translate to [^:]+:\n\n/u, "")
    .trim();
  if (payload.startsWith("{")) {
    const parsedBatch: unknown = JSON.parse(payload);
    if (
      parsedBatch !== null &&
      typeof parsedBatch === "object" &&
      !Array.isArray(parsedBatch)
    ) {
      return (
        Object.entries(parsedBatch)
          // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
          .sort(([left], [right]) => Number(left) - Number(right))
          .map(([, text]) =>
            required(
              typeof text === "string" ? text : undefined,
              "caption text"
            )
          )
      );
    }
  }
  return [payload];
};

export const providerReply = (
  texts: string[],
  translate: (text: string) => string
): Response =>
  Response.json({
    choices: [
      {
        message: {
          content:
            texts.length === 1
              ? translate(texts[0])
              : JSON.stringify(
                  Object.fromEntries(
                    texts.map((text, index) => [String(index), translate(text)])
                  )
                ),
        },
      },
    ],
  });

export const translationReply = (content: string): Response =>
  Response.json({ choices: [{ message: { content } }] });
