import { afterEach, expect, it, vi } from 'vitest';
import { BridgeTimeline } from '../src/core/bridge/client';

let timeline: BridgeTimeline | undefined;

afterEach(() => {
  timeline?.destroy();
  timeline = undefined;
  vi.restoreAllMocks();
});

it('accepts a matching timeline and rejects replies with invalid request-id, origin, source, or cue-timing', () => {
  const changed = vi.fn();
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  timeline = new BridgeTimeline('x', changed);
  timeline.read('video');
  const request = send.mock.calls[0][0] as { requestId: number };
  const accepted = [{ startTime: 1, endTime: 3, text: 'Accepted caption.' }];
  const response = {
    type: 'subline:x-timeline-response',
    requestId: request.requestId,
    revision: 1,
    state: { mode: 'model', language: 'en', source: accepted },
  };
  window.dispatchEvent(
    new MessageEvent('message', {
      source: window,
      origin: location.origin,
      data: response,
    }),
  );
  expect(changed).toHaveBeenCalledOnce();
  expect(timeline.read('video')?.source).toEqual(accepted);

  for (const invalid of ['request-id', 'origin', 'source', 'cue-timing'] as const) {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: invalid === 'source' ? null : window,
        origin: invalid === 'origin' ? 'https://untrusted.example' : location.origin,
        data: {
          ...response,
          requestId: invalid === 'request-id' ? request.requestId + 1 : request.requestId,
          revision: 2,
          state: {
            mode: 'model',
            language: 'en',
            source: [
              {
                startTime: 2,
                endTime: invalid === 'cue-timing' ? 1 : 4,
                text: 'Rejected caption.',
              },
            ],
          },
        },
      }),
    );
    expect(changed, invalid).toHaveBeenCalledOnce();
    expect(timeline.read('video')?.source, invalid).toEqual(accepted);
  }
});

it('segments raw bridged captions in the content world and rejects malformed raw fields', async () => {
  const changed = vi.fn();
  const send = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  timeline = new BridgeTimeline('youtube', changed);
  timeline.read('video');
  const request = send.mock.calls[0][0] as { requestId: number };
  window.dispatchEvent(
    new MessageEvent('message', {
      source: window,
      origin: location.origin,
      data: {
        type: 'subline:youtube-timeline-response',
        requestId: request.requestId,
        revision: 1,
        state: {
          mode: 'model',
          language: 'en',
          captionKind: 'authored',
          source: [
            { startTime: 1, endTime: 2, text: 'Hello' },
            { startTime: 2, endTime: 3, text: 'world.' },
          ],
        },
      },
    }),
  );
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(timeline.read('video')?.source).toEqual([
    { startTime: 1, endTime: 3, text: 'Hello world.' },
  ]);

  for (const badState of [
    { mode: 'model', language: 'en', captionKind: 'unknown', source: [] },
    {
      mode: 'model',
      language: 'en',
      captionKind: 'asr',
      source: [{ startTime: 1, endTime: 2, text: 'ok', wordTimed: 'yes' }],
    },
    {
      mode: 'model',
      language: 'en',
      captionKind: 'asr',
      source: [
        { startTime: 1, endTime: 2, text: 'ok', parts: [{ startTime: 2, endTime: 1, text: 'x' }] },
      ],
    },
  ]) {
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        origin: location.origin,
        data: {
          type: 'subline:youtube-timeline-response',
          requestId: request.requestId,
          revision: 2,
          state: badState,
        },
      }),
    );
  }
  await Promise.resolve();
  expect(changed).toHaveBeenCalledOnce();
  expect(timeline.read('video')?.source).toEqual([
    { startTime: 1, endTime: 3, text: 'Hello world.' },
  ]);
});
