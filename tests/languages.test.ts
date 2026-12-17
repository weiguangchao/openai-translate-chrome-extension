import { describe, expect, it } from "vitest";

import { supportedLanguage } from "../src/shared/languages";

describe("supported caption languages", () => {
  it("maps supported caption locales across case, separators, and Chinese script precedence", () => {
    const cases = [
      ["en", "en"],
      ["EN-us", "en"],
      ["en_GB", "en"],
      ["ja", "ja"],
      ["ja-JP", "ja"],
      ["ko", "ko"],
      ["KO-kr", "ko"],
      ["ko_KP", "ko"],
      ["ko-Kore", "ko"],
      ["zh", "zh-CN"],
      ["zh-CN", "zh-CN"],
      ["zh-SG", "zh-CN"],
      ["zh-Hans", "zh-CN"],
      ["zh-TW", "zh-TW"],
      ["zh-HK", "zh-TW"],
      ["zh-Hant", "zh-TW"],
      ["zh-Hant-CN", "zh-TW"],
      ["zh-Hans-TW", "zh-CN"],
    ] as const;
    expect(
      cases.map(([input]) => [input, supportedLanguage(input)])
    ).toStrictEqual(cases);
  });

  it("rejects empty, unsupported, malformed, and mismatched-script caption languages", () => {
    const invalid = [
      "",
      "fr",
      "ko-Latn",
      "en-Cyrl",
      "ja-Latn",
      "zh-Latn",
      "not a language",
    ];
    expect(
      invalid.map((input) => [input, supportedLanguage(input)])
    ).toStrictEqual(invalid.map((input) => [input, null]));
  });
});
