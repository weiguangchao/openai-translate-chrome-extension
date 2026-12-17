import { isUiLanguage, t } from "./i18n";
import type { UiLanguage } from "./i18n";
import { LANGUAGES } from "./languages";
import type { Language } from "./languages";

export interface SubtitleStyle {
  color: string;
  size: number;
}
export type ProviderKind = "microsoft" | "openai";
export const MICROSOFT_ORIGIN = "https://edge.microsoft.com";

export interface Settings {
  provider: ProviderKind;
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  providerConsent: string;
  targetLanguage: string;
  uiLanguage: UiLanguage | "";
  original: SubtitleStyle;
  translation: SubtitleStyle;
  backgroundOpacity: number;
  subtitleGap: number;
  translationOnly: boolean;
  youtube: boolean;
  x: boolean;
}
export type SettingsPatch = Partial<
  Omit<Settings, "original" | "translation">
> & {
  original?: Partial<SubtitleStyle>;
  translation?: Partial<SubtitleStyle>;
};

type SettingScope = "availability" | "credentials" | "translation" | "style";

const SETTING_SCOPES: Record<keyof Settings, SettingScope> = {
  provider: "translation",
  enabled: "availability",
  baseUrl: "translation",
  apiKey: "credentials",
  model: "translation",
  providerConsent: "availability",
  targetLanguage: "translation",
  uiLanguage: "style",
  original: "style",
  translation: "style",
  backgroundOpacity: "style",
  subtitleGap: "style",
  translationOnly: "style",
  youtube: "availability",
  x: "availability",
};

const isSettingKey = (key: string): key is keyof Settings =>
  key in SETTING_SCOPES;

const settingsIn = (...scopes: SettingScope[]): (keyof Settings)[] =>
  Object.keys(SETTING_SCOPES)
    .filter(isSettingKey)
    .filter((key) => scopes.includes(SETTING_SCOPES[key]));

export const settingsPatch = (
  previous: Settings,
  next: Settings
): SettingsPatch => {
  const patch: SettingsPatch = {};
  for (const key of Object.keys(next).filter(isSettingKey)) {
    if (key === "original" || key === "translation") {
      const style: Partial<SubtitleStyle> = {};
      if (previous[key].color !== next[key].color) {
        style.color = next[key].color;
      }
      if (previous[key].size !== next[key].size) {
        style.size = next[key].size;
      }
      if (Object.keys(style).length) {
        patch[key] = style;
      }
    } else if (previous[key] !== next[key]) {
      Object.assign(patch, { [key]: next[key] });
    }
  }
  return patch;
};

export const applySettingsPatch = (
  settings: Settings,
  patch: SettingsPatch
): Settings => ({
  ...settings,
  ...patch,
  original: { ...settings.original, ...patch.original },
  translation: { ...settings.translation, ...patch.translation },
});

export type PublicSettings = Omit<
  Settings,
  "apiKey" | "baseUrl" | "model" | "providerConsent"
> & {
  configured: boolean;
  translationRevision: string;
};
export const DEFAULT_SETTINGS: Settings = {
  provider: "openai",
  enabled: true,
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "",
  providerConsent: "",
  targetLanguage: "zh-CN",
  uiLanguage: "",
  original: { color: "#FFFFFF", size: 22 },
  translation: { color: "#FFFFFF", size: 22 },
  backgroundOpacity: 45,
  subtitleGap: 6,
  translationOnly: false,
  youtube: true,
  x: true,
};
export const STORAGE_KEY = "subline.settings.v1";

const applyBooleanSettings = (result: Settings, value: object): void => {
  if ("enabled" in value && typeof value.enabled === "boolean") {
    result.enabled = value.enabled;
  }
  if (
    "translationOnly" in value &&
    typeof value.translationOnly === "boolean"
  ) {
    result.translationOnly = value.translationOnly;
  }
  if ("youtube" in value && typeof value.youtube === "boolean") {
    result.youtube = value.youtube;
  }
  if ("x" in value && typeof value.x === "boolean") {
    result.x = value.x;
  }
};

const applyStringSettings = (result: Settings, value: object): void => {
  if ("baseUrl" in value && typeof value.baseUrl === "string") {
    result.baseUrl = value.baseUrl;
  }
  if ("apiKey" in value && typeof value.apiKey === "string") {
    result.apiKey = value.apiKey;
  }
  if ("model" in value && typeof value.model === "string") {
    result.model = value.model;
  }
  if ("providerConsent" in value && typeof value.providerConsent === "string") {
    result.providerConsent = value.providerConsent;
  }
  if ("provider" in value && value.provider === "microsoft") {
    result.providerConsent = result.providerConsent
      .split(",")
      .filter((origin) => origin !== MICROSOFT_ORIGIN)
      .join(",");
  }
  if (
    "targetLanguage" in value &&
    typeof value.targetLanguage === "string" &&
    LANGUAGES.some((language) => language.value === value.targetLanguage)
  ) {
    result.targetLanguage = value.targetLanguage;
  }
  if ("uiLanguage" in value && isUiLanguage(value.uiLanguage)) {
    result.uiLanguage = value.uiLanguage;
  }
};

const applySubtitleStyles = (result: Settings, value: object): void => {
  for (const [key, style] of [
    ["original", "original" in value ? value.original : undefined],
    ["translation", "translation" in value ? value.translation : undefined],
  ] as const) {
    if (style === null || typeof style !== "object") {
      continue;
    }
    if (
      "color" in style &&
      typeof style.color === "string" &&
      /^#[\da-f]{6}$/iu.test(style.color)
    ) {
      result[key].color = style.color;
    }
    if (
      "size" in style &&
      typeof style.size === "number" &&
      Number.isFinite(style.size)
    ) {
      result[key].size = Math.min(48, Math.max(12, Math.round(style.size)));
    }
  }
};

const applyNumericSettings = (result: Settings, value: object): void => {
  if (
    "backgroundOpacity" in value &&
    typeof value.backgroundOpacity === "number" &&
    Number.isFinite(value.backgroundOpacity)
  ) {
    result.backgroundOpacity = Math.min(
      90,
      Math.max(0, value.backgroundOpacity)
    );
  }
  if (
    "subtitleGap" in value &&
    typeof value.subtitleGap === "number" &&
    Number.isFinite(value.subtitleGap)
  ) {
    result.subtitleGap = Math.min(24, Math.max(0, value.subtitleGap));
  }
};

export const normalizeSettings = (value: unknown): Settings => {
  const result = structuredClone(DEFAULT_SETTINGS);
  if (value === null || typeof value !== "object") {
    return result;
  }
  applyBooleanSettings(result, value);
  applyStringSettings(result, value);
  applySubtitleStyles(result, value);
  applyNumericSettings(result, value);
  return result;
};

const localHttpHosts = new Set(["localhost", "127.0.0.1"]);

export const validateBaseUrl = (raw: string): URL => {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(
      t(
        "请输入完整的 Base URL，例如 https://api.openai.com/v1",
        "Enter a complete Base URL, such as https://api.openai.com/v1",
        "請輸入完整的 Base URL，例如 https://api.openai.com/v1",
        "完全な Base URL を入力してください（例：https://api.openai.com/v1）"
      )
    );
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && localHttpHosts.has(url.hostname))
  ) {
    throw new Error(
      t(
        "Base URL 需要使用 HTTPS。只有本机服务（localhost 或 127.0.0.1）可以使用 HTTP。",
        "The Base URL must use HTTPS. HTTP is allowed only for localhost or 127.0.0.1.",
        "Base URL 必須使用 HTTPS。只有本機服務（localhost 或 127.0.0.1）可以使用 HTTP。",
        "Base URL には HTTPS を使用してください。HTTP はローカルサービス（localhost または 127.0.0.1）でのみ使用できます。"
      )
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      t(
        "Base URL 不能包含用户名、密码、查询参数或锚点。",
        "The Base URL cannot contain credentials, query parameters, or a fragment.",
        "Base URL 不能包含使用者名稱、密碼、查詢參數或錨點。",
        "Base URL にユーザー名、パスワード、クエリパラメータ、フラグメントは含められません。"
      )
    );
  }
  if (/\/(?:chat\/completions|completions|models?)\/?$/u.test(url.pathname)) {
    throw new Error(
      t(
        "请填写接口根地址，例如 /v1，不要包含 /chat/completions 或 /models。",
        "Enter the API base path, such as /v1, without /chat/completions or /models.",
        "請填寫 API 根位址，例如 /v1，不要包含 /chat/completions 或 /models。",
        "API のベースパス（例：/v1）を入力してください。/chat/completions や /models は含めないでください。"
      )
    );
  }
  return url;
};

export const providerOrigin = (settings: Settings): string => {
  if (settings.provider === "microsoft") {
    return MICROSOFT_ORIGIN;
  }
  try {
    return validateBaseUrl(settings.baseUrl).origin;
  } catch {
    return "";
  }
};

export const hasProviderConsent = (settings: Settings): boolean => {
  const origin = providerOrigin(settings);
  return (
    Boolean(origin) && settings.providerConsent.split(",").includes(origin)
  );
};

export const isProviderConfigured = (settings: Settings): boolean =>
  settings.provider === "microsoft" ||
  Boolean(settings.apiKey.trim() && settings.model.trim());

export const publicSettings = (
  settings: Settings,
  translationRevision = ""
): PublicSettings => {
  const {
    apiKey: _key,
    baseUrl: _url,
    model: _model,
    providerConsent: _consent,
    ...rest
  } = settings;
  return {
    ...rest,
    translationRevision,
    configured: isProviderConfigured(settings) && hasProviderConsent(settings),
  };
};

export const validateSettings = (
  settings: Settings,
  requireConnection = false
): void => {
  if (settings.provider === "microsoft") {
    return;
  }
  validateBaseUrl(settings.baseUrl);
  if (requireConnection && !settings.apiKey.trim()) {
    throw new Error(
      t(
        "请先填写 API Key。",
        "Enter an API Key first.",
        "請先填寫 API Key。",
        "先に API Key を入力してください。"
      )
    );
  }
  if (requireConnection && !settings.model.trim()) {
    throw new Error(
      t(
        "请先选择或填写 Model ID。",
        "Select or enter a Model ID first.",
        "請先選擇或填寫 Model ID。",
        "先に Model ID を選択または入力してください。"
      )
    );
  }
};

export type CaptionTranslationSettings = Settings & {
  captionLanguage: Language;
  pageTitle: string;
};

const identityKeys = [
  ...settingsIn("translation"),
  "captionLanguage",
  "pageTitle",
] as const;

export const translationIdentity = (
  settings: CaptionTranslationSettings
): unknown[] => identityKeys.map((key) => settings[key]);

export interface SettingsChange {
  style: boolean;
  translation: boolean;
  availability: boolean;
}

export const classifySettingsChange = (
  previous: Settings | PublicSettings,
  next: Settings | PublicSettings
): SettingsChange => {
  const changed = (key: string) =>
    key in previous &&
    key in next &&
    JSON.stringify(Reflect.get(previous, key)) !==
      JSON.stringify(Reflect.get(next, key));
  const changedIn = (...scopes: SettingScope[]) =>
    settingsIn(...scopes).some(changed);
  return {
    style: changedIn("style"),
    translation:
      changedIn("translation", "credentials") || changed("translationRevision"),
    availability: changedIn("availability") || changed("configured"),
  };
};
