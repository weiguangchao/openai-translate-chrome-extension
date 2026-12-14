# Subline

Subline is a Chrome Manifest V3 extension that shows bilingual subtitles on YouTube and X. It translates existing video captions through the user's OpenAI-compatible API, optionally with temporary Microsoft translations, and caches translations for replay. The project uses TypeScript, React, and Vite and has no backend.

`npm run verify` runs what CI runs. ESLint, `scripts/check-*.mjs` and the tests enforce the project's rules, and their messages say what to do.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. End with the model and harness that did the work.
- UI changes need before/after images embedded in the PR body.
- Upload PR evidence to GitHub. Never commit PR-only screenshots or other PR-only assets into the repo.
- When babysitting: call `watch_pull_request` and end your turn. T3 Code wakes you on checks, comments, or conflicts. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new. Stop when the bots are green on the latest commit.

## Releases

1. On a branch from main, run `npm version X.Y.Z --no-git-tag-version` and set the same version in `public/manifest.json`.
2. Run `node scripts/release-notes.mjs changes --repository weiguangchao/openai-translate-chrome-extension --tag vX.Y.Z --ref HEAD --previous-tag <latest v* tag>` and do what it says.
3. Run `npm run verify` and open the release PR. The developer tags the merge commit; the tag publishes to GitHub Releases and the Chrome Web Store.

## Judgment calls

- Do not add a fallback, alternate format, retry, cap or cache the request did not ask for; propose it instead.
- If you name a gap you could close, such as a failing test or a skipped check, close it before you stop.
- Each test contract has one primary owner. Take expected values from the contract.
- Settings controls show a label and a control, without secondary explanatory text.
- Run real-browser checks and measurements only when the developer asks.

## Glossary

### Sentence

A sentence is text Subline rejoins from downloaded subtitle cues and splits where sentences end: using the English, Chinese, or Japanese segmenter, at a silence of at least `sentencePauseSeconds`, and around lyric lines (♪) and sound tags ([…]), which stand alone. Overlapping cues are left as they are.

### Caption

A caption is what Subline translates and shows. A sentence at or below `captionDisplayLimit` display columns is one caption. A longer sentence goes through the language segmenter once, with no length check afterward. English, Chinese, and Japanese use Echogarden phrase boundaries with source cue breaks to choose balanced captions. English uses Echogarden word boundaries; Chinese and Japanese also use native `Intl.Segmenter` word boundaries within Han text, plus hiragana and katakana for Japanese, and accept source cue breaks only at word boundaries. Other languages pass through without language-specific splitting. Each caption ends where the next begins. Overlapping cues and captions read from the page DOM stay whole. The Provider translates each caption as its own input and never chooses the breaks. A caption shows its source only together with its translation.

### Segment

A segment is `segmentCaptions` consecutive captions, numbered from zero and recorded in traces as `seg`. It only labels the timeline and doesn't decide Provider requests: each request carries up to `translationBatchLimit` upcoming captions within `packSpanSeconds` of video, whichever segments they belong to.

## Product features

[The product feature documentation](docs/feature/README.md) describes current user-facing behavior, settings, translation services and data handling. Update it when a change alters that behavior.
