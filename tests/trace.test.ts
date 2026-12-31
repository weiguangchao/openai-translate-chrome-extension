import { afterEach, describe, expect, it, vi } from "vitest";

import { TraceReporter } from "../src/core/trace";
import {
  readTraceRequest,
  TRACE_ATTRIBUTE,
  TRACE_CAPTION_LIMIT,
  TRACE_REFRESH_ATTRIBUTE,
  TRACE_WORKER_ATTRIBUTE,
} from "../src/shared/trace";
import { required } from "./fixtures/assert";

const video = (currentTime: number, paused = false) => {
  const element = document.createElement("video");
  Object.defineProperties(element, {
    currentTime: { value: currentTime, configurable: true },
    paused: { value: paused, configurable: true },
    seeking: { value: false, configurable: true },
  });
  return element;
};

describe("trace reporting", () => {
  afterEach(() => {
    document.documentElement.removeAttribute(TRACE_ATTRIBUTE);
    document.documentElement.removeAttribute(TRACE_REFRESH_ATTRIBUTE);
    document.documentElement.removeAttribute(TRACE_WORKER_ATTRIBUTE);
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("stays silent until the page opts in, then reports changes and a heartbeat while playing", () => {
    vi.useFakeTimers();
    const send = vi.fn<(event: object) => void>();
    const reporter = new TraceReporter(send, () => "subline-id");
    const caption = {
      text: "Sentence one.",
      cue: 3,
      start: 10,
      end: 14,
      segment: 0,
    };
    reporter.note(video(10.2), caption, "loading");
    expect({
      calls: send.mock.calls.length,
      hasWorker: document.documentElement.hasAttribute(TRACE_WORKER_ATTRIBUTE),
    }).toStrictEqual({
      calls: 0,
      hasWorker: false,
    });

    document.documentElement.setAttribute(TRACE_ATTRIBUTE, "run-1");
    reporter.note(video(10.304), caption, "loading");
    reporter.note(video(10.45), caption, "loading");
    expect({
      worker: document.documentElement.getAttribute(TRACE_WORKER_ATTRIBUTE),
      calls: send.mock.calls,
    }).toStrictEqual({
      worker: "subline-id",
      calls: [
        [
          {
            type: "trace",
            run: "run-1",
            time: 10.3,
            paused: false,
            seeking: false,
            state: "loading",
            text: "Sentence one.",
            cue: 3,
            start: 10,
            end: 14,
            segment: 0,
          },
        ],
      ],
    });
    reporter.note(video(11.1), caption, "ready");
    const afterReady = send.mock.calls.length;
    vi.advanceTimersByTime(2000);
    reporter.note(video(13.1), caption, "ready");
    const afterHeartbeat = send.mock.calls.length;
    reporter.note(video(13.1, true), caption, "ready");
    vi.advanceTimersByTime(5000);
    reporter.note(video(13.1, true), caption, "ready");
    const afterPaused = send.mock.calls.length;
    expect({ afterReady, afterHeartbeat, afterPaused }).toStrictEqual({
      afterReady: 2,
      afterHeartbeat: 3,
      afterPaused: 4,
    });
    reporter.note(video(13.2), null, "empty");
    expect(send).toHaveBeenLastCalledWith({
      type: "trace",
      run: "run-1",
      time: 13.2,
      paused: false,
      seeking: false,
      state: "empty",
    });
  });

  it("keeps only the known fields of a trace event and rejects malformed ones", () => {
    const event = {
      type: "trace",
      run: "run-1",
      time: 3.25,
      paused: false,
      seeking: false,
      state: "ready",
      cue: 2,
      start: 1,
      end: 4,
      segment: 0,
      text: "x".repeat(80),
      settings: { apiKey: "secret" },
    };
    expect(readTraceRequest(event)).toStrictEqual({
      run: "run-1",
      t: 3.25,
      state: "ready",
      paused: false,
      seeking: false,
      cue: 2,
      start: 1,
      end: 4,
      seg: 0,
      text: "x".repeat(40),
    });
    expect(() => readTraceRequest({ ...event, state: "shown" })).toThrow(
      "Invalid debug event."
    );
    expect(() => readTraceRequest({ ...event, run: "" })).toThrow(
      "Invalid debug event."
    );
    expect(() => readTraceRequest({ ...event, time: Number.NaN })).toThrow(
      "Invalid debug event."
    );
  });

  it("reports the parsed caption language and translation target without admitting other settings", () => {
    const send = vi.fn<(event: object) => void>();
    const reporter = new TraceReporter(send, () => "subline-id");
    document.documentElement.setAttribute(TRACE_ATTRIBUTE, "language-run");
    reporter.note(
      video(10),
      { text: "Hello", language: "en", targetLanguage: "zh-CN" },
      "loading"
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ language: "en", targetLanguage: "zh-CN" })
    );
    const message = send.mock.calls.at(-1)?.[0];
    expect(message).toBeDefined();
    expect(readTraceRequest({ ...message, apiKey: "secret" })).toMatchObject({
      language: "en",
      targetLanguage: "zh-CN",
    });
    expect(
      readTraceRequest({
        ...message,
        language: "invalid",
        targetLanguage: "invalid",
      })
    ).not.toHaveProperty("language");
    expect(
      readTraceRequest({
        ...message,
        language: "invalid",
        targetLanguage: "invalid",
      })
    ).not.toHaveProperty("targetLanguage");
  });

  it("answers a fresh caption observation request while paused without changing its run", () => {
    const send = vi.fn<(event: object) => void>();
    const reporter = new TraceReporter(send, () => "subline-id");
    document.documentElement.setAttribute(TRACE_ATTRIBUTE, "paused-run");
    const caption = {
      text: "Hello",
      language: "en" as const,
      targetLanguage: "zh-CN",
    };
    reporter.note(video(10, true), caption, "ready");
    reporter.note(video(10, true), caption, "ready");
    expect(send).toHaveBeenCalledOnce();
    document.documentElement.setAttribute(TRACE_REFRESH_ATTRIBUTE, "request-2");
    reporter.note(video(10, true), caption, "ready");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ run: "paused-run", text: "Hello" })
    );
  });

  it("records valid display providers and ignores invalid provider values", () => {
    const send = vi.fn<(event: object) => void>();
    const reporter = new TraceReporter(send, () => "subline-id");
    document.documentElement.setAttribute(TRACE_ATTRIBUTE, "provider-run");
    const caption = { text: "Hello", cue: 1, start: 10, end: 12, segment: 0 };
    reporter.note(video(10.5), caption, "ready", "openai");
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "ready", provider: "openai" })
    );
    const message = required(send.mock.calls.at(-1)?.[0], "trace message");
    expect(readTraceRequest(message)).toMatchObject({
      state: "ready",
      provider: "openai",
    });
    expect(
      readTraceRequest({ ...message, provider: "microsoft" })
    ).not.toHaveProperty("provider");
    expect(
      readTraceRequest({ ...message, provider: "unknown" })
    ).not.toHaveProperty("provider");
  });

  it("records full displayed source and translation only for ready captions within the caption limit", () => {
    const send = vi.fn<(event: object) => void>();
    const reporter = new TraceReporter(send, () => "subline-id");
    document.documentElement.setAttribute(TRACE_ATTRIBUTE, "quality-run");
    const longSource = "A".repeat(80);
    const longTranslation = "译".repeat(80);
    const caption = {
      text: longSource,
      language: "en" as const,
      targetLanguage: "zh-CN",
      cue: 2,
      start: 10,
      end: 14,
      segment: 0,
    };

    reporter.note(video(10.5), caption, "loading", null, longTranslation);
    const loadingMessage = required(send.mock.calls.at(-1)?.[0], "loading");
    expect({
      hasSource: "source" in loadingMessage,
      hasTranslation: "translation" in loadingMessage,
    }).toStrictEqual({
      hasSource: false,
      hasTranslation: false,
    });

    reporter.note(video(11), caption, "ready", "openai", longTranslation);
    const readyMessage = required(send.mock.calls.at(-1)?.[0], "ready");
    expect(readyMessage).toMatchObject({
      state: "ready",
      provider: "openai",
      text: "A".repeat(40),
      source: longSource,
      translation: longTranslation,
    });
    expect(readTraceRequest(readyMessage)).toMatchObject({
      text: "A".repeat(40),
      source: longSource,
      translation: longTranslation,
    });
    expect(
      readTraceRequest({
        ...readyMessage,
        source: ` ${"s".repeat(TRACE_CAPTION_LIMIT + 50)} `,
        translation: ` ${"t".repeat(TRACE_CAPTION_LIMIT + 50)} `,
      })
    ).toMatchObject({
      source: "s".repeat(TRACE_CAPTION_LIMIT),
      translation: "t".repeat(TRACE_CAPTION_LIMIT),
    });
    const blank = readTraceRequest({
      ...readyMessage,
      source: "   ",
      translation: "",
    });
    expect({
      hasSource: "source" in blank,
      hasTranslation: "translation" in blank,
    }).toStrictEqual({
      hasSource: false,
      hasTranslation: false,
    });
  });
});
