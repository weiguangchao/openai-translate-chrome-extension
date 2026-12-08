import { expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/settings';

const disclosedInPrivacyPolicy = [
  'backgroundOpacity',
  'baseUrl',
  'apiKey',
  'enabled',
  'model',
  'original.color',
  'original.size',
  'provider',
  'providerConsent',
  'subtitleGap',
  'targetLanguage',
  'translation.color',
  'translation.size',
  'translationOnly',
  'uiLanguage',
  'x',
  'youtube',
];

const storedPaths = (value: object, prefix = ''): string[] =>
  Object.entries(value).flatMap(([key, item]) =>
    item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length
      ? storedPaths(item, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );

it('lists every stored setting the privacy policy discloses', () => {
  expect(
    storedPaths(DEFAULT_SETTINGS).sort(),
    'A stored setting was added or removed. Describe it in PRIVACY.md, which lists what chrome.storage.local holds, then update this list.',
  ).toEqual([...disclosedInPrivacyPolicy].sort());
});
