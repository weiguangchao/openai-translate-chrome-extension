import { describe, expect, it } from "vitest";

import { supportedLanguage } from "../src/shared/languages";

describe("supported caption languages", () => {
  it("maps supported caption locales across separators and Chinese script precedence", () => {
    const cases = [
      ["en", "en"],
      ["en_GB", "en"],
      ["ja", "ja"],
      ["ko", "ko"],
      ["zh", "zh-CN"],
      ["zh-TW", "zh-TW"],
      ["zh-Hant-CN", "zh-TW"],
      ["zh-Hans-TW", "zh-CN"],
    ] as const;
    expect(
      cases.map(([input]) => [input, supportedLanguage(input)])
    ).toStrictEqual(cases);
  });

  it("rejects empty, unsupported, malformed, and mismatched-script caption languages", () => {
    const invalid = ["", "fr", "zh-Latn", "not a language"];
    expect(
      invalid.map((input) => [input, supportedLanguage(input)])
    ).toStrictEqual(invalid.map((input) => [input, null]));
  });
});
