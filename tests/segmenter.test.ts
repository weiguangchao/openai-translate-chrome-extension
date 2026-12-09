import { expect, it } from 'vitest';
import { segmenterFor, subtitleDisplayLength } from '../src/shared/segmenter';
import { captionDisplayLimit } from '../src/shared/tuning';

async function captions(language: string, text: string, cueBreaks?: number[]): Promise<string[]> {
  const segmenter = segmenterFor(language);
  const ranges = await segmenter.splitLongSentence(text, cueBreaks);
  return ranges.map(({ from, to }) => text.slice(from, to));
}

it('counts display columns and combining marks', () => {
  expect(subtitleDisplayLength('Hello, world.')).toBe(13);
  expect(subtitleDisplayLength('你好，世界')).toBe(10);
  expect(subtitleDisplayLength('cafe\u0301')).toBe(4);
});

it('finds English sentence ends with UTF-16 offsets, decimals, abbreviations, and line breaks', async () => {
  const sentences = ['Dr. Smith paid 3.14 dollars.', 'Café 😀 is ready!'];
  const text = sentences.join(' ');
  const ends = await segmenterFor('en').sentenceEnds(text);
  let from = 0;
  expect(
    ends.map((to) => {
      const sentence = text.slice(from, to).trim();
      from = to;
      return sentence;
    }),
  ).toEqual(sentences);
  const multiline = 'We are\r\nready. Next!';
  expect(await segmenterFor('en').sentenceEnds(multiline)).toEqual([
    multiline.indexOf('.') + 1,
    multiline.length,
  ]);
});

it('leaves languages without a segmenter unsplit, even over the display limit', async () => {
  const long = '甲'.repeat(captionDisplayLimit);
  expect(subtitleDisplayLength(long)).toBeGreaterThan(captionDisplayLimit);
  expect(await segmenterFor('ko').sentenceEnds('안녕하세요. 안녕히 가세요.')).toEqual([]);
  expect(await captions('ko', '짧은 문장.')).toEqual(['짧은 문장.']);
  expect(await captions('ko', long)).toEqual([long]);
});

it('keeps short English sentences whole and splits long ones within the display limit', async () => {
  expect(await captions('en', 'Short line.')).toEqual(['Short line.']);
  const text = 'one '.repeat(30).trim();
  expect(subtitleDisplayLength(text)).toBeGreaterThan(captionDisplayLimit);
  const pieces = await captions('en', text);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.join(' ')).toBe(text);
  expect(pieces.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
});

it('finds Chinese sentence ends and splits unpunctuated Chinese across Chinese locales', async () => {
  const first = '😀她说：“你好！”';
  const second = '接著說：「再見。」';
  const text = `${first}\r\n${second}沒有標點的結尾`;
  for (const language of ['zh-CN', 'zh-TW', 'zh-Hans', 'zh-Hant'])
    expect(await segmenterFor(language).sentenceEnds(text), language).toEqual([
      first.length,
      first.length + 2 + second.length,
    ]);

  const unpunctuated =
    '不会讲话不是口才不好是你思想不够立体这是发生在阿里公益基金会的会议现场马云当场怒怼秘书长不会讲话一句话便让整个会场的气氛瞬间变得尴尬和紧张关键时刻蔡崇信迅速站出来救场仅凭几句机智得体的话便轻松化解了这场突发危机';
  for (const language of ['zh-CN', 'zh-TW']) {
    const pieces = await captions(language, unpunctuated);
    expect(pieces.length, language).toBeGreaterThan(1);
    expect(pieces.join('')).toBe(unpunctuated);
    expect(pieces.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
    expect(pieces.every((piece) => piece.length > 1)).toBe(true);
  }
});

it('keeps Chinese punctuation, mixed tokens, and cue-break words intact', async () => {
  const phrase = '我们使用 API 计算 3.14 的结果，并且向大家解释这个结果的含义，';
  const text = `${phrase.repeat(4)}「最后再说一句话。」`;
  const pieces = await captions('zh-CN', text);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
  expect(pieces.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
  expect(pieces.flatMap((piece) => piece.match(/API/g) ?? [])).toHaveLength(4);
  expect(pieces.flatMap((piece) => piece.match(/3\.14/g) ?? [])).toHaveLength(4);
  expect(pieces.every((piece) => !/^[，。！？；：」』”）]/u.test(piece))).toBe(true);
  expect(pieces.every((piece) => !/[「『“（]$/u.test(piece))).toBe(true);

  const first = '会的会议现场马云当场怒怼秘书长不会讲话一句话便让整个会场的气';
  const second = '氛瞬间变得尴尬和紧张关键时刻蔡崇信迅速站出来救场仅';
  const broken = await captions('zh-CN', first + second, [first.length]);
  expect(broken.join('')).toBe(first + second);
  expect(broken.some((piece) => piece.includes('气氛'))).toBe(true);
  expect(broken.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
});

it('finds Japanese sentence ends and splits unpunctuated Japanese scripts', async () => {
  const first = '😀彼は「本当！？」';
  const second = '続けて「こんにちは。」';
  const text = `${first}\r\n${second}まだ続く話`;
  for (const language of ['ja', 'ja-JP']) {
    expect(await segmenterFor(language).sentenceEnds(text), language).toEqual([
      first.length,
      first.length + 2 + second.length,
    ]);
    expect(await captions(language, '短い文。')).toEqual(['短い文。']);
  }
  for (const sample of [
    'お前ホントおかしいってこれで着ろよいやこいつホントおかしい違う違うここまではNTT東日本NTT西日本とご覧のスポンサーの提供で小五郎ちゃんとやってたやつもあとはあれのそうだよ',
    'きょうはとてもいいてんきなのでみんなでこうえんにいってあそんでからおいしいごはんをたべておうちにかえろうとおもっています',
    'スーパーマーケットデショッピングシテカラレストランデディナーヲタベテミンナデコンサートニイッテタノシミマショウ',
  ]) {
    const pieces = await captions('ja', sample);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join('')).toBe(sample);
    expect(pieces.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
  }
});

it('keeps Japanese punctuation, Latin tokens, decimals, and cue-break words intact', async () => {
  const phrase = '「NTT東日本のAPIで3.14を計算して、その結果をみんなに説明します。」';
  const text = phrase.repeat(4);
  const pieces = await captions('ja', text);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.join('')).toBe(text);
  expect(pieces.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
  expect(pieces.flatMap((piece) => piece.match(/NTT/g) ?? [])).toHaveLength(4);
  expect(pieces.flatMap((piece) => piece.match(/API/g) ?? [])).toHaveLength(4);
  expect(pieces.flatMap((piece) => piece.match(/3\.14/g) ?? [])).toHaveLength(4);
  expect(pieces.every((piece) => !/^[、。！？；：」』”）]/u.test(piece))).toBe(true);
  expect(pieces.every((piece) => !/[「『“（]$/u.test(piece))).toBe(true);

  const first = '今日はみんなで近所のスーパー';
  const second = 'マーケットに行ってからおいしいご飯を食べてゆっくり家に帰ろうと思っています';
  const broken = await captions('ja', first + second, [first.length]);
  expect(broken.join('')).toBe(first + second);
  expect(broken.some((piece) => piece.includes('スーパーマーケット'))).toBe(true);
  expect(broken.every((piece) => subtitleDisplayLength(piece) <= captionDisplayLimit)).toBe(true);
});
