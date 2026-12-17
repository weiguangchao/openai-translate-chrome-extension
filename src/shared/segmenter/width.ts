const WIDE_CHARACTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\uFF01-\uFF60]/u;

const characterWidth = (character: string): number => {
  if (/\p{Mark}/u.test(character)) {
    return 0;
  }
  return WIDE_CHARACTER.test(character) ? 2 : 1;
};

export const subtitleDisplayLength = (text: string): number => {
  let length = 0;
  for (const character of text) {
    length += characterWidth(character);
  }
  return length;
};
