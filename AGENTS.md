# Subline

Subline is a Chrome Manifest V3 extension that shows bilingual subtitles on YouTube and X. It translates existing video captions through Microsoft Translate or the user's OpenAI-compatible API and caches translations for replay. The project uses TypeScript, React, and Vite and has no backend.

`npm run verify` runs what CI runs. ESLint, `scripts/check-*.mjs` and the tests enforce the project's rules, and their messages say what to do.

## Glossary

### Sentence

A sentence is text Subline rejoins from downloaded subtitle cues and splits where sentences end: using the English, Chinese, or Japanese segmenter, at a silence of at least `sentencePauseSeconds`, and around lyric lines (♪) and sound tags ([…]), which stand alone. Overlapping cues are left as they are.

### Caption

A caption is what Subline translates and shows. A sentence at or below `captionDisplayLimit` display columns is one caption. A longer sentence goes through the language segmenter once, with no length check afterward. English, Chinese, and Japanese use Echogarden phrase boundaries with source cue breaks to choose balanced captions. English uses Echogarden word boundaries; Chinese and Japanese also use native `Intl.Segmenter` word boundaries within Han text, plus hiragana and katakana for Japanese, and accept source cue breaks only at word boundaries. Other languages pass through without language-specific splitting. Each caption ends where the next begins. Overlapping cues and captions read from the page DOM stay whole. The Provider translates each caption as its own input and never chooses the breaks. A caption shows its source only together with its translation.

### Segment

A segment is `segmentCaptions` consecutive captions, numbered from zero and recorded in traces as `seg`. It only labels the timeline and doesn't decide Provider requests: each request carries up to `translationBatchLimit` upcoming captions within `packSpanSeconds` of video, whichever segments they belong to.

## Product features

[The product feature documentation](docs/feature/README.md) describes current user-facing behavior, settings, translation services and data handling. Update it when a change alters that behavior.
