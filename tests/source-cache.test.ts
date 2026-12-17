import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mediaIdentity, SourceCache } from "../src/core/bridge/source-cache";
import type { TimedCue } from "../src/core/cues";

const cues = [{ startTime: 1, endTime: 3, text: "Source sentence." }];
const flush = async () => await vi.advanceTimersByTimeAsync(0);

const deferred = <T>() => {
  let finish!: (value: T) => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, resolve: finish };
};

describe("source cache", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps one completed source across reader restarts and credential changes, until the page is destroyed", async () => {
    const cache = new SourceCache(vi.fn<() => void>());
    const read = vi
      .fn<(signal: AbortSignal) => Promise<TimedCue[]>>()
      .mockResolvedValue(cues);
    cache.select("video", "track", "en");
    cache.load("signed-url-1", read);
    await flush();
    cache.stop();
    cache.select("video", "track", "en");
    cache.load("signed-url-2", read);
    await flush();
    expect(cache.state.source).toBe(cues);
    expect(read).toHaveBeenCalledOnce();
    cache.clear();
    cache.select("video", "track", "en");
    cache.load("signed-url-2", read);
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("replaces the source and ignores late downloads when video, track, or language identity changes", async () => {
    for (const [video, track, language] of [
      ["other-video", "track", "en"],
      ["video", "other-track", "en"],
      ["video", "track", "zh-TW"],
    ]) {
      const cache = new SourceCache(vi.fn<() => void>());
      const pending = deferred<TimedCue[]>();
      let oldSignal!: AbortSignal;
      cache.select("video", "track", "en");
      cache.load("old", async (signal) => {
        oldSignal = signal;
        return await pending.promise;
      });
      cache.select(video, track, language);
      expect(oldSignal.aborted).toBeTruthy();
      expect(cache.state.source).toBeNull();
      const next = [{ ...cues[0], text: "New source." }];
      cache.load(
        "new",
        vi
          .fn<(signal: AbortSignal) => Promise<TimedCue[]>>()
          .mockResolvedValue(next)
      );
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
      pending.resolve(cues);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await flush();
      expect(cache.state.source).toBe(next);
    }
  });

  it("retries failures with fresh credentials immediately, without waiting for the old backoff", async () => {
    const cache = new SourceCache(vi.fn<() => void>());
    const read = vi
      .fn<(signal: AbortSignal) => Promise<TimedCue[]>>()
      .mockRejectedValueOnce(new Error("Expired"))
      .mockResolvedValue(cues);
    cache.select("video", "track", "en");
    cache.load("expired", read);
    await flush();
    expect(cache.state.failure).toBe("download");
    cache.load("expired", read);
    expect(read).toHaveBeenCalledOnce();
    cache.load("fresh", read);
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.state.source).toBe(cues);
    expect(cache.state.failure).toBeUndefined();
  });

  it("cancels a stopped download without caching a late result and allows the reader to resume", async () => {
    const cache = new SourceCache(vi.fn<() => void>());
    const pending = deferred<TimedCue[]>();
    let signal!: AbortSignal;
    cache.select("video", "track", "en");
    cache.load("resource", async (active) => {
      signal = active;
      return await pending.promise;
    });
    cache.stop();
    expect(signal.aborted).toBeTruthy();
    pending.resolve(cues);
    await flush();
    expect(cache.state.source).toBeNull();
    cache.load(
      "resource",
      vi
        .fn<(signal: AbortSignal) => Promise<TimedCue[]>>()
        .mockResolvedValue(cues)
    );
    await flush();
    expect(cache.state.source).toBe(cues);
  });

  it("ignores signed media credentials while preserving parameters that identify content", () => {
    expect(
      mediaIdentity(
        "https://video.twimg.com/subtitles.m3u8?asset=one&token=old&Signature=old&Expires=1"
      )
    ).toBe(
      mediaIdentity(
        "https://video.twimg.com/subtitles.m3u8?Expires=2&token=new&asset=one&Signature=new"
      )
    );
    expect(
      mediaIdentity("https://video.twimg.com/subtitles.m3u8?asset=one")
    ).not.toBe(
      mediaIdentity("https://video.twimg.com/subtitles.m3u8?asset=two")
    );
  });
});
