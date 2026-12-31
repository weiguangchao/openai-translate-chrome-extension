import { t } from "./i18n";
import * as openai from "./provider/openai";
import type { ProviderSendPolicy } from "./provider/transport";
import type { CaptionTranslationSettings, Settings } from "./settings";
import { translationBatchLimit } from "./tuning";

export const { fetchModels } = openai;

const checkText = (text: string): void => {
  if (!text.trim() || text.length > 5000) {
    throw new Error(
      t(
        "字幕内容为空或过长。",
        "Subtitle text is empty or too long.",
        "字幕內容為空或過長。",
        "字幕の内容が空か、長すぎます。"
      )
    );
  }
};

export const translate = async (
  settings: Settings,
  text: string,
  signal?: AbortSignal
): Promise<string> => {
  checkText(text);
  return await openai.translate(settings, text, signal);
};

export const translateCaptionBatch = async (
  settings: CaptionTranslationSettings,
  texts: readonly string[],
  signal?: AbortSignal,
  onTranslation?: (index: number, translation: string) => void,
  policy?: ProviderSendPolicy
): Promise<string[] | null> => {
  for (const text of texts) {
    checkText(text);
  }
  if (!texts.length || texts.length > translationBatchLimit) {
    throw new Error(
      t(
        "单次翻译的字幕过多。",
        "Too many subtitles in one translation request.",
        "單次翻譯的字幕過多。",
        "1 回の翻訳に含まれる字幕が多すぎます。"
      )
    );
  }
  return await openai.translateCaptionBatch(
    settings,
    texts,
    signal,
    onTranslation,
    policy
  );
};
