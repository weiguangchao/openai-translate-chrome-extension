import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type CaptionTranslationSettings } from '../src/shared/settings';
import { providerSendWindowMs } from '../src/shared/tuning';
import { translationReply } from './fixtures/provider';

const settings: CaptionTranslationSettings = {
  ...DEFAULT_SETTINGS,
  provider: 'openai',
  captionLanguage: 'en' as const,
  pageTitle: '',
  apiKey: 'key',
  model: 'test',
};
let translateCaptionBatch: typeof import('../src/shared/api').translateCaptionBatch;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  ({ translateCaptionBatch } = await import('../src/shared/api'));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('preserves translated content and meaningful formatting', async () => {
  for (const translation of [
    '第一行\n\n第二段',
    'OpenAI',
    '[[placeholder]]\n保留占位符',
    'Use <think> and </think> tags.',
    '```ts\nconst value = "{{text}}";\n```',
    '{"results":[{"id":0,"translation":"literal JSON"}]}',
  ]) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => translationReply(translation)),
    );
    const published = vi.fn();
    const pending = translateCaptionBatch(settings, ['OpenAI'], undefined, published);
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await expect(pending, translation).resolves.toEqual([translation]);
    expect(published.mock.calls).toEqual([[0, translation]]);
  }
});

it('reads text content parts without displaying or substituting reasoning', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: [
                  { type: 'thinking', text: 'draft' },
                  { type: 'text', text: '[[p0]]\n第一行\n' },
                  { type: 'text', text: '第二行' },
                ],
                reasoning_content: 'draft',
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: null, reasoning_content: '[[p0]]\n草稿' } }],
        }),
      ),
  );
  await expect(translateCaptionBatch(settings, ['One.'])).resolves.toEqual(['第一行\n第二行']);
  await expect(translateCaptionBatch(settings, ['One.'])).resolves.toBeNull();
});

it('translates eight independent captions in one request and maps out-of-order ids', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    translationReply(
      Array.from({ length: 8 }, (_, index) => `[[p${7 - index}]]\n译文 ${7 - index}`).join('\n'),
      false,
    ),
  );
  vi.stubGlobal('fetch', fetch);
  const published = vi.fn();
  const sources = [
    'First\nline',
    'OpenAI',
    '<b>three</b>',
    '{{four}}',
    'five',
    'six',
    'seven',
    'eight',
  ];
  const translations = Array.from({ length: 8 }, (_, index) => `译文 ${index}`);
  await expect(translateCaptionBatch(settings, sources, undefined, published)).resolves.toEqual(
    translations,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  const rawBody: unknown = JSON.parse(String(fetch.mock.calls[0][1].body));
  if (
    !rawBody ||
    typeof rawBody !== 'object' ||
    !('messages' in rawBody) ||
    !Array.isArray(rawBody.messages)
  )
    throw new Error('Expected messages array');
  const messages: readonly unknown[] = rawBody.messages;
  const first = messages[0];
  if (
    !first ||
    typeof first !== 'object' ||
    !('content' in first) ||
    typeof first.content !== 'string'
  )
    throw new Error('Expected system message');
  expect(first.content).toContain('[[source_end]]');
  expect(messages[1]).toMatchObject({
    content:
      'Translate to Simplified Chinese:\n\n' +
      sources.map((text, index) => `[[p${index}]]\n${text}`).join('\n') +
      '\n[[source_end]]',
  });
  expect(published.mock.calls).toEqual(translations.map((text, index) => [index, text]));
});

it('accepts echoed [[source_end]] and single-caption replies without an id line', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(
        translationReply('[[p1]]\n第二项\n[[p0]]\n第一项\n[[source_end]]', false),
      )
      .mockResolvedValueOnce(translationReply('标准-6导弹解决了这个问题。', false))
      .mockResolvedValueOnce(translationReply('标准-6导弹解决了这个问题。\n[[source_end]]', false)),
  );
  const published = vi.fn();
  await expect(
    translateCaptionBatch(settings, ['One', 'Two'], undefined, published),
  ).resolves.toEqual(['第一项', '第二项']);
  expect(published.mock.calls).toEqual([
    [0, '第一项'],
    [1, '第二项'],
  ]);
  for (let index = 0; index < 2; index++) {
    const single = vi.fn();
    await expect(
      translateCaptionBatch(
        settings,
        ['The Standard Missile 6 solves this problem.'],
        undefined,
        single,
      ),
    ).resolves.toEqual(['标准-6导弹解决了这个问题。']);
    expect(single.mock.calls).toEqual([[0, '标准-6导弹解决了这个问题。']]);
  }
});

it('rejects malformed replies without publishing partial captions or retrying', async () => {
  for (const [sources, content] of [
    [['One.'], '[[p0]]\n'],
    [['One.'], ' '],
    [['One.'], '字'.repeat(5001)],
    [['One.'], '[[p1]]\n第一项'],
    [['One', 'Two'], '第一项\n第二项'],
    [['One.'], '[[p0]]\n '],
    [['One.'], '[[p0]]\n' + '字'.repeat(5001)],
    [['One', 'Two'], '[[p0]]\n第一项'],
    [['One', 'Two'], '[[p0]]\n第一项\n[[source_end]]\n[[p1]]\n第二项'],
    [['One', 'Two'], '[[p0]]\n第一项\n[[p1]]\n第二项\n[[source_end]]\n[[source_end]]'],
    [['One', 'Two'], '[[p0]]\n第一项\n[[p0]]\n重复'],
    [['One', 'Two'], '[[p0]]\n第一项\n[[p2]]\n未知'],
    [['One', 'Two'], '[[p00]]\n第一项\n[[p1]]\n第二项'],
    [['One', 'Two'], '说明\n[[p0]]\n第一项\n[[p1]]\n第二项'],
    [['One', 'Two'], '```\n[[p0]]\n第一项\n[[p1]]\n第二项\n```'],
    [['One', 'Two'], '[[p0]]\n第一项\n[[p1]]\n'],
    [['One', 'Two'], '[[p0]]\n第一项\n[[p1]]\n' + '字'.repeat(5001)],
  ] as const) {
    const fetch = vi.fn(async () => translationReply(content, false));
    vi.stubGlobal('fetch', fetch);
    const published = vi.fn();
    const pending = translateCaptionBatch(settings, [...sources], undefined, published);
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await expect(
      pending,
      `${JSON.stringify(sources)} -> ${content.slice(0, 40)}`,
    ).resolves.toBeNull();
    expect(published).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});
