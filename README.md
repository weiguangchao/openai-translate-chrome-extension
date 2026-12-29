# Subline bilingual subtitles

English | [简体中文](README.zh-CN.md)

## About

Subline is a Chrome extension that shows the source subtitles and their translation in the YouTube and X players. It reads the video's existing subtitles and translates them through your own OpenAI-compatible API, which needs an API key and an available model.

## Features

- Translates video subtitles on YouTube and X.
- Detects the language of the current subtitle track. English, Simplified Chinese, Traditional Chinese, Japanese, and Korean are supported, and each can also be the translation language.
- Translates upcoming subtitles ahead of playback and caches the selected service's translations for replay. Translations are kept in the browser's session cache. With OpenAI selected, the Microsoft translations shown first are kept only for the current prefetch window.
- Shows both languages or the translation only, with adjustable font size, color, line spacing, and translation background opacity.
- Supports a custom OpenAI-compatible API address and model. Settings are stored on your device, and the API key is stored encrypted.

## Installation

These steps build the extension from source and install it in Chrome. You need Chrome 120 or later, plus Node.js and npm. Use the Node.js version in [`.nvmrc`](.nvmrc).

1. Get the source and build the extension.

   ```sh
   git clone https://github.com/weiguangchao/openai-translate-chrome-extension.git
   cd openai-translate-chrome-extension
   npm ci
   npm run build
   ```

2. Open `chrome://extensions` in Chrome and turn on Developer mode.
3. Click Load unpacked and select the project's `dist/dev/` folder.
4. Check that `Subline · YYYYMMDD` appears in the extension list, where the date is the build machine's local date, such as `Subline · 20260505`. The settings page shows the same date as its version, such as `20260505`. Then reload any open video pages.

## Usage

1. Click the extension icon, then the settings icon in the top-right corner of the popup. Under Translation service, configure an OpenAI-compatible API. An existing OpenAI configuration is kept. Fill in the following.
   - `Base URL` is the API root including the version path, such as `https://api.openai.com/v1`.
   - `API Key` is your translation service key.
   - `Model ID` is the model identifier from your provider. Type it in, or fetch the model list and pick one.
2. Choose the translation language, accept sending subtitle text under Data use, and save. When Chrome asks for site access, allow the extension to connect to the selected translation service.
3. Open a video with subtitles on YouTube or X, and turn on the source subtitles in the player.
4. Click the extension icon and turn on Enable subtitles. In the popup, you can also choose a Translation language or select Translation only under Display mode.

The source language comes from the subtitle track selected in the video. When the source and translation languages are the same, the extension shows only the source and sends no translation request. For an unsupported source language, the extension shows "Unsupported subtitle language" and sends no translation request.

Adjust how subtitles look under Subtitle style on the settings page. After installing or reloading the extension, reload the video page.

Subline has no server of its own. Subtitle text is sent only to the translation service you choose, and requests may cost money. Until you accept the data use notice, the extension sends no subtitles. After you change the API's scheme, domain, or port, you need to accept again. The API address must use HTTPS; only local services on `localhost` and `127.0.0.1` may use HTTP. See the [privacy policy](PRIVACY.md#subline-privacy-policy) for how data is stored and deleted.

## Development

The project uses Chrome Manifest V3, React, TypeScript, and Vite, and has no backend. After installing dependencies as above, start the settings page preview.

```sh
npm run dev
```

The preview runs at `http://localhost:5173` by default and is only for settings page development. To check video subtitles, run `npm run build`, reload the extension in `chrome://extensions`, and reload the video page.

Common checks:

```sh
npm test
npx playwright install chromium
npm run verify
```

`npm test` runs the unit tests. Install Playwright's Chromium before the full check. `npm run verify` runs lint, type checks, tests, the store build, and browser regression tests. `npm run build:store` builds the store version on its own into `dist/prod/`.
