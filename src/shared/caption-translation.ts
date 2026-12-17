import type { ProviderKind } from "./settings";

export interface TranslatedCaption {
  readonly translation: string;
  readonly provider: ProviderKind;
}

export const readProviderKind = (value: unknown): ProviderKind | null =>
  value === "openai" || value === "microsoft" ? value : null;

export const readStoredTranslation = (value: unknown): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const translation = value.trim();
  return translation && translation.length <= 5000 ? translation : null;
};

export const readTranslatedCaption = (
  value: unknown
): TranslatedCaption | null => {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const translation = "translation" in value ? value.translation : undefined;
  const provider = "provider" in value ? value.provider : undefined;
  const text = readStoredTranslation(translation);
  const kind = readProviderKind(provider);
  return text !== null && kind !== null
    ? { translation: text, provider: kind }
    : null;
};
