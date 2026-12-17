import { readStoredTranslation } from "../caption-translation";
import { t } from "../i18n";
import type { Language } from "../languages";
import { ProviderHttpError, ProviderTimeoutError } from "../provider-error";
import { MICROSOFT_ORIGIN } from "../settings";
import type { Settings, CaptionTranslationSettings } from "../settings";
import { readProviderJson } from "./response";
import { providerFetch } from "./transport";
import type { ProviderSendPolicy } from "./transport";

const languages = {
  en: "en",
  "zh-CN": "zh-Hans",
  "zh-TW": "zh-Hant",
  ja: "ja",
  ko: "ko",
} satisfies Record<Language, string>;

const microsoftLanguage = (language: string): string => {
  switch (language) {
    case "en":
    case "zh-CN":
    case "zh-TW":
    case "ja":
    case "ko": {
      return languages[language];
    }
    default: {
      throw new Error(
        t(
          "翻译语言不支持。",
          "Unsupported translation language.",
          "不支援此翻譯語言。",
          "翻訳先の言語に対応していません。"
        )
      );
    }
  }
};

const readMicrosoftTranslations = (
  payload: unknown,
  expectedCount: number,
  target: string
): string[] | null => {
  if (!Array.isArray(payload) || payload.length !== expectedCount) {
    return null;
  }
  const items: readonly unknown[] = payload;
  const translations: string[] = [];
  for (const item of items) {
    if (
      item === null ||
      typeof item !== "object" ||
      !("translations" in item)
    ) {
      return null;
    }
    const entries: unknown = item.translations;
    if (!Array.isArray(entries) || entries.length !== 1) {
      return null;
    }
    const entry: unknown = entries[0];
    if (
      entry === null ||
      typeof entry !== "object" ||
      !("text" in entry) ||
      !("to" in entry) ||
      entry.to !== target
    ) {
      return null;
    }
    const translation = readStoredTranslation(entry.text);
    if (translation === null) {
      return null;
    }
    translations.push(translation);
  }
  return translations;
};

export const translateCaptionBatch = async (
  settings: CaptionTranslationSettings,
  texts: readonly string[],
  signal?: AbortSignal,
  onTranslation?: (index: number, translation: string) => void,
  policy?: ProviderSendPolicy
): Promise<string[] | null> => {
  const target = microsoftLanguage(settings.targetLanguage);
  const url = new URL("/translate/translatetext", MICROSOFT_ORIGIN);
  url.search = new URLSearchParams({
    from: microsoftLanguage(settings.captionLanguage),
    to: target,
    isEnterpriseClient: "false",
  }).toString();
  try {
    const { response, signal: deadline } = await providerFetch(
      url.href,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(texts),
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      },
      signal,
      policy
    );
    if (!response.ok) {
      throw new ProviderHttpError(
        t(
          "接口调用异常",
          "Provider request failed",
          "API 呼叫異常",
          "API の呼び出しでエラーが発生しました"
        ),
        response.status
      );
    }
    const payload = await readProviderJson(response, deadline);
    signal?.throwIfAborted();
    const translations = readMicrosoftTranslations(
      payload,
      texts.length,
      target
    );
    if (!translations) {
      return null;
    }
    for (const [index, translation] of translations.entries()) {
      onTranslation?.(index, translation);
    }
    return translations;
  } catch (error) {
    if (
      error instanceof Error &&
      ["TimeoutError", "AbortError"].includes(error.name)
    ) {
      throw new ProviderTimeoutError();
    }
    throw error;
  }
};

export const translate = async (
  settings: Settings,
  text: string,
  signal?: AbortSignal
): Promise<string> => {
  const translations = await translateCaptionBatch(
    { ...settings, captionLanguage: "en", pageTitle: "" },
    [text],
    signal
  );
  const translation = translations?.[0];
  if (translation === undefined) {
    throw new Error(
      t(
        "接口未返回有效译文。",
        "The provider returned no valid translation.",
        "API 未傳回有效譯文。",
        "API から有効な翻訳が返されませんでした。"
      )
    );
  }
  return translation;
};
