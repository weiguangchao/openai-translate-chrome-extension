import { describe, expect, it } from "vitest";

import {
  planPlayback,
  slackSeconds,
  slowLatency,
  typicalLatency,
} from "../src/shared/playback-plan";
import {
  latencyDefaultMs,
  latencyMaxMs,
  latencyMinMs,
  latencySampleLimit,
  minShowSeconds,
  packSpanSeconds,
  planBufferSeconds,
  planSentenceCap,
  translationBatchLimit,
} from "../src/shared/tuning";

const cues = (count: number, gap = 4, from = 0) =>
  Array.from({ length: count }, (_, index) => ({
    text: `Cue ${index + 1}`,
    start: from + index * gap,
    end: from + index * gap + gap,
  }));

const repeat = (count: number, value: number) =>
  Array.from({ length: count }, () => value);

const texts = (requests: ReturnType<typeof planPlayback>) =>
  requests.map((request) => request.cues.map((cue) => cue.text));

describe("playback plan", () => {
  it("sends the urgent caption first and batches upcoming captions within the time span", () => {
    const requests = planPlayback({ time: 0, rate: 1, cues: cues(12) });
    expect(texts(requests)).toStrictEqual([
      ["Cue 1"],
      ["Cue 2", "Cue 3"],
      ["Cue 4", "Cue 5"],
      ["Cue 6", "Cue 7"],
      ["Cue 8", "Cue 9"],
    ]);
    expect(requests.map((request) => request.atRisk)).toStrictEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(slackSeconds(28, 0, 1)).toBeLessThan(planBufferSeconds);
    expect(slackSeconds(32, 0, 1)).toBeGreaterThanOrEqual(planBufferSeconds);
  });

  it("reaches further into the video at 1.5x because the buffer is measured in wall time", () => {
    const requests = planPlayback({ time: 0, rate: 1.5, cues: cues(12) });
    expect(texts(requests)).toStrictEqual([
      ["Cue 1"],
      ["Cue 2"],
      ["Cue 3", "Cue 4"],
      ["Cue 5", "Cue 6"],
      ["Cue 7", "Cue 8"],
      ["Cue 9", "Cue 10"],
    ]);
    expect(requests[1].atRisk).toBeTruthy();
  });

  it("sends every caption due within the typical reply time on its own", () => {
    const samples = repeat(latencySampleLimit, 5000);
    const requests = planPlayback({
      time: 0,
      rate: 2,
      cues: cues(12, 2, 1),
      samples,
    });
    expect(texts(requests).slice(0, 6)).toStrictEqual([
      ["Cue 1"],
      ["Cue 2"],
      ["Cue 3"],
      ["Cue 4"],
      ["Cue 5"],
      ["Cue 6", "Cue 7", "Cue 8", "Cue 9", "Cue 10"],
    ]);
    expect(requests.slice(0, 6).map((request) => request.atRisk)).toStrictEqual(
      [true, true, true, true, true, false]
    );
  });

  it("leaves a cue that is about to leave the screen to the visible caption request", () => {
    const requests = planPlayback({
      time: 5,
      rate: 1,
      cues: [
        { text: "Gone", start: 0, end: 4 },
        { text: "Ending", start: 4, end: 5 + minShowSeconds },
        { text: "Next", start: 6.5, end: 10 },
        { text: "Later", start: 10, end: 14 },
      ],
    });
    expect(texts(requests)).toStrictEqual([["Next"], ["Later"]]);
  });

  it("waits for a growing batch far ahead of playback", () => {
    expect(
      texts(planPlayback({ time: 0, rate: 1, cues: cues(1, 2, 20) }))
    ).toStrictEqual([]);
  });

  it("stretches the buffer to three times the slow tail of recent replies", () => {
    const samples = [...repeat(4, 15_000), ...repeat(28, 2000)];
    expect(typicalLatency(samples)).toBe(2000);
    expect(slowLatency(samples)).toBe(15_000);
    const requests = planPlayback({
      time: 0,
      rate: 1,
      cues: cues(20),
      samples,
    });
    expect(requests.at(-1)?.cues[0].start).toBe(44);
    expect(
      texts(planPlayback({ time: 0, rate: 1, cues: cues(20) })).at(-1)
    ).toStrictEqual(["Cue 8", "Cue 9"]);
  });

  it("takes the median of the latest replies and the 90th percentile of all kept ones", () => {
    expect({
      defaultTypical: typicalLatency([]),
      defaultSlow: slowLatency([]),
      windowedTypical: typicalLatency([
        ...repeat(latencySampleLimit, 11_000),
        3000,
        3000,
        3000,
      ]),
      outlierTypical: typicalLatency([
        ...repeat(latencySampleLimit, 3000),
        48_190,
      ]),
      clampedMaxTypical: typicalLatency([48_190]),
      clampedMinTypical: typicalLatency([500]),
      slowBelowP90: slowLatency([...repeat(9, 3000), 30_000]),
      slowAtP90: slowLatency([...repeat(8, 3000), 30_000, 30_000]),
      clampedMinSlow: slowLatency([500]),
    }).toStrictEqual({
      defaultTypical: latencyDefaultMs,
      defaultSlow: 2 * latencyDefaultMs,
      windowedTypical: 11_000,
      outlierTypical: 3000,
      clampedMaxTypical: latencyMaxMs,
      clampedMinTypical: latencyMinMs,
      slowBelowP90: 3000,
      slowAtP90: 30_000,
      clampedMinSlow: latencyMinMs,
    });
  });

  it("batches at most translationBatchLimit captions and caps the plan by the sentence cap", () => {
    const dense = planPlayback({
      time: 0,
      rate: 1,
      cues: cues(planSentenceCap * 3, 0.1, 5),
    });
    expect(dense.flatMap((request) => request.cues)).toHaveLength(
      planSentenceCap
    );
    expect(
      dense.every((request) => request.cues.length === translationBatchLimit)
    ).toBeTruthy();
    const spoken = planPlayback({
      time: 0,
      rate: 1,
      cues: [
        ...cues(3, 3, 5),
        { text: "Long", start: 14, end: 14 + packSpanSeconds + 2 },
        ...cues(4, 1, 26).map((cue) => ({ ...cue, text: `After ${cue.text}` })),
      ],
    });
    expect(texts(spoken)).toStrictEqual([
      ["Cue 1", "Cue 2", "Cue 3"],
      ["Long"],
    ]);
  });

  it("sends captions on either side of a long silence separately", () => {
    const requests = planPlayback({
      time: 0,
      rate: 1,
      cues: [
        { text: "Before", start: 5, end: 6 },
        { text: "Still before", start: 6, end: 7 },
        { text: "After the pause", start: 15, end: 16 },
      ],
    });
    expect(texts(requests)).toStrictEqual([
      ["Before", "Still before"],
      ["After the pause"],
    ]);
  });
});
