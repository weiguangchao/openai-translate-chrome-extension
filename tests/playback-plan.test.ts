import { expect, it } from 'vitest';
import {
  planPlayback,
  slackSeconds,
  slowLatency,
  typicalLatency,
} from '../src/shared/playback-plan';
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
} from '../src/shared/tuning';

function cues(count: number, gap = 4, from = 0) {
  return Array.from({ length: count }, (_, index) => ({
    text: `Cue ${index + 1}`,
    start: from + index * gap,
    end: from + index * gap + gap,
  }));
}

const texts = (requests: ReturnType<typeof planPlayback>) =>
  requests.map((request) => request.cues.map((cue) => cue.text));

it('sends the urgent caption first and batches upcoming captions within the time span', () => {
  const requests = planPlayback({ time: 0, rate: 1, cues: cues(12) });
  expect(texts(requests)).toEqual([
    ['Cue 1'],
    ['Cue 2', 'Cue 3'],
    ['Cue 4', 'Cue 5'],
    ['Cue 6', 'Cue 7'],
    ['Cue 8', 'Cue 9'],
  ]);
  expect(requests.map((request) => request.atRisk)).toEqual([true, false, false, false, false]);
  expect(slackSeconds(28, 0, 1)).toBeLessThan(planBufferSeconds);
  expect(slackSeconds(32, 0, 1)).toBeGreaterThanOrEqual(planBufferSeconds);
});

it('reaches further into the video at 1.5x because the buffer is measured in wall time', () => {
  const requests = planPlayback({ time: 0, rate: 1.5, cues: cues(12) });
  expect(texts(requests)).toEqual([
    ['Cue 1'],
    ['Cue 2'],
    ['Cue 3', 'Cue 4'],
    ['Cue 5', 'Cue 6'],
    ['Cue 7', 'Cue 8'],
    ['Cue 9', 'Cue 10'],
  ]);
  expect(requests[1].atRisk).toBe(true);
});

it('sends every caption due within the typical reply time on its own', () => {
  const samples = Array(latencySampleLimit).fill(5000);
  const requests = planPlayback({ time: 0, rate: 2, cues: cues(12, 2, 1), samples });
  expect(texts(requests).slice(0, 6)).toEqual([
    ['Cue 1'],
    ['Cue 2'],
    ['Cue 3'],
    ['Cue 4'],
    ['Cue 5'],
    ['Cue 6', 'Cue 7', 'Cue 8', 'Cue 9', 'Cue 10'],
  ]);
  expect(requests.slice(0, 6).map((request) => request.atRisk)).toEqual([
    true,
    true,
    true,
    true,
    true,
    false,
  ]);
});

it('leaves a cue that is about to leave the screen to the visible caption request', () => {
  const requests = planPlayback({
    time: 5,
    rate: 1,
    cues: [
      { text: 'Gone', start: 0, end: 4 },
      { text: 'Ending', start: 4, end: 5 + minShowSeconds },
      { text: 'Next', start: 6.5, end: 10 },
      { text: 'Later', start: 10, end: 14 },
    ],
  });
  expect(texts(requests)).toEqual([['Next'], ['Later']]);
});

it('waits for a growing batch far ahead of playback', () => {
  expect(texts(planPlayback({ time: 0, rate: 1, cues: cues(1, 2, 20) }))).toEqual([]);
});

it('stretches the buffer to three times the slow tail of recent replies', () => {
  const samples = [...Array<number>(4).fill(15000), ...Array<number>(28).fill(2000)];
  expect(typicalLatency(samples)).toBe(2000);
  expect(slowLatency(samples)).toBe(15000);
  const requests = planPlayback({ time: 0, rate: 1, cues: cues(20), samples });
  expect(requests.at(-1)?.cues[0].start).toBe(44);
  expect(texts(planPlayback({ time: 0, rate: 1, cues: cues(20) })).at(-1)).toEqual([
    'Cue 8',
    'Cue 9',
  ]);
});

it('takes the median of the latest replies and the 90th percentile of all kept ones', () => {
  expect(typicalLatency([])).toBe(latencyDefaultMs);
  expect(slowLatency([])).toBe(2 * latencyDefaultMs);
  expect(typicalLatency([...Array<number>(latencySampleLimit).fill(11000), 3000, 3000, 3000])).toBe(
    11000,
  );
  expect(typicalLatency([...Array<number>(latencySampleLimit).fill(3000), 48190])).toBe(3000);
  expect(typicalLatency([48190])).toBe(latencyMaxMs);
  expect(typicalLatency([500])).toBe(latencyMinMs);
  expect(slowLatency([...Array<number>(9).fill(3000), 30000])).toBe(3000);
  expect(slowLatency([...Array<number>(8).fill(3000), 30000, 30000])).toBe(30000);
  expect(slowLatency([500])).toBe(latencyMinMs);
});

it('batches at most translationBatchLimit captions and caps the plan by the sentence cap', () => {
  const dense = planPlayback({ time: 0, rate: 1, cues: cues(planSentenceCap * 3, 0.1, 5) });
  expect(dense.flatMap((request) => request.cues)).toHaveLength(planSentenceCap);
  expect(dense.every((request) => request.cues.length === translationBatchLimit)).toBe(true);
  const spoken = planPlayback({
    time: 0,
    rate: 1,
    cues: [
      ...cues(3, 3, 5),
      { text: 'Long', start: 14, end: 14 + packSpanSeconds + 2 },
      ...cues(4, 1, 26).map((cue) => ({ ...cue, text: `After ${cue.text}` })),
    ],
  });
  expect(texts(spoken)).toEqual([['Cue 1', 'Cue 2', 'Cue 3'], ['Long']]);
});

it('sends captions on either side of a long silence separately', () => {
  const requests = planPlayback({
    time: 0,
    rate: 1,
    cues: [
      { text: 'Before', start: 5, end: 6 },
      { text: 'Still before', start: 6, end: 7 },
      { text: 'After the pause', start: 15, end: 16 },
    ],
  });
  expect(texts(requests)).toEqual([['Before', 'Still before'], ['After the pause']]);
});
