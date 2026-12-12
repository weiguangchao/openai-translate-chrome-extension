import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CaptionController } from '../src/core/controller';
import { createYoutubePlatform } from '../src/platforms/youtube/platform';
import { DEFAULT_SETTINGS, publicSettings } from '../src/shared/settings';
import { consentedSettings } from './fixtures/settings';
import { required } from './fixtures/assert';

function resourceEntry(name: string, startTime: number): PerformanceEntry {
  return { name, startTime, duration: 0, entryType: 'resource', toJSON: () => ({}) };
}

beforeEach(() => {
  document.title = '(3) Test video - YouTube';
});

let controller: CaptionController | undefined;
let clockStart = 0;
let resourceEntries: (entries: PerformanceEntry[]) => void;
afterEach(() => {
  controller?.destroy();
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  Reflect.deleteProperty(document, 'fullscreenElement');
});

function prefetchTexts(sendMessage: { mock: { calls: unknown[][] } }): string[] {
  const snapshot = sendMessage.mock.calls
    .map(([message]) => message)
    .find(
      (message) =>
        message !== null &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'prefetch',
    );
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !('cues' in snapshot) ||
    !Array.isArray(snapshot.cues)
  )
    return [];
  const cues: readonly unknown[] = snapshot.cues;
  return cues.flatMap((cue) =>
    cue && typeof cue === 'object' && 'text' in cue && typeof cue.text === 'string'
      ? [cue.text]
      : [],
  );
}

function setup() {
  vi.useFakeTimers();
  clockStart = Math.max(Date.now(), clockStart) + 3_600_000;
  vi.setSystemTime(clockStart);
  vi.stubGlobal(
    'PerformanceObserver',
    class implements PerformanceObserver {
      constructor(callback: PerformanceObserverCallback) {
        resourceEntries = (entries) =>
          callback(
            {
              getEntries: () => entries,
              getEntriesByName: () => [],
              getEntriesByType: () => [],
            },
            this,
          );
      }
      observe() {}
      disconnect() {}
      takeRecords(): PerformanceEntryList {
        return [];
      }
    },
  );
  document.body.innerHTML =
    '<div class="html5-video-player"><video></video><button class="ytp-subtitles-button" aria-pressed="true"></button><div class="ytp-caption-window-container"></div></div>';
  const video = required(document.querySelector('video'), 'video');
  Object.defineProperty(video, 'textTracks', { configurable: true, value: [] });
  Object.defineProperty(video, 'paused', { configurable: true, value: false });
  history.replaceState(null, '', '/watch?v=video-1');
  const player = required(document.querySelector('.html5-video-player'), '.html5-video-player');
  vi.spyOn(window, 'postMessage').mockImplementation((data: unknown) => {
    const message: unknown = structuredClone(data);
    queueMicrotask(() =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: message,
          source: window,
          origin: location.origin,
        }),
      ),
    );
  });
  const sendMessage = vi.fn(
    (message: {
      type: string;
      text?: string;
      time?: number;
      rate?: number;
      cues?: { text: string; start: number; end: number }[];
      cacheOnly?: boolean;
    }): Promise<{ ok: boolean; data?: { translation: string; provider: 'openai' } | null }> =>
      Promise.resolve(
        message.type === 'translate'
          ? { ok: true, data: { translation: `译文：${message.text}`, provider: 'openai' } }
          : { ok: true },
      ),
  );
  vi.stubGlobal('chrome', { runtime: { id: 'extension-id', sendMessage } });
  const lines = () =>
    required(
      document.querySelector('[data-subline-overlay]')?.shadowRoot,
      'overlay shadowRoot',
    ).querySelectorAll<HTMLElement>('.line');
  return { video, player, sendMessage, lines };
}

async function playTo(video: HTMLVideoElement, time: number) {
  const direction = time >= video.currentTime ? 1 : -1;
  let at = video.currentTime;
  while (direction > 0 ? at + direction < time : at + direction > time) {
    at += direction;
    video.currentTime = at;
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(0);
  }
  video.currentTime = time;
  video.dispatchEvent(new Event('timeupdate'));
  await vi.advanceTimersByTimeAsync(0);
}

it.each([
  {
    name: 'ASR sentences across rolling events',
    option: { vssId: 'a.en' },
    tracks: [{ languageCode: 'en', vssId: 'a.en', kind: 'asr' }],
    nativeTracks: [],
    pageCaption: 'This field behind me',
    events: [
      { tStartMs: 1000, dDurationMs: 4000, segs: [{ utf8: 'This field behind me' }] },
      { tStartMs: 2500, dDurationMs: 4000, segs: [{ utf8: 'will become a city.' }] },
      { tStartMs: 4500, dDurationMs: 3000, segs: [{ utf8: 'Let’s build it.' }] },
    ],
    upcoming: ['Let’s build it.'],
  },
  {
    name: 'authored sentences when authored, automatic and browser target tracks exist',
    option: { languageCode: 'en', vss_id: '.en', kind: '' },
    tracks: [
      { languageCode: 'zh-Hans', vssId: '.zh-Hans' },
      { languageCode: 'zh-Hans', vssId: 'a.zh-Hans', kind: 'asr' },
      { languageCode: 'en', vssId: 'a.en', kind: 'asr' },
      { languageCode: 'en', vssId: '.en' },
    ],
    nativeTracks: [
      {
        mode: 'showing',
        kind: 'subtitles',
        language: 'zh-Hans',
        cues: [{ startTime: 0, endTime: 100, text: '浏览器已有译文' }],
        activeCues: [],
      },
    ],
    pageCaption: '网站已有中文字幕',
    events: [
      { tStartMs: 1000, dDurationMs: 1500, segs: [{ utf8: 'This field behind me' }] },
      { tStartMs: 2500, dDurationMs: 2000, segs: [{ utf8: 'will become a city.' }] },
      { tStartMs: 4500, dDurationMs: 7000, segs: [{ utf8: 'Go. Go.' }] },
    ],
    upcoming: ['Go.', 'Go.'],
  },
])('translates and displays complete $name', async (row) => {
  const { video, player, sendMessage, lines } = setup();
  const selected = required(row.tracks.at(-1), 'selected track').vssId;
  Object.assign(player, {
    getOption: () => row.option,
    getPlayerResponse: () => ({
      videoDetails: { videoId: 'video-1' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: row.tracks.map((track) => ({
            ...track,
            baseUrl: `https://www.youtube.com/api/timedtext?v=video-1&lang=${track.languageCode}&track=${track.vssId}`,
          })),
        },
      },
    }),
  });
  Object.defineProperty(video, 'textTracks', { configurable: true, value: row.nativeTracks });
  const fetch = vi.fn(async (url: string) =>
    Response.json({
      events:
        new URL(url).searchParams.get('track') === selected
          ? row.events
          : [{ tStartMs: 0, dDurationMs: 100000, segs: [{ utf8: '错误的字幕轨道' }] }],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const layer = required(
    document.querySelector<HTMLElement>('.ytp-caption-window-container'),
    'caption container',
  );
  layer.innerHTML = `<span class="ytp-caption-segment">${row.pageCaption}</span>`;
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const sentence = 'This field behind me will become a city.';
  expect(prefetchTexts(sendMessage)).toEqual([sentence, ...row.upcoming]);
  expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('track'))).toEqual([
    selected,
  ]);
  await playTo(video, 1.2);
  expect([...lines()].map((line) => line.textContent)).toEqual([sentence, `译文：${sentence}`]);
  expect(row.nativeTracks.map((track) => track.mode)).toEqual(
    row.nativeTracks.map(() => 'showing'),
  );
  expect(getComputedStyle(layer).opacity).toBe('0');
  await playTo(video, 3);
  expect(lines()[0].textContent).toBe(sentence);
  expect(
    sendMessage.mock.calls
      .filter(([message]) => message.type === 'translate')
      .map(([message]) => message.text),
  ).toEqual([sentence]);
  await playTo(video, 4.5);
  expect([...lines()].map((line) => line.textContent)).toEqual([
    row.upcoming[0],
    `译文：${row.upcoming[0]}`,
  ]);
  video.currentTime = 12;
  video.dispatchEvent(new Event('timeupdate'));
  expect([...lines()].map((line) => line.hidden)).toEqual([true, true]);
  controller.update({ ...publicSettings(DEFAULT_SETTINGS), enabled: false });
  expect(getComputedStyle(layer).opacity).not.toBe('0');
});

it('loads the selected YouTube track before playback, aligns rolling captions, and drops a late track response after navigation', async () => {
  const { video, player, sendMessage, lines } = setup();
  let videoId = 'video-1';
  let languageCode = 'en';
  Object.assign(player, {
    getOption: () => ({ languageCode, vssId: `.${languageCode}` }),
    getPlayerResponse: () => ({
      videoDetails: { videoId },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: ['en', 'zh-Hant'].map((language) => ({
            languageCode: language,
            kind: 'asr',
            vssId: `.${language}`,
            baseUrl: `https://www.youtube.com/api/timedtext?v=${videoId}&lang=${language}`,
          })),
        },
      },
    }),
  });
  let oldTrack!: (response: Response) => void;
  const fetch = vi.fn((url: string) => {
    if (url.includes('lang=zh-Hant'))
      return new Promise<Response>((resolve) => {
        oldTrack = resolve;
      });
    return Promise.resolve(
      Response.json({
        events: [
          {
            tStartMs: 2000,
            dDurationMs: 4000,
            segs: [{ utf8: videoId === 'video-1' ? 'First phrase.' : 'New video.' }],
          },
          { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: 'Second phrase.' }] },
        ],
      }),
    );
  });
  fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch.mock.calls[0][0]).toContain('fmt=json3');
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'translate' }));
  await vi.advanceTimersByTimeAsync(16000);
  expect(prefetchTexts(sendMessage)).toEqual(['First phrase.', 'Second phrase.']);
  expect(lines()[1].hidden).toBe(true);
  await playTo(video, 4);
  expect(lines()[0].textContent).toBe('Second phrase.');
  expect(lines()[1].textContent).toBe('译文：Second phrase.');
  languageCode = 'zh-Hant';
  controller.update(
    publicSettings({
      ...consentedSettings,
      apiKey: 'key',
      model: 'model',
    }),
  );
  await vi.advanceTimersByTimeAsync(1100);
  expect(oldTrack).toBeTypeOf('function');
  expect(lines()[1].hidden).toBe(true);
  videoId = 'video-2';
  languageCode = 'en';
  controller.update(publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }));
  history.replaceState(null, '', '/watch?v=video-2');
  video.currentTime = 2;
  video.dispatchEvent(new Event('loadedmetadata'));
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()[1].textContent).toBe('译文：New video.');
  oldTrack(
    Response.json({
      events: [{ tStartMs: 0, dDurationMs: 10000, segs: [{ utf8: 'Stale track' }] }],
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()[1].textContent).toBe('译文：New video.');
  required(document.querySelector('button'), 'button').setAttribute('aria-pressed', 'false');
  await vi.advanceTimersByTimeAsync(150);
  expect(lines()[1].hidden).toBe(true);
});

it('uses the current video session to load source subtitles', async () => {
  const { video, player, sendMessage, lines } = setup();
  let videoId = 'video-1';
  let session = 'session-1';
  let token = 'expired';
  Object.assign(player, {
    getOption: () => ({ languageCode: 'en', vssId: '.en' }),
    getPlayerResponse: () => ({
      videoDetails: { videoId },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: ['en', 'zh-Hans'].map((language) => ({
            languageCode: language,
            vssId: `.${language}`,
            baseUrl: `https://www.youtube.com/api/timedtext?v=${videoId}&ei=${session}&lang=${language}&signature=signed-${language}`,
          })),
        },
      },
    }),
  });
  const request = (id: string, ei: string, pot: string, startedAt: number) =>
    resourceEntries([
      resourceEntry(
        `https://www.youtube.com/api/timedtext?v=${id}&ei=${ei}&lang=en&signature=signed-en&pot=${pot}&potc=1&c=WEB&cver=2&fmt=json3`,
        startedAt,
      ),
    ]);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (value: string) => {
      const url = new URL(value);
      const language = url.searchParams.get('lang');
      if (
        url.searchParams.get('pot') !== token ||
        token === 'expired' ||
        url.searchParams.get('potc') !== '1' ||
        url.searchParams.get('c') !== 'WEB' ||
        url.searchParams.get('cver') !== '2' ||
        url.searchParams.get('signature') !== `signed-${language}`
      )
        return new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
      const text = language === 'en' ? 'This field behind me' : '我身后的这片空地';
      return Response.json({
        events: [{ tStartMs: 0, dDurationMs: 4000, segs: [{ utf8: text }] }],
      });
    }),
  );
  await import('../src/platforms/youtube/page');
  video.currentTime = 1;
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(1100);
  expect(lines()[1].hidden).toBe(true);
  request(videoId, session, token, 1);
  await vi.advanceTimersByTimeAsync(1100);
  expect(lines()[1].hidden).toBe(true);

  token = 'ready';
  request(videoId, session, token, 3);
  request(videoId, session, 'expired', 2);
  await vi.advanceTimersByTimeAsync(0);
  expect(lines()[0].textContent).toBe('This field behind me');
  expect(lines()[1].textContent).toBe('译文：This field behind me');
  expect(lines()[1].hidden).toBe(false);

  const downloads = vi.mocked(fetch).mock.calls.length;
  session = 'session-2';
  await vi.advanceTimersByTimeAsync(1100);
  expect(lines()[1].hidden).toBe(false);
  expect(vi.mocked(fetch)).toHaveBeenCalledTimes(downloads);
  request(videoId, session, token, 4);
  await vi.advanceTimersByTimeAsync(1100);
  expect(lines()[1].textContent).toBe('译文：This field behind me');

  videoId = 'video-2';
  history.replaceState(null, '', '/watch?v=video-2');
  await vi.advanceTimersByTimeAsync(1100);
  expect(lines()[1].hidden).toBe(true);
  request(videoId, session, token, 5);
  await vi.advanceTimersByTimeAsync(1100);
  expect(lines()[0].textContent).toBe('This field behind me');
  expect(lines()[1].textContent).toBe('译文：This field behind me');
  expect(sendMessage).toHaveBeenCalledWith({
    type: 'translate',
    captionLanguage: 'en',
    pageTitle: 'Test video',
    text: 'This field behind me',
  });
});

it('downloads the original source when website auto-translation is selected for en and ja', async () => {
  for (const { language, target, text, vssId, kind } of [
    { language: 'en', target: 'zh-CN', text: 'Source phrase', vssId: '.en', kind: undefined },
    { language: 'ja', target: 'en', text: '今日はいい天気ですね。', vssId: 'a.ja', kind: 'asr' },
  ]) {
    controller?.destroy();
    controller = undefined;
    window.dispatchEvent(new Event('pagehide'));
    const { video, player, sendMessage, lines } = setup();
    Object.assign(player, {
      getOption: () => ({
        languageCode: language,
        vssId,
        kind,
        translationLanguage: { languageCode: target },
      }),
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'video-1' },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {
                languageCode: language,
                vssId,
                kind,
                baseUrl: `https://www.youtube.com/api/timedtext?v=video-1&lang=${language}&tlang=${target}`,
              },
            ],
          },
        },
      }),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          Response.json({
            events: [
              {
                tStartMs: 2000,
                dDurationMs: 2000,
                segs: [
                  { utf8: new URL(url).searchParams.has('tlang') ? '网站已提供的译文' : text },
                ],
              },
            ],
          }),
        ),
      ),
    );
    await import('../src/platforms/youtube/page');
    video.currentTime = 2;
    controller = new CaptionController(
      createYoutubePlatform,
      publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect([...lines()].map((line) => line.textContent)).toEqual([text, `译文：${text}`]);
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'translate',
        captionLanguage: language,
        pageTitle: 'Test video',
        text,
      }),
    );
  }
});

it.each([
  { kind: 'asr', availableUrl: true },
  { kind: 'asr', availableUrl: false },
  { kind: 'authored', availableUrl: true },
])(
  'waits for the complete $kind source track before translating, URL=$availableUrl',
  async ({ kind, availableUrl }) => {
    const { video, player, sendMessage, lines } = setup();
    let recovered = false;
    Object.assign(player, {
      getOption: () => ({ vssId: kind === 'asr' ? 'a.en' : '.en' }),
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'video-1' },
        captions: {
          playerCaptionsTracklistRenderer: {
            captionTracks: [
              {
                languageCode: 'en',
                kind,
                vssId: kind === 'asr' ? 'a.en' : '.en',
                baseUrl:
                  availableUrl || recovered
                    ? 'https://www.youtube.com/api/timedtext?v=video-1&lang=en'
                    : undefined,
              },
            ],
          },
        },
      }),
    });
    required(
      document.querySelector('.ytp-caption-window-container'),
      'caption container',
    ).innerHTML =
      '<div class="caption-window"><span class="ytp-caption-segment">We are</span></div>';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        recovered
          ? Response.json({
              events: [
                { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: 'We are' }] },
                { tStartMs: 1500, dDurationMs: 1500, segs: [{ utf8: 'ready.' }] },
              ],
            })
          : new Response('', { status: 503 }),
      ),
    );
    await import('../src/platforms/youtube/page');
    const settings = publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' });
    controller = new CaptionController(createYoutubePlatform, settings);
    video.currentTime = 1;
    await vi.advanceTimersByTimeAsync(1500);
    expect(lines()[0].textContent).toBe('');
    expect(fetch).toHaveBeenCalledTimes(availableUrl ? 1 : 0);
    expect(lines()[0].hidden).toBe(true);
    expect(lines()[1].textContent).toBe('');
    expect(
      sendMessage.mock.calls
        .filter(([message]) => message.type === 'translate')
        .map(([message]) => message.text),
    ).toEqual([]);
    const root = required(
      document.querySelector<HTMLElement>('.ytp-caption-window-container'),
      'caption container',
    );
    expect(getComputedStyle(root).opacity).not.toBe('0');
    expect(controller.pageStatus).toBe(availableUrl ? 'source-error' : 'source-unavailable');
    expect(video.classList.contains('subline-native')).toBe(false);
    root.innerHTML =
      '<div class="caption-window"><span class="ytp-caption-segment">We are ready.</span></div>';
    await vi.advanceTimersByTimeAsync(450);
    expect(lines()[0].textContent).toBe('');
    expect(lines()[1].textContent).toBe('');
    required(document.querySelector('button'), 'button').setAttribute('aria-pressed', 'false');
    await vi.advanceTimersByTimeAsync(150);
    expect([...lines()].map((line) => line.hidden)).toEqual([true, true]);
    required(document.querySelector('button'), 'button').setAttribute('aria-pressed', 'true');
    await vi.advanceTimersByTimeAsync(1500);
    expect(lines()[0].textContent).toBe('');
    expect(fetch).toHaveBeenCalledTimes(availableUrl ? 1 : 0);
    recovered = true;
    await vi.advanceTimersByTimeAsync(16000);
    expect(controller.pageStatus).toBe('bilingual');
    expect(getComputedStyle(root).opacity).toBe('0');
    expect([...lines()].map((line) => line.textContent)).toEqual([
      'We are ready.',
      '译文：We are ready.',
    ]);
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'translate',
      captionLanguage: 'en',
      pageTitle: 'Test video',
      text: 'We are ready.',
    });
    controller.destroy();
    expect(getComputedStyle(root).opacity).not.toBe('0');
    expect(root.textContent).toBe('We are ready.');
  },
);

it('reports unsupported track metadata without a downloadable or trusted resource', async () => {
  for (const baseUrl of [undefined, 'https://untrusted.example/captions']) {
    controller?.destroy();
    controller = undefined;
    window.dispatchEvent(new Event('pagehide'));
    const { player, sendMessage, lines } = setup();
    const track = { languageCode: 'fr', vssId: '.fr', baseUrl };
    Object.assign(player, {
      getOption: () => track,
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'video-1' },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [track] } },
      }),
    });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await import('../src/platforms/youtube/page');
    controller = new CaptionController(
      createYoutubePlatform,
      publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
    );
    await vi.advanceTimersByTimeAsync(1500);
    expect([...lines()].map((line) => (line.hidden ? null : line.textContent))).toEqual([
      null,
      'Unsupported subtitle language',
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  }
});

it('follows selected caption language changes without a settings update', async () => {
  const { video, player, sendMessage, lines } = setup();
  let active = 'zh-Hans';
  Object.assign(player, {
    getOption: () => ({ languageCode: active, vssId: `.${active}` }),
    getPlayerResponse: () => ({
      videoDetails: { videoId: 'video-1' },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: ['zh-Hans', 'en'].map((languageCode) => ({
            languageCode,
            vssId: `.${languageCode}`,
            baseUrl: `https://www.youtube.com/api/timedtext?v=video-1&lang=${languageCode}`,
          })),
        },
      },
    }),
  });
  required(document.querySelector('.ytp-caption-window-container'), 'caption container').innerHTML =
    '<span class="ytp-caption-segment">现有中文字幕。</span>';
  const fetch = vi.fn(async (url: string) =>
    Response.json({
      events: [
        {
          tStartMs: 0,
          dDurationMs: 3000,
          segs: [{ utf8: url.includes('lang=en') ? 'English source.' : '中文字幕。' }],
        },
      ],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model', targetLanguage: 'ja' }),
  );
  await vi.advanceTimersByTimeAsync(1500);
  expect([...lines()].map((line) => line.textContent)).toEqual(['中文字幕。', '译文：中文字幕。']);
  expect(sendMessage).toHaveBeenCalledWith({
    type: 'translate',
    captionLanguage: 'zh-CN',
    pageTitle: 'Test video',
    text: '中文字幕。',
  });
  active = 'en';
  video.currentTime = 1;
  await vi.advanceTimersByTimeAsync(1500);
  expect([...lines()].map((line) => line.textContent)).toEqual([
    'English source.',
    '译文：English source.',
  ]);
  expect(sendMessage).toHaveBeenCalledWith({
    type: 'translate',
    captionLanguage: 'en',
    pageTitle: 'Test video',
    text: 'English source.',
  });
});

it('keeps the YouTube source across target/provider/style changes, seeks, blob renewal and signed URL renewal', async () => {
  const { video, player, lines } = setup();
  let token = 'old';
  let active = '.en';
  let videoId = 'video-1';
  Object.assign(player, {
    getOption: () => ({ vssId: active }),
    getPlayerResponse: () => ({
      videoDetails: { videoId },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: [
            { languageCode: 'en', vssId: '.en' },
            { languageCode: 'en', vssId: 'a.en', kind: 'asr' },
            { languageCode: 'zh-Hant', vssId: '.zh-Hant' },
          ].map((track) => ({
            ...track,
            baseUrl: `https://www.youtube.com/api/timedtext?v=${videoId}&lang=${track.languageCode}&signature=${token}`,
          })),
        },
      },
    }),
  });
  const fetch = vi.fn(async () =>
    Response.json({
      events: [{ tStartMs: 0, dDurationMs: 90000, segs: [{ utf8: 'Cached source.' }] }],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  await import('../src/platforms/youtube/page');
  const saved = { ...consentedSettings, apiKey: 'key', model: 'model' };
  controller = new CaptionController(createYoutubePlatform, publicSettings(saved));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  for (const next of [
    { ...saved, targetLanguage: 'zh-TW' },
    {
      ...saved,
      model: 'other',
      baseUrl: 'https://other.example/v1',
      apiKey: 'other',
      providerConsent: 'https://other.example',
    },
    { ...saved, original: { ...saved.original, size: 36 } },
  ]) {
    controller.update(publicSettings(next));
    await vi.advanceTimersByTimeAsync(1200);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lines()[0].textContent).toBe('Cached source.');
  }
  token = 'fresh';
  Object.defineProperty(video, 'currentSrc', { value: 'blob:renewed' });
  history.replaceState(null, '', '/watch?v=video-1&tracking=changed');
  video.currentTime = 33;
  video.dispatchEvent(new Event('seeked'));
  await vi.advanceTimersByTimeAsync(1600);
  expect(fetch).toHaveBeenCalledTimes(1);
  controller.update({ ...publicSettings(saved), enabled: false });
  await vi.advanceTimersByTimeAsync(0);
  controller.update(publicSettings(saved));
  await vi.advanceTimersByTimeAsync(1200);
  expect(fetch).toHaveBeenCalledTimes(1);
  active = 'a.en';
  await vi.advanceTimersByTimeAsync(1200);
  expect(fetch).toHaveBeenCalledTimes(2);
  active = '.zh-Hant';
  controller.update(publicSettings(saved));
  await vi.advanceTimersByTimeAsync(1200);
  expect(fetch).toHaveBeenCalledTimes(3);
  videoId = 'video-2';
  history.replaceState(null, '', '/watch?v=video-2');
  await vi.advanceTimersByTimeAsync(1200);
  expect(fetch).toHaveBeenCalledTimes(4);
});

function recoverableTrack() {
  const context = setup();
  let language = 'en';
  let videoId = 'video-1';
  Object.assign(context.player, {
    getOption: () => ({ vssId: `.${language}` }),
    getPlayerResponse: () => ({
      videoDetails: { videoId },
      captions: {
        playerCaptionsTracklistRenderer: {
          captionTracks: ['en', 'zh-Hant'].map((languageCode) => ({
            languageCode,
            vssId: `.${languageCode}`,
            baseUrl: `https://www.youtube.com/api/timedtext?v=${videoId}&lang=${languageCode}`,
          })),
        },
      },
    }),
  });
  const read = vi.fn(async (value: string) =>
    Response.json({
      events: [
        {
          tStartMs: 0,
          dDurationMs: 10000,
          segs: [
            {
              utf8:
                new URL(value).searchParams.get('lang') === 'en' ? 'Current source.' : '新的字幕。',
            },
          ],
        },
      ],
    }),
  );
  vi.stubGlobal('fetch', read);
  context.video.currentTime = 1;
  return {
    ...context,
    read,
    select: (next: string) => {
      language = next;
    },
    navigate: (next: string) => {
      videoId = next;
      history.replaceState(null, '', `/watch?v=${next}`);
    },
  };
}

it('retains the downloaded track through ads and CC toggles and checks the selected track on return', async () => {
  for (const reason of ['ad', 'cc'] as const) {
    controller?.destroy();
    controller = undefined;
    window.dispatchEvent(new Event('pagehide'));
    const { player, video, read, sendMessage, lines, select } = recoverableTrack();
    await import('../src/platforms/youtube/page');
    controller = new CaptionController(
      createYoutubePlatform,
      publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    const hidden = (value: boolean) => {
      if (reason === 'ad') player.classList.toggle('ad-showing', value);
      else
        required(document.querySelector('button'), 'button').setAttribute(
          'aria-pressed',
          String(!value),
        );
    };
    hidden(true);
    sendMessage.mockClear();
    await vi.advanceTimersByTimeAsync(2200);
    expect([...lines()].every((line) => line.hidden)).toBe(true);
    expect(sendMessage.mock.calls.filter(([message]) => message.type === 'translate')).toEqual([]);
    hidden(false);
    await vi.advanceTimersByTimeAsync(1100);
    expect(read).toHaveBeenCalledTimes(1);
    expect(lines()[0].textContent).toBe('Current source.');
    hidden(true);
    select('zh-Hant');
    await vi.advanceTimersByTimeAsync(1100);
    sendMessage.mockClear();
    hidden(false);
    video.dispatchEvent(new Event('timeupdate'));
    await vi.advanceTimersByTimeAsync(0);
    expect(
      sendMessage.mock.calls
        .filter(([message]) => message.type === 'translate')
        .map(([message]) => message.text),
    ).not.toContain('Current source.');
    expect(read).toHaveBeenCalledTimes(2);
    expect(lines()[0].textContent).toBe('新的字幕。');
  }
});

it('does not restore the previous video track after navigation during an advertisement', async () => {
  const { player, read, navigate } = recoverableTrack();
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  player.classList.add('ad-showing');
  navigate('video-2');
  await vi.advanceTimersByTimeAsync(1100);
  player.classList.remove('ad-showing');
  await vi.advanceTimersByTimeAsync(1100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1][0]).toContain('v=video-2');
});

it('distinguishes an unmatched selected track from missing metadata and no captions', async () => {
  const { player, lines } = recoverableTrack();
  let response: unknown = { videoDetails: { videoId: 'video-1' } };
  Object.assign(player, {
    getPlayerResponse: () => response,
    getOption: () => ({ vssId: '.missing' }),
  });
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.pageStatus).toBe('waiting');
  response = {
    videoDetails: { videoId: 'video-1' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } },
  };
  await vi.advanceTimersByTimeAsync(1100);
  expect(controller.pageStatus).toBe('waiting');
  response = {
    videoDetails: { videoId: 'video-1' },
    captions: {
      playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', vssId: '.en' }] },
    },
  };
  await vi.advanceTimersByTimeAsync(1100);
  expect(controller.pageStatus).toBe('source-unavailable');
  expect([...lines()].every((line) => line.hidden)).toBe(true);
  expect(
    getComputedStyle(
      required(document.querySelector('.ytp-caption-window-container'), 'caption container'),
    ).opacity,
  ).not.toBe('0');
  for (const captions of [{ playerCaptionsTracklistRenderer: { captionTracks: [] } }, undefined]) {
    response = { videoDetails: { videoId: 'video-1' }, captions };
    await vi.advanceTimersByTimeAsync(1100);
    expect(controller.pageStatus).toBe('waiting');
    expect(
      getComputedStyle(
        required(document.querySelector('.ytp-caption-window-container'), 'caption container'),
      ).opacity,
    ).toBe('0');
  }
});

it('returns to normal loading when an unavailable track receives a downloadable URL', async () => {
  const { player, lines, read } = recoverableTrack();
  const track: { languageCode: string; vssId: string; baseUrl: string | undefined } = {
    languageCode: 'en',
    vssId: '.en',
    baseUrl: undefined,
  };
  Object.assign(player, {
    getPlayerResponse: () => ({
      videoDetails: { videoId: 'video-1' },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [track] } },
    }),
  });
  let finish!: (response: Response) => void;
  read.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.pageStatus).toBe('source-unavailable');
  expect(read).not.toHaveBeenCalled();
  track.baseUrl = 'https://www.youtube.com/api/timedtext?v=video-1&lang=en';
  await vi.advanceTimersByTimeAsync(1100);
  expect(read).toHaveBeenCalledTimes(1);
  expect(controller.pageStatus).toBe('waiting');
  expect(
    getComputedStyle(
      required(document.querySelector('.ytp-caption-window-container'), 'caption container'),
    ).opacity,
  ).toBe('0');
  finish(
    Response.json({
      events: [{ tStartMs: 0, dDurationMs: 10000, segs: [{ utf8: 'Recovered source.' }] }],
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.pageStatus).toBe('bilingual');
  expect(lines()[0].textContent).toBe('Recovered source.');
});

it('restores website captions after an invalid JSON or empty source response fails validation', async () => {
  for (const failure of ['json', 'empty'] as const) {
    controller?.destroy();
    controller = undefined;
    window.dispatchEvent(new Event('pagehide'));
    const { lines, video } = recoverableTrack();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        failure === 'json' ? new Response('invalid json') : Response.json({ events: [] }),
      ),
    );
    await import('../src/platforms/youtube/page');
    controller = new CaptionController(
      createYoutubePlatform,
      publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.pageStatus).toBe('source-error');
    expect([...lines()].every((line) => line.hidden)).toBe(true);
    expect(video.classList.contains('subline-native')).toBe(false);
  }
});

it('refreshes once for changed credentials and ignores repeated or obsolete resource observations', async () => {
  const { read, navigate, sendMessage } = recoverableTrack();
  read.mockImplementation(async (value) =>
    new URL(value).searchParams.get('pot') === 'fresh'
      ? Response.json({
          events: [{ tStartMs: 0, dDurationMs: 10000, segs: [{ utf8: 'Recovered source.' }] }],
        })
      : new Response('', { status: 403 }),
  );
  await import('../src/platforms/youtube/page');
  controller = new CaptionController(
    createYoutubePlatform,
    publicSettings({ ...consentedSettings, apiKey: 'key', model: 'model' }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.pageStatus).toBe('source-error');
  const observe = (startTime: number, token = 'fresh') =>
    resourceEntries([
      resourceEntry(
        `https://www.youtube.com/api/timedtext?v=video-1&pot=${token}&fmt=json3`,
        startTime,
      ),
    ]);
  observe(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(controller.pageStatus).toBe('bilingual');
  const messages = vi.mocked(window.postMessage).mock.calls.length;
  for (let index = 2; index < 22; index++) observe(index);
  observe(0, 'expired');
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(vi.mocked(window.postMessage).mock.calls).toHaveLength(messages);
  navigate('video-2');
  observe(22, 'other');
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  controller.update({ ...publicSettings(consentedSettings), enabled: false });
  await vi.advanceTimersByTimeAsync(0);
  observe(23, 'stopped');
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'translate')).toHaveLength(
    1,
  );
});
