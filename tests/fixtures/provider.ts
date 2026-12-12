import type { PlaybackCue } from '../../src/shared/playback-plan';
import { bodyText, parseJson } from './assert';

export function prefetchItems(texts: readonly string[], startAt = 0): PlaybackCue[] {
  return texts.map((text, index) => {
    const start = startAt + index * 4;
    return { text, start, end: start + 4 };
  });
}

export function packedCues(texts: readonly string[], start = 5): PlaybackCue[] {
  return texts.map((text, index) => {
    const at = start + index * 0.5;
    return { text, start: at, end: at + 0.5 };
  });
}

export function requestedTexts(init: RequestInit): string[] {
  const parsed = parseJson(bodyText(init));
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('messages' in parsed) ||
    !Array.isArray(parsed.messages)
  )
    throw new Error('Expected messages array');
  const second: unknown = parsed.messages[1];
  if (
    !second ||
    typeof second !== 'object' ||
    !('content' in second) ||
    typeof second.content !== 'string'
  )
    throw new Error('Expected user message content');
  return [
    ...second.content.matchAll(/^\[\[p\d+\]\]\n([\s\S]*?)(?=^\[\[(?:p\d+|source_end)\]\]$)/gm),
  ].map((match) => match[1].trim());
}

export function providerReply(texts: string[], translate: (text: string) => string): Response {
  return Response.json({
    choices: [
      {
        message: {
          content: texts.map((text, index) => `[[p${index}]]\n${translate(text)}`).join('\n'),
        },
      },
    ],
  });
}

export function translationReply(content: string, envelope = true): Response {
  if (envelope) content = `[[p0]]\n${content}`;
  return Response.json({ choices: [{ message: { content } }] });
}
