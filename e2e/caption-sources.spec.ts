import { expect, test } from "@playwright/test";

import { subtitleDisplayLength } from "../src/shared/segmenter";
import { captionDisplayLimit } from "../src/shared/tuning";
import {
  asrSource,
  asrTranslation,
  createDeferred,
  japaneseSource,
  japaneseTranslation,
  koreanSource,
  koreanTranslation,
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
      for (const [index, post] of p.posts.entries()) {
        expect(post.body).toMatchObject({
          model: "e2e-fixed-model",
          stream: false,
        });
        expect(post.body).not.toHaveProperty("response_format");
        expect(post.body.messages).toEqual([
          { role: "system", content: expect.any(String) },
          {
            role: "user",
            content: `Translate to Simplified Chinese:\n\n[[p0]]\n${[source, nextSource][index]}\n[[source_end]]`,
          },
        ]);
      }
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
      for (const [language, original, translated] of [
        ["ja", japaneseSource, japaneseTranslation],
        ["ko", koreanSource, koreanTranslation],
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- sequential language switch checks
        await p.page.evaluate((lang) => {
          window.fixture.select(lang, "asr");
        }, language);
        // oxlint-disable-next-line no-await-in-loop -- sequential language pair assertions
        await p.pair(original, translated);
        const posts = p.posts.filter((post) =>
          post.inputs.some((input) => input.text === original)
        );
        expect(posts).toHaveLength(1);
        expect(posts[0].body.messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: "system",
              content: expect.stringMatching(
                "^You are a professional native Simplified Chinese translator[.]"
              ),
            }),
          ])
        );
      }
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
      await expect(p.translated).toHaveCSS("color", "rgb(255, 204, 0)");
      await expect(p.translated).toHaveCSS("font-size", "22px");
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
      expect(
        p.downloads.some((request) =>
          new URL(request.url).searchParams.has("tlang")
        )
      ).toBe(false);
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

test("x: Japanese and unpunctuated Chinese captions stay segmented near current dialogue", async ({}, info) => {
  await withPlayer("x", info, async (p) => {
    await p.settings({ targetLanguage: "ja" });
    await p.page.route(
      "https://video.twimg.com/e2e/first/subs/ja-asr.vtt",
      async (route) => {
        await route.fulfill({
          contentType: "text/vtt",
          headers: { "access-control-allow-origin": "*" },
          path: "tests/fixtures/japanese-captions.vtt",
        });
      }
    );
    await p.page.evaluate(() => {
      window.fixture.select("ja", "asr");
    });
    await p.seek(7);
    await expect(p.original).toHaveText(
      "なんか男の子の部屋なんて来たことないからさ触るなよぉ!!"
    );
    expect(
      subtitleDisplayLength(
        required(await p.original.textContent(), "original text")
      )
    ).toBeLessThanOrEqual(captionDisplayLimit);
    await p.seek(31);
    await expect(p.original).toContainText("小五郎ちゃん");
    await expect(p.original).not.toContainText("触るなよぉ!!");
    await expect(p.translated).toBeHidden();
    expect(p.posts).toEqual([]);

    const first =
      "会的会议现场马云当场怒怼秘书长不会讲话一句话便让整个会场的气";
    const second = "氛瞬间变得尴尬和紧张关键时刻蔡崇信迅速站出来救场仅";
    await p.settings({ targetLanguage: "zh-CN" });
    await p.page.route(
      "https://video.twimg.com/e2e/first/subs/zh-CN.vtt",
      async (route) => {
        await route.fulfill({
          contentType: "text/vtt",
          headers: { "access-control-allow-origin": "*" },
          body: `WEBVTT\n\n00:00:00.000 --> 00:00:04.000\n${first}\n\n00:00:04.000 --> 00:00:08.000\n${second}\n`,
        });
      }
    );
    await p.seek(1);
    await p.page.evaluate(() => {
      window.fixture.select("zh-CN");
    });
    await expect(p.original).toContainText("会的会议现场");
    await expect(p.original).not.toHaveText(first + second);
    await p.seek(6);
    await expect(p.original).toContainText("气氛");
    await expect(p.translated).toBeHidden();
    expect(p.posts).toEqual([]);
  });
});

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
      await p.page.waitForTimeout(1000);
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
    const placement = await p.page.evaluate(async () => {
      const misplaced: string[] = [];
      let shown = 0;
      const end = performance.now() + 300;
      while (performance.now() < end) {
        // oxlint-disable-next-line no-await-in-loop, promise/avoid-new -- sequential frame sampling via requestAnimationFrame
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
        const videoElement = document.querySelector("video");
        if (!videoElement) {
          throw new Error("Missing video element");
        }
        const area = videoElement.getBoundingClientRect();
        const host = document.querySelector("[data-subline-overlay]");
        for (const line of host?.shadowRoot?.querySelectorAll<HTMLElement>(
          ".line"
        ) ?? []) {
          if (line.hidden !== false) {
            continue;
          }
          shown += 1;
          const box = line.getBoundingClientRect();
          if (
            box.left < area.left ||
            box.right > area.right ||
            box.top < area.top + area.height / 2 ||
            box.bottom > area.bottom
          ) {
            misplaced.push(`${line.className} at ${Math.round(box.top)}`);
          }
        }
      }
      return { shown, misplaced: [...new Set(misplaced)] };
    });
    expect(placement.shown).toBeGreaterThan(0);
    expect(
      placement.misplaced,
      "Fullscreen captions stay in the lower video area"
    ).toEqual([]);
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

test("youtube: failed downloads and unavailable tracks restore website captions and recover", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    let failures = 0;
    await p.page.route("**/api/timedtext*", async (route) => {
      failures += 1;
      await route.fulfill({ status: 403, body: "Caption track unavailable" });
    });
    await p.page.evaluate((text) => {
      window.fixture.native(text);
      window.fixture.select("en", "asr");
    }, asrSource);
    await expect.poll(() => failures).toBe(1);
    await expect(p.translated).toBeHidden();
    await expectNativeHidden(p, false);
    expect(
      await p.page
        .locator("video")
        .evaluate((video) => video.classList.contains("subline-native"))
    ).toBe(false);
    await p.page.bringToFront();
    await p.settingsPage.reload();
    await expect(
      p.settingsPage.locator('[data-status="source-error"]')
    ).toHaveText("Caption track failed to load; website captions restored");
    await p.page.unroute("**/api/timedtext*");
    await p.page.evaluate(() => {
      interface PlayerWithResponse extends HTMLElement {
        getPlayerResponse: () => {
          captions: {
            playerCaptionsTracklistRenderer: {
              captionTracks: { baseUrl?: string }[];
            };
          };
        };
      }
      // oxlint-disable-next-line unicorn/consistent-function-scoping -- must stay inside page.evaluate callback
      const isPlayerWithResponse = (
        node: Element | null
      ): node is PlayerWithResponse =>
        node instanceof HTMLElement &&
        "getPlayerResponse" in node &&
        typeof node.getPlayerResponse === "function";
      const player = document.querySelector(".html5-video-player");
      if (!isPlayerWithResponse(player)) {
        throw new Error("Missing YouTube player");
      }
      const read = player.getPlayerResponse.bind(player);
      player.getPlayerResponse = () => {
        const response = read();
        for (const track of response.captions.playerCaptionsTracklistRenderer
          .captionTracks) {
          if (player.dataset.hideUrls === "true") {
            delete track.baseUrl;
          } else {
            track.baseUrl = `${track.baseUrl ?? ""}&signature=fresh`;
          }
        }
        return response;
      };
    });
    await p.play();
    await p.pair(asrSource, asrTranslation);
    await expectNativeHidden(p, true);

    await p.pause();
    let started = false;
    const { promise: ready, resolve: release } = createDeferred();
    await p.page.route("**/api/timedtext*", async (route) => {
      started = true;
      await ready;
      await route.fallback();
    });
    await p.page.evaluate(() => {
      const player = document.querySelector<HTMLElement>(".html5-video-player");
      if (!player) {
        throw new Error("Missing YouTube player");
      }
      player.dataset.hideUrls = "true";
      window.fixture.select("ja", "asr");
    });
    await expectNativeHidden(p, false);
    await p.page.bringToFront();
    await p.settingsPage.reload();
    await expect(
      p.settingsPage.locator('[data-status="source-unavailable"]')
    ).toBeVisible();
    await p.page.evaluate(() => {
      const player = document.querySelector<HTMLElement>(".html5-video-player");
      if (!player) {
        throw new Error("Missing YouTube player");
      }
      delete player.dataset.hideUrls;
    });
    await expect.poll(() => started).toBe(true);
    await expectNativeHidden(p, true);
    await p.settingsPage.reload();
    await expect(
      p.settingsPage.locator('[data-status="waiting"]')
    ).toBeVisible();
    release();
    await p.play();
    await p.pair(japaneseSource, japaneseTranslation);
  });
});

test("youtube: advertisements and CC toggles retain source and pick up track changes after an ad", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    const downloaded = p.downloads.length;
    for (const reason of ["ad", "cc"]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential ad/cc toggle interactions
      await p.page.evaluate((kind) => {
        const player = document.querySelector(".html5-video-player");
        if (!player) {
          throw new Error("Missing YouTube player");
        }
        if (kind === "ad") {
          player.classList.add("ad-showing");
        } else {
          const button = document.createElement("button");
          button.className = "ytp-subtitles-button";
          button.setAttribute("aria-pressed", "false");
          player.append(button);
        }
      }, reason);
      // oxlint-disable-next-line no-await-in-loop -- sequential visibility check
      await expect(p.translated).toBeHidden();
      // oxlint-disable-next-line no-await-in-loop -- sequential settling delay
      await p.page.waitForTimeout(800);
      expect(p.downloads).toHaveLength(downloaded);
      // oxlint-disable-next-line no-await-in-loop -- sequential ad/cc restore interactions
      await p.page.evaluate((kind) => {
        const player = document.querySelector(".html5-video-player");
        if (!player) {
          throw new Error("Missing YouTube player");
        }
        if (kind === "ad") {
          player.classList.remove("ad-showing");
        } else {
          player.querySelector(".ytp-subtitles-button")?.remove();
        }
      }, reason);
      // oxlint-disable-next-line no-await-in-loop -- sequential pair verification
      await p.pair(source, translation);
      expect(p.downloads).toHaveLength(downloaded);
    }

    await p.page.evaluate(() => {
      document
        .querySelector(".html5-video-player")
        ?.classList.add("ad-showing");
      window.fixture.select("ja", "asr");
    });
    await expect(p.translated).toBeHidden();
    await p.page.waitForTimeout(800);
    const beforeFrames = await p.frames();
    const before = beforeFrames.length;
    await p.page.evaluate(() => {
      document
        .querySelector(".html5-video-player")
        ?.classList.remove("ad-showing");
      document.querySelector("video")?.dispatchEvent(new Event("timeupdate"));
    });
    await p.play();
    await p.pair(japaneseSource, japaneseTranslation);
    const afterFrames = await p.frames();
    const shown = afterFrames
      .slice(before)
      .filter((frame) => frame.original !== "");
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.every((frame) => frame.original === japaneseSource)).toBe(
      true
    );
  });
});
