import { expect, test } from "@playwright/test";

import { MICROSOFT_ORIGIN } from "../src/shared/settings";
import { translationSendsPerSecond } from "../src/shared/tuning";
import {
  longCaption,
  longCaptionParts,
  longTranslations,
} from "../tests/fixtures/long-caption";
import {
  denseCue,
  gardenSource,
  nextSource,
  nextTranslation,
  required,
  source,
  translation,
  withPlayer,
  providerUrl,
} from "./harness";

test("youtube: resuming a missing caption can display Microsoft without waiting for OpenAI", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      const microsoftPosts: string[][] = [];
      await p.context.route(
        `${MICROSOFT_ORIGIN}/translate/translatetext?*`,
        async (route) => {
          if (route.request().method() === "OPTIONS") {
            await route.fulfill({
              status: 204,
              headers: {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "POST",
                "Access-Control-Allow-Headers": "Content-Type",
              },
            });
            return;
          }
          const raw: unknown = route.request().postDataJSON();
          const texts = Array.isArray(raw)
            ? raw.filter((item): item is string => typeof item === "string")
            : [];
          microsoftPosts.push(texts);
          await route.fulfill({
            json: texts.map(() => ({
              translations: [{ text: translation, to: "zh-Hans" }],
            })),
            headers: { "Access-Control-Allow-Origin": "*" },
          });
        }
      );
      await expect
        .poll(
          async () =>
            await p.settingsPage.evaluate(
              async (origin) =>
                await chrome.permissions.contains({
                  origins: [`${origin}/*`],
                }),
              MICROSOFT_ORIGIN
            )
        )
        .toBe(true);
      await p.play();
      await expect.poll(() => p.posts.length).toBeGreaterThan(0);
      await expect(p.translated).toHaveText("Translating");
      await p.pause();
      await p.settings({
        providerConsent: `${new URL(providerUrl).origin},${MICROSOFT_ORIGIN}`,
      });
      await p.play();
      await p.pair(source, translation);
      await p.pause();
      expect(microsoftPosts).toContainEqual([source]);
      expect(
        p.posts.filter((post) =>
          post.inputs.some((input) => input.text === source)
        )
      ).toHaveLength(1);
      expect(p.posts.every((post) => !post.released)).toBe(true);
    },
    { hold: true, microsoftHost: true }
  );
});

test("youtube: a long sentence splits into captions and style changes preserve in-flight work", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      await p.seek(40);
      await p.play();
      await expect.poll(() => p.posts.length).toBeGreaterThan(0);
      expect(p.posts[0].inputs).toEqual([{ id: 0, text: longCaptionParts[1] }]);
      await p.pause();
      const sent = p.posts.length;
      const host = await p.overlay.elementHandle();
      const downloads = p.downloads.length;
      await p.settings({ original: { color: "#FFFFFF", size: 32 } });
      await expect(p.original).toHaveCSS("font-size", "32px");
      expect(
        await required(host, "overlay host").evaluate(
          (node) => node === document.querySelector("[data-subline-overlay]")
        )
      ).toBe(true);
      expect(p.posts).toHaveLength(sent);
      expect(p.downloads).toHaveLength(downloads);
      await expect(p.original).toBeHidden();
      for (let index = 0; index < sent; index += 1) {
        // oxlint-disable-next-line no-await-in-loop -- sequential provider response release
        await p.release(index);
      }
      await p.pair(longCaptionParts[1], longTranslations[1]);
      expect(p.posts).toHaveLength(sent);
      const inputs = p.posts.flatMap((post) =>
        post.inputs.map((input) => input.text)
      );
      expect(inputs).not.toContain(longCaption);
      expect(inputs.every((text) => longCaptionParts.includes(text))).toBe(
        true
      );
      expect(
        p.failed.filter((r) => r.url.includes("__e2e_provider__"))
      ).toEqual([]);
      const frames = await p.frames();
      expect(frames.some((f) => f.original === longCaption)).toBe(false);
      for (const frame of frames.filter((f) => f.original !== "")) {
        const index = longCaptionParts.indexOf(frame.original);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(frame.translation).toBe(longTranslations[index]);
      }
    },
    { long: true, hold: true }
  );
});

test("youtube: paused uncached content waits for resume, then pause/seek/resume reuse cache without Translating", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      await expect.poll(() => p.downloads.length).toBe(1);
      expect(p.posts).toHaveLength(0);
      await p.page.evaluate(() => {
        window.fixture.switchVideo("second");
      });
      await expect.poll(() => p.downloads.length).toBe(2);
      await p.page.waitForTimeout(800);
      await expect(p.original).toBeHidden();
      await expect(p.translated).toBeHidden();
      expect(p.posts).toHaveLength(0);
      await p.play();
      await expect.poll(() => p.posts.length).toBe(1);
      await p.release(0);
      await p.pair(nextSource, nextTranslation);
      await p.pause();

      await p.page.evaluate(() => {
        window.fixture.switchVideo("first");
      });
      await expect.poll(() => p.downloads.length).toBe(3);
      await p.play();
      await expect.poll(() => p.posts.length).toBeGreaterThanOrEqual(2);
      await p.pause();
      await p.release(1);
      await p.pair(source, translation);
      const pausedCount = p.posts.length;
      await p.seek(70);
      await expect(p.original).toBeHidden();
      expect(p.posts).toHaveLength(pausedCount);
      await p.play();
      await expect.poll(() => p.posts.length).toBeGreaterThan(pausedCount);
      const gardenPost = p.posts.findIndex((post) =>
        post.inputs.some((input) => input.text === gardenSource)
      );
      await p.release(gardenPost);
      await p.pair(gardenSource, "花园很安静。");
      const cachedCount = p.posts.length;

      const beforeFrames = await p.frames();
      const before = beforeFrames.length;
      await p.seek(29);
      await p.pair(nextSource, nextTranslation);
      const afterFrames = await p.frames();
      const playbackFrames = afterFrames.slice(before);
      expect(
        playbackFrames.some(
          (f) => f.original === nextSource && f.translation === nextTranslation
        )
      ).toBe(true);
      expect(
        playbackFrames.filter((f) => f.translation === "Translating"),
        "A translation the worker already has never shows Translating first"
      ).toEqual([]);
      expect(p.posts).toHaveLength(cachedCount);
      await p.pause();
      await p.seek(2);
      await p.pair(source, translation);
      await p.play();
      await expect
        .poll(
          async () =>
            await p.page
              .locator("video")
              .evaluate((v: HTMLVideoElement) => v.currentTime)
        )
        .toBeGreaterThan(3.5);
      expect(p.posts).toHaveLength(cachedCount);
      expect(p.downloads).toHaveLength(3);
      await p.pause();
      await p.page.evaluate(() => {
        window.fixture.switchVideo("second");
      });
      await p.pair(nextSource, nextTranslation);
      expect(p.posts).toHaveLength(cachedCount);
    },
    { hold: true }
  );
});

test("youtube: repeated short seeks reuse pending captions and show the final landing", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      await p.play();
      await expect.poll(() => p.posts.length).toBe(translationSendsPerSecond);
      for (const time of [5, 10, 15, 20, 25]) {
        // oxlint-disable-next-line no-await-in-loop -- sequential seek interactions
        await p.seek(time);
        // oxlint-disable-next-line no-await-in-loop -- sequential seek settling delay
        await p.page.waitForTimeout(300);
      }
      const landing = denseCue(6);
      await expect
        .poll(() =>
          p.posts.some((post) =>
            post.inputs.some((input) => input.text === landing.text)
          )
        )
        .toBe(true);
      const inputs = p.posts.flatMap((post) =>
        post.inputs.map((input) => input.text)
      );
      expect(inputs.length).toBe(new Set(inputs).size);
      const landingPostIndex = p.posts.findIndex((post) =>
        post.inputs.some((input) => input.text === landing.text)
      );
      await p.release(landingPostIndex);
      await p.pair(landing.text, landing.translation);
      const frames = await p.frames();
      expect(
        frames
          .filter((frame) => frame.original !== "" && frame.time >= 25)
          .every((frame) => frame.original === landing.text)
      ).toBe(true);
    },
    { dense: true, hold: true }
  );
});

test("youtube: 1.5x playback reuses sent landings and prioritizes new ones after seeking", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      await p.page.locator("video").evaluate((video: HTMLVideoElement) => {
        video.playbackRate = 1.5;
      });
      await p.play();
      await expect.poll(() => p.posts.length).toBe(translationSendsPerSecond);
      expect(
        p.posts.map((post) => post.inputs.map((input) => input.text))
      ).toEqual([
        [denseCue(0).text],
        [denseCue(1).text],
        [denseCue(2).text, denseCue(3).text],
      ]);
      await expect(p.translated).toHaveText("Translating");
      await p.release(0);
      await p.pair(denseCue(0).text, denseCue(0).translation);
      await expect
        .poll(() => p.posts.length)
        .toBe(translationSendsPerSecond * 2);
      let landingPost = -1;
      for (const [time, index] of [
        [48.8, 12],
        [4.8, 1],
        [60.8, 15],
      ]) {
        const before = p.posts.length;
        const existing = p.posts.findIndex((post) =>
          post.inputs.some((input) => input.text === denseCue(index).text)
        );
        // oxlint-disable-next-line no-await-in-loop -- sequential seek verification
        await p.seek(time);
        if (existing === -1) {
          // oxlint-disable-next-line no-await-in-loop -- sequential post wait after seek
          await expect.poll(() => p.posts.length).toBeGreaterThan(before);
          expect(p.posts[before].inputs).toEqual([
            { id: 0, text: denseCue(index).text },
          ]);
          landingPost = before;
        } else {
          landingPost = existing;
        }
        expect(
          p.posts.filter((post) =>
            post.inputs.some((input) => input.text === denseCue(index).text)
          )
        ).toHaveLength(1);
      }
      await p.release(landingPost);
      await p.pair(denseCue(15).text, denseCue(15).translation);
      const batches = p.trace.filter((event) => event.e === "batch");
      expect(batches.length).toBeGreaterThan(0);
      expect(batches.every((event) => event.playbackRate === 1.5)).toBe(true);
      expect(batches[0]).toMatchObject({
        size: 1,
        atRisk: true,
        blocked: false,
      });
      const inputs = p.posts.flatMap((post) =>
        post.inputs.map((input) => input.text)
      );
      expect(inputs.length).toBe(new Set(inputs).size);
    },
    { dense: true, hold: true }
  );
});
