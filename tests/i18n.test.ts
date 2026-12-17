import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  browserUiLanguage,
  setUiLanguage,
  uiLanguage,
} from "../src/shared/i18n";
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings";
import { App } from "../src/ui/app";
import { Popup } from "../src/ui/popup";

describe("UI language detection and rendering", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setUiLanguage("");
  });

  it("detects browser UI language across locales and keeps saved valid values only", () => {
    for (const [language, expected] of [
      ["zh", "zh-CN"],
      ["zh-CN", "zh-CN"],
      ["zh-SG", "zh-CN"],
      ["zh-TW", "zh-TW"],
      ["zh-HK", "zh-TW"],
      ["zh-Hant", "zh-TW"],
      ["ZH-hant-TW", "zh-TW"],
      ["en-US", "en"],
      ["en-GB", "en"],
      ["ja-JP", "ja"],
      ["fr-FR", "en"],
      ["ar", "en"],
    ] as const) {
      vi.stubGlobal("navigator", { language });
      const detected = browserUiLanguage();
      setUiLanguage("ja");
      setUiLanguage(DEFAULT_SETTINGS.uiLanguage);
      expect([detected, uiLanguage()]).toStrictEqual([expected, expected]);
    }
    expect({
      defaultUiLanguage: DEFAULT_SETTINGS.uiLanguage,
      ja: normalizeSettings({ uiLanguage: "ja" }).uiLanguage,
      zhTw: normalizeSettings({ uiLanguage: "zh-TW" }).uiLanguage,
      ko: normalizeSettings({ uiLanguage: "ko" }).uiLanguage,
    }).toStrictEqual({
      defaultUiLanguage: "",
      ja: "ja",
      zhTw: "zh-TW",
      ko: "",
    });
  });

  it("renders the settings page and popup in every supported interface language", () => {
    vi.stubGlobal("navigator", { language: "fr-FR" });
    renderToStaticMarkup(createElement(App));
    for (const { language, settingsText, popupText } of [
      {
        language: "zh-CN",
        settingsText: ["常规设置", "正在读取设置…"],
        popupText: ["启用字幕", "简体中文"],
      },
      {
        language: "zh-TW",
        settingsText: ["一般設定", "正在讀取設定…"],
        popupText: ["啟用字幕", "簡體中文"],
      },
      {
        language: "en",
        settingsText: ["General", "Loading settings…"],
        popupText: ["Enable subtitles", "Simplified Chinese"],
      },
      {
        language: "ja",
        settingsText: ["一般", "設定を読み込み中…"],
        popupText: ["字幕を有効にする", "簡体字中国語"],
      },
    ] as const) {
      setUiLanguage(language);
      const settings = renderToStaticMarkup(createElement(App));
      const popup = renderToStaticMarkup(createElement(Popup));
      for (const text of settingsText) {
        expect(settings).toContain(text);
      }
      for (const text of popupText) {
        expect(popup).toContain(text);
      }
    }
  });
});
