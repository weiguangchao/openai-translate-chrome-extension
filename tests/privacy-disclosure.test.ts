import { expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../src/shared/settings';

const disclosedInPrivacyPolicy = [
  'backgroundOpacity',
  'baseUrl',
  'apiKey',
  'enabled',
  'model',
  'original',
  'provider',
  'providerConsent',
  'subtitleGap',
  'targetLanguage',
  'translation',
  'translationOnly',
  'uiLanguage',
  'x',
  'youtube',
];

it('lists every stored setting the privacy policy discloses', () => {
  expect(
    Object.keys(DEFAULT_SETTINGS).sort(),
    'A stored setting was added or removed. Describe it in PRIVACY.md, which lists what chrome.storage.local holds, then update this list.',
  ).toEqual([...disclosedInPrivacyPolicy].sort());
});
