import { expect, test } from "@playwright/test";

import {
  longCaptionParts,
  longTranslations,
} from "../tests/fixtures/long-caption";
import { required, source, translation, withPlayer } from "./harness";

test("youtube: bilingual captions share one fitted background", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    const background = p.overlay.locator(".stack");
    await expect(background).toBeHidden();
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    await expect(background).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0.8)"
    );
    await expect(background).toHaveCSS("backdrop-filter", "blur(1px)");
    await expect(background).toHaveCSS(
      "box-shadow",
      "rgba(255, 255, 255, 0.04) 0px 0px 0px 1px inset"
    );
    await expect(background).toHaveCSS("gap", "2px");
    await expect(background).toHaveCSS("padding", "6px 16px");
    await expect(p.original).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(p.translated).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)"
    );
    const padding = await background.evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        x:
          Number(style.paddingLeft.slice(0, -2)) +
          Number(style.paddingRight.slice(0, -2)),
        y:
          Number(style.paddingTop.slice(0, -2)) +
          Number(style.paddingBottom.slice(0, -2)),
      };
    });
    const original = required(await p.original.boundingBox(), "original box");
    const translated = required(
      await p.translated.boundingBox(),
      "translated box"
    );
    const box = required(await background.boundingBox(), "background box");
    expect(translated.y - original.y - original.height).toBeCloseTo(2);
    expect(box.width).toBeCloseTo(
      Math.max(original.width, translated.width) + padding.x,
      0
    );
    expect(box.height).toBeCloseTo(
      original.height + translated.height + 2 + padding.y,
      0
    );

    await p.page.locator("#player").evaluate((node) => {
      node.style.height = "900px";
      const chrome = document.createElement("div");
      chrome.className = "ytp-chrome-bottom";
      chrome.style.cssText =
        "position:absolute;left:0;right:0;bottom:0;height:59px;";
      const progress = document.createElement("div");
      progress.className = "ytp-progress-bar-container";
      progress.style.cssText =
        "position:absolute;left:12px;right:12px;bottom:56px;height:6px;";
      chrome.append(progress);
      node.append(chrome);
    });
    const gapAboveProgressBar = async () => {
      const progressBox = required(
        await p.page.locator(".ytp-progress-bar-container").boundingBox(),
        "progress bar box"
      );
      const stackBox = required(await background.boundingBox(), "stack box");
      return Math.round(progressBox.y - (stackBox.y + stackBox.height));
    };
    await expect.poll(gapAboveProgressBar).toBe(16);

    await p.page.locator("#player").evaluate((node) => {
      const chrome = node.querySelector<HTMLElement>(".ytp-chrome-bottom");
      const progress = node.querySelector<HTMLElement>(
        ".ytp-progress-bar-container"
      );
      if (chrome && progress) {
        chrome.style.height = "75px";
        progress.style.bottom = "72px";
      }
    });
    await expect.poll(gapAboveProgressBar).toBe(16);

    await p.page.locator("#player").evaluate((node) => {
      node.classList.add("ytp-autohide");
    });
    await expect
      .poll(async () => {
        const playerBox = required(
          await p.page.locator("#player").boundingBox(),
          "player box"
        );
        const stackBox = required(await background.boundingBox(), "stack box");
        return Math.round(
          playerBox.y + playerBox.height - (stackBox.y + stackBox.height)
        );
      })
      .toBe(18);

    await p.settings({ translationOnly: true });
    await expect(p.original).toBeHidden();
    await expect(p.translated).toBeVisible();
    await expect
      .poll(
        async () =>
          required(await background.boundingBox(), "background box").height
      )
      .toBeCloseTo(translated.height + padding.y, 0);
    await p.seek(20);
    await expect(p.original).toBeHidden();
    await expect(p.translated).toBeHidden();
    await expect(background).toBeHidden();
  });
});

test("x: captions resize with a small player without losing text", async ({}, info) => {
  await withPlayer(
    "x",
    info,
    async (p) => {
      await p.settings({
        original: { size: 24, color: "#FFFFFF" },
        translation: { size: 22, color: "#FFFFFF" },
      });
      await p.seek(36);
      await p.play();
      await p.pair(longCaptionParts[0], longTranslations[0]);
      await p.pause();
      const background = p.overlay.locator(".stack");
      await expect(p.original).toHaveCSS("font-size", "24px");
      await p.page.locator("#player").evaluate((node) => {
        node.style.width = "400px";
        node.style.height = "225px";
      });
      await expect(p.original).toHaveCSS("font-size", "15px");
      await expect(p.translated).toHaveCSS("font-size", "14px");
      await expect(background).toHaveCSS("gap", "1.25px");
      await expect(background).toHaveCSS("padding", "3.75px 10px");
      await p.pair(longCaptionParts[0], longTranslations[0]);
      const player = required(
        await p.page.locator("#player").boundingBox(),
        "player box"
      );
      const box = required(await background.boundingBox(), "background box");
      expect(box.height).toBeLessThan(player.height / 2);
      expect(box.x).toBeGreaterThanOrEqual(player.x);
      expect(box.x + box.width).toBeLessThanOrEqual(player.x + player.width);
      await p.page
        .getByRole("button", { name: "Fullscreen fixture", exact: true })
        .click();
      await expect(p.original).toHaveCSS("font-size", "24px");
      await expect(p.translated).toHaveCSS("font-size", "22px");
      await p.page.evaluate(async () => {
        await document.exitFullscreen();
      });
      await expect(p.original).toHaveCSS("font-size", "15px");
    },
    { long: true }
  );
});
