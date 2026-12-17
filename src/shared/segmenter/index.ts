import { supportedLanguage } from "../languages";
import { chinese, english, japanese, noop } from "./echogarden";
import type { LanguageSegmenter } from "./lines";

export type { LanguageSegmenter, TextRange } from "./lines";
export { subtitleDisplayLength } from "./width";

export const segmenterFor = (language: string): LanguageSegmenter => {
  const supported = supportedLanguage(language);
  switch (supported) {
    case "en": {
      return english;
    }
    case "zh-CN":
    case "zh-TW": {
      return chinese;
    }
    case "ja": {
      return japanese;
    }
    case "ko":
    case null: {
      return noop;
    }
    default: {
      const _exhaustive: never = supported;
      return _exhaustive;
    }
  }
};
