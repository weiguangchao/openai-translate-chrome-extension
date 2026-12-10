import type { TimedCue } from '../../core/cues';
import { authoredSubtitleCaptions, subtitleCaptions } from '../../core/sentences';
import { readYoutubeCues, type YoutubeCaptionKind } from './raw-captions';

export type { YoutubeCaptionKind };

export async function parseYoutubeCaptions(
  value: unknown,
  kind: YoutubeCaptionKind,
  language: string,
): Promise<TimedCue[]> {
  const cues = readYoutubeCues(value, kind);
  return kind === 'authored'
    ? authoredSubtitleCaptions(cues, language)
    : subtitleCaptions(cues, language, true);
}
