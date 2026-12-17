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
  return [
    ...second.content.matchAll(
      /^\[\[p\d+\]\]\n(?<text>[\s\S]*?)(?=^\[\[(?:p\d+|source_end)\]\]$)/gmu
    ),
  ].map((match) => required(match.groups?.text, "caption text").trim());
};

export const providerReply = (
  texts: string[],
  translate: (text: string) => string
): Response =>
  Response.json({
    choices: [
      {
        message: {
          content: texts
            .map((text, index) => `[[p${index}]]\n${translate(text)}`)
            .join("\n"),
        },
      },
    ],
  });

export const translationReply = (
  content: string,
  envelope = true
): Response => {
  const body = envelope ? `[[p0]]\n${content}` : content;
  return Response.json({ choices: [{ message: { content: body } }] });
};
