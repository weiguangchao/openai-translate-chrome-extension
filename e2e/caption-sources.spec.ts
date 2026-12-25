import { expect, test } from "@playwright/test";

import {
  asrSource,
  asrTranslation,
  japaneseSource,
  japaneseTranslation,
  traditionalSource,
  traditionalTranslation,
  nextSource,
  nextTranslation,
  required,
  source,
  translation,
  withPlayer,
  expectNativeHidden,
  expectOpeningPosts,
} from "./harness";

for (const platform of ["youtube", "x"] as const) {
  test(`${platform}: packaged extension translates a source track, follows languages, and blocks unsupported tracks`, async ({}, info) => {
    await withPlayer(platform, info, async (p) => {
      await expect
        .poll(() => p.downloads.length, "Source timeline must be downloaded")
        .toBe(platform === "youtube" ? 1 : 2);
      await expect(
        p.original,
        "Paused uncached captions stay hidden"
      ).toBeHidden();
      await p.play();
      await p.pair(source, translation);
      const frames = await p.frames();
      const shown = frames.filter((f) => f.original !== "");
      expect(shown.length).toBeGreaterThan(0);
      expect(
        shown.filter((f) => !f.translation || f.translation === "Translating"),
        "The source never appears before its translation"
      ).toEqual([]);
      expect(p.downloads).toHaveLength(platform === "youtube" ? 1 : 2);
      await expectOpeningPosts(p);
      await p.page.evaluate(() => {
        window.fixture.select("en", "asr");
      });
      await p.pair(asrSource, asrTranslation);
      await p.page.evaluate(() => {
        window.fixture.select("zh-CN");
      });
      await expect(p.original).toHaveText(translation);
      await expect(p.original).toBeVisible();
      await expect(p.translated).toBeHidden();
      await p.page.evaluate(() => {
        window.fixture.select("zh-TW");
      });
      await p.pair(traditionalSource, traditionalTranslation);
      await p.page.evaluate(() => {
        window.fixture.select("ja", "asr");
      });
      await p.pair(japaneseSource, japaneseTranslation);
      expect(
        p.posts.filter((post) =>
          post.inputs.some((input) => input.text === japaneseSource)
        )
      ).toHaveLength(1);
      expect(
        p.posts.filter((post) =>
          post.inputs.some((input) => input.text === translation)
        ),
        "A track already in the target language never reaches the Provider"
      ).toEqual([]);
      const sent = p.posts.length;
      const downloaded = p.downloads.length;
      await p.page.evaluate(() => {
        window.fixture.select("fr");
      });
      await expect(p.translated).toHaveText("Unsupported subtitle language");
      await expect(p.translated).toBeVisible();
      await expect(p.original).toBeHidden();
      expect(p.posts).toHaveLength(sent);
      expect(p.downloads).toHaveLength(downloaded);
      await p.page.evaluate(() => {
        window.fixture.select("en");
      });
      await p.pair(source, translation);
      expect(
        p.posts.filter((post) =>
          post.inputs.some((input) => input.text === source)
        )
      ).toHaveLength(1);
      if (platform !== "youtube") {
        await p.page.evaluate(() => {
          window.fixture.select(null);
        });
        await expect(p.original).toBeHidden();
        await expect(p.translated).toBeHidden();
      }
    });
  });
}

test("x: website captions read before the timeline loads never show untranslated", async ({}, info) => {
  await withPlayer(
    "x",
    info,
    async (p) => {
      await p.page.evaluate((text) => {
        window.fixture.native(text);
      }, source);
      await p.play();
      await expect
        .poll(() => p.downloads.length, "Manifest requested and held")
        .toBe(1);
      await expect(p.original).toBeHidden();
      const beforeReleaseFrames = await p.frames();
      expect(beforeReleaseFrames.filter((f) => f.original !== "")).toEqual([]);
      expect(p.posts).toEqual([]);
      await expectNativeHidden(p, true);
      p.releaseTimeline();
      await p.pair(source, translation);
      const afterReleaseFrames = await p.frames();
      expect(
        afterReleaseFrames.filter(
          (f) =>
            f.original !== "" &&
            (f.translation === "" || f.translation === "Translating")
        ),
        "The source never appears before its translation"
      ).toEqual([]);
    },
    { holdTimeline: true }
  );
});

test("youtube: a late response cannot overwrite a new SPA video", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      await p.play();
      await expect.poll(() => p.posts.length).toBeGreaterThan(0);
      const openingCount = p.posts.length;
      const beforeFrames = await p.frames();
      const before = beforeFrames.length;
      await p.page.evaluate(() => {
        window.fixture.switchVideo("second");
      });
      await expect.poll(() => p.posts.length).toBe(openingCount + 1);
      expect(
        required(p.posts.at(-1), "last post").inputs.map((i) => i.text)
      ).toEqual([nextSource]);
      await expect(p.original).toBeHidden();
      await p.release(openingCount);
      await p.pair(nextSource, nextTranslation);
      await p.release(0);
      await p.seek(3);
      await p.pair(nextSource, nextTranslation);
      const allFrames = await p.frames();
      const frames = allFrames.slice(before);
      const visible = frames.filter(
        (f) => f.id === "second" && f.original !== ""
      );
      expect(visible.length).toBeGreaterThan(0);
      expect(visible.map((f) => [f.original, f.translation])).toEqual(
        visible.map(() => [nextSource, nextTranslation])
      );
      const current = frames.findIndex(
        (f) => f.id === "second" && f.translation === nextTranslation
      );
      expect(current).toBeGreaterThanOrEqual(0);
      expect(
        frames.slice(current).some((f) => f.translation === translation)
      ).toBe(false);
    },
    { hold: true }
  );
});

test("youtube: fullscreen, disable and extension reload restore native captions", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    await p.page.evaluate(() => {
      window.fixture.native("Native caption");
    });
    await expectNativeHidden(p, true);
    await p.page.getByRole("button", { name: "Fullscreen fixture" }).click();
    await expect
      .poll(
        async () =>
          await p.page.evaluate(() => document.fullscreenElement?.localName)
      )
      .toBe("html");
    const video = required(
      await p.page.locator("video").boundingBox(),
      "video box"
    );
    const viewport = await p.page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    expect(video).toEqual({ x: 0, y: 0, ...viewport });
    await p.pair(source, translation);
    await p.page.evaluate(async () => {
      await document.exitFullscreen();
    });
    await p.settings({ enabled: false });
    await expect(p.overlay).toHaveCount(0);
    await expectNativeHidden(p, false);
    await p.settings({ enabled: true });
    await expect(p.overlay).toHaveCount(1);
    await expectNativeHidden(p, true);
    await p.settingsPage.evaluate(() => {
      setTimeout(() => {
        chrome.runtime.reload();
      }, 0);
    });
    await expect(p.overlay).toHaveCount(0);
    await expectNativeHidden(p, false);
    p.settingsPage = await p.context.newPage();
    await expect(async () => {
      await p.settingsPage.goto(
        `chrome-extension://${p.extensionId}/popup.html`
      );
    }).toPass({ timeout: 8000 });
    await expect
      .poll(
        async () =>
          await p.settingsPage.evaluate(async () => {
            const reply = await chrome.runtime.sendMessage<
              { type: "settings" },
              { ok: boolean; data?: { configured?: boolean } } | undefined
            >({ type: "settings" });
            return reply?.data?.configured;
          })
      )
      .toBe(true);
    await p.page.reload();
    await p.play();
    await p.pair(source, translation);
  });
});
