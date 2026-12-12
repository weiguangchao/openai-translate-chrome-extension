import { afterEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_SETTINGS,
  MICROSOFT_ORIGIN,
  type CaptionTranslationSettings,
  type Settings,
} from '../src/shared/settings';
import {
  extensionStorage,
  sessionStorage,
  extensionPermissions,
} from './fixtures/extension-storage';
import { consentedSettings } from './fixtures/settings';
import { portPair } from './fixtures/ports';
import { RECOVERY_PORT } from '../src/shared/recovery';
import { packedCues, providerReply, requestedTexts, translationReply } from './fixtures/provider';
import { bodyText, fakeTab, parseJson, required } from './fixtures/assert';

function translationRevisionOf(data: unknown): string {
  if (
    !data ||
    typeof data !== 'object' ||
    !('translationRevision' in data) ||
    typeof data.translationRevision !== 'string'
  )
    throw new Error('Expected translationRevision');
  return data.translationRevision;
}
import {
  providerSendWindowMs,
  translationBatchLimit,
  translationSendsPerSecond,
} from '../src/shared/tuning';

afterEach(async () => {
  vi.useRealTimers();
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.unstubAllGlobals();
  vi.resetModules();
});

type Reply = { ok: boolean; data?: unknown; error?: string };

it('answers cache-only lookups without starting model work and reuses background translations', async () => {
  const fetch = vi
    .fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockResolvedValue(providerReply(['Hello'], () => '你好'));
  vi.stubGlobal('fetch', fetch);
  const send = await loadBackground({ ...consentedSettings, apiKey: 'key', model: 'model' });
  await expect(
    send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Hello',
      cacheOnly: true,
    }),
  ).resolves.toEqual({
    ok: true,
    data: null,
  });
  expect(fetch).not.toHaveBeenCalled();
  await expect(
    send({ type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'Hello' }),
  ).resolves.toEqual({
    ok: true,
    data: { translation: '你好', provider: 'openai' },
  });
  await expect(
    send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Hello',
      cacheOnly: true,
    }),
  ).resolves.toEqual({
    ok: true,
    data: { translation: '你好', provider: 'openai' },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps translations of identical text apart by caption language and page title and sends the page title', async () => {
  for (const { first, second, titles } of [
    {
      first: { captionLanguage: 'en' },
      second: { captionLanguage: 'ja' },
      titles: ['Video title', 'Video title'],
    },
    {
      first: { pageTitle: 'First video' },
      second: { pageTitle: 'Second video' },
      titles: ['First video', 'Second video'],
    },
  ]) {
    vi.resetModules();
    const fetch = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockImplementationOnce(async () => providerReply(['Hello'], () => '第一译文'))
      .mockImplementationOnce(async () => providerReply(['Hello'], () => '第二译文'));
    vi.stubGlobal('fetch', fetch);
    const send = await loadBackground({ ...consentedSettings, apiKey: 'key', model: 'model' });
    const translate = (identity: object, cacheOnly = false) =>
      send({
        type: 'translate',
        captionLanguage: 'en',
        pageTitle: 'Video title',
        text: 'Hello',
        cacheOnly,
        ...identity,
      });
    await expect(translate(first)).resolves.toEqual({
      ok: true,
      data: { translation: '第一译文', provider: 'openai' },
    });
    await expect(translate(second, true)).resolves.toEqual({ ok: true, data: null });
    await expect(translate(second)).resolves.toEqual({
      ok: true,
      data: { translation: '第二译文', provider: 'openai' },
    });
    await expect(translate(first, true)).resolves.toEqual({
      ok: true,
      data: { translation: '第一译文', provider: 'openai' },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const prompts = fetch.mock.calls.map(([, init]) => {
      const parsed = parseJson(bodyText(init));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !('messages' in parsed) ||
        !Array.isArray(parsed.messages)
      )
        return '';
      const first: unknown = parsed.messages[0];
      return first &&
        typeof first === 'object' &&
        'content' in first &&
        typeof first.content === 'string'
        ? first.content
        : '';
    });
    expect(prompts).toHaveLength(titles.length);
    for (const [index, title] of titles.entries()) expect(prompts[index]).toContain(title);
  }
});

it('rejects unsupported caption languages before Provider traffic', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const send = await loadBackground({ ...consentedSettings, apiKey: 'key', model: 'model' });
  const failure = { ok: false, failure: { kind: 'unsupported-language' } };
  for (const captionLanguage of [undefined, 'fr']) {
    await expect(
      send({ type: 'translate', captionLanguage, pageTitle: 'Video title', text: 'Caption.' }),
    ).resolves.toEqual(failure);
    await expect(
      send({
        type: 'prefetch',
        captionLanguage,
        pageTitle: 'Video title',
        time: 0,
        rate: 1,
        cues: packedCues(['Caption.']),
      }),
    ).resolves.toEqual(failure);
  }
  expect(fetch).not.toHaveBeenCalled();
});

async function loadBackground(saved: Settings, session = new Map<string, unknown>()) {
  let listener!: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (value: Reply) => void,
  ) => boolean | undefined;
  const { local, onChanged } = extensionStorage();
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'extension-id',
      onConnect: { addListener: vi.fn() },
      getURL: (path: string) => `chrome-extension://extension-id/${path}`,
      onMessage: {
        addListener: (callback: typeof listener) => {
          listener = callback;
        },
      },
    },
    tabs: {
      query: vi.fn().mockResolvedValue([{ id: 1 }]),
      sendMessage: vi.fn().mockResolvedValue(undefined),
    },
    permissions: extensionPermissions(),
    storage: {
      local,
      session: sessionStorage(session),
      onChanged,
    },
  });
  await (await import('../src/shared/storage')).saveSettings(saved);
  await import('../src/extension/background');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const sender: chrome.runtime.MessageSender = {
    id: 'extension-id',
    url: 'https://www.youtube.com/watch?v=example',
    frameId: 0,
    tab: fakeTab({ id: 1 }),
  };
  return (message: unknown, override: Partial<chrome.runtime.MessageSender> = {}) =>
    new Promise<Reply>((resolve) => listener(message, { ...sender, ...override }, resolve));
}

it('keeps credentials in the background and rejects content-script requests to use draft API settings', async () => {
  const fetch = vi
    .fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockResolvedValue(providerReply(['Hello'], () => '你好'));
  vi.stubGlobal('fetch', fetch);
  const send = await loadBackground({
    ...structuredClone(consentedSettings),
    apiKey: 'trusted-secret',
    model: 'saved-model',
  });
  const publicReply = await send({ type: 'settings' });
  expect(publicReply.ok).toBe(true);
  expect(publicReply.data).not.toHaveProperty('apiKey');
  expect(JSON.stringify(publicReply)).not.toContain('trusted-secret');
  const forbidden = await send({
    type: 'models',
    settings: { apiKey: 'page-key', baseUrl: 'https://untrusted.example' },
  });
  expect(forbidden.ok).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  await expect(
    send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Hello',
      settings: { apiKey: 'page-key', baseUrl: 'https://untrusted.example' },
    }),
  ).resolves.toEqual({ ok: true, data: { translation: '你好', provider: 'openai' } });
  expect(fetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('Authorization')).toBe(
    'Bearer trusted-secret',
  );
});

it('sends no captions without consent to the OpenAI origin', async () => {
  const refused = {
    ok: false,
    failure: {
      kind: 'error',
      message: 'Allow subtitles to be sent to your provider in settings first.',
    },
  };
  for (const consent of ['', 'https://other.example', MICROSOFT_ORIGIN]) {
    vi.resetModules();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const send = await loadBackground({
      ...consentedSettings,
      apiKey: 'key',
      model: 'model',
      providerConsent: consent,
    });
    await expect(send({ type: 'settings' })).resolves.toMatchObject({
      data: { configured: false },
    });
    await expect(
      send({ type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'Hello' }),
    ).resolves.toEqual(refused);
    await expect(
      send({
        type: 'prefetch',
        captionLanguage: 'en',
        pageTitle: 'Video title',
        time: 0,
        rate: 1,
        cues: packedCues(['Hello']),
      }),
    ).resolves.toEqual(refused);
    expect(fetch).not.toHaveBeenCalled();
  }
});

it('starts a new page in the same tab without the pause the previous page left', async () => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) =>
    providerReply(requestedTexts(init), (text) => `${text} 译文`),
  );
  vi.stubGlobal('fetch', fetch);
  const send = await loadBackground({
    ...structuredClone(consentedSettings),
    apiKey: 'key',
    model: 'model',
  });
  const first = { documentId: 'first-page' };
  await send(
    {
      type: 'prefetch',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      time: 0,
      rate: 1,
      cues: packedCues(['Old.'], 2),
    },
    first,
  );
  await expect(send({ type: 'prefetch-pause' }, first)).resolves.toEqual({ ok: true });
  const next = send(
    {
      type: 'prefetch',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      time: 0,
      rate: 1,
      cues: packedCues(['New.'], 2),
    },
    { url: 'https://www.youtube.com/watch?v=next', documentId: 'next-page' },
  );
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await expect(next).resolves.toEqual({ ok: true, data: ['New. 译文'] });
});

it('packs a prefetch by its time span and rejects a snapshot without usable times', async () => {
  const pending: string[][] = [];
  const fetch = vi.fn((_url: string, init: RequestInit) => {
    pending.push(requestedTexts(init));
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal('fetch', fetch);
  const send = await loadBackground({
    ...structuredClone(consentedSettings),
    apiKey: 'key',
    model: 'model',
  });
  for (const cues of [['A'], [{ text: 'A', start: -1, end: 1 }], [{ text: 'A', start: 2, end: 2 }]])
    await expect(
      send({
        type: 'prefetch',
        captionLanguage: 'en',
        pageTitle: 'Video title',
        time: 0,
        rate: 1,
        cues,
      }),
    ).resolves.toEqual({
      ok: false,
      failure: { kind: 'error', message: 'Invalid subtitle prefetch data.' },
    });
  await expect(
    send({
      type: 'prefetch',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      time: 0,
      rate: 0,
      cues: packedCues(['A']),
    }),
  ).resolves.toEqual({
    ok: false,
    failure: { kind: 'error', message: 'Invalid subtitle prefetch data.' },
  });
  expect(fetch).not.toHaveBeenCalled();
  void send({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 0,
    rate: 1,
    cues: [...packedCues(['A', 'B']), { text: 'C', start: 80, end: 81 }],
  });
  await vi.waitFor(() => expect(pending).toEqual([['A', 'B']]));
});

it('shares one translation between duplicate captions across messages', async () => {
  const fetch = vi.fn().mockImplementation(async () => translationReply('完整译文'));
  vi.stubGlobal('fetch', fetch);
  const send = await loadBackground({ ...consentedSettings, apiKey: 'key', model: 'model' });
  await expect(
    send({
      type: 'prefetch',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      time: 0,
      rate: 1,
      cues: packedCues(['Same.', 'Same.', 'Same.']),
    }),
  ).resolves.toEqual({ ok: true, data: ['完整译文', '完整译文', '完整译文'] });
  await expect(
    send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Same.',
      cacheOnly: true,
    }),
  ).resolves.toEqual({
    ok: true,
    data: { translation: '完整译文', provider: 'openai' },
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('updates each setting scope with the correct in-flight lifetime', async () => {
  const initial = { ...consentedSettings, apiKey: 'old-secret', model: 'model' };
  for (const { name, patch, abort } of [
    { name: 'font size', patch: { original: { color: '#FFFFFF', size: 36 } }, abort: false },
    { name: 'text color', patch: { translation: { color: '#000000', size: 20 } }, abort: false },
    { name: 'background', patch: { backgroundOpacity: 70 }, abort: false },
    { name: 'gap', patch: { subtitleGap: 16 }, abort: false },
    { name: 'target language', patch: { targetLanguage: 'zh-TW' }, abort: true },
    { name: 'model', patch: { model: 'new-model' }, abort: true },
    { name: 'credentials', patch: { apiKey: 'new-secret' }, abort: true },
    { name: 'provider', patch: { baseUrl: 'https://other.example/v1' }, abort: true },
    { name: 'withdrawn consent', patch: { providerConsent: '' }, abort: true },
    { name: 'extension disabled', patch: { enabled: false }, abort: true },
    { name: 'active platform disabled', patch: { youtube: false }, abort: true },
    { name: 'other platform disabled', patch: { x: false }, abort: false },
  ]) {
    vi.useRealTimers();
    vi.resetModules();
    let signal!: AbortSignal;
    let finish!: (response: Response) => void;
    const fetch = vi.fn((_url: string, init: RequestInit) => {
      signal = required(init.signal, 'fetch signal');
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal('fetch', fetch);
    const send = await loadBackground(initial);
    const pending = send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Original.',
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1), wait);
    const { saveSettings } = await import('../src/shared/storage');
    await saveSettings({ ...initial, ...patch });
    await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1), wait);
    expect(signal.aborted, name).toBe(abort);
    finish(providerReply(['Original.'], () => '原来的译文'));
    if (abort) await expect(pending, name).resolves.toMatchObject({ ok: false });
    else {
      await expect(pending, name).resolves.toEqual({
        ok: true,
        data: { translation: '原来的译文', provider: 'openai' },
      });
      await expect(
        send({
          type: 'translate',
          captionLanguage: 'en',
          pageTitle: 'Video title',
          text: 'Original.',
          cacheOnly: true,
        }),
        name,
      ).resolves.toEqual({
        ok: true,
        data: { translation: '原来的译文', provider: 'openai' },
      });
    }
    expect(fetch, name).toHaveBeenCalledTimes(1);
    const update = JSON.stringify(vi.mocked(chrome.tabs.sendMessage).mock.calls);
    expect(update, name).not.toMatch(/old-secret|new-secret|other\.example|baseUrl|apiKey/);
  }
});

it('retains shared work when only one consuming platform is disabled', async () => {
  let signal!: AbortSignal;
  let finish!: (response: Response) => void;
  const fetch = vi.fn((_url: string, init: RequestInit) => {
    signal = required(init.signal, 'fetch signal');
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  vi.stubGlobal('fetch', fetch);
  const initial = { ...consentedSettings, apiKey: 'key', model: 'model' };
  const send = await loadBackground(initial);
  const youtube = send({
    type: 'translate',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    text: 'Shared.',
  });
  const x = send(
    { type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'Shared.' },
    { url: 'https://x.com/example/status/episode', tab: fakeTab({ id: 2 }) },
  );
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1), wait);
  const { saveSettings } = await import('../src/shared/storage');
  await saveSettings({ ...initial, youtube: false });
  await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1), wait);
  expect(signal.aborted).toBe(false);
  finish(providerReply(['Shared.'], () => '共享译文'));
  await expect(x).resolves.toEqual({
    ok: true,
    data: { translation: '共享译文', provider: 'openai' },
  });
  await youtube;
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('sends only an opaque translation revision, retaining it for style changes', async () => {
  const initial = { ...consentedSettings, apiKey: 'secret-key', model: 'private-model' };
  const send = await loadBackground(initial);
  const before = await send({ type: 'settings' });
  const { saveSettings } = await import('../src/shared/storage');
  await saveSettings({ ...initial, subtitleGap: 16 });
  await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(1), wait);
  const style = await send({ type: 'settings' });
  const beforeRevision = translationRevisionOf(before.data);
  expect(style.data).toMatchObject({
    translationRevision: beforeRevision,
  });
  await saveSettings({ ...initial, model: 'other-private-model' });
  await vi.waitFor(() => expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2), wait);
  const provider = await send({ type: 'settings' });
  expect(provider.data).not.toMatchObject({
    translationRevision: beforeRevision,
  });
  expect(JSON.stringify(provider)).not.toMatch(/secret-key|private-model|api\.openai/);
});

it('prints a page trace event with its tab and only the known fields', async () => {
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  const send = await loadBackground({ ...consentedSettings, apiKey: 'trusted-secret', model: 'm' });
  const event = {
    type: 'trace',
    run: 'run-1',
    time: 12.5,
    paused: false,
    seeking: false,
    state: 'loading',
    cue: 4,
    start: 12,
    end: 15,
    segment: 0,
    text: 'Hello',
    apiKey: 'page-supplied',
  };
  await expect(send(event)).resolves.toEqual({ ok: true });
  await expect(send({ ...event, time: -1 })).resolves.toMatchObject({ ok: false });
  expect(debug.mock.calls).toEqual([
    [
      '[subline] {"e":"view","tab":"1:0","run":"run-1","t":12.5,"state":"loading","paused":false,"seeking":false,"cue":4,"start":12,"end":15,"seg":0,"text":"Hello"}',
    ],
  ]);
  debug.mockRestore();
});

it('keeps translations in session storage, without the API key, for a restarted worker', async () => {
  const fetch = vi
    .fn<(url: string, init?: RequestInit) => Promise<Response>>()
    .mockResolvedValue(providerReply(['Hello'], () => '你好'));
  vi.stubGlobal('fetch', fetch);
  const session = new Map<string, unknown>();
  const saved = { ...consentedSettings, apiKey: 'trusted-secret', model: 'model' };
  let send = await loadBackground(saved, session);
  await expect(
    send({ type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'Hello' }),
  ).resolves.toEqual({
    ok: true,
    data: { translation: '你好', provider: 'openai' },
  });
  await vi.waitFor(() => expect([...session.values()]).toContain('你好'));
  expect(JSON.stringify([...session])).not.toContain('trusted-secret');
  const prefix = 'subline.translation.v3:';
  const storedKey = required(
    [...session.keys()].find((key) => key.startsWith(prefix)),
    'stored translation key',
  );
  const parsedIdentity = parseJson(storedKey.slice(prefix.length));
  if (!Array.isArray(parsedIdentity)) throw new Error('Expected identity array');
  const identity: readonly unknown[] = parsedIdentity;
  const invalid = [
    { text: 'Blank.', value: ' ' },
    { text: 'Oversized.', value: '字'.repeat(5001) },
    { text: 'Legacy parts.', value: { parts: ['整句译文'] } },
    { text: 'Null.', value: null },
  ];
  session.set(storedKey, ' 你好 ');
  for (const { text, value } of invalid)
    session.set(prefix + JSON.stringify([...identity.slice(0, -1), text]), value);

  vi.resetModules();
  send = await loadBackground(saved, session);
  await expect(
    send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Hello',
      cacheOnly: true,
    }),
  ).resolves.toEqual({
    ok: true,
    data: { translation: '你好', provider: 'openai' },
  });
  for (const { text } of invalid)
    await expect(
      send({
        type: 'translate',
        captionLanguage: 'en',
        pageTitle: 'Video title',
        text,
        cacheOnly: true,
      }),
    ).resolves.toEqual({
      ok: true,
      data: null,
    });
  expect(fetch).toHaveBeenCalledTimes(1);
});

function microsoftTexts(init: RequestInit): string[] {
  const parsed = parseJson(bodyText(init));
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string')
    : [];
}

function dualProvider() {
  const pending: { microsoft: boolean; texts: string[]; resolve: (value: Response) => void }[] = [];
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const microsoft = url.startsWith(MICROSOFT_ORIGIN);
    const texts = microsoft ? microsoftTexts(init) : requestedTexts(init);
    return new Promise<Response>((resolve) => pending.push({ microsoft, texts, resolve }));
  });
  vi.stubGlobal('fetch', fetch);
  const sent = (microsoft: boolean) =>
    pending.filter((request) => request.microsoft === microsoft).flatMap(({ texts }) => texts);
  const posts = (microsoft: boolean) =>
    pending.filter((request) => request.microsoft === microsoft).length;
  const answer = (microsoft: boolean) => {
    for (const request of pending.filter((item) => item.microsoft === microsoft))
      request.resolve(
        microsoft
          ? Response.json(
              request.texts.map((text) => ({
                translations: [{ text: `微软 ${text}`, to: 'zh-Hans' }],
              })),
            )
          : providerReply(request.texts, (text) => `OpenAI ${text}`),
      );
  };
  return { sent, posts, answer };
}

const dualSettings: Settings = {
  ...consentedSettings,
  providerConsent: `https://api.openai.com,${MICROSOFT_ORIGIN}`,
  apiKey: 'key',
  model: 'model',
};
const window = (time: number, texts: string[]) => ({
  type: 'prefetch',
  captionLanguage: 'en',
  pageTitle: 'Video title',
  time,
  rate: 1,
  cues: packedCues(texts, time + 5),
});
const batch = (prefix: string) =>
  Array.from({ length: translationBatchLimit }, (_, index) => `${prefix}${index}`);
const openai = (texts: string[]) => texts.map((text) => `OpenAI ${text}`);
const wait = { timeout: 3000, interval: 1 };

it('recovers the stopped current caption while its old cacheOnly or active request waits', async () => {
  for (const cacheOnly of [false, true]) {
    vi.useRealTimers();
    vi.resetModules();
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings);
    const opening = send(window(0, batch('A')));
    await vi.waitFor(() => expect(sent(true)).toEqual(batch('A')), wait);
    answer(false);
    answer(true);
    await opening;
    let original: Reply | undefined;
    const work = send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Current',
    });
    await vi.waitFor(() => expect(sent(false)).toContain('Current'), wait);
    const lookup = cacheOnly
      ? send({
          type: 'translate',
          captionLanguage: 'en',
          pageTitle: 'Video title',
          text: 'Current',
          cacheOnly: true,
        })
      : work;
    void lookup.then((result) => {
      original = result;
    });
    const state = await send({ type: 'settings' });
    const revision = translationRevisionOf(state.data);
    const pair = portPair(
      RECOVERY_PORT +
        JSON.stringify({
          type: 'translate',
          text: 'Current',
          captionLanguage: 'en',
          pageTitle: 'Video title',
          revision,
          paused: false,
        }),
      {
        id: 'extension-id',
        url: 'https://www.youtube.com/watch?v=example',
        frameId: 0,
        tab: fakeTab({ id: 1 }),
      },
    );
    const received: unknown[] = [];
    pair.client.onMessage.addListener((message: unknown) => {
      received.push(message);
      if (message && typeof message === 'object' && 'type' in message && message.type === 'sync')
        pair.client.postMessage({ type: 'sync-state', paused: false });
    });
    vi.mocked(chrome.runtime.onConnect.addListener).mock.calls[0][0](pair.server);
    await vi.waitFor(() => expect(sent(true)).toContain('Current'), wait);
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toContainEqual({
      type: 'translation',
      translation: '微软 Current',
      provider: 'microsoft',
    });
    expect(original).toBeUndefined();
    answer(false);
    await Promise.all([work, lookup]);
    expect(original).toEqual({
      ok: true,
      data: { translation: 'OpenAI Current', provider: 'openai' },
    });
    const next = send(window(10, batch('B')));
    await vi.waitFor(() => expect(sent(false)).toContain('B0'), wait);
    expect(sent(true)).toEqual([...batch('A'), 'Current']);
    expect(sent(false).filter((text) => text === 'Current')).toHaveLength(1);
    answer(false);
    await next;
  }
});

it('runs Microsoft beside OpenAI again after a seek until OpenAI covers the new window', async () => {
  const session = new Map<string, unknown>();
  const { sent, answer } = dualProvider();
  const send = await loadBackground(dualSettings, session);
  const opening = send(window(0, batch('A')));
  await vi.waitFor(() => expect(sent(true)).toEqual(batch('A')), wait);
  answer(false);
  answer(true);
  await expect(opening).resolves.toEqual({ ok: true, data: openai(batch('A')) });

  const caughtUp = send(window(0, batch('B')));
  await vi.waitFor(() => expect(sent(false)).toEqual([...batch('A'), ...batch('B')]), wait);
  answer(false);
  await caughtUp;
  expect(sent(true)).toEqual(batch('A'));

  await send({ type: 'prefetch-hold', time: 600 });
  const seeked = send(window(600, batch('X')));
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  await vi.waitFor(() => expect(sent(true)).toEqual([...batch('A'), ...batch('X')]), wait);
  answer(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    [...session]
      .filter(([key]) => key.startsWith('subline.translation.v3:'))
      .map(([, value]) => value),
  ).not.toContain('微软 X0');
  expect([...session.values()]).toContain('微软 X0');
  await vi.waitFor(
    () => expect(sent(false)).toEqual([...batch('A'), ...batch('B'), ...batch('X')]),
    wait,
  );
  answer(false);
  await expect(seeked).resolves.toEqual({ ok: true, data: openai(batch('X')) });
  await expect(
    send({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'X0',
      cacheOnly: true,
    }),
  ).resolves.toEqual({ ok: true, data: { translation: 'OpenAI X0', provider: 'openai' } });
  await vi.advanceTimersByTimeAsync(0);
  expect([...session.values()]).toContain('OpenAI X0');
  expect([...session.values()]).not.toContain('微软 X0');

  const steady = send(window(600, batch('Y')));
  await vi.waitFor(() => expect(sent(false)).toContain('Y0'), wait);
  answer(false);
  await steady;
  expect(sent(true)).toEqual([...batch('A'), ...batch('X')]);
});

it('stops Microsoft during sliding-window playback once OpenAI catches up and stays stopped at 2x', async () => {
  for (const { rate, openaiDelayMs } of [
    { rate: 1, openaiDelayMs: 3000 },
    { rate: 2, openaiDelayMs: 5000 },
  ]) {
    vi.useRealTimers();
    vi.resetModules();
    const { playbackCues, timedCaptions } = await import('../src/core/timeline');
    const cues = timedCaptions(
      Array.from({ length: 120 }, (_, index) => ({
        startTime: index * 2.5,
        endTime: (index + 1) * 2.5,
        text: `Rate ${rate} Cue ${index + 1}.`,
      })),
    );
    const session = new Map<string, unknown>();
    let openaiRequests = 0;
    let microsoftRequests = 0;
    let steadyMicrosoftRequests = 0;
    let phase: 'opening' | 'steady' | 'seek' = 'opening';
    const openaiDone = new Set<string>();
    const fetch = vi.fn((url: string, init: RequestInit) => {
      const microsoft = url.startsWith(MICROSOFT_ORIGIN);
      const texts = microsoft ? microsoftTexts(init) : requestedTexts(init);
      if (microsoft) {
        microsoftRequests++;
        if (phase === 'steady') steadyMicrosoftRequests++;
      } else {
        openaiRequests++;
      }
      const delay = microsoft ? 200 : openaiDelayMs;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!microsoft) for (const text of texts) openaiDone.add(text);
          resolve(
            microsoft
              ? Response.json(
                  texts.map((text) => ({
                    translations: [{ text: `微软 ${text}`, to: 'zh-Hans' }],
                  })),
                )
              : providerReply(texts, (text) => `OpenAI ${text}`),
          );
        }, delay);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetch);
    const send = await loadBackground(dualSettings, session);
    const stepWallMs = Math.round(1000 / rate);
    let reusedPreviewText: string | undefined;
    for (let videoTime = 0; videoTime <= 120; videoTime++) {
      if (videoTime === 45) phase = 'steady';
      void send({
        type: 'prefetch',
        captionLanguage: 'en',
        pageTitle: 'Video title',
        time: videoTime,
        rate,
        cues: playbackCues(cues, videoTime),
      });
      await vi.advanceTimersByTimeAsync(stepWallMs);
      if (rate === 2 && !reusedPreviewText && openaiDone.size >= 15) {
        const previewEntry = [...session.entries()].find(
          (entry): entry is [string, string] =>
            entry[0].startsWith('subline.translation.preview:') &&
            typeof entry[1] === 'string' &&
            entry[1].startsWith('微软 '),
        );
        if (previewEntry) {
          const text = previewEntry[1].slice('微软 '.length);
          if (!openaiDone.has(text)) {
            reusedPreviewText = text;
            expect([...session.values()]).not.toContain('微软 Rate 2 Cue 3.');
            const beforeReuseMicrosoft = microsoftRequests;
            const state = await send({ type: 'settings' });
            const revision = translationRevisionOf(state.data);
            const pair = portPair(
              RECOVERY_PORT +
                JSON.stringify({
                  type: 'translate',
                  text,
                  captionLanguage: 'en',
                  pageTitle: 'Video title',
                  revision,
                  paused: false,
                }),
              {
                id: 'extension-id',
                url: 'https://www.youtube.com/watch?v=example',
                frameId: 0,
                tab: fakeTab({ id: 1 }),
              },
            );
            const received: unknown[] = [];
            pair.client.onMessage.addListener((message: unknown) => {
              received.push(message);
              if (
                message &&
                typeof message === 'object' &&
                'type' in message &&
                message.type === 'sync'
              )
                pair.client.postMessage({ type: 'sync-state', paused: false });
            });
            vi.mocked(chrome.runtime.onConnect.addListener).mock.calls[0][0](pair.server);
            await vi.advanceTimersByTimeAsync(0);
            expect(received).toContainEqual({
              type: 'translation',
              translation: `微软 ${text}`,
              provider: 'microsoft',
            });
            await expect(
              send({
                type: 'translate',
                captionLanguage: 'en',
                pageTitle: 'Video title',
                text,
              }),
            ).resolves.toEqual({
              ok: true,
              data: { translation: `微软 ${text}`, provider: 'microsoft' },
            });
            expect(microsoftRequests).toBe(beforeReuseMicrosoft);
          }
        }
      }
    }
    if (rate === 2) {
      expect(reusedPreviewText).toBeDefined();
      expect([...session.values()]).not.toContain(`微软 ${reusedPreviewText}`);
      expect([...session.values()]).toContain(`OpenAI ${reusedPreviewText}`);
    }
    expect(microsoftRequests, `rate=${rate} opening should use Microsoft`).toBeGreaterThan(0);
    expect(openaiRequests, `rate=${rate} should send OpenAI requests`).toBeGreaterThan(0);
    expect(
      steadyMicrosoftRequests,
      `rate=${rate} steady playback must not send Microsoft prefetch requests`,
    ).toBe(0);

    phase = 'seek';
    const beforeSeekMicrosoft = microsoftRequests;
    await send({ type: 'prefetch-hold', time: 200 });
    void send({
      type: 'prefetch',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      time: 200,
      rate,
      cues: playbackCues(cues, 200),
    });
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(microsoftRequests, `rate=${rate} seek should re-enable Microsoft`).toBeGreaterThan(
      beforeSeekMicrosoft,
    );
    for (let videoTime = 201; videoTime <= 270; videoTime++) {
      if (videoTime === 245) phase = 'steady';
      void send({
        type: 'prefetch',
        captionLanguage: 'en',
        pageTitle: 'Video title',
        time: videoTime,
        rate,
        cues: playbackCues(cues, videoTime),
      });
      await vi.advanceTimersByTimeAsync(stepWallMs);
    }
    expect(
      steadyMicrosoftRequests,
      `rate=${rate} steady playback after seek must stop Microsoft again`,
    ).toBe(0);
  }
});

it('keeps Microsoft active across silent intros, OpenAI failures, and partial post-seek completion', async () => {
  const { playbackCues, timedCaptions } = await import('../src/core/timeline');
  const { sent, answer } = dualProvider();
  const send = await loadBackground(dualSettings);

  const introCues = timedCaptions([{ startTime: 45, endTime: 48, text: 'After intro.' }]);
  await send({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 0,
    rate: 1,
    cues: playbackCues(introCues, 0),
  });
  expect(sent(true)).toEqual([]);
  const entered = send({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 30,
    rate: 1,
    cues: playbackCues(introCues, 30),
  });
  await vi.waitFor(() => expect(sent(true)).toEqual(['After intro.']), wait);
  answer(false);
  answer(true);
  await entered;

  await send({ type: 'prefetch-hold', time: 100 });
  const pendingOpenAI: {
    texts: string[];
    resolve: (response: Response) => void;
  }[] = [];
  const microsoftSent: string[][] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      if (url.startsWith(MICROSOFT_ORIGIN)) {
        const texts = microsoftTexts(init);
        microsoftSent.push(texts);
        return Promise.resolve(
          Response.json(
            texts.map((text) => ({ translations: [{ text: `微软 ${text}`, to: 'zh-Hans' }] })),
          ),
        );
      }
      const texts = requestedTexts(init);
      return new Promise<Response>((resolve) => pendingOpenAI.push({ texts, resolve }));
    }),
  );

  const failBatch = send(window(100, batch('F')));
  await vi.waitFor(() => expect(pendingOpenAI).toHaveLength(1), wait);
  await vi.waitFor(() => expect(microsoftSent).toEqual([batch('F')]), wait);
  pendingOpenAI[0].resolve(new Response('', { status: 500 }));
  await failBatch;

  const afterFail = send(window(100, [...batch('F'), ...batch('G')]));
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  await vi.waitFor(() => expect(microsoftSent.flat()).toContain('G0'), wait);
  await afterFail;

  await vi.advanceTimersByTimeAsync(15_000);
  const recovered = send(window(120, batch('R')));
  await vi.waitFor(() => expect(pendingOpenAI).toHaveLength(2), wait);
  await vi.waitFor(() => expect(microsoftSent.flat()).toContain('R0'), wait);
  pendingOpenAI[1].resolve(providerReply(pendingOpenAI[1].texts, (text) => `OpenAI ${text}`));
  await recovered;

  const postRecovery = send(window(120, batch('S')));
  await vi.waitFor(() => expect(pendingOpenAI).toHaveLength(3), wait);
  const microsoftBeforePostRecovery = microsoftSent.length;
  pendingOpenAI[2].resolve(providerReply(pendingOpenAI[2].texts, (text) => `OpenAI ${text}`));
  await postRecovery;
  expect(microsoftSent).toHaveLength(microsoftBeforePostRecovery);

  await send({ type: 'prefetch-hold', time: 300 });
  const imminent = { text: 'P-now', start: 300.5, end: 302 };
  const partialCues = [imminent, ...packedCues(batch('P'), 305)];
  const postSeek = send({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 300,
    rate: 1,
    cues: partialCues,
  });
  await vi.waitFor(() => expect(pendingOpenAI).toHaveLength(5), wait);
  await vi.waitFor(() => expect(microsoftSent.flat()).toContain('P0'), wait);
  const imminentOpenAI = required(
    pendingOpenAI.find((item) => item.texts.includes('P-now')),
    'imminent OpenAI batch',
  );
  const restOpenAI = required(
    pendingOpenAI.find((item) => item.texts.includes('P0')),
    'remaining OpenAI batch',
  );
  imminentOpenAI.resolve(providerReply(imminentOpenAI.texts, (text) => `OpenAI ${text}`));
  await vi.advanceTimersByTimeAsync(0);
  const nextWhilePartial = send({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 300,
    rate: 1,
    cues: [...partialCues, ...packedCues(batch('Q'), 310)],
  });
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  await vi.waitFor(() => expect(microsoftSent.flat()).toContain('Q0'), wait);
  restOpenAI.resolve(providerReply(restOpenAI.texts, (text) => `OpenAI ${text}`));
  const extraOpenAI = required(
    pendingOpenAI.find((item) => item.texts.includes('Q0')),
    'extra OpenAI batch',
  );
  extraOpenAI.resolve(providerReply(extraOpenAI.texts, (text) => `OpenAI ${text}`));
  await Promise.all([postSeek, nextWhilePartial]);
  const microsoftBeforeAfterPostSeek = microsoftSent.length;
  const steadyAfterPostSeek = send(window(300, batch('Z')));
  await vi.waitFor(
    () => expect(pendingOpenAI.some((item) => item.texts.includes('Z0'))).toBe(true),
    wait,
  );
  const steadyOpenAI = required(
    pendingOpenAI.find((item) => item.texts.includes('Z0')),
    'steady OpenAI batch',
  );
  steadyOpenAI.resolve(providerReply(steadyOpenAI.texts, (text) => `OpenAI ${text}`));
  await steadyAfterPostSeek;
  expect(microsoftSent).toHaveLength(microsoftBeforeAfterPostSeek);
});

it('keeps Microsoft for the new window when the landing finishes before the seek ends', async () => {
  for (const inFlight of [false, true]) {
    vi.useRealTimers();
    vi.resetModules();
    const { sent, answer } = dualProvider();
    const send = await loadBackground(dualSettings);
    const opening = send(window(0, batch('A')));
    await vi.waitFor(() => expect(sent(true)).toEqual(batch('A')), wait);
    answer(false);
    answer(true);
    await opening;

    const landing = {
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Landing',
    };
    if (inFlight) {
      void send(landing);
      await vi.waitFor(() => expect(sent(false)).toContain('Landing'), wait);
    }
    await send({ type: 'prefetch-hold', time: 600 });
    const prepared = send({ ...landing, landing: true });
    await vi.waitFor(() => expect(sent(false)).toContain('Landing'), wait);
    answer(false);
    await expect(prepared).resolves.toEqual({
      ok: true,
      data: { translation: 'OpenAI Landing', provider: 'openai' },
    });

    await expect(send(landing)).resolves.toEqual({
      ok: true,
      data: { translation: 'OpenAI Landing', provider: 'openai' },
    });
    const seeked = send(window(600, batch('X')));
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    await vi.waitFor(() => expect(sent(true)).toEqual([...batch('A'), ...batch('X')]), wait);
    answer(true);
    await vi.waitFor(() => expect(sent(false)).toEqual(expect.arrayContaining(batch('X'))), wait);
    answer(false);
    await expect(seeked).resolves.toEqual({ ok: true, data: openai(batch('X')) });
  }
});

it('takes OpenAI translations from the cache after a seek and asks Microsoft only for the rest', async () => {
  const { sent, answer } = dualProvider();
  const send = await loadBackground(dualSettings);
  const opening = send(window(0, batch('A')));
  await vi.waitFor(() => expect(sent(true)).toEqual(batch('A')), wait);
  answer(false);
  answer(true);
  await opening;
  const caughtUp = send(window(0, batch('B')));
  await vi.waitFor(() => expect(sent(false)).toEqual([...batch('A'), ...batch('B')]), wait);
  answer(false);
  await caughtUp;

  await send({ type: 'prefetch-hold', time: 0 });
  await expect(
    send({ type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'B0' }),
  ).resolves.toEqual({ ok: true, data: { translation: 'OpenAI B0', provider: 'openai' } });
  const cached = batch('B').slice(0, 4);
  const back = send(window(0, [...cached, ...batch('C')]));
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  await vi.waitFor(() => expect(sent(true)).toEqual([...batch('A'), ...batch('C')]), wait);
  await vi.waitFor(
    () => expect(sent(false)).toEqual([...batch('A'), ...batch('B'), ...batch('C')]),
    wait,
  );
  answer(false);
  answer(true);
  await expect(back).resolves.toEqual({ ok: true, data: openai([...cached, ...batch('C')]) });
  expect(sent(true)).toEqual([...batch('A'), ...batch('C')]);
});

it('keeps a Microsoft translation only in temporary session entries until OpenAI finishes', async () => {
  const session = new Map<string, unknown>();
  const { sent, answer } = dualProvider();
  const send = await loadBackground(dualSettings, session);
  const pending = send({
    type: 'translate',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    text: 'Hello',
  });
  await vi.waitFor(() => expect(sent(true)).toEqual(['Hello']), wait);
  answer(true);
  await expect(pending).resolves.toEqual({
    ok: true,
    data: { translation: '微软 Hello', provider: 'microsoft' },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    [...session]
      .filter(([key]) => key.startsWith('subline.translation.v3:'))
      .map(([, value]) => value),
  ).not.toContain('微软 Hello');
  expect([...session.values()]).toContain('微软 Hello');
  let cached: Reply | undefined;
  const lookup = send({
    type: 'translate',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    text: 'Hello',
    cacheOnly: true,
  }).then((value) => {
    cached = value;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(cached).toBeUndefined();
  answer(false);
  await lookup;
  expect(cached).toEqual({ ok: true, data: { translation: 'OpenAI Hello', provider: 'openai' } });
  await vi.advanceTimersByTimeAsync(0);
  expect([...session.values()]).toContain('OpenAI Hello');
  expect([...session.values()]).not.toContain('微软 Hello');
  expect(sent(true)).toEqual(['Hello']);
});

it('reuses a Microsoft fallback from session storage only within the current window', async () => {
  const session = new Map<string, unknown>();
  const { sent, answer } = dualProvider();
  const send = await loadBackground(dualSettings, session);
  const first = send(window(0, batch('A')));
  await vi.waitFor(() => expect(sent(true)).toEqual(batch('A')), wait);
  answer(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    [...session]
      .filter(([key]) => key.startsWith('subline.translation.v3:'))
      .map(([, value]) => value),
  ).not.toContain('微软 A0');
  expect([...session.values()]).toContain('微软 A0');
  const again = send(window(0, batch('A')));
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  expect(sent(true)).toEqual(batch('A'));
  const previewKey = required(
    [...session.keys()].find(
      (key) => key.startsWith('subline.translation.preview:') && session.get(key) === '微软 A0',
    ),
    'preview key',
  );
  session.set(previewKey, '会话中的临时译文');
  await expect(
    send({ type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'A0' }),
  ).resolves.toEqual({
    ok: true,
    data: { translation: '会话中的临时译文', provider: 'microsoft' },
  });
  expect(sent(true)).toEqual(batch('A'));
  answer(false);
  await expect(first).resolves.toEqual({ ok: true, data: openai(batch('A')) });
  await expect(again).resolves.toEqual({ ok: true, data: openai(batch('A')) });
  await vi.advanceTimersByTimeAsync(0);
  expect([...session.values()]).toContain('OpenAI A0');
  expect([...session.values()]).not.toContain('微软 A0');
  expect([...session.values()]).not.toContain('会话中的临时译文');
});

it('shows the Microsoft translation while the OpenAI send window is full', async () => {
  const { sent, posts, answer } = dualProvider();
  const send = await loadBackground(dualSettings);
  const cues = [
    { text: 'Now', start: 600.5, end: 602 },
    { text: 'Soon', start: 605, end: 606 },
    { text: 'Later', start: 615.1, end: 616 },
  ];
  const prefetched = send({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 600,
    rate: 1,
    cues,
  });
  await vi.waitFor(() => expect(sent(false)).toEqual(['Now', 'Soon', 'Later']), wait);
  expect(posts(false)).toBe(translationSendsPerSecond);
  expect(posts(true)).toBe(translationSendsPerSecond);
  expect(sent(true)).toEqual(['Now', 'Soon', 'Later']);
  const shown = send({
    type: 'translate',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    text: 'Now',
  });
  answer(true);
  await expect(shown).resolves.toEqual({
    ok: true,
    data: { translation: '微软 Now', provider: 'microsoft' },
  });
  expect(sent(false)).toEqual(['Now', 'Soon', 'Later']);
  answer(false);
  await expect(prefetched).resolves.toEqual({
    ok: true,
    data: ['OpenAI Now', 'OpenAI Soon', 'OpenAI Later'],
  });
});

it('keeps Microsoft enabled after an abandoned OpenAI or Microsoft cache lookup finishes', async () => {
  for (const provider of ['OpenAI', 'Microsoft'] as const) {
    vi.useRealTimers();
    vi.resetModules();
    vi.useFakeTimers();
    const session = sessionStorage();
    vi.stubGlobal('chrome', { storage: { session } });
    const { HybridTranslationQueue } = await import('../src/extension/queue');
    const queue = new HybridTranslationQueue();
    const settings: CaptionTranslationSettings = {
      ...dualSettings,
      captionLanguage: 'en',
      pageTitle: 'Video title',
    };
    const { sent, answer } = dualProvider();
    const opening = queue.prefetch('tab', settings, packedCues(batch('A')));
    await vi.advanceTimersByTimeAsync(0);
    answer(false);
    answer(true);
    await opening;
    queue.hold('tab', 0);

    const read = required(session.get.getMockImplementation(), 'session.get implementation');
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let waiting = false;
    session.get.mockImplementation(async (keys) => {
      const stored = await read(keys);
      if (
        !waiting &&
        Array.isArray(keys) &&
        keys.some((key) => key.startsWith('subline.translation.v3:["microsoft",')) ===
          (provider === 'Microsoft')
      ) {
        waiting = true;
        await blocked;
      }
      return stored;
    });
    const abandoned = queue.prefetch('tab', settings, packedCues(batch('A')));
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting).toBe(true);
    queue.hold('tab', 600);
    const landing = queue.prefetch('tab', settings, packedCues(batch('X'), 605), 600);
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(sent(true)).toContain('X0');
    resume();
    await abandoned;
    const following = queue.prefetch('tab', settings, packedCues(batch('Y'), 605), 600);
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(sent(true)).toContain('Y0');
    answer(false);
    answer(true);
    await Promise.all([landing, following]);
  }
});

it('keeps the DOM landing fallback queued when a pre-seek OpenAI result finishes', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('chrome', { storage: { session: sessionStorage() } });
  const { HybridTranslationQueue } = await import('../src/extension/queue');
  const queue = new HybridTranslationQueue();
  const settings: CaptionTranslationSettings = {
    ...dualSettings,
    captionLanguage: 'en',
    pageTitle: 'Video title',
  };
  const { sent, answer } = dualProvider();
  for (const consumer of ['busy-1', 'busy-2', 'tab']) {
    void queue.request(consumer, settings, consumer);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(sent(true)).toEqual(['busy-1', 'busy-2', 'tab']);
  queue.hold('tab', 50);
  const landing = queue.request('tab', settings, 'Landing');
  await vi.advanceTimersByTimeAsync(0);
  answer(false);
  await vi.advanceTimersByTimeAsync(providerSendWindowMs);
  expect(sent(true)).toContain('Landing');
  answer(true);
  await expect(landing).resolves.toEqual({ translation: '微软 Landing', provider: 'microsoft' });
  queue.reset();
});

it('keeps Microsoft enabled when a visible result finishes during a prefetch lookup', async () => {
  vi.useFakeTimers();
  const session = sessionStorage();
  vi.stubGlobal('chrome', { storage: { session } });
  const { HybridTranslationQueue } = await import('../src/extension/queue');
  const queue = new HybridTranslationQueue();
  const settings: CaptionTranslationSettings = {
    ...dualSettings,
    captionLanguage: 'en',
    pageTitle: 'Video title',
  };
  const { sent, answer } = dualProvider();
  const visible = { text: 'Visible', start: 0, end: 3 };
  const opening = queue.prefetch('tab', settings, [visible]);
  await vi.advanceTimersByTimeAsync(0);
  const shown = queue.request('tab', settings, 'Visible');
  await vi.advanceTimersByTimeAsync(0);

  const read = required(session.get.getMockImplementation(), 'session.get implementation');
  let resume!: () => void;
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  session.get.mockImplementation(async (keys) => {
    const stored = await read(keys);
    if (Array.isArray(keys) && keys.some((key) => key.startsWith('subline.translation.v3:')))
      await blocked;
    return stored;
  });
  const refreshed = queue.prefetch('tab', settings, [
    visible,
    { text: 'Upcoming', start: 3, end: 7 },
  ]);
  await vi.advanceTimersByTimeAsync(0);
  answer(false);
  await expect(shown).resolves.toEqual({ translation: 'OpenAI Visible', provider: 'openai' });
  resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(sent(true)).toContain('Upcoming');
  answer(false);
  answer(true);
  await expect(refreshed).resolves.toEqual(['OpenAI Visible', 'OpenAI Upcoming']);
  await opening;
});

it('replies with errors in the saved interface language and follows its changes', async () => {
  const send = await loadBackground({ ...DEFAULT_SETTINGS, enabled: false, uiLanguage: 'ja' });
  const request = { type: 'translate', captionLanguage: 'en', pageTitle: 'Video title', text: 'A' };
  await expect(send(request)).resolves.toEqual({
    ok: false,
    failure: { kind: 'error', message: 'バイリンガル字幕はオフです。' },
  });
  await (await import('../src/shared/storage')).saveSettings({ uiLanguage: 'zh-TW' });
  const expected = { ok: false, failure: { kind: 'error', message: '雙語字幕已關閉。' } };
  for (let attempt = 0; attempt < 50; attempt++) {
    if (JSON.stringify(await send(request)) === JSON.stringify(expected)) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  await expect(send(request)).resolves.toEqual(expected);
});

it('assigns distinct batch IDs and providers across OpenAI and Microsoft queues', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('chrome', { storage: { session: sessionStorage() } });
  const { HybridTranslationQueue } = await import('../src/extension/queue');
  const events: Record<string, unknown>[] = [];
  const queue = new HybridTranslationQueue(undefined, (event) => events.push(event));
  const settings: CaptionTranslationSettings = {
    ...dualSettings,
    captionLanguage: 'en',
    pageTitle: 'Video title',
  };
  const { answer } = dualProvider();
  const pending = queue.request('1:0', settings, 'Hybrid');
  await vi.advanceTimersByTimeAsync(0);
  answer(true);
  await expect(pending).resolves.toEqual({ translation: '微软 Hybrid', provider: 'microsoft' });
  answer(false);
  await vi.advanceTimersByTimeAsync(0);
  const batches = events.filter((event) => event.e === 'batch');
  expect(batches.map((event) => event.provider).sort()).toEqual(['microsoft', 'openai']);
  expect(new Set(batches.map((event) => event.id)).size).toBe(2);
  queue.reset();
});
