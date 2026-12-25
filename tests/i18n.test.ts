import { afterEach, describe, expect, it, vi } from "vitest";

import {
  browserUiLanguage,
  setUiLanguage,
  uiLanguage,
} from "../src/shared/i18n";
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings";

describe("UI language detection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setUiLanguage("");
  });

  it("detects browser UI language across locales and keeps saved valid values only", () => {
    for (const [language, expected] of [
      ["zh", "zh-CN"],
      ["zh-TW", "zh-TW"],
      ["zh-Hant", "zh-TW"],
      ["en-US", "en"],
      ["ja-JP", "ja"],
      ["fr-FR", "en"],
    ] as const) {
      vi.stubGlobal("navigator", { language });
      const detected = browserUiLanguage();
      setUiLanguage("ja");
      setUiLanguage(DEFAULT_SETTINGS.uiLanguage);
      expect([detected, uiLanguage()]).toStrictEqual([expected, expected]);
    }
    expect({
      ja: normalizeSettings({ uiLanguage: "ja" }).uiLanguage,
      zhTw: normalizeSettings({ uiLanguage: "zh-TW" }).uiLanguage,
      ko: normalizeSettings({ uiLanguage: "ko" }).uiLanguage,
    }).toStrictEqual({
      ja: "ja",
      zhTw: "zh-TW",
      ko: "",
    });
  });
});
