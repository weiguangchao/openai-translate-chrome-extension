import { expect, test } from '@playwright/test';
import { required, source, translation, withPlayer } from './harness';
import { STORAGE_KEY } from '../src/shared/settings';

test('youtube: popup follows captions, quick controls, active tabs, and keyboard focus', async ({}, info) => {
  await withPlayer('youtube', info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    await p.settingsPage.reload();
    const status = p.settingsPage.getByRole('status', { name: 'Page status' });
    await expect(status).toHaveText('Showing bilingual subtitles');
    await expect(p.settingsPage.getByRole('button', { name: 'Settings', exact: true })).toHaveText(
      'Settings',
    );
    await expect(p.settingsPage.locator('.popup-model')).toBeHidden();
    await expect(p.settingsPage.locator('.popup-usage')).toBeHidden();
    await p.settingsPage.getByText('Model and usage', { exact: true }).click();
    await expect(p.settingsPage.locator('.popup-model-id')).toHaveText('e2e-fixed-model');
    await expect(p.settingsPage.locator('.popup-usage')).toBeVisible();
    const translationOnly = p.settingsPage.getByRole('radio', {
      name: 'Translation only',
      exact: true,
    });
    const enabled = p.settingsPage.getByRole('switch', { name: 'Enable subtitles' });
    await translationOnly.click();
    await expect(translationOnly).toBeChecked();
    await expect(p.original).toBeHidden();
    await expect(p.translated).toHaveText(translation);
    await expect(status).toHaveText('Showing translated subtitles');
    await enabled.click();
    await expect(p.overlay).toHaveCount(0);
    await expect(status).toHaveText('Subtitles are off');
    await enabled.click();
    await expect(p.translated).toHaveText(translation);
    await expect(status).toHaveText('Showing translated subtitles');
    const bilingual = p.settingsPage.getByRole('radio', { name: 'Bilingual', exact: true });
    await bilingual.click();
    await expect(translationOnly).not.toBeChecked();
    await p.pair(source, translation);
    await expect(status).toHaveText('Showing bilingual subtitles');
    const elsewhere = await p.context.newPage();
    await elsewhere.goto('https://example.org/');
    await expect(status).toHaveText('Subtitles are not supported on this page');
    await p.page.bringToFront();
    await expect(status).toHaveText('Showing bilingual subtitles');
    await elsewhere.close();
    const posts = p.posts.length;
    await p.seek(20);
    await expect(status).toHaveText('Waiting for captions');
    expect(p.posts).toHaveLength(posts);
    await p.page.goto('https://example.org/');
    await expect(status).toHaveText('Subtitles are not supported on this page');
    await p.page.goto(p.url);
    await p.pair(source, translation);
    await expect(status).toHaveText('Showing bilingual subtitles');

    const release = await p.settingsPage.evaluateHandle(() => {
      let release!: () => void;
      let gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const write = chrome.storage.local.set.bind(chrome.storage.local);
      Object.defineProperty(chrome.storage.local, 'set', {
        value: async (items: object) => {
          await gate;
          return write(items);
        },
      });
      return {
        release: () => release(),
        hold: () => {
          gate = new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      };
    });
    await bilingual.focus();
    await p.settingsPage.keyboard.press('ArrowRight');
    await expect(translationOnly).toBeDisabled();
    await release.evaluate((gate) => gate.release());
    await expect(translationOnly).toBeChecked();
    await expect(translationOnly).toBeFocused();
    await p.settingsPage.keyboard.press('ArrowLeft');
    await expect(bilingual).toBeChecked();
    await expect(bilingual).toBeFocused();
    const language = p.settingsPage.locator('#popup-target-language');
    await language.focus();
    await language.selectOption('ja');
    await expect(language).toBeEnabled();
    await expect(language).toBeFocused();
    await enabled.focus();
    await p.settingsPage.keyboard.press('Space');
    await expect(enabled).toBeEnabled();
    await expect(enabled).toBeFocused();
    await expect(enabled).toHaveAttribute('aria-checked', 'false');
    await release.evaluate((gate) => gate.hold());
    await p.settingsPage.keyboard.press('Space');
    await expect(enabled).toBeDisabled();
    const settings = p.settingsPage.getByRole('button', { name: 'Settings', exact: true });
    await settings.focus();
    await release.evaluate((gate) => gate.release());
    await expect(enabled).toBeEnabled();
    await expect(settings).toBeFocused();
    await release.dispose();
  });
});

test('x: popup tracks status, fits languages in en/zh-CN, and reuses existing settings tab with draft', async ({}, info) => {
  await withPlayer('x', info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    await p.settingsPage.reload();
    const status = p.settingsPage.getByRole('status', { name: 'Page status' });
    await expect(status).toHaveText('Showing bilingual subtitles');
    const consent = await p.settingsPage.evaluate(async (key) => {
      const stored: Record<string, unknown> = await chrome.storage.local.get(key);
      const settings = stored[key];
      return settings &&
        typeof settings === 'object' &&
        'providerConsent' in settings &&
        typeof settings.providerConsent === 'string'
        ? settings.providerConsent
        : '';
    }, STORAGE_KEY);
    await p.settingsPage.addInitScript(() => {
      Object.defineProperty(navigator, 'language', {
        get: () => new URL(location.href).searchParams.get('ui') ?? 'en',
      });
    });
    for (const locale of ['en', 'zh-CN']) {
      for (const setup of [false, true]) {
        await p.settingsPage.evaluate(
          async ({ key, providerConsent }) => {
            const values: Record<string, unknown> = await chrome.storage.local.get(key);
            const stored = values[key];
            const base = stored && typeof stored === 'object' ? stored : {};
            await chrome.storage.local.set({ [key]: { ...base, providerConsent } });
          },
          { key: STORAGE_KEY, providerConsent: setup ? '' : consent },
        );
        await p.settingsPage.goto(`chrome-extension://${p.extensionId}/popup.html?ui=${locale}`);
        const language = p.settingsPage.locator('#popup-target-language');
        await expect(language).toBeEnabled();
        await language.selectOption((await language.inputValue()) === 'ja' ? 'ko' : 'ja');
        await expect(p.settingsPage.locator('.popup-save-state')).toHaveText(
          locale === 'en' ? 'Saved' : '已保存',
        );
        const clipped = await language.evaluate((select: HTMLSelectElement) => {
          const style = getComputedStyle(select);
          const context = document.createElement('canvas').getContext('2d');
          if (!context) throw new Error('Missing canvas 2d context');
          context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          const room =
            select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return [...select.options]
            .filter((option) => context.measureText(option.text).width * 1.1 > room)
            .map((option) => option.text);
        });
        expect(clipped).toEqual([]);
        await p.settingsPage.locator('summary').click();
        const popup = p.settingsPage.locator('.popup');
        expect(
          await popup.evaluate((element) => element.getBoundingClientRect().height),
        ).toBeLessThanOrEqual(600);
      }
    }

    const settings = await p.context.newPage();
    await settings.goto(`chrome-extension://${p.extensionId}/index.html`);
    const nextLanguage =
      (await settings.locator('#target-language').inputValue()) === 'en' ? 'ko' : 'en';
    await settings.locator('#target-language').selectOption(nextLanguage);
    await settings.evaluate(() => {
      document.documentElement.dataset.draftVisit = 'preserved';
    });
    await p.settingsPage.goto(`chrome-extension://${p.extensionId}/popup.html?ui=en`);
    const count = p.context.pages().length;
    await p.settingsPage.getByRole('button', { name: 'Review caption data consent' }).click();
    await expect(settings).toHaveURL(/#service$/);
    await expect(settings.getByRole('heading', { level: 1 })).toHaveText('Translation service');
    expect(await settings.evaluate(() => document.documentElement.dataset.draftVisit)).toBe(
      'preserved',
    );
    expect(p.context.pages()).toHaveLength(count);
    await settings.getByRole('button', { name: 'General', exact: true }).click();
    await expect(settings.locator('#target-language')).toHaveValue(nextLanguage);
    await expect(settings.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });
});

test('settings: connection tests, section navigation, browser history, and draft preservation', async ({}, info) => {
  await withPlayer('x', info, async (p) => {
    let finish!: () => void;
    let failed = false;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await p.context.route(
      'https://www.youtube.com/__e2e_provider__/v1/chat/completions',
      async (route) => {
        await pending;
        await route.fulfill(
          failed
            ? { status: 503, json: { error: { message: 'Provider unavailable' } } }
            : { json: { choices: [{ message: { content: '世界充满了美妙的事物。' } }] } },
        );
      },
    );
    await p.settingsPage.goto(`chrome-extension://${p.extensionId}/index.html#service`);
    const status = p.settingsPage.getByRole('status', { name: 'Connection test', exact: true });
    await expect(status).toHaveText('Not tested this session');
    await expect(p.settingsPage.getByRole('button', { name: 'Settings saved' })).toBeDisabled();
    await p.settingsPage.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect(status).toHaveText('Testing…');
    finish();
    await expect(status).toHaveText('Test passed');
    const url = p.settingsPage.locator('#base-url');
    const originalUrl = await url.inputValue();
    await url.fill('https://www.youtube.com/changed/v1');
    await url.fill(originalUrl);
    await expect(status).toHaveText('Not tested this session');
    failed = true;
    await p.settingsPage.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect(status).toHaveText('Test failed');
    await p.settingsPage.getByRole('button', { name: 'Dismiss notification' }).click();
    await expect(p.settingsPage.locator('.settings-alert')).toBeHidden();
    await url.fill('https://www.youtube.com/other/v1');
    await expect(status).toHaveText('Not tested this session');
    await expect(p.settingsPage.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    p.settingsPage.once('dialog', (dialog) => dialog.accept());
    await p.settingsPage.reload();
    await expect(status).toHaveText('Not tested this session');
    await expect(p.settingsPage.getByRole('button', { name: 'Settings saved' })).toBeDisabled();

    const temporary = p.settingsPage.getByRole('checkbox', {
      name: /also send subtitle text to Microsoft/,
    });
    await temporary.check();
    await p.settingsPage.getByRole('button', { name: 'General', exact: true }).click();
    await p.settingsPage.getByRole('switch', { name: 'Enable subtitles' }).click();
    await p.settingsPage.goBack();
    await expect(p.settingsPage.getByRole('heading', { level: 1 })).toHaveText(
      'Translation service',
    );
    await expect(temporary).toBeChecked();
    await p.settingsPage.goForward();
    await expect(p.settingsPage.getByRole('switch', { name: 'Enable subtitles' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    for (const width of [320, 600, 760, 800, 1024, 1360]) {
      await p.settingsPage.setViewportSize({ width, height: 800 });
      const overflowing = await p.settingsPage.locator('.nav-item').evaluateAll((items) =>
        items
          .filter((item) => {
            const style = getComputedStyle(item);
            const range = document.createRange();
            const span = item.querySelector('span');
            if (!span) return true;
            range.selectNodeContents(span);
            return (
              range.getBoundingClientRect().right >
              item.getBoundingClientRect().right - parseFloat(style.paddingRight) + 0.5
            );
          })
          .map((item) => item.textContent),
      );
      expect(overflowing, `navigation labels at ${width}px`).toEqual([]);
      for (const name of ['General', 'Translation service', 'Subtitle style', 'About']) {
        await p.settingsPage.getByRole('button', { name, exact: true }).click();
        await expect(p.settingsPage.getByRole('button', { name: 'Save changes' })).toBeInViewport();
        expect(
          await p.settingsPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        ).toBe(true);
        if (name === 'General')
          expect(
            await p.settingsPage.locator('.service-shortcut-value').evaluate((value) => {
              const outer = value.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(value);
              return [...range.getClientRects()].every(
                (box) => box.left >= outer.left - 0.5 && box.right <= outer.right + 0.5,
              );
            }),
            `service shortcut value at ${width}px`,
          ).toBe(true);
      }
    }
    await p.settingsPage.getByRole('button', { name: 'Discard changes' }).click();
    await p.settingsPage.getByRole('button', { name: 'General', exact: true }).click();
    await expect(p.settingsPage.getByRole('switch', { name: 'Enable subtitles' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });
});

test('settings: cross-section URL recovery stays visible across mobile and short desktop viewports', async ({}, info) => {
  await withPlayer('x', info, async (p) => {
    for (const [index, viewport] of [
      { width: 360, height: 560 },
      { width: 1360, height: 300 },
    ].entries()) {
      const targetSize = index === 0 ? '32' : '36';
      await p.settingsPage.goto('about:blank');
      await p.settingsPage.setViewportSize(viewport);
      await p.settingsPage.goto(`chrome-extension://${p.extensionId}/index.html#service`);
      const url = p.settingsPage.locator('#base-url');
      const originalUrl = await url.inputValue();
      await url.fill('invalid-url');
      await p.settingsPage.getByRole('button', { name: 'Subtitle style', exact: true }).click();
      await p.settingsPage.locator('#original-size').fill(targetSize);
      await p.settingsPage.getByRole('button', { name: 'Save changes' }).click();
      await expect(p.settingsPage.getByRole('heading', { level: 1 })).toHaveText(
        'Translation service',
      );
      await expect(url).toBeFocused();
      await expect(url).toHaveValue('invalid-url');
      await expect(url).toHaveAttribute('aria-invalid', 'true');
      const error = p.settingsPage.locator('#base-url-error');
      await expect(error).toContainText('Enter a complete Base URL');
      const staysVisible = await p.settingsPage.evaluate(async () => {
        const start = performance.now();
        while (performance.now() - start < 300) {
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
          const headingElement = document.querySelector('.page-heading');
          const saveElement = document.querySelector('.save-button');
          const titleElement = document.querySelector('h1');
          if (!headingElement || !saveElement || !titleElement) return false;
          const heading = headingElement.getBoundingClientRect();
          const save = saveElement.getBoundingClientRect();
          const title = titleElement.getBoundingClientRect();
          if (
            heading.top < 0 ||
            title.top < 0 ||
            title.bottom > innerHeight ||
            save.top < 0 ||
            save.bottom > innerHeight
          )
            return false;
          if (
            innerWidth > 520 &&
            (window.scrollY !== 0 || document.documentElement.scrollHeight > innerHeight)
          )
            return false;
          for (const selector of ['#base-url', '#base-url-error']) {
            const element = document.querySelector(selector);
            if (!element) return false;
            const box = element.getBoundingClientRect();
            if (box.top < Math.max(0, heading.bottom) || box.bottom > innerHeight) return false;
          }
        }
        return document.activeElement === document.querySelector('#base-url');
      });
      expect(staysVisible, `${viewport.width}x${viewport.height}`).toBe(true);
      await expect(p.settingsPage.locator('.alert-layer')).toHaveCount(0);
      await expect(p.settingsPage.getByRole('button', { name: 'Save changes' })).toBeInViewport({
        ratio: 1,
      });
      await url.fill(originalUrl);
      await p.settingsPage.getByRole('button', { name: 'Save changes' }).click();
      await expect(p.settingsPage.getByRole('button', { name: 'Settings saved' })).toBeDisabled();
      const notice = p.settingsPage.locator('.settings-alert');
      await expect(notice).toBeVisible();
      expect(
        await p.settingsPage.evaluate(() => {
          const noticeElement = document.querySelector('.settings-alert');
          const headingElement = document.querySelector('.page-heading');
          if (!noticeElement || !headingElement) return false;
          const notice = noticeElement.getBoundingClientRect();
          const heading = headingElement.getBoundingClientRect();
          return (
            notice.top >= heading.bottom ||
            notice.right <= heading.left ||
            notice.left >= heading.right
          );
        }),
      ).toBe(true);
      await p.settingsPage.getByRole('button', { name: 'Dismiss notification' }).click();
      await p.settingsPage.getByRole('button', { name: 'Subtitle style', exact: true }).click();
      await expect(p.settingsPage.locator('#original-size')).toHaveValue(targetSize);
      await expect(p.settingsPage.getByRole('button', { name: 'Settings saved' })).toBeInViewport({
        ratio: 1,
      });
      if (viewport.width > 520) {
        expect(await p.settingsPage.evaluate(() => window.scrollY)).toBe(0);
        const header = p.settingsPage.locator('.app-header');
        await header.hover();
        await p.settingsPage.mouse.wheel(0, 500);
        if (await header.evaluate((element) => element.scrollHeight > element.clientHeight))
          await expect
            .poll(() => header.evaluate((element) => element.scrollTop))
            .toBeGreaterThan(0);
        else
          for (const item of await p.settingsPage.locator('.nav-item').all())
            await expect(item).toBeInViewport({ ratio: 1 });
        expect(await p.settingsPage.evaluate(() => window.scrollY)).toBe(0);
        await expect(p.settingsPage.getByRole('heading', { level: 1 })).toBeInViewport({
          ratio: 1,
        });
        await expect(p.settingsPage.getByRole('button', { name: 'Settings saved' })).toBeInViewport(
          { ratio: 1 },
        );
      }
    }
  });
});

test('settings: responsive layout, brand font, style preview dialog, hover cards, and keyboard controls', async ({}, info) => {
  await withPlayer('x', info, async (p) => {
    await p.settingsPage.emulateMedia({ reducedMotion: 'reduce' });
    for (const file of ['index.html', 'popup.html']) {
      await p.settingsPage.goto(`chrome-extension://${p.extensionId}/${file}`);
      await p.settingsPage.getByRole('switch', { name: 'Enable subtitles' }).waitFor();
      const fonts = await p.settingsPage.evaluate(() => {
        const root = getComputedStyle(document.documentElement);
        const body = getComputedStyle(document.body);
        return { root: [root.fontFamily, root.fontSize], body: [body.fontFamily, body.fontSize] };
      });
      expect(fonts.body).toEqual(fonts.root);
    }

    await p.settingsPage.addInitScript(() => {
      Object.defineProperty(navigator, 'language', {
        get: () => new URL(location.href).searchParams.get('ui') ?? 'en',
      });
    });

    for (const locale of ['en', 'zh-CN']) {
      await p.settingsPage.setViewportSize({ width: 320, height: 800 });
      await p.settingsPage.goto(`chrome-extension://${p.extensionId}/index.html?ui=${locale}`);
      await p.settingsPage
        .getByRole('radio', { name: locale === 'en' ? 'Translation only' : '仅译文', exact: true })
        .check();
      const contentsFit = await p.settingsPage
        .locator('.caption-mode-option')
        .evaluateAll((options) =>
          options.every((option) => {
            const outer = option.getBoundingClientRect();
            return [...option.querySelectorAll('span, svg')].every((child) => {
              const box = child.getBoundingClientRect();
              return (
                box.left >= outer.left &&
                box.right <= outer.right &&
                box.top >= outer.top &&
                box.bottom <= outer.bottom
              );
            });
          }),
        );
      expect(contentsFit).toBe(true);
      const singleLine = await p.settingsPage
        .locator('.nav-item span, .caption-mode-label > span')
        .evaluateAll((labels) =>
          labels.every((label) => {
            const range = document.createRange();
            range.selectNodeContents(label);
            const boxes = [...range.getClientRects()];
            return boxes.length > 0 && boxes.every((box) => Math.abs(box.top - boxes[0].top) < 1);
          }),
        );
      expect(singleLine).toBe(true);
      await p.settingsPage.locator('.discard-button').click();

      for (const width of [901, 1024, 1280]) {
        await p.settingsPage.setViewportSize({ width, height: 800 });
        const oneLine = await p.settingsPage.locator('.brand-wordmark').evaluate((wordmark) => {
          const range = document.createRange();
          range.selectNodeContents(wordmark);
          const boxes = [...range.getClientRects()];
          return boxes.length > 0 && boxes.every((box) => Math.abs(box.top - boxes[0].top) < 1);
        });
        expect(oneLine, `${locale} wordmark at ${width}px`).toBe(true);
      }
      await p.settingsPage.setViewportSize({ width: 1024, height: 800 });
      const status = p.settingsPage.locator('.save-state');
      await expect(status).toBeEmpty();
      expect(await status.evaluate((element) => getComputedStyle(element).display)).not.toBe(
        'none',
      );
      await p.settingsPage
        .getByRole('switch', { name: locale === 'en' ? 'Enable subtitles' : '启用字幕' })
        .click();
      await expect(status).toHaveText(locale === 'en' ? 'Unsaved changes' : '有未保存的更改');
      await p.settingsPage
        .getByRole('button', { name: locale === 'en' ? 'Discard changes' : '撤销更改' })
        .click();
    }

    await p.settingsPage.setViewportSize({ width: 1280, height: 800 });
    await p.settingsPage.goto(`chrome-extension://${p.extensionId}/index.html?ui=en#general`);
    const card = p.settingsPage.locator('.caption-mode-option:has(input:checked)');
    await p.settingsPage.mouse.move(0, 0);
    const border = () => card.evaluate((element) => getComputedStyle(element).borderColor);
    const resting = await border();
    await card.hover();
    expect(await border()).toBe(resting);
    await p.settingsPage.emulateMedia({ reducedMotion: null });

    await p.settingsPage.getByRole('button', { name: 'Subtitle style', exact: true }).click();
    await expect(p.settingsPage.getByRole('heading', { level: 1 })).toHaveText('Subtitle style');
    await expect(p.settingsPage.getByRole('heading', { level: 1 })).toBeFocused();
    const selected = p.settingsPage.locator('.color-presets button[aria-pressed="true"]').first();
    const outline = () =>
      selected.evaluate((button) => {
        const style = getComputedStyle(button);
        return [style.outlineColor, style.outlineWidth, style.outlineOffset];
      });
    const selection = await outline();
    await p.settingsPage.keyboard.press('Tab');
    await selected.focus();
    expect(await selected.evaluate((button) => button.matches(':focus-visible'))).toBe(true);
    await expect.poll(outline).not.toEqual(selection);
    await expect(selected).toHaveAttribute('aria-pressed', 'true');
    const slider = p.settingsPage.locator('#original-size');
    const box = required(await slider.boundingBox(), 'slider box');
    await slider.click({ position: { x: box.width * 0.75, y: box.height / 2 - 10 } });
    expect(Number(await slider.inputValue())).toBeGreaterThan(24);
    await p.settingsPage.locator('.save-button').focus();
    await p.settingsPage.keyboard.press('Tab');
    await expect(
      p.settingsPage.getByRole('button', { name: 'Expand subtitle preview' }),
    ).toBeFocused();

    await p.settingsPage.setViewportSize({ width: 360, height: 800 });
    await p.settingsPage.locator('#original-size').fill('48');
    await p.settingsPage.locator('#translation-size').fill('48');
    await p.settingsPage.locator('#subtitle-gap').fill('24');
    await expect(p.settingsPage.getByRole('button', { name: 'Save changes' })).toBeInViewport();
    const captionsFit = (selector: string) =>
      p.settingsPage.locator(selector).evaluate((scene) => {
        const outer = scene.getBoundingClientRect();
        return [...scene.querySelectorAll('.sample-subtitles > div')].every((caption) => {
          const box = caption.getBoundingClientRect();
          return (
            box.top >= outer.top &&
            box.bottom <= outer.bottom &&
            box.left >= outer.left &&
            box.right <= outer.right
          );
        });
      });
    await expect.poll(() => captionsFit('.preview-panel .preview-scene')).toBe(true);
    await p.settingsPage.getByRole('button', { name: 'Expand subtitle preview' }).click();
    await expect(p.settingsPage.getByRole('dialog')).toBeVisible();
    await expect.poll(() => captionsFit('.preview-dialog .preview-scene')).toBe(true);
    await p.settingsPage.getByRole('button', { name: 'Next sample' }).last().click();
    await expect.poll(() => captionsFit('.preview-dialog .preview-scene')).toBe(true);
    await p.settingsPage.keyboard.press('Escape');
    await expect(p.settingsPage.getByRole('dialog')).toHaveCount(0);
    await expect(
      p.settingsPage.getByRole('button', { name: 'Expand subtitle preview' }),
    ).toBeFocused();
  });
});
