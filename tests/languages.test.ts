import { expect, it } from 'vitest';
import { supportedLanguage } from '../src/shared/languages';

it('maps supported caption locales across case, separators, and Chinese script precedence', () => {
  for (const [input, expected] of [
    ['en', 'en'],
    ['EN-us', 'en'],
    ['en_GB', 'en'],
    ['ja', 'ja'],
    ['ja-JP', 'ja'],
    ['ko', 'ko'],
    ['KO-kr', 'ko'],
    ['ko_KP', 'ko'],
    ['ko-Kore', 'ko'],
    ['zh', 'zh-CN'],
    ['zh-CN', 'zh-CN'],
    ['zh-SG', 'zh-CN'],
    ['zh-Hans', 'zh-CN'],
    ['zh-TW', 'zh-TW'],
    ['zh-HK', 'zh-TW'],
    ['zh-Hant', 'zh-TW'],
    ['zh-Hant-CN', 'zh-TW'],
    ['zh-Hans-TW', 'zh-CN'],
  ] as const)
    expect(supportedLanguage(input), input).toBe(expected);
});

it('rejects empty, unsupported, malformed, and mismatched-script caption languages', () => {
  for (const input of ['', 'fr', 'ko-Latn', 'en-Cyrl', 'ja-Latn', 'zh-Latn', 'not a language'])
    expect(supportedLanguage(input), input).toBeNull();
});
