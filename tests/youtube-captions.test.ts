import { describe, expect, it } from "vitest";

import { playbackCues, timedCaptions } from "../src/core/timeline";
import { parseYoutubeCaptions } from "../src/platforms/youtube/captions";
import { subtitleDisplayLength } from "../src/shared/segmenter";
import { captionDisplayLimit } from "../src/shared/tuning";
import { githubCaption, githubCaptionTrack } from "./fixtures/github-caption";

const githubCaptions = [
  "Myself, Mitchell the creator of Ghostie,",
  "and many other people are realizing that GitHub might not be the",
  "safest place for us to be leaving our code now that they're randomly",
  "reverting merges and having downtime that is measured in days.",
];

const expectCloseTimes = (
  actual: readonly number[],
  expected: readonly number[]
) => {
  for (const [index, value] of expected.entries()) {
    expect(actual[index]).toBeCloseTo(value, 1);
  }
};

describe(parseYoutubeCaptions, () => {
  it("times each caption of a long sentence from the original asr and authored word timestamps", async () => {
    const expected = [
      { startTime: 0, endTime: 1.5, text: githubCaptions[0] },
      { startTime: 1.5, endTime: 4.5, text: githubCaptions[1] },
      { startTime: 4.5, endTime: 7.75, text: githubCaptions[2] },
      { startTime: 7.75, endTime: 11, text: githubCaptions[3] },
    ];
    const [asr, authored] = await Promise.all([
      parseYoutubeCaptions(githubCaptionTrack, "asr", "en"),
      parseYoutubeCaptions(githubCaptionTrack, "authored", "en"),
    ]);
    expect({ asr, authored }).toStrictEqual({
      asr: expected,
      authored: expected,
    });
  });

  it("maps normalized whitespace back to the timed source blocks", async () => {
    const cues = await parseYoutubeCaptions(
      {
        events: [
          {
            tStartMs: 0,
            dDurationMs: 4000,
            segs: [
              {
                utf8: "  Myself, Mitchell the creator of Ghostie, and many other people are realizing\n\n",
              },
            ],
          },
          {
            tStartMs: 4000,
            dDurationMs: 3000,
            segs: [
              {
                utf8: "that GitHub might not be the safest place for us to be leaving our code",
              },
            ],
          },
          {
            tStartMs: 7000,
            dDurationMs: 4000,
            segs: [
              {
                utf8: "now that they're randomly reverting merges and having downtime that is measured in days.",
              },
            ],
          },
        ],
      },
      "authored",
      "en"
    );
    expect(cues[0].text).toBe(
      "Myself, Mitchell the creator of Ghostie, and many other people are realizing"
    );
    expect(cues.map((cue) => cue.text).join(" ")).toBe(githubCaption);
    expect(
      cues.map(({ startTime, endTime }) => [startTime, endTime])
    ).toStrictEqual([
      [0, 4],
      [4, 7],
      [7, 8.954545454545455],
      [8.954545454545455, 11],
    ]);
  });

  it("estimates caption times within an untimed block without a gap between captions", async () => {
    const captions = await parseYoutubeCaptions(
      {
        events: [
          { tStartMs: 0, dDurationMs: 23_700, segs: [{ utf8: githubCaption }] },
        ],
      },
      "authored",
      "en"
    );
    expect(captions.map((caption) => caption.text)).toStrictEqual(
      githubCaptions
    );
    expect([captions[0].startTime, captions[3].endTime]).toStrictEqual([
      0, 23.7,
    ]);
    expectCloseTimes(
      [
        captions[0].endTime,
        captions[1].startTime,
        captions[1].endTime,
        captions[2].startTime,
        captions[2].endTime,
        captions[3].startTime,
      ],
      [4.1, 4.1, 10.6, 10.6, 17.5, 17.5]
    );
  });

  it("joins authored fragments across cues and splits multiple sentences within one cue", async () => {
    await expect(
      parseYoutubeCaptions(
        {
          events: [
            {
              tStartMs: 1000,
              dDurationMs: 1000,
              segs: [{ utf8: " This field\nbehind me " }],
            },
            {
              tStartMs: 2000,
              dDurationMs: 2000,
              segs: [{ utf8: "will become a city." }],
            },
            {
              tStartMs: 2000,
              dDurationMs: 2000,
              segs: [{ utf8: "will become a city.", pPenId: 2 }],
            },
            {
              tStartMs: 4000,
              dDurationMs: 15_000,
              segs: [{ utf8: "We can. We can." }],
            },
          ],
        },
        "authored",
        "en"
      )
    ).resolves.toStrictEqual([
      {
        startTime: 1,
        endTime: 4,
        text: "This field behind me will become a city.",
      },
      { startTime: 4, endTime: 11, text: "We can." },
      { startTime: 12, endTime: 19, text: "We can." },
    ]);
  });

  it("joins ASR fragments, uses word timestamps within a cue and preserves the final sentence", async () => {
    const cues = await parseYoutubeCaptions(
      {
        events: [
          {
            tStartMs: 0,
            dDurationMs: 6000,
            segs: [
              { utf8: "We", tOffsetMs: 0 },
              { utf8: " are", tOffsetMs: 300 },
            ],
          },
          {
            tStartMs: 1000,
            dDurationMs: 3000,
            segs: [
              { utf8: "ready.", tOffsetMs: 0 },
              { utf8: " Are", tOffsetMs: 1000 },
              { utf8: " you?", tOffsetMs: 1300 },
              { utf8: " Let’s", tOffsetMs: 2000 },
              { utf8: " go", tOffsetMs: 2300 },
            ],
          },
        ],
      },
      "asr",
      "en"
    );
    expect(cues).toStrictEqual([
      { startTime: 0, endTime: 2, text: "We are ready." },
      { startTime: 2, endTime: 3, text: "Are you?" },
      { startTime: 3, endTime: 4, text: "Let’s go" },
    ]);
    expect(playbackCues(timedCaptions(cues), 1.5)).toStrictEqual([
      { text: "We are ready.", start: 0, end: 2 },
      { text: "Are you?", start: 2, end: 3 },
      { text: "Let’s go", start: 3, end: 4 },
    ]);
  });

  it("handles a pause within punctuated authored and asr dialogue", async () => {
    const track = {
      events: [
        {
          tStartMs: 1000,
          dDurationMs: 1000,
          segs: [{ utf8: "This field behind me" }],
        },
        {
          tStartMs: 3200,
          dDurationMs: 1800,
          segs: [{ utf8: "will become a city." }],
        },
      ],
    };
    const [authored, asr] = await Promise.all([
      parseYoutubeCaptions(track, "authored", "en"),
      parseYoutubeCaptions(track, "asr", "en"),
    ]);
    expect({ authored, asr }).toStrictEqual({
      authored: [
        {
          startTime: 1,
          endTime: 5,
          text: "This field behind me will become a city.",
        },
      ],
      asr: [
        { startTime: 1, endTime: 2, text: "This field behind me" },
        { startTime: 3.2, endTime: 5, text: "will become a city." },
      ],
    });
  });

  it("preserves simultaneous authored lines and removes duplicate drawing layers", async () => {
    await expect(
      parseYoutubeCaptions(
        {
          events: [
            {
              tStartMs: 1000,
              dDurationMs: 2000,
              segs: [{ utf8: "This field behind me" }],
            },
            {
              tStartMs: 1000,
              dDurationMs: 2000,
              segs: [{ utf8: "This field behind me", pPenId: 2 }],
            },
            {
              tStartMs: 1000,
              dDurationMs: 2000,
              segs: [{ utf8: "will become a city." }],
            },
            {
              tStartMs: 3000,
              dDurationMs: 1000,
              segs: [{ utf8: "Let’s build it." }],
            },
          ],
        },
        "authored",
        "en"
      )
    ).resolves.toStrictEqual([
      {
        startTime: 1,
        endTime: 3,
        text: "This field behind me will become a city.",
      },
      { startTime: 3, endTime: 4, text: "Let’s build it." },
    ]);
  });

  it("preserves staggered authored overlaps with or without word offsets", async () => {
    const cases = [
      {
        segments: [{ utf8: "First person keeps talking." }],
        first: "First person keeps talking.",
        second: "Second person answers.",
      },
      {
        segments: [
          { utf8: "First person keeps", tOffsetMs: 0 },
          { utf8: " talking", tOffsetMs: 1000 },
        ],
        first: "First person keeps talking",
        second: "while the second person answers",
      },
    ];
    const results = await Promise.all(
      cases.map(async ({ segments, first, second }) => ({
        first,
        second,
        cues: await parseYoutubeCaptions(
          {
            events: [
              { tStartMs: 1000, dDurationMs: 4000, segs: segments },
              { tStartMs: 3000, dDurationMs: 4000, segs: [{ utf8: second }] },
            ],
          },
          "authored",
          "en"
        ),
      }))
    );
    for (const { cues, first, second } of results) {
      expect(cues).toStrictEqual([
        { startTime: 1, endTime: 5, text: first },
        { startTime: 3, endTime: 7, text: second },
      ]);
      expect(playbackCues(timedCaptions(cues), 4)).toContainEqual({
        text: `${first}\n${second}`,
        start: 3,
        end: 5,
      });
    }
  });

  it("uses pauses in unpunctuated word timings and leaves silence between sentences", async () => {
    const cues = await parseYoutubeCaptions(
      {
        events: [
          {
            tStartMs: 0,
            dDurationMs: 5000,
            segs: [
              { utf8: "we", tOffsetMs: 0 },
              { utf8: " made", tOffsetMs: 250 },
              { utf8: " it", tOffsetMs: 500 },
            ],
          },
          {
            tStartMs: 2500,
            dDurationMs: 1200,
            segs: [
              { utf8: "let’s", tOffsetMs: 0 },
              { utf8: " go", tOffsetMs: 400 },
            ],
          },
          { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: "goodbye" }] },
        ],
      },
      "asr",
      "en"
    );
    expect(cues).toStrictEqual([
      { startTime: 0, endTime: 1.1, text: "we made it" },
      { startTime: 2.5, endTime: 3.7, text: "let’s go" },
      { startTime: 6, endTime: 7, text: "goodbye" },
    ]);
  });

  it("keeps decimals, abbreviations, split words and repeated spoken words intact", async () => {
    const cues = await parseYoutubeCaptions(
      {
        events: [
          {
            tStartMs: 0,
            dDurationMs: 4000,
            segs: [
              { utf8: "Dr. Smith paid 3.14 dollars. " },
              { utf8: "I don" },
              { utf8: "’t know. Go go!" },
            ],
          },
          { tStartMs: 4000, dDurationMs: 2000, segs: [{ utf8: "Go go!" }] },
        ],
      },
      "asr",
      "en"
    );
    expect(cues.map((cue) => cue.text)).toStrictEqual([
      "Dr. Smith paid 3.14 dollars.",
      "I don’t know.",
      "Go go!",
      "Go go!",
    ]);
  });

  it("joins CJK ASR fragments without inserting spaces and recognizes sentence punctuation", async () => {
    await expect(
      parseYoutubeCaptions(
        {
          events: [
            { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: "今天我们" }] },
            { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: "去公园。" }] },
            { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: "好吗？" }] },
          ],
        },
        "asr",
        "zh-CN"
      )
    ).resolves.toStrictEqual([
      { startTime: 0, endTime: 2, text: "今天我们去公园。" },
      { startTime: 2, endTime: 3, text: "好吗？" },
    ]);
  });

  it("cuts a long unpunctuated phrase into balanced captions between words", async () => {
    const text =
      "The extraordinarily detailed description of the architecture of the original production deployment system in our main regional data center remains available.";
    const cues = await parseYoutubeCaptions(
      {
        events: [{ tStartMs: 0, dDurationMs: 60_000, segs: [{ utf8: text }] }],
      },
      "asr",
      "en"
    );
    expect(cues.map((cue) => cue.text)).toStrictEqual([
      "The extraordinarily detailed description of the architecture of the original",
      "production deployment system in our main regional data center remains available.",
    ]);
    expect([cues[0].startTime, cues[0].endTime, cues[1].endTime]).toStrictEqual(
      [0, cues[1].startTime, 60]
    );
  });

  it("cuts a long list into captions at its commas", async () => {
    const text = `${"one more detail, ".repeat(40)}and that is all.`;
    const cues = await parseYoutubeCaptions(
      {
        events: [{ tStartMs: 0, dDurationMs: 20_000, segs: [{ utf8: text }] }],
      },
      "asr",
      "en"
    );
    expect(cues.map((cue) => cue.text).join(" ")).toBe(text);
    expect(cues).toHaveLength(11);
    expect(
      cues.every(
        (cue) => subtitleDisplayLength(cue.text) <= captionDisplayLimit
      )
    ).toBeTruthy();
    expect(
      cues.slice(0, -1).every((cue) => cue.text.endsWith(","))
    ).toBeTruthy();
    expect([cues[0].startTime, cues[10].endTime]).toStrictEqual([0, 20]);
  });

  it("cuts an unpunctuated transcript within each caption block without dropping words", async () => {
    const text = "keep speaking ".repeat(500).trim();
    const cues = await parseYoutubeCaptions(
      {
        events: Array.from({ length: 50 }, (_, index) => ({
          tStartMs: index * 3000,
          dDurationMs: 3000,
          segs: [{ utf8: "keep speaking ".repeat(10).trim() }],
        })),
      },
      "asr",
      "en"
    );
    expect(cues.map((cue) => cue.text).join(" ")).toBe(text);
    expect(cues).toHaveLength(100);
    expect(
      cues.every(
        (cue) =>
          subtitleDisplayLength(cue.text) <= captionDisplayLimit &&
          cue.endTime > cue.startTime
      )
    ).toBeTruthy();
  });

  it("ignores malformed and non-text events while retaining valid captions", async () => {
    await expect(
      parseYoutubeCaptions(
        {
          events: [
            null,
            {},
            { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: "\n" }] },
            { tStartMs: -1, dDurationMs: 1000, segs: [{ utf8: "Invalid" }] },
            { tStartMs: 0, dDurationMs: 0, segs: [{ utf8: "Invalid" }] },
            {
              tStartMs: 0,
              dDurationMs: 1000,
              segs: [null, { utf8: 12 }, { utf8: "\u200BValid." }],
            },
          ],
        },
        "asr",
        "en"
      )
    ).resolves.toStrictEqual([{ startTime: 0, endTime: 1, text: "Valid." }]);
  });
});
