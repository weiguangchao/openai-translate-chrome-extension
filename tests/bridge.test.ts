import { afterEach, describe, expect, it, vi } from "vitest";

import { BridgeTimeline } from "../src/core/bridge/client";

describe("bridge timeline client", () => {
  let timeline: BridgeTimeline | undefined;

  afterEach(() => {
    timeline?.destroy();
    timeline = undefined;
    vi.restoreAllMocks();
  });

  it("accepts a matching timeline and rejects replies with invalid request-id, origin, source, or cue-timing", () => {
    const changed = vi.fn<() => void>();
    const send = vi.spyOn(window, "postMessage").mockImplementation(() => {});
    timeline = new BridgeTimeline("x", changed);
    timeline.read("video");
    const sent: unknown = send.mock.calls[0][0];
    if (
      sent === null ||
      typeof sent !== "object" ||
      !("requestId" in sent) ||
      typeof sent.requestId !== "number"
    ) {
      throw new Error("Expected requestId in posted bridge message");
    }
    const request = { requestId: sent.requestId };
    const accepted = [{ startTime: 1, endTime: 3, text: "Accepted caption." }];
    const response = {
      type: "subline:x-timeline-response",
      requestId: request.requestId,
      revision: 1,
      state: { mode: "model", language: "en", source: accepted },
    };
    window.dispatchEvent(
      new MessageEvent("message", {
        source: window,
        origin: location.origin,
        data: response,
      })
    );
    expect(changed).toHaveBeenCalledOnce();
    expect(timeline.read("video")?.source).toStrictEqual(accepted);

    for (const invalid of [
      "request-id",
      "origin",
      "source",
      "cue-timing",
    ] as const) {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: invalid === "source" ? null : window,
          origin:
            invalid === "origin"
              ? "https://untrusted.example"
              : location.origin,
          data: {
            ...response,
            requestId:
              invalid === "request-id"
                ? request.requestId + 1
                : request.requestId,
            revision: 2,
            state: {
              mode: "model",
              language: "en",
              source: [
                {
                  startTime: 2,
                  endTime: invalid === "cue-timing" ? 1 : 4,
                  text: "Rejected caption.",
                },
              ],
            },
          },
        })
      );
      expect(changed).toHaveBeenCalledOnce();
      expect(timeline.read("video")?.source).toStrictEqual(accepted);
    }
  });
});
