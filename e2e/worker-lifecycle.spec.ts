import { expect, test } from "@playwright/test";

import {
  elsewhereUrl,
  gardenSource,
  nextSource,
  nextTranslation,
  required,
  source,
  thirdSource,
  thirdTranslation,
  translation,
  withPlayer,
  expectStored,
  preloadNext,
} from "./harness";

test("youtube: returning to the same tab from another site still translates after a pause", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    const openingCount = p.posts.length;
    await p.pause();
    await p.page.waitForTimeout(300);
    await p.page.goto(elsewhereUrl);
    await p.page.goto(p.urlFor("third"));
    await expect
      .poll(
        async () =>
          await p.page
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.seekable.length && v.duration)
      )
      .toBe(90);
    await p.play();
    await p.pair(thirdSource, thirdTranslation);
    expect(p.posts).toHaveLength(openingCount + 1);
    expect(required(p.posts.at(-1), "last post").inputs).toEqual([
      { id: 0, text: thirdSource },
    ]);
  });
});

test("youtube: a stopped worker restarts on demand and keeps stored translations", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    await p.play();
    await expect.poll(() => p.posts.length).toBeGreaterThan(0);
    await p.pair(source, translation);
    await preloadNext(p);
    await p.seek(59);
    await expectStored(p, gardenSource);
    const openingCount = p.posts.length;
    await p.pause();
    const worker = await p.watchWorker();
    await worker.stop();
    await expect.poll(worker.status).toBe("stopped");
    await p.seek(31);
    await p.play();
    await p.pair(nextSource, nextTranslation);
    await expect.poll(worker.status).toBe("running");
    expect(
      p.posts,
      "The restarted worker answers from its stored translations"
    ).toHaveLength(openingCount);
    await p.page.evaluate(() => {
      window.fixture.switchVideo("third");
    });
    await p.pair(thirdSource, thirdTranslation);
    expect(p.posts).toHaveLength(openingCount + 1);
    expect(required(p.posts.at(-1), "last post").inputs).toEqual([
      { id: 0, text: thirdSource },
    ]);
    await worker.detach();
  });
});
