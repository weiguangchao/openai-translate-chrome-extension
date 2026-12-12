import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CaptionController } from '../src/core/controller';
import type { CaptionSource, Platform } from '../src/core/platform';
import type { TranslatedCaption } from '../src/shared/caption-translation';
import type { Reply } from '../src/shared/messages';
import type { TranslateFailure } from '../src/shared/provider-error';
import { publicSettings } from '../src/shared/settings';
import { consentedSettings } from './fixtures/settings';
import { required } from './fixtures/assert';

let controller: CaptionController | undefined;
let source: CaptionSource;
let platform: Platform;
const translated = (translation: string): TranslatedCaption => ({
  translation,
  provider: 'openai',
});
const sendMessage = vi.fn(
  (message: {
    type: string;
    text?: string;
    pageTitle?: string;
  }): Promise<Reply<TranslatedCaption | null>> =>
    Promise.resolve({
      ok: true,
      data: message.type === 'translate' ? translated(`译文 ${message.text}`) : null,
    }),
);

beforeEach(() => {
  vi.useFakeTimers();
  sendMessage.mockReset().mockImplementation((message) =>
    Promise.resolve({
      ok: true,
      data: message.type === 'translate' ? translated(`译文 ${message.text}`) : null,
    }),
  );
  vi.stubGlobal('chrome', { runtime: { id: 'extension-id', sendMessage } });
  document.body.innerHTML = '<div id="player"><video></video><div id="layer">Native</div></div>';
  const video = required(document.querySelector('video'), 'video');
  Object.defineProperties(video, {
    textTracks: { value: [] },
    readyState: { value: 1 },
    paused: { value: false, configurable: true },
  });
  source = { kind: 'waiting', language: null, mode: 'checking' };
  platform = {
    id: 'x',
    toolbar: () => null,
    style: '.subline-player #layer { opacity: 0 !important; }',
    videoId: () => 'video',
    title: () => 'Video title',
    findPlayer: (element) => element.parentElement,
    source: () => source,
    reset: vi.fn(),
    destroy: vi.fn(),
  };
});

afterEach(() => {
  controller?.destroy();
  controller = undefined;
  document.documentElement.removeAttribute('data-subline-trace');
  document.documentElement.removeAttribute('data-subline-trace-worker');
  Reflect.deleteProperty(document, 'fullscreenElement');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const lines = () =>
  [
    ...required(
      document.querySelector('[data-subline-overlay]')?.shadowRoot,
      'overlay shadowRoot',
    ).querySelectorAll<HTMLElement>('.line'),
  ].map((line) => (line.hidden ? null : line.textContent));

it('shows only the error text for every failure kind without its source or a prefix', async () => {
  for (const { failure, text } of [
    { failure: { kind: 'timeout' }, text: 'Request timed out' },
    { failure: { kind: 'unsupported-language' }, text: 'Unsupported subtitle language' },
    { failure: { kind: 'http', status: 401, message: 'Invalid key.' }, text: 'Invalid key.' },
    { failure: { kind: 'http', status: 429, message: 'Rate limited.' }, text: 'Rate limited.' },
    {
      failure: { kind: 'http', status: 500, message: 'Provider failed.' },
      text: 'Provider failed.',
    },
    { failure: { kind: 'error', message: 'Invalid response.' }, text: 'Invalid response.' },
  ] satisfies { failure: TranslateFailure; text: string }[]) {
    controller?.destroy();
    sendMessage.mockImplementation(async (message) =>
      message.type === 'translate' ? { ok: false, failure } : { ok: true, data: null },
    );
    source = {
      kind: 'live',
      language: 'en',
      mode: 'model',
      read: () => ({ text: 'Source caption', layers: [], nativeTrack: false }),
    };
    controller = new CaptionController(
      () => platform,
      publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines(), failure.kind).toEqual([null, text]);
  }
});

it('releases a DOM-only consumer when the controller is destroyed', async () => {
  source = {
    kind: 'live',
    language: 'en',
    mode: 'model',
    read: () => ({ text: 'DOM caption', layers: [], nativeTrack: false }),
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['DOM caption', '译文 DOM caption']);
  sendMessage.mockClear();
  controller.destroy();
  await vi.advanceTimersByTimeAsync(0);
  expect(sendMessage).toHaveBeenCalledWith({
    type: 'prefetch',
    captionLanguage: null,
    pageTitle: '',
    time: 0,
    rate: 1,
    cues: [],
  });
});

it('replaces a live translation when its language changes but its text stays the same', async () => {
  source = {
    kind: 'live',
    language: 'en',
    mode: 'model',
    read: () => ({ text: 'Same text', layers: [], nativeTrack: false }),
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Same text', '译文 Same text']);
  sendMessage.mockImplementation(async () => ({ ok: true, data: translated('日语译文') }));
  source = { ...source, language: 'ja' };
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Same text', '日语译文']);
});

it('replaces the visible caption when only the page title changes', async () => {
  let title = 'Old title';
  platform.title = () => title;
  source = {
    kind: 'live',
    language: 'en',
    mode: 'model',
    read: () => ({ text: 'Same text', layers: [], nativeTrack: false }),
  };
  sendMessage.mockImplementation(async (message) => {
    if (message.type !== 'translate') return { ok: true, data: null };
    if (message.pageTitle === 'Old title')
      return { ok: false, failure: { kind: 'error', message: 'Subtitles have changed.' } };
    return { ok: true, data: translated(`译文 ${message.pageTitle}`) };
  });
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual([null, 'Subtitles have changed.']);
  title = 'New title';
  await vi.advanceTimersByTimeAsync(450);
  expect(sendMessage).toHaveBeenCalledWith({
    type: 'translate',
    text: 'Same text',
    captionLanguage: 'en',
    pageTitle: 'New title',
  });
  expect(lines()).toEqual(['Same text', '译文 New title']);
  title = 'Final title';
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Same text', '译文 Final title']);
});

it('drives any platform through the waiting, live and timeline caption sources', async () => {
  const layer = required(document.getElementById('layer'), '#layer');
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual([null, null]);
  expect(getComputedStyle(layer).opacity).toBe('0');
  expect(sendMessage).not.toHaveBeenCalled();

  source = {
    kind: 'live',
    language: 'en',
    mode: 'model',
    read: () => ({ text: 'Live cue', layers: [layer], nativeTrack: false }),
  };
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Live cue', '译文 Live cue']);
  expect(layer.hasAttribute('data-subline-caption')).toBe(true);

  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    id: 'track',
    cues: [{ startTime: 0, endTime: 10, text: 'Timed cue.' }],
    layers: () => [],
  };
  await vi.advanceTimersByTimeAsync(150);
  expect(lines()).toEqual(['Timed cue.', '译文 Timed cue.']);
  expect(layer.hasAttribute('data-subline-caption')).toBe(false);
  expect(sendMessage).toHaveBeenCalledWith({
    type: 'prefetch',
    captionLanguage: 'en',
    pageTitle: 'Video title',
    time: 0,
    rate: 1,
    cues: [{ text: 'Timed cue.', start: 0, end: 10 }],
  });

  controller.destroy();
  expect(platform.destroy).toHaveBeenCalledOnce();
  expect(document.querySelector('[data-subline-overlay]')).toBeNull();
  expect(getComputedStyle(layer).opacity).not.toBe('0');
});

it('shows no source while the caption source is still being checked', async () => {
  const layer = required(document.getElementById('layer'), '#layer');
  const checking: CaptionSource[] = [
    {
      kind: 'live',
      language: 'en',
      mode: 'checking',
      read: () => ({ text: 'Live cue', layers: [layer], nativeTrack: false }),
    },
    {
      kind: 'timeline',
      language: 'en',
      mode: 'checking',
      cues: [{ startTime: 0, endTime: 10, text: 'Timed cue.' }],
      layers: () => [layer],
    },
  ];
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  for (const next of checking) {
    source = next;
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toEqual([null, null]);
    expect(layer.hasAttribute('data-subline-caption')).toBe(true);
  }
  expect(sendMessage).not.toHaveBeenCalled();
  source = { ...checking[0], mode: 'model' };
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Live cue', '译文 Live cue']);
});

it('updates styles in place while a translation is pending and shows its original result', async () => {
  const settings = { ...consentedSettings, apiKey: 'key', model: 'model' };
  let finish!: (value: Reply<TranslatedCaption | null>) => void;
  sendMessage.mockImplementationOnce(() => Promise.resolve({ ok: true, data: null }));
  sendMessage.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    cues: [{ startTime: 0, endTime: 10, text: 'Still waiting.' }],
    layers: () => [],
  };
  controller = new CaptionController(() => platform, publicSettings(settings));
  await vi.advanceTimersByTimeAsync(0);
  const host = document.querySelector('[data-subline-overlay]');
  const calls = sendMessage.mock.calls.length;
  controller.update(
    publicSettings({
      ...settings,
      original: { color: '#FF0000', size: 36 },
      backgroundOpacity: 60,
      subtitleGap: 16,
    }),
  );
  expect(document.querySelector('[data-subline-overlay]')).toBe(host);
  expect(sendMessage).toHaveBeenCalledTimes(calls);
  expect(host?.shadowRoot?.querySelector<HTMLElement>('.original')?.style.fontSize).toBe(
    'clamp(14px, 5.625cqw, 36px)',
  );
  finish({ ok: true, data: translated('等待后的译文') });
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Still waiting.', '等待后的译文']);
});

it('shows only the translation when translation-only is on and switches in place', async () => {
  const settings = { ...consentedSettings, apiKey: 'key', model: 'model', translationOnly: true };
  source = {
    kind: 'live',
    language: 'en',
    mode: 'model',
    read: () => ({ text: 'DOM caption', layers: [], nativeTrack: false }),
  };
  controller = new CaptionController(() => platform, publicSettings(settings));
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual([null, '译文 DOM caption']);
  const host = document.querySelector('[data-subline-overlay]');
  const calls = sendMessage.mock.calls.length;
  controller.update(publicSettings({ ...settings, translationOnly: false }));
  expect(document.querySelector('[data-subline-overlay]')).toBe(host);
  expect(sendMessage).toHaveBeenCalledTimes(calls);
  expect(lines()).toEqual(['DOM caption', '译文 DOM caption']);
});

it('discards a late cached response after translation or source identity changes', async () => {
  for (const change of ['translation', 'source'] as const) {
    controller?.destroy();
    sendMessage.mockClear();
    const settings = { ...consentedSettings, apiKey: 'key', model: 'model' };
    const replies: ((value: Reply<TranslatedCaption | null>) => void)[] = [];
    sendMessage.mockImplementation((message) =>
      message.type === 'translate'
        ? new Promise((resolve) => {
            replies.push(resolve);
          })
        : Promise.resolve({ ok: true, data: null }),
    );
    const video = required(document.querySelector('video'), 'video');
    Object.defineProperty(video, 'paused', { value: true });
    source = {
      kind: 'timeline',
      language: 'en',
      mode: 'model',
      id: 'old-track',
      cues: [{ startTime: 0, endTime: 10, text: 'Same source.' }],
      layers: () => [],
    };
    controller = new CaptionController(() => platform, publicSettings(settings, 'old-version'));
    await vi.advanceTimersByTimeAsync(0);
    source = {
      ...source,
      id: change === 'source' ? 'new-track' : 'old-track',
      cues: [{ startTime: 0, endTime: 10, text: 'Same source.' }],
    };
    controller.update(
      publicSettings(settings, change === 'translation' ? 'new-version' : 'old-version'),
    );
    await vi.advanceTimersByTimeAsync(0);
    replies[1]({ ok: true, data: translated('新的译文') });
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toEqual(['Same source.', '新的译文']);
    replies[0]({ ok: true, data: translated('旧的译文') });
    await vi.advanceTimersByTimeAsync(0);
    expect(lines()).toEqual(['Same source.', '新的译文']);
    expect(sendMessage.mock.calls.filter(([message]) => message.type === 'translate')).toHaveLength(
      2,
    );
  }
});

it('retries a paused cache lookup invalidated by a later seek event', async () => {
  const replies: ((value: Reply<TranslatedCaption | null>) => void)[] = [];
  sendMessage.mockImplementation((message) =>
    message.type === 'translate'
      ? new Promise((resolve) => {
          replies.push(resolve);
        })
      : Promise.resolve({ ok: true, data: null }),
  );
  const video = required(document.querySelector('video'), 'video');
  Object.defineProperty(video, 'paused', { value: true });
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    cues: [{ startTime: 0, endTime: 90, text: 'Cached source.' }],
    layers: () => [],
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(replies).toHaveLength(1);
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(0);
  expect(replies).toHaveLength(2);
  replies[0]({ ok: true, data: translated('旧查询') });
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual([null, null]);
  replies[1]({ ok: true, data: translated('缓存译文') });
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Cached source.', '缓存译文']);
  expect(sendMessage.mock.calls.filter(([m]) => m.type === 'translate').map(([m]) => m)).toEqual([
    {
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Cached source.',
      cacheOnly: true,
    },
    {
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      text: 'Cached source.',
      cacheOnly: true,
    },
  ]);
});

it('keeps a displayed translation when playback resumes through a rebuffer seek', async () => {
  let responded = false;
  sendMessage.mockImplementation((message: { type: string; text?: string; pageTitle?: string }) => {
    if (message.type !== 'translate') return Promise.resolve({ ok: true, data: null });
    if (!responded) {
      responded = true;
      return Promise.resolve({ ok: true, data: translated(`译文 ${message.text}`) });
    }
    return new Promise(() => {});
  });
  const video = required(document.querySelector('video'), 'video');
  video.currentTime = 2;
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    id: 'track',
    cues: [{ startTime: 0, endTime: 10, text: 'Already translated.' }],
    layers: () => [],
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Already translated.', '译文 Already translated.']);
  const translates = () =>
    sendMessage.mock.calls.filter(([message]) => message.type === 'translate');
  expect(translates()).toHaveLength(1);
  Object.defineProperty(video, 'paused', { value: true });
  video.dispatchEvent(new Event('pause'));
  Object.defineProperty(video, 'paused', { value: false });
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.dispatchEvent(new Event('seeking'));
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Already translated.', '译文 Already translated.']);
  expect(translates()).toHaveLength(1);
});

it('reports what the viewer sees only while the page asks for a trace', async () => {
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    id: 'track',
    cues: [{ startTime: 0, endTime: 10, text: 'Timed cue.' }],
    layers: () => [],
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Timed cue.', '译文 Timed cue.']);
  const traces = () =>
    sendMessage.mock.calls.map(([message]) => message).filter(({ type }) => type === 'trace');
  expect(traces()).toEqual([]);

  document.documentElement.setAttribute('data-subline-trace', 'run-1');
  await vi.advanceTimersByTimeAsync(300);
  expect(traces()).toEqual([
    {
      type: 'trace',
      run: 'run-1',
      time: 0,
      paused: false,
      seeking: false,
      state: 'ready',
      provider: 'openai',
      text: 'Timed cue.',
      language: 'en',
      targetLanguage: 'zh-CN',
      cue: 0,
      start: 0,
      end: 10,
      segment: 0,
    },
  ]);
  expect(document.documentElement.getAttribute('data-subline-trace-worker')).toBe('extension-id');
});

it('treats a translation that reads like the loading placeholder as a translation', async () => {
  sendMessage.mockImplementation((message) =>
    Promise.resolve({
      ok: true,
      data: message.type === 'translate' ? translated('Translating') : null,
    }),
  );
  document.documentElement.setAttribute('data-subline-trace', 'run');
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    id: 'track',
    cues: [{ startTime: 0, endTime: 10, text: 'Translating.' }],
    layers: () => [],
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  const traced = () =>
    sendMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === 'trace')
      .map((message) =>
        'state' in message && typeof message.state === 'string' ? message.state : undefined,
      )
      .at(-1);
  expect(lines()).toEqual(['Translating.', 'Translating']);
  expect(traced()).toBe('ready');

  const video = required(document.querySelector('video'), 'video');
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.dispatchEvent(new Event('seeking'));
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Translating.', 'Translating']);
  expect(traced()).toBe('ready');
});

it('shows only the source when the translation copies it and does not ask again', async () => {
  sendMessage.mockImplementation((message) =>
    Promise.resolve(
      message.type === 'translate'
        ? { ok: false as const, failure: { kind: 'copied-source' as const } }
        : { ok: true as const, data: null },
    ),
  );
  source = {
    kind: 'live',
    language: 'en',
    mode: 'model',
    read: () => ({ text: 'Live cue', layers: [], nativeTrack: false }),
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(450);
  expect(lines()).toEqual(['Live cue', null]);
  await vi.advanceTimersByTimeAsync(20000);
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'translate')).toHaveLength(
    1,
  );
});

it('shows a caption already in the target language without asking the Provider in either display mode', async () => {
  for (const translationOnly of [false, true]) {
    controller?.destroy();
    sendMessage.mockClear();
    source = {
      kind: 'timeline',
      language: 'zh-Hans',
      mode: 'model',
      id: 'track',
      cues: [
        { startTime: 0, endTime: 10, text: '已经是中文。' },
        { startTime: 10, endTime: 20, text: '下一句中文。' },
      ],
      layers: () => [],
    };
    controller = new CaptionController(
      () => platform,
      publicSettings({
        ...consentedSettings,
        apiKey: 'key',
        model: 'model',
        targetLanguage: 'zh-CN',
        translationOnly,
      }),
    );
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()).toEqual(['已经是中文。', null]);
    expect(sendMessage).not.toHaveBeenCalled();
  }
});

it('keeps ready captions when the playback rate changes and plans at the new rate', async () => {
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    id: 'track',
    cues: [
      { startTime: 0, endTime: 10, text: 'Current caption.' },
      { startTime: 10, endTime: 20, text: 'Upcoming caption.' },
    ],
    layers: () => [],
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Current caption.', '译文 Current caption.']);
  sendMessage.mockClear();
  const video = required(document.querySelector('video'), 'video');
  video.playbackRate = 1.5;
  video.dispatchEvent(new Event('ratechange'));
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Current caption.', '译文 Current caption.']);
  expect(sendMessage.mock.calls.map(([message]) => message)).toEqual([
    {
      type: 'prefetch',
      captionLanguage: 'en',
      pageTitle: 'Video title',
      time: 0,
      rate: 1.5,
      cues: [
        { start: 0, end: 10, text: 'Current caption.' },
        { start: 10, end: 20, text: 'Upcoming caption.' },
      ],
    },
  ]);
});

it('keeps captions inside a fullscreen ancestor and restores native layers for video-only fullscreen', async () => {
  const player = required(document.getElementById('player'), '#player');
  const layer = required(document.getElementById('layer'), '#layer');
  const video = required(document.querySelector('video'), 'video');
  const fullscreen = document.createElement('div');
  player.replaceWith(fullscreen);
  fullscreen.append(player);
  source = {
    kind: 'timeline',
    language: 'en',
    mode: 'model',
    cues: [{ startTime: 0, endTime: 10, text: 'Visible caption.' }],
    layers: () => [layer],
  };
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()).toEqual(['Visible caption.', '译文 Visible caption.']);
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: fullscreen });
  video.dispatchEvent(new Event('timeupdate'));
  await vi.advanceTimersByTimeAsync(0);
  expect(
    fullscreen
      .querySelector(':scope > [data-subline-overlay]')
      ?.shadowRoot?.querySelector('.original')?.textContent,
  ).toBe('Visible caption.');
  expect(getComputedStyle(layer).opacity).toBe('0');
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: video });
  video.dispatchEvent(new Event('timeupdate'));
  expect(document.querySelector('[data-subline-overlay]')).toBeNull();
  expect(getComputedStyle(layer).opacity).not.toBe('0');
});

it('keeps the overlay in the player when the whole document is fullscreen', async () => {
  controller = new CaptionController(
    () => platform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  const host = document.querySelector('#player > [data-subline-overlay]');
  expect(host).not.toBeNull();
  for (const root of [document.documentElement, document.body]) {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: root });
    await vi.advanceTimersByTimeAsync(150);
    expect([...document.querySelectorAll('[data-subline-overlay]')]).toEqual([host]);
    expect(root.classList.contains('subline-player')).toBe(false);
  }
});
