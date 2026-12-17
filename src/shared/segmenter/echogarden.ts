import { segmentText } from "@echogarden/text-segmentation";

import { fitCaptions } from "./lines";
import type { LanguageSegmenter } from "./lines";

const echogarden = (language: "en" | "zh" | "ja"): LanguageSegmenter => {
  const words =
    language === "en"
      ? null
      : new Intl.Segmenter(language, { granularity: "word" });
  const segmentation = async (text: string) =>
    await segmentText(text.replaceAll(/[\r\n]/gu, " "), {
      language,
      enableEastAsianPostprocessing: false,
    });

  return {
    async sentenceEnds(text) {
      const result = await segmentation(text);
      return result.sentences
        .map((sentence) => {
          let { end } = sentence.charRange;
          while (end > 0 && /\s/u.test(text[end - 1])) {
            end -= 1;
          }
          return end;
        })
        .filter(
          (end, index) =>
            index < result.sentences.length - 1 ||
            /[.!?…。！？][\p{Pe}\p{Pf}"']*$/u.test(text.slice(0, end))
        );
    },
    async splitLongSentence(text, cueBreaks = []) {
      const result = await segmentation(text);
      const wordBreaks = result.words.entries
        .filter((entry) => !entry.isPunctuation)
        .flatMap((entry) => {
          const nativeWord =
            words !== null &&
            (/\p{Script=Han}/u.test(entry.text) ||
              (language === "ja" &&
                /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(entry.text)));
          const offsets = nativeWord
            ? [...words.segment(entry.text)]
                .filter((word) => word.isWordLike === true)
                .map((word) => entry.startOffset + word.index)
            : [entry.startOffset];
          return offsets.flatMap((startOffset) => {
            let at = startOffset;
            while (at > 0 && /[\p{Ps}\p{Pi}"'¿¡]/u.test(text[at - 1])) {
              at -= 1;
            }
            return at > 0 && (nativeWord || /\s/u.test(text[at - 1]))
              ? [{ at, cost: 1 }]
              : [];
          });
        });
      const wordStarts = new Set(wordBreaks.map(({ at }) => at));
      return fitCaptions(
        text,
        {
          clauseBreaks: () =>
            result.sentences.flatMap((sentence) =>
              sentence.phrases
                .slice(0, -1)
                .map((phrase) => phrase.charRange.end)
            ),
          wordBreaks: () => wordBreaks,
        },
        words ? cueBreaks.filter((at) => wordStarts.has(at)) : cueBreaks
      );
    },
  };
};

export const english = echogarden("en");
export const chinese = echogarden("zh");
export const japanese = echogarden("ja");

export const noop: LanguageSegmenter = {
  // oxlint-disable-next-line eslint/require-await -- implements async LanguageSegmenter interface
  async sentenceEnds() {
    return [];
  },
  // oxlint-disable-next-line eslint/require-await -- implements async LanguageSegmenter interface
  async splitLongSentence(text) {
    const from = text.length - text.trimStart().length;
    const to = text.trimEnd().length;
    return to > from ? [{ from, to }] : [];
  },
};
