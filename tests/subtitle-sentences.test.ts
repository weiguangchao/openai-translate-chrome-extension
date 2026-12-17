import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { authoredSubtitleCaptions } from "../src/core/sentences";
import { captionAt } from "../src/core/timeline";
import { parseWebVtt } from "../src/core/webvtt";
import { subtitleDisplayLength } from "../src/shared/segmenter";
import { captionDisplayLimit } from "../src/shared/tuning";

describe("subtitle sentences", () => {
  it("splits multiline authored subtitles into timed sentences", async () => {
    const text = "Oh, thank you.\nI've got to talk to that\nmailman.";
    const cues = await authoredSubtitleCaptions(
      [{ startTime: 3, endTime: 9, text }],
      "en"
    );
    expect(cues.map((cue) => cue.text)).toStrictEqual([
      "Oh, thank you.",
      "I've got to talk to that mailman.",
    ]);
    expect(captionAt(cues, 3)).toBe("Oh, thank you.");
    expect(captionAt(cues, 6)).toBe("I've got to talk to that mailman.");
    expect(captionAt(cues, 9)).toBe("");
  });

  it("rejoins a fragmented sentence and cuts it into back-to-back captions at clause punctuation", async () => {
    const first =
      "When I first moved to the city I did not know anyone at all,";
    const second =
      "and every night I walked along the river wondering why I had come.";
    const captions = await authoredSubtitleCaptions(
      [
        { startTime: 1, endTime: 5, text: first },
        { startTime: 5.2, endTime: 9, text: second },
      ],
      "en"
    );
    expect(captions).toStrictEqual([
      { startTime: 1, endTime: 5.2, text: first },
      { startTime: 5.2, endTime: 9, text: second },
    ]);
  });

  it("keeps an unpunctuated run within the display limit on its source cue breaks", async () => {
    const lines = [
      "my children will be using their Sama coins to try and buy dinner",
      "and I'll have to explain to them that when I was a kid",
      "we used to use US dollars in order to get our Sama coins",
      "and we used to pay two hundred dollars for twelve hundred",
      "I know I am memeing pretty hard here but seriously just a few weeks ago",
      "a plan on your codex sub would get you up to twelve thousand a month",
    ];
    const captions = await authoredSubtitleCaptions(
      lines.map((text, index) => ({
        startTime: index * 4,
        endTime: index * 4 + 3.8,
        text,
      })),
      "en"
    );
    expect(captions.map((caption) => caption.text)).toStrictEqual(lines);
    expect(
      captions.map(({ startTime, endTime }) => [startTime, endTime])
    ).toStrictEqual([
      [0, 4],
      [4, 8],
      [8, 12],
      [12, 16],
      [16, 20],
      [20, 23.8],
    ]);
  });

  it("ends a sentence only when a silence reaches two seconds", async () => {
    const cases = [
      [
        1.9,
        [{ startTime: 0, endTime: 5, text: "We were waiting for the bus." }],
      ],
      [
        2,
        [
          { startTime: 0, endTime: 2, text: "We were waiting" },
          { startTime: 4, endTime: 5, text: "for the bus." },
        ],
      ],
    ] as const;
    const results = await Promise.all(
      cases.map(
        async ([gap]) =>
          await authoredSubtitleCaptions(
            [
              { startTime: 0, endTime: 2, text: "We were waiting" },
              { startTime: 2 + gap, endTime: 5, text: "for the bus." },
            ],
            "en"
          )
      )
    );
    expect(results).toStrictEqual(cases.map(([, expected]) => expected));
  });

  it("keeps lyric lines and sound tags apart from the dialogue around them", async () => {
    const captions = await authoredSubtitleCaptions(
      [
        { startTime: 0, endTime: 1.5, text: "♪ So no one told you ♪" },
        {
          startTime: 1.55,
          endTime: 3,
          text: "♪ 'Cause you're\nthere for me too ♪♪",
        },
        {
          startTime: 3.05,
          endTime: 5,
          text: "(Chandler)\nSo, how does it feel",
        },
        { startTime: 5.1, endTime: 7, text: "knowing you're about to die?" },
        { startTime: 7.1, endTime: 8, text: "[laughs]" },
        { startTime: 8.05, endTime: 9, text: "Okay" },
      ],
      "en"
    );
    expect(captions.map((caption) => caption.text)).toStrictEqual([
      "♪ So no one told you ♪",
      "♪ 'Cause you're there for me too ♪♪",
      "(Chandler) So, how does it feel knowing you're about to die?",
      "[laughs]",
      "Okay",
    ]);
  });

  it("preserves overlapping speech and repeated dialogue with their original timing", async () => {
    const cases = [
      ["Wait.\nPlease.", "Wait. Please."],
      [
        "Years later, standing on the same bridge,\nI finally understood that the city had become my home.",
        "Years later, standing on the same bridge, I finally understood that the city had become my home.",
      ],
    ] as const;
    const results = await Promise.all(
      cases.map(async ([text]) => {
        const cues = [
          { startTime: 1, endTime: 4, text },
          { startTime: 2, endTime: 3, text: "No. Stop." },
          { startTime: 2, endTime: 5, text },
          { startTime: 6, endTime: 8, text: "Later. Goodbye." },
        ];
        const captions = await authoredSubtitleCaptions(cues, "en");
        return {
          overlapping: captions.slice(0, 3),
          after: captions.slice(3).map((caption) => caption.text),
          atOverlap: captionAt(captions, 2.5),
        };
      })
    );
    expect(results).toStrictEqual(
      cases.map(([, expected]) => ({
        overlapping: [
          { startTime: 1, endTime: 4, text: expected },
          { startTime: 2, endTime: 3, text: "No. Stop." },
          { startTime: 2, endTime: 5, text: expected },
        ],
        after: ["Later.", "Goodbye."],
        atOverlap: `${expected}\nNo. Stop.\n${expected}`,
      }))
    );
  });

  it("rejoins fragmented Chinese cues and splits them into timed sentences", async () => {
    const cues = await authoredSubtitleCaptions(
      [
        { startTime: 1, endTime: 3, text: "我昨天去了" },
        { startTime: 3, endTime: 5, text: "商店。你呢？" },
        { startTime: 5, endTime: 7, text: "「我在家。」" },
      ],
      "zh-TW"
    );
    expect(cues.map((cue) => cue.text)).toStrictEqual([
      "我昨天去了商店。",
      "你呢？",
      "「我在家。」",
    ]);
    expect(captionAt(cues, 1)).toBe("我昨天去了商店。");
    expect(captionAt(cues, 4.5)).toBe("你呢？");
    expect(captionAt(cues, 5)).toBe("「我在家。」");
    expect(captionAt(cues, 7)).toBe("");
  });

  it("uses source cue breaks to split unpunctuated Chinese into back-to-back captions", async () => {
    const lines = [
      "不会讲话不是口才不好是你思想不够立体这是发生在阿里公益基金会的会议现场",
      "马云当场怒怼秘书长不会讲话一句话便让整个会场的气氛瞬间变得尴尬和紧张",
    ];
    const captions = await authoredSubtitleCaptions(
      lines.map((text, index) => ({
        startTime: index * 4,
        endTime: index * 4 + 3.8,
        text,
      })),
      "zh-CN"
    );
    expect(captions).toStrictEqual([
      { startTime: 0, endTime: 4, text: lines[0] },
      { startTime: 4, endTime: 7.8, text: lines[1] },
    ]);
  });

  it("keeps opening punctuation attached to the following word when splitting captions", async () => {
    const text =
      'The instructions on the wall beside the main entrance to the building said "take all your belongings and follow the guide to the nearest exit immediately."';
    const captions = await authoredSubtitleCaptions(
      [{ startTime: 0, endTime: 10, text }],
      "en"
    );
    expect(captions.length).toBeGreaterThan(1);
    expect(captions.map((caption) => caption.text).join(" ")).toBe(text);
    expect(
      captions.some((caption) => caption.text.startsWith('"take'))
    ).toBeTruthy();
    expect(
      captions.every(
        (caption) => !caption.text.endsWith('"') || caption.text.endsWith('."')
      )
    ).toBeTruthy();
  });

  it("keeps an oversized URL whole and accepts the segmenter result without another length pass", async () => {
    const url = `https://example.com/${"a".repeat(100)}`;
    const text = `Open ${url} now please.`;
    const captions = await authoredSubtitleCaptions(
      [{ startTime: 0, endTime: 10, text }],
      "en"
    );
    expect(captions.map((caption) => caption.text)).toStrictEqual([
      "Open",
      url,
      "now please.",
    ]);
    expect(captions[0].startTime).toBe(0);
    expect(captions.at(-1)?.endTime).toBe(10);
  });

  it("splits the X Japanese track into timed captions without losing or repeating its dialogue", async () => {
    const raw = parseWebVtt(
      readFileSync(
        new URL("fixtures/japanese-captions.vtt", import.meta.url),
        "utf-8"
      )
    );
    const captions = await authoredSubtitleCaptions(raw, "ja");
    expect({
      rawLength: raw.length,
      withinLimit: captions.every(
        (cue) => subtitleDisplayLength(cue.text) <= captionDisplayLimit
      ),
      strippedText: captions
        .map((cue) => cue.text)
        .join("")
        .replaceAll(/\s/gu, ""),
      at7: captionAt(captions, 7),
      at49: captionAt(captions, 49),
      firstStart: captions[0].startTime,
      lastEnd: captions.at(-1)?.endTime,
      monotonic: captions.every(
        (cue, index) =>
          cue.endTime > cue.startTime &&
          (!index || cue.startTime >= captions[index - 1].endTime)
      ),
    }).toStrictEqual({
      rawLength: 32,
      withinLimit: true,
      strippedText: raw
        .map((cue) => cue.text)
        .join("")
        .replaceAll(/\s/gu, ""),
      at7: "なんか男の子の部屋なんて来たことないからさ触るなよぉ!!",
      at49: "",
      firstStart: raw[0].startTime,
      lastEnd: raw.at(-1)?.endTime,
      monotonic: true,
    });
    expect(captionAt(captions, 31)).toContain("小五郎ちゃん");
  });
});
