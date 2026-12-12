import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CaptionController } from '../src/core/controller';
import type { TimedCue } from '../src/core/cues';
import { translationBatchLimit, translationSendsPerSecond } from '../src/shared/tuning';
import { createTestPlatform } from './fixtures/platform';
import { publicSettings } from '../src/shared/settings';
import {
  extensionStorage,
  sessionStorage,
  extensionPermissions,
} from './fixtures/extension-storage';
import { consentedSettings } from './fixtures/settings';
import { providerReply, requestedTexts } from './fixtures/provider';
import { longCaption, longCaptionParts, longTranslations } from './fixtures/long-caption';
import { fakeTab, required } from './fixtures/assert';

let controller: CaptionController | undefined;
let video: HTMLVideoElement;
const saved = { ...consentedSettings, apiKey: 'test-key', model: 'test-model' };
const pending: {
  texts: string[];
  signal: AbortSignal;
  resolve: (value: Response) => void;
  reject: (error: unknown) => void;
}[] = [];
const requested: string[][] = [];
const messages: string[] = [];

const cues = [
  { startTime: 2, endTime: 4, text: 'First cue.' },
  { startTime: 4, endTime: 6, text: 'Second cue.' },
  { startTime: 6, endTime: 8, text: 'Third cue.' },
  { startTime: 80, endTime: 82, text: 'After seeking.' },
];

function setCues(cues: readonly TimedCue[]): void {
  Object.defineProperty(video, 'textTracks', {
    configurable: true,
    value: [{ mode: 'showing', kind: 'subtitles', language: 'en', cues, activeCues: [] }],
  });
}

async function resetPrefetchEnv() {
  controller?.destroy();
  controller = undefined;
  pending.length = 0;
  requested.length = 0;
  messages.length = 0;
  vi.useRealTimers();
  vi.resetModules();
  document.body.innerHTML = '<div data-player><video></video></div>';
  video = required(document.querySelector('video'), 'video');
  Object.defineProperty(video, 'readyState', { value: 1 });
  Object.defineProperty(video, 'paused', { configurable: true, value: false });
  setCues(cues);
  type Reply = { ok: boolean; data?: unknown; error?: string };
  let listener!: (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    reply: (value: Reply) => void,
  ) => unknown;
  const sender: chrome.runtime.MessageSender = {
    id: 'extension-id',
    url: 'https://www.youtube.com/watch?v=example',
    frameId: 0,
    tab: fakeTab({ id: 1 }),
  };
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
      sendMessage: (message: { type: string }) => {
        messages.push(message.type);
        return new Promise<Reply>((resolve) => listener(message, sender, resolve));
      },
    },
    storage: {
      local,
      session: sessionStorage(),
      onChanged,
    },
    permissions: extensionPermissions(),
  });
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      const texts = requestedTexts(init);
      requested.push(texts);
      return new Promise<Response>((resolve, reject) => {
        pending.push({ texts, signal: required(init.signal, 'fetch signal'), resolve, reject });
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    }),
  );
  await (await import('../src/shared/storage')).saveSettings(saved);
  await import('../src/extension/background');
  await new Promise((resolve) => listener({ type: 'settings' }, sender, resolve));
  vi.useFakeTimers();
}

beforeEach(resetPrefetchEnv);

it('ignores native target tracks and keeps translating the source track', async () => {
  const sourceTrack = video.textTracks[0];
  const targetTrack = {
    mode: 'disabled',
    kind: 'subtitles',
    language: 'zh-Hans',
    get cues() {
      throw new Error('Target subtitles must not be read');
    },
  };
  Object.defineProperty(video, 'textTracks', { value: [sourceTrack, targetTrack] });
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await advance(2);
  expect(targetTrack.mode).toBe('disabled');
  expect(sourceTrack.mode).toBe('showing');
  expect(requested).toEqual([['First cue.'], ['Second cue.'], ['Third cue.']]);
  await finish({ 'First cue.': 'Provider 译文' });
  expect(translated()?.textContent).toBe('Provider 译文');
});

afterEach(() => {
  controller?.destroy();
  controller = undefined;
  pending.length = 0;
  requested.length = 0;
  messages.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  document.body.innerHTML = '';
});

function translated() {
  return document
    .querySelector('[data-subline-overlay]')
    ?.shadowRoot?.querySelectorAll<HTMLElement>('.line')[1];
}

function original() {
  return document
    .querySelector('[data-subline-overlay]')
    ?.shadowRoot?.querySelector<HTMLElement>('.original');
}
async function finish(translations: Record<string, string>) {
  const keys = new Set(Object.keys(translations));
  for (const request of pending) {
    if (request.signal.aborted || !request.texts.some((text) => keys.has(text))) continue;
    request.resolve(
      providerReply(request.texts, (source) => translations[source] ?? `${source} 译文`),
    );
  }
  await vi.advanceTimersByTimeAsync(0);
}
async function advance(time: number) {
  const origin = video.currentTime;
  const direction = time >= origin ? 1 : -1;
  let at = origin;
  while (direction > 0 ? at + direction < time : at + direction > time) {
    at += direction;
    video.currentTime = at;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(0);
  }
  await vi.advanceTimersByTimeAsync(Math.abs(time - origin) * 1000);
  video.currentTime = time;
  video.dispatchEvent(new Event('timeupdate'));
  await vi.advanceTimersByTimeAsync(150);
}

it('cuts a long cue into captions, translates each on its own, and shows each on time after a seek', async () => {
  setCues([
    { text: longCaption, startTime: 2, endTime: 14 },
    { text: 'After.', startTime: 16, endTime: 18 },
  ]);
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  await advance(8);
  expect(requested.flat()).not.toContain(longCaption);
  expect(translated()?.textContent).toBe('Translating');
  expect(original()?.hidden).toBe(true);
  const translations = {
    ...Object.fromEntries(longCaptionParts.map((part, index) => [part, longTranslations[index]])),
    'After.': '之后。',
  };
  await finish(translations);
  const sourceText = () =>
    document.querySelector('[data-subline-overlay]')?.shadowRoot?.querySelector('.original')
      ?.textContent;
  expect(sourceText()).toBe(longCaptionParts[1]);
  expect(translated()?.textContent).toBe(longTranslations[1]);
  const boundary = 2 + 12 * (longCaption.indexOf(longCaptionParts[2]) / longCaption.length);
  await advance(boundary - 0.01);
  expect(sourceText()).toBe(longCaptionParts[1]);
  await finish(translations);
  video.currentTime = boundary;
  video.dispatchEvent(new Event('timeupdate'));
  await vi.advanceTimersByTimeAsync(0);
  expect(sourceText()).toBe(longCaptionParts[2]);
  expect(translated()?.textContent).toBe(longTranslations[2]);
  await advance(16);
  await finish(translations);
  expect(translated()?.textContent).toBe('之后。');
  video.currentTime = 3;
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(500);
  await finish(translations);
  expect(sourceText()).toBe(longCaptionParts[0]);
  expect(translated()?.textContent).toBe(longTranslations[0]);
  expect(new Set(requested.flat())).toEqual(new Set([...longCaptionParts, 'After.']));
});

it('preloads in the background and queries it at caption boundaries without another provider request', async () => {
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  const opening = [['First cue.'], ['Second cue.', 'Third cue.']];
  expect(requested).toEqual(opening);
  await finish({ 'First cue.': '第一句', 'Second cue.': '第二句', 'Third cue.': '第三句' });
  expect(translated()?.hidden).toBe(true);
  for (const [time, text] of [
    [2, '第一句'],
    [4, '第二句'],
    [6, '第三句'],
  ] as const) {
    await advance(time - 0.1);
    expect(translated()?.textContent).not.toBe(text);
    video.currentTime = time;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(0);
    expect(translated()?.textContent).toBe(text);
    expect(translated()?.hidden).toBe(false);
  }
  await advance(9);
  expect(translated()?.hidden).toBe(true);
  expect(requested).toEqual(opening);
  expect(messages).toContain('translate');
});

it('keeps prefetch running through fast advances and stretches ahead under mixed response latencies', async () => {
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  expect(messages).toContain('prefetch');
  video.playbackRate = 2;
  await vi.advanceTimersByTimeAsync(1000);
  video.currentTime = 2;
  video.dispatchEvent(new Event('timeupdate'));
  await vi.advanceTimersByTimeAsync(0);
  expect(messages).not.toContain('prefetch-hold');
  await finish({ 'First cue.': '第一句' });
  expect(translated()?.textContent).toBe('第一句');

  await resetPrefetchEnv();
  const dense = Array.from({ length: 20 }, (_, index) => ({
    startTime: index * 4,
    endTime: (index + 1) * 4,
    text: `Steady ${index + 1}.`,
  }));
  setCues(dense);
  let postIndex = 0;
  let aborted = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      const texts = requestedTexts(init);
      requested.push(texts);
      const delay = postIndex++ % 4 === 3 ? 15_000 : 3000;
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(providerReply(texts, (source) => `${source} 译文`)),
          delay,
        );
        init.signal?.addEventListener('abort', () => {
          aborted++;
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }),
  );
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  const events: { time: number; text: string; hidden: boolean }[] = [];
  const record = () => {
    const line = translated();
    if (line)
      events.push({
        time: video.currentTime,
        text: line.textContent ?? '',
        hidden: line.hidden,
      });
  };
  const observer = new MutationObserver(record);
  observer.observe(
    required(document.querySelector('[data-subline-overlay]')?.shadowRoot, 'overlay shadowRoot'),
    {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    },
  );
  let cue15AtStart: { text: string; hidden: boolean } | undefined;
  for (let step = 1; step <= 240; step++) {
    video.currentTime = step * 0.25;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(0);
    record();
    if (video.currentTime === 56) {
      const line = translated();
      cue15AtStart = { text: line?.textContent ?? '', hidden: line?.hidden ?? true };
    }
    await vi.advanceTimersByTimeAsync(250);
    record();
  }
  observer.disconnect();
  expect(requested.some((batch) => batch.length > 1)).toBe(true);
  expect(requested.every((batch) => batch.length <= translationBatchLimit)).toBe(true);
  expect(aborted).toBe(0);
  expect(
    events.filter((event) => event.time >= 20 && !event.hidden && event.text === 'Translating'),
  ).toEqual([]);
  expect(cue15AtStart).toEqual({ text: 'Steady 15. 译文', hidden: false });
});

it('lets the opening window finish during a scrub and requests only the cues at the new position', async () => {
  const dense = Array.from({ length: 30 }, (_, index) => ({
    startTime: 2 + index * 2,
    endTime: 4 + index * 2,
    text: `Cue ${index + 1}.`,
  }));
  setCues([...dense, { startTime: 80, endTime: 82, text: 'After seeking.' }]);
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  const opening = [
    ['Cue 1.'],
    ['Cue 2.', 'Cue 3.', 'Cue 4.', 'Cue 5.', 'Cue 6.'],
    ['Cue 7.', 'Cue 8.', 'Cue 9.', 'Cue 10.', 'Cue 11.'],
  ];
  expect(requested).toEqual(opening);
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.currentTime = 40;
  video.dispatchEvent(new Event('seeking'));
  await vi.advanceTimersByTimeAsync(200);
  expect(translated()?.hidden).toBe(true);
  expect(pending.some((request) => request.signal.aborted)).toBe(false);
  expect(requested).toEqual(opening);
  video.currentTime = 80;
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(0);
  expect(requested).toEqual(opening);
  await vi.advanceTimersByTimeAsync(800);
  expect(requested.slice(opening.length)).toEqual([['After seeking.']]);
  await finish({ 'After seeking.': '跳转后的字幕' });
  expect(translated()?.textContent).toBe('跳转后的字幕');
  await finish({ 'Cue 1.': '迟到的旧字幕' });
  expect(translated()?.textContent).toBe('跳转后的字幕');
});

it('shows timeout and HTTP 500 without source, skips that batch, and translates the later segment', async () => {
  for (const [index, failure] of (['timeout', '500'] as const).entries()) {
    if (index) await resetPrefetchEnv();
    const dense = Array.from({ length: 30 }, (_, index) => ({
      startTime: 2 + index * 2,
      endTime: 4 + index * 2,
      text: `${failure} Cue ${index + 1}.`,
    }));
    setCues(dense);
    controller = new CaptionController(createTestPlatform, publicSettings(saved));
    await vi.advanceTimersByTimeAsync(0);
    const opening = [
      [`${failure} Cue 1.`],
      [
        `${failure} Cue 2.`,
        `${failure} Cue 3.`,
        `${failure} Cue 4.`,
        `${failure} Cue 5.`,
        `${failure} Cue 6.`,
      ],
      [
        `${failure} Cue 7.`,
        `${failure} Cue 8.`,
        `${failure} Cue 9.`,
        `${failure} Cue 10.`,
        `${failure} Cue 11.`,
      ],
    ];
    expect(requested).toEqual(opening);
    await advance(3);
    expect(requested.length).toBeGreaterThan(opening.length);
    expect(translated()?.textContent).toBe('Translating');
    const request = required(
      pending.find((request) => request.texts.includes(`${failure} Cue 1.`)),
      `pending request for ${failure}`,
    );
    const message = failure === 'timeout' ? 'Request timed out' : 'Provider request failed';
    if (failure === 'timeout') {
      const timeout = new Error('The operation was aborted due to timeout');
      timeout.name = 'TimeoutError';
      request.reject(timeout);
    } else request.resolve(new Response('', { status: 500 }));
    await vi.advanceTimersByTimeAsync(0);
    const translation = translated();
    expect(translation?.textContent).toBe(message);
    expect(translation?.hidden).toBe(false);
    expect(original()?.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(20000);
    expect(requested.filter((request) => request.includes(`${failure} Cue 1.`))).toHaveLength(1);
    expect(translated()?.textContent).toBe(message);
    await advance(12);
    await finish({ [`${failure} Cue 6.`]: '第六句' });
    expect(translated()?.textContent).toBe('第六句');
    expect(requested.some((request) => request.includes(`${failure} Cue 6.`))).toBe(true);
  }
});

it('sends the landing caption while the player is still seeking and reuses it after landing', async () => {
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await advance(3);
  const sent = requested.length;
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.currentTime = 80;
  video.dispatchEvent(new Event('seeking'));
  await vi.advanceTimersByTimeAsync(150);
  expect(requested.slice(sent)).toEqual([['After seeking.']]);
  expect(original()?.hidden).toBe(true);
  expect(translated()?.hidden).toBe(true);
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(0);
  expect(requested.slice(sent)).toEqual([['After seeking.']]);
  await finish({ 'After seeking.': '跳转后的字幕' });
  expect(translated()?.textContent).toBe('跳转后的字幕');
});

it('does not send the landing caption while a paused player seeks', async () => {
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await advance(3);
  const sent = requested.length;
  Object.defineProperty(video, 'paused', { value: true });
  video.dispatchEvent(new Event('pause'));
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.currentTime = 80;
  video.dispatchEvent(new Event('seeking'));
  await vi.advanceTimersByTimeAsync(150);
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(requested.slice(sent)).toEqual([]);
});

it('keeps sent requests running and prioritizes the landing when the send window opens', async () => {
  const dense = Array.from({ length: 30 }, (_, index) => ({
    startTime: 2 + index * 2,
    endTime: 4 + index * 2,
    text: `Cue ${index + 1}.`,
  }));
  setCues(dense);
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  const started = requested.length;
  expect(started).toBe(translationSendsPerSecond);
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.currentTime = 42;
  video.dispatchEvent(new Event('seeking'));
  await vi.advanceTimersByTimeAsync(150);
  expect(requested).toHaveLength(started);
  expect(messages.filter((type) => type === 'prefetch-hold')).toHaveLength(1);
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(0);
  expect(requested).toHaveLength(started);
  await vi.advanceTimersByTimeAsync(850);
  expect(requested[started]).toEqual(['Cue 21.']);
  expect(requested.slice(started + 1).flat()).toContain('Cue 22.');
  expect(requested.length).toBe(translationSendsPerSecond * 2);
  expect(pending.slice(0, started).some((request) => request.signal.aborted)).toBe(false);
  await finish({ 'Cue 1.': '第一句' });
  const sent = requested.length;
  Object.defineProperty(video, 'seeking', { value: true });
  video.currentTime = 2.5;
  video.dispatchEvent(new Event('seeking'));
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(0);
  expect(translated()?.textContent).toBe('第一句');
  expect(requested.slice(sent).flat()).not.toContain('Cue 1.');
});

it('keeps untranslated short sources hidden and sends the short landing before upcoming captions', async () => {
  const cues = [
    { startTime: 0, endTime: 0.6, text: 'Opening.' },
    { startTime: 0.6, endTime: 4, text: 'Stay.' },
    { startTime: 4, endTime: 6, text: 'Next.' },
    { startTime: 14, endTime: 16, text: 'Third.' },
    { startTime: 40, endTime: 40.3, text: 'Seek tail.' },
    { startTime: 40.3, endTime: 44, text: 'After.' },
  ];
  setCues(cues);
  const original = () =>
    document
      .querySelector('[data-subline-overlay]')
      ?.shadowRoot?.querySelectorAll<HTMLElement>('.line')[0];
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  const opening = [['Stay.'], ['Next.'], ['Third.']];
  expect(requested).toEqual(opening);
  expect(requested.flat()).not.toContain('Opening.');
  expect(requested.flat()).not.toContain('Seek tail.');
  expect(original()?.hidden).toBe(true);
  expect(translated()?.hidden).toBe(true);
  await advance(3.2);
  const sent = requested.length;
  expect(pending.find((request) => request.texts.includes('Stay.'))?.signal.aborted).toBe(false);
  expect(original()?.hidden).toBe(true);
  expect(translated()?.textContent).toBe('Translating');
  Object.defineProperty(video, 'seeking', { configurable: true, value: true });
  video.currentTime = 40;
  video.dispatchEvent(new Event('seeking'));
  await vi.advanceTimersByTimeAsync(0);
  Object.defineProperty(video, 'seeking', { value: false });
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(0);
  expect(requested.slice(sent)).toEqual([['Seek tail.'], ['After.']]);
  expect(original()?.hidden).toBe(true);
  await finish({ 'Seek tail.': '落点译文' });
  expect(original()?.textContent).toBe('Seek tail.');
  expect(translated()?.hidden).toBe(false);
  expect(translated()?.textContent).toBe('落点译文');
});

it('finishes in-flight prefetch while paused and recovers pause/resume across control faults', async () => {
  for (const fault of ['none', 'dropped', 'reply-lost', 'empty', 'failure'] as const) {
    controller?.destroy();
    controller = undefined;
    pending.length = 0;
    requested.length = 0;
    messages.length = 0;
    video.currentTime = 0;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    setCues(
      Array.from({ length: 25 }, (_, index) => ({
        startTime: 2 + index * 2,
        endTime: 4 + index * 2,
        text: `${fault} Cue ${index + 1}.`,
      })),
    );
    controller = new CaptionController(createTestPlatform, publicSettings(saved));
    await advance(2);
    const openingCount = requested.length;
    expect(openingCount).toBeGreaterThan(translationSendsPerSecond);
    const sendMessage = chrome.runtime.sendMessage;
    let failType = fault === 'none' ? '' : 'prefetch-pause';
    const faultySend = async (message: { type: string }): Promise<unknown> => {
      if (message.type !== failType) return sendMessage(message);
      failType = '';
      if (fault === 'dropped') throw new Error('Receiving end does not exist.');
      await sendMessage(message);
      if (fault === 'reply-lost') throw new Error('Message port closed before a response.');
      return fault === 'empty'
        ? undefined
        : { ok: false, failure: { kind: 'error', message: 'Control failed.' } };
    };
    vi.stubGlobal('chrome', {
      ...chrome,
      runtime: { ...chrome.runtime, sendMessage: faultySend },
    });
    const setPaused = async (paused: boolean) => {
      Object.defineProperty(video, 'paused', { value: paused });
      video.dispatchEvent(new Event(paused ? 'pause' : 'play'));
      await vi.advanceTimersByTimeAsync(150);
    };
    const resent = fault === 'none' || fault === 'dropped' ? 1 : 2;
    await setPaused(true);
    expect(messages.filter((type) => type === 'prefetch-pause')).toHaveLength(resent);
    expect(pending.every((request) => !request.signal.aborted)).toBe(true);
    await finish({ [`${fault} Cue 1.`]: '第一句' });
    expect(translated()?.textContent).toBe('第一句');
    await vi.advanceTimersByTimeAsync(5000);
    expect(requested).toHaveLength(openingCount);
    video.currentTime = 12;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(requested).toHaveLength(openingCount);
    if (fault !== 'none') failType = 'prefetch-resume';
    await setPaused(false);
    expect(messages.filter((type) => type === 'prefetch-resume')).toHaveLength(resent);
    await vi.advanceTimersByTimeAsync(1000);
    expect(requested.length).toBeGreaterThan(openingCount);
    await finish({ [`${fault} Cue 6.`]: '第六句' });
    expect(translated()?.textContent).toBe('第六句');
    await setPaused(true);
    const sent = requested.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(requested).toHaveLength(sent);
    expect(pending.at(-1)?.signal.aborted).toBe(false);
    vi.stubGlobal('chrome', {
      ...chrome,
      runtime: { ...chrome.runtime, sendMessage },
    });
  }
});

it('invalidates the old translation when the same video element loads a different source', async () => {
  let title = 'Old video';
  controller = new CaptionController(
    (changed) => ({ ...createTestPlatform(changed), title: () => title }),
    publicSettings(saved),
  );
  await advance(2);
  expect(requested).toEqual([['First cue.'], ['Second cue.'], ['Third cue.']]);
  Object.defineProperty(video, 'currentSrc', { value: 'https://media.example/next.mp4' });
  title = 'New video';
  video.dispatchEvent(new Event('loadedmetadata'));
  await vi.advanceTimersByTimeAsync(0);
  const [old] = pending.splice(0, 3);
  old.resolve(providerReply(old.texts, () => '旧视频字幕'));
  await vi.advanceTimersByTimeAsync(0);
  expect(translated()?.textContent).not.toContain('旧视频字幕');
  await vi.advanceTimersByTimeAsync(400);
  expect(requested.slice(3).flat()).toContain('First cue.');
  await finish({ 'First cue.': '新视频字幕' });
  expect(translated()?.textContent).toBe('新视频字幕');
});

it('queries the background again on a repeated caption while keeping the displayed caption between ticks', async () => {
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  await finish({ 'First cue.': '第一句', 'Second cue.': '第二句' });
  await advance(2);
  const firstMessages = messages.filter((type) => type === 'translate').length;
  await vi.advanceTimersByTimeAsync(5000);
  expect(messages.filter((type) => type === 'translate')).toHaveLength(firstMessages);
  expect(translated()?.textContent).toBe('第一句');
  await advance(4);
  await advance(2);
  expect(translated()?.textContent).toBe('第一句');
  expect(messages.filter((type) => type === 'translate').length).toBeGreaterThan(firstMessages + 1);
  expect(requested).toEqual([['First cue.'], ['Second cue.', 'Third cue.']]);
});

it('translates the displayed overlap together with the cues around it', async () => {
  const first = 'When I first moved to the city, I didn’t know anyone at all,';
  const second = 'and every night I walked along the river, wondering why.';
  const joined = `${first}\n${second}`;
  setCues([
    { startTime: 2, endTime: 6, text: first },
    { startTime: 4, endTime: 8, text: second },
  ]);
  controller = new CaptionController(createTestPlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  expect(requested).toEqual([[first], [joined, second]]);
  for (const request of pending)
    request.resolve(providerReply(request.texts, (text) => `${text} 译文`));
  await vi.advanceTimersByTimeAsync(0);
  for (const [time, text] of [
    [2, `${first} 译文`],
    [4, `${joined} 译文`],
    [6, `${second} 译文`],
  ] as const) {
    await advance(time);
    expect(translated()?.textContent).toBe(text);
  }
});

it('prioritizes the confirmed short landing whether transport is idle or occupied', async () => {
  for (const [index, occupied] of [false, true].entries()) {
    if (index) await resetPrefetchEnv();
    setCues([
      { startTime: 40, endTime: 40.3, text: `${occupied} Landing.` },
      { startTime: 40.3, endTime: 44, text: `${occupied} Upcoming.` },
    ]);
    controller = new CaptionController(createTestPlatform, publicSettings(saved));
    await vi.advanceTimersByTimeAsync(0);
    Object.defineProperty(video, 'seeking', { configurable: true, value: true });
    video.currentTime = 35;
    video.dispatchEvent(new Event('seeking'));
    if (occupied) {
      const { translateCaptionBatch } = await import('../src/shared/api');
      for (let index = 0; index < translationSendsPerSecond; index++)
        void translateCaptionBatch({ ...saved, captionLanguage: 'en', pageTitle: '' }, [
          `Other tab ${index}.`,
        ]);
      await vi.advanceTimersByTimeAsync(0);
    }
    const before = requested.length;
    for (const time of [36, 37, 38]) {
      video.currentTime = time;
      video.dispatchEvent(new Event('timeupdate'));
      await vi.advanceTimersByTimeAsync(150);
      expect(requested).toHaveLength(before);
    }
    video.currentTime = 40;
    Object.defineProperty(video, 'seeking', { value: false });
    video.dispatchEvent(new Event('seeked'));
    await vi.advanceTimersByTimeAsync(0);
    if (occupied) {
      expect(requested).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(550);
    }
    expect(requested.slice(before)).toEqual([[`${occupied} Landing.`], [`${occupied} Upcoming.`]]);
    await finish({ [`${occupied} Landing.`]: '落点译文' });
    expect(translated()?.textContent).toBe('落点译文');
  }
});
