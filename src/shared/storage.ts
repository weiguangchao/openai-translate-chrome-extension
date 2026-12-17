import { fetchModels, translate } from "./api";
import { decryptApiKey, encryptApiKey } from "./api-key";
import { t } from "./i18n";
import type { Reply } from "./messages";
import { failureText } from "./provider-error";
import {
  DEFAULT_SETTINGS,
  applySettingsPatch,
  MICROSOFT_ORIGIN,
  normalizeSettings,
  STORAGE_KEY,
  validateBaseUrl,
  providerOrigin,
} from "./settings";
import type { Settings, SettingsPatch } from "./settings";

export const isExtension =
  typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
const readStorageValue = async (key: string): Promise<unknown> => {
  if (isExtension) {
    const stored: Record<string, unknown> = await chrome.storage.local.get(key);
    return stored[key];
  }
  const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
  return parsed;
};

const readSettings = async (): Promise<{
  settings: Settings;
  plaintext: boolean;
}> => {
  if (isExtension) {
    const stored = await readStorageValue(STORAGE_KEY);
    const rawKey =
      stored !== null && typeof stored === "object" && "apiKey" in stored
        ? stored.apiKey
        : undefined;
    const plaintext = typeof rawKey === "string" && Boolean(rawKey);
    const apiKey = plaintext ? rawKey : await decryptApiKey(rawKey);
    const merged =
      stored !== null && typeof stored === "object"
        ? { ...stored, apiKey }
        : { apiKey };
    return { settings: normalizeSettings(merged), plaintext };
  }
  try {
    return {
      settings: normalizeSettings(await readStorageValue(STORAGE_KEY)),
      plaintext: false,
    };
  } catch {
    return { settings: structuredClone(DEFAULT_SETTINGS), plaintext: false };
  }
};

export const loadUiLanguage = async (): Promise<Settings["uiLanguage"]> =>
  normalizeSettings(await readStorageValue(STORAGE_KEY)).uiLanguage;

export const saveSettings = async (patch: SettingsPatch): Promise<Settings> => {
  let saved = structuredClone(DEFAULT_SETTINGS);
  await navigator.locks.request(STORAGE_KEY, async () => {
    const { settings } = await readSettings();
    const next = applySettingsPatch(settings, patch);
    if (isExtension) {
      const apiKey = next.apiKey && (await encryptApiKey(next.apiKey));
      await chrome.storage.local.set({ [STORAGE_KEY]: { ...next, apiKey } });
    } else {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ ...next, apiKey: "" })
      );
    }
    saved = next;
  });
  return saved;
};

export const loadSettings = async (): Promise<Settings> => {
  const { settings, plaintext } = await readSettings();
  return plaintext ? await saveSettings({}) : settings;
};

type ModelProvider = Pick<Settings, "baseUrl" | "apiKey">;

const modelCacheKey = async (settings: ModelProvider): Promise<string> => {
  const baseUrl = validateBaseUrl(settings.baseUrl).href.replace(/\/+$/u, "");
  const identity = JSON.stringify([baseUrl, settings.apiKey.trim()]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(identity)
  );
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `subline.models.v1.${hash}`;
};

const modelIds = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  return [
    ...new Set(
      value
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ];
};

export const loadCachedModels = async (
  settings: ModelProvider
): Promise<string[]> => {
  if (!settings.apiKey.trim()) {
    return [];
  }
  try {
    const key = await modelCacheKey(settings);
    return modelIds(await readStorageValue(key));
  } catch {
    return [];
  }
};

export const saveCachedModels = async (
  settings: ModelProvider,
  models: string[]
): Promise<void> => {
  try {
    const key = await modelCacheKey(settings);
    const ids = modelIds(models);
    if (isExtension) {
      await chrome.storage.local.set({ [key]: ids });
    } else {
      localStorage.setItem(key, JSON.stringify(ids));
    }
  } catch {
    throw new Error(
      t(
        "模型已获取，但无法缓存到本地，请重试。",
        "Models were fetched but could not be cached locally. Try again.",
        "已取得模型，但無法快取到本機，請重試。",
        "モデルを取得しましたが、ローカルにキャッシュできませんでした。再試行してください。"
      )
    );
  }
};

const hostPermission = (origin: string): string => {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
};

export const allowApiHost = async (settings: Settings): Promise<void> => {
  const origins = [
    hostPermission(
      providerOrigin(settings) || validateBaseUrl(settings.baseUrl).origin
    ),
  ];
  if (
    settings.provider === "openai" &&
    settings.providerConsent.split(",").includes(MICROSOFT_ORIGIN)
  ) {
    const microsoft = hostPermission(MICROSOFT_ORIGIN);
    if (!origins.includes(microsoft)) {
      origins.push(microsoft);
    }
  }
  if (!isExtension) {
    return;
  }
  const granted = await chrome.permissions.request({ origins });
  if (!granted) {
    throw new Error(
      t(
        "需要授权访问此 API 地址，才能获取模型或翻译字幕。",
        "Allow access to this API address to fetch models or translate subtitles.",
        "需要授權存取此 API 位址，才能取得模型或翻譯字幕。",
        "モデルの取得や字幕の翻訳には、この API アドレスへのアクセス許可が必要です。"
      )
    );
  }
};

export const apiAction = async (
  kind: "models" | "test",
  settings: Settings
): Promise<string[] | string> => {
  if (!isExtension) {
    return kind === "models"
      ? await fetchModels(settings)
      : await translate(settings, "The world is full of wonderful things.");
  }
  const response = await chrome.runtime.sendMessage<
    { type: "models" | "test"; settings: Settings },
    Reply<string[] | string> | undefined
  >({
    type: kind,
    settings,
  });
  if (!response) {
    throw new Error(
      t(
        "扩展后台没有响应，请重新加载扩展。",
        "The extension background did not respond. Reload the extension.",
        "擴充功能背景程式沒有回應，請重新載入擴充功能。",
        "拡張機能のバックグラウンドが応答しません。拡張機能を再読み込みしてください。"
      )
    );
  }
  if (!response.ok) {
    throw new Error(failureText(response.failure));
  }
  return response.data;
};
