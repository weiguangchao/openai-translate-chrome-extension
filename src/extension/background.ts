import { fetchModels, translate } from "../shared/api";
import { setUiLanguage, t } from "../shared/i18n";
import {
  readHoldRequest,
  readPrefetchRequest,
  readTranslateRequest,
  requestType,
} from "../shared/messages";
import type { SettingsUpdated } from "../shared/messages";
import { platformForUrl, platformMatches } from "../shared/platforms";
import type { PlatformId } from "../shared/platforms";
import { failureOf, UnsupportedLanguageError } from "../shared/provider-error";
import {
  classifySettingsChange,
  hasProviderConsent,
  normalizeSettings,
  publicSettings,
  MICROSOFT_ORIGIN,
  STORAGE_KEY,
} from "../shared/settings";
import type { Settings } from "../shared/settings";
import { loadSettings } from "../shared/storage";
import { printTrace, readTraceRequest } from "../shared/trace";
import { MicrosoftAccess } from "./microsoft-access";
import { HybridTranslationQueue } from "./queue";
import { RecoveryPorts } from "./recovery";
import { TranslationStore } from "./translation-store";

const translations = new TranslationStore();
const queue = new HybridTranslationQueue(
  translations,
  printTrace,
  () =>
    access.allowed &&
    settings.providerConsent.split(",").includes(MICROSOFT_ORIGIN)
);
const access = new MicrosoftAccess(() => {
  queue.cancelFallback();
  recovery.closeAll();
});
let settings: Settings;
let translationRevision = crypto.randomUUID();
let updateSequence = 0;
const consumers = new Map<
  string,
  { platform: PlatformId; document?: string }
>();
const ready = (async () => {
  await chrome.storage.local.setAccessLevel({
    accessLevel: "TRUSTED_CONTEXTS",
  });
  settings = await loadSettings();
  setUiLanguage(settings.uiLanguage);
  await access.refresh();
  await translations.retainPreview(new Set());
})();
const recovery = new RecoveryPorts(
  queue,
  ready,
  () => settings,
  () => translationRevision,
  (platform) =>
    settings.enabled &&
    settings[platform] &&
    hasProviderConsent(settings) &&
    access.allowed &&
    settings.providerConsent.split(",").includes(MICROSOFT_ORIGIN)
);
chrome.runtime.onConnect.addListener(recovery.connect);

const requireEnabled = (platform: PlatformId): void => {
  if (!settings.enabled || !settings[platform]) {
    throw new Error(
      t(
        "双语字幕已关闭。",
        "Bilingual subtitles are off.",
        "雙語字幕已關閉。",
        "バイリンガル字幕はオフです。"
      )
    );
  }
  if (!hasProviderConsent(settings)) {
    throw new Error(
      t(
        "请先在设置中同意将字幕发送给 Provider。",
        "Allow subtitles to be sent to your provider in settings first.",
        "請先在設定中同意將字幕傳送給 Provider。",
        "先に設定で、字幕を Provider に送信することに同意してください。"
      )
    );
  }
};

const contentRequest = async (
  type: string,
  message: object,
  platform: PlatformId,
  consumer: string,
  document?: string
): Promise<unknown> => {
  recovery.closeDocument(consumer, document);
  const previous = consumers.get(consumer);
  if (previous && previous.document !== document) {
    queue.release([consumer]);
  }
  consumers.set(consumer, { platform, document });
  if (type === "prefetch-pause" || type === "prefetch-resume") {
    if (type === "prefetch-pause") {
      queue.pause(consumer);
    } else {
      queue.resume(consumer);
    }
    return undefined;
  }
  if (type === "prefetch-hold") {
    recovery.closeParent(consumer);
    queue.hold(consumer, readHoldRequest(message).time);
    return undefined;
  }
  if (type === "prefetch") {
    const snapshot = readPrefetchRequest(message);
    if (snapshot.cues.length === 0) {
      recovery.closeParent(consumer);
      consumers.delete(consumer);
      queue.release([consumer]);
      return undefined;
    }
    requireEnabled(platform);
    if (!snapshot.captionLanguage) {
      throw new UnsupportedLanguageError();
    }
    return await queue.prefetch(
      consumer,
      {
        ...settings,
        captionLanguage: snapshot.captionLanguage,
        pageTitle: snapshot.pageTitle,
      },
      snapshot.cues,
      snapshot.time,
      snapshot.rate
    );
  }
  if (type === "translate") {
    requireEnabled(platform);
    const { text, cacheOnly, landing, captionLanguage, pageTitle } =
      readTranslateRequest(message);
    const effective = { ...settings, captionLanguage, pageTitle };
    if (cacheOnly) {
      return await queue.lookup(effective, text);
    }
    return landing
      ? await queue.prepare(consumer, effective, text)
      : await queue.request(consumer, effective, text);
  }
  throw new Error(
    t(
      "不支持的请求。",
      "Unsupported request.",
      "不支援的請求。",
      "サポートされていないリクエストです。"
    )
  );
};

const handleRuntimeMessage = async (
  type: string,
  message: object,
  sender: chrome.runtime.MessageSender,
  trusted: boolean,
  platform: PlatformId | undefined
): Promise<unknown> => {
  await ready;
  if (type === "settings") {
    return publicSettings(settings, translationRevision);
  }
  if (trusted && (type === "models" || type === "test")) {
    const draft = normalizeSettings(
      "settings" in message ? message.settings : undefined
    );
    return type === "models"
      ? await fetchModels(draft)
      : await translate(draft, "The world is full of wonderful things.");
  }
  if (!platform) {
    throw new Error(
      t(
        "不支持的请求。",
        "Unsupported request.",
        "不支援的請求。",
        "サポートされていないリクエストです。"
      )
    );
  }
  const consumer = `${sender.tab?.id}:${sender.frameId}`;
  if (type === "trace") {
    printTrace({ e: "view", tab: consumer, ...readTraceRequest(message) });
    return undefined;
  }
  return await contentRequest(
    type,
    message,
    platform,
    consumer,
    sender.documentId
  );
};

const startRuntimeMessage = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  respond: (response?: unknown) => void
): boolean => {
  if (message === null || typeof message !== "object") {
    return false;
  }
  const type = requestType(message);
  if (type === undefined || type === "") {
    return false;
  }
  const trusted =
    sender.id === chrome.runtime.id &&
    (sender.url?.startsWith(chrome.runtime.getURL("")) ?? false);
  const platform = platformForUrl(sender.url);
  if (!trusted && !platform) {
    return false;
  }
  void (async () => {
    try {
      const result = await handleRuntimeMessage(
        type,
        message,
        sender,
        trusted,
        platform
      );
      respond({ ok: true, data: result });
    } catch (error: unknown) {
      respond({
        ok: false,
        failure: failureOf(
          error,
          t(
            "请求失败。",
            "Request failed.",
            "請求失敗。",
            "リクエストに失敗しました。"
          )
        ),
      });
    }
  })();
  return true;
};

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) =>
  // oxlint-disable-next-line typescript/strict-void-return -- Chrome runtime.onMessage requires returning true to keep sendResponse open asynchronously
  startRuntimeMessage(message, sender, respond)
);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !(STORAGE_KEY in changes)) {
    return;
  }
  updateSequence += 1;
  const sequence = updateSequence;
  void (async () => {
    await ready;
    const next = await loadSettings();
    if (sequence !== updateSequence) {
      return;
    }
    const change = classifySettingsChange(settings, next);
    const microsoftWasAllowed = settings.providerConsent
      .split(",")
      .includes(MICROSOFT_ORIGIN);
    settings = next;
    setUiLanguage(settings.uiLanguage);
    if (change.translation) {
      translationRevision = crypto.randomUUID();
    }
    if (
      change.translation ||
      !settings.enabled ||
      !hasProviderConsent(settings)
    ) {
      queue.reset();
      recovery.closeAll();
      consumers.clear();
    } else if (change.availability) {
      const microsoftAllowed = settings.providerConsent
        .split(",")
        .includes(MICROSOFT_ORIGIN);
      if (microsoftWasAllowed && !microsoftAllowed) {
        queue.disableMicrosoft();
        recovery.closeAll();
      }
      const disabled = [...consumers]
        .filter(([, { platform }]) => !settings[platform])
        .map(([consumer]) => consumer);
      for (const consumer of disabled) {
        consumers.delete(consumer);
      }
      for (const consumer of disabled) {
        recovery.closeParent(consumer);
      }
      queue.release(disabled);
    }
    const update: SettingsUpdated = {
      type: "settings-updated",
      settings: publicSettings(settings, translationRevision),
    };
    const tabs = await chrome.tabs.query({ url: [...platformMatches] });
    if (sequence !== updateSequence) {
      return;
    }
    await Promise.allSettled(
      tabs.flatMap((tab) =>
        tab.id === undefined ? [] : [chrome.tabs.sendMessage(tab.id, update)]
      )
    );
  })();
});
