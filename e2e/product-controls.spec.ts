import { expect, test } from "@playwright/test";

import { STORAGE_KEY } from "../src/shared/settings";
import { source, translation, withPlayer } from "./harness";

test("youtube: popup follows captions, quick controls, and active tabs", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    await p.settingsPage.reload();
    const status = p.settingsPage.getByRole("status", { name: "Page status" });
    await expect(status).toHaveText("Showing bilingual subtitles");
    await p.settingsPage.getByText("Model and usage", { exact: true }).click();
    await expect(p.settingsPage.locator(".popup-model-id")).toHaveText(
      "e2e-fixed-model"
    );
    await expect(p.settingsPage.locator(".popup-usage")).toBeVisible();
    const translationOnly = p.settingsPage.getByRole("radio", {
      name: "Translation only",
      exact: true,
    });
    const enabled = p.settingsPage.getByRole("switch", {
      name: "Enable subtitles",
    });
    await translationOnly.click();
    await expect(translationOnly).toBeChecked();
    await expect(p.original).toBeHidden();
    await expect(p.translated).toHaveText(translation);
    await expect(status).toHaveText("Showing translated subtitles");
    await enabled.click();
    await expect(p.overlay).toHaveCount(0);
    await expect(status).toHaveText("Subtitles are off");
    await enabled.click();
    await expect(p.translated).toHaveText(translation);
    await expect(status).toHaveText("Showing translated subtitles");
    const bilingual = p.settingsPage.getByRole("radio", {
      name: "Bilingual",
      exact: true,
    });
    await bilingual.click();
    await p.pair(source, translation);
    await expect(status).toHaveText("Showing bilingual subtitles");
    const elsewhere = await p.context.newPage();
    await elsewhere.goto("https://example.org/");
    await expect(status).toHaveText("Subtitles are not supported on this page");
    await p.page.bringToFront();
    await expect(status).toHaveText("Showing bilingual subtitles");
    await elsewhere.close();
    const posts = p.posts.length;
    await p.seek(20);
    await expect(status).toHaveText("Waiting for captions");
    expect(p.posts).toHaveLength(posts);
  });
});

test("x: popup tracks status and reuses an existing settings tab with unsaved draft", async ({}, info) => {
  await withPlayer("x", info, async (p) => {
    await p.play();
    await p.pair(source, translation);
    await p.pause();
    await p.settingsPage.reload();
    const status = p.settingsPage.getByRole("status", { name: "Page status" });
    await expect(status).toHaveText("Showing bilingual subtitles");
    await p.settingsPage.evaluate(async (key) => {
      const values: Record<string, unknown> =
        await chrome.storage.local.get(key);
      const stored = values[key];
      const base = stored !== null && typeof stored === "object" ? stored : {};
      await chrome.storage.local.set({
        [key]: { ...base, providerConsent: "" },
      });
    }, STORAGE_KEY);

    const settings = await p.context.newPage();
    await settings.goto(`chrome-extension://${p.extensionId}/index.html`);
    const nextLanguage =
      (await settings.locator("#target-language").inputValue()) === "en"
        ? "ko"
        : "en";
    await settings.locator("#target-language").selectOption(nextLanguage);
    await settings.evaluate(() => {
      document.documentElement.dataset.draftVisit = "preserved";
    });
    await p.settingsPage.goto(
      `chrome-extension://${p.extensionId}/popup.html?ui=en`
    );
    const count = p.context.pages().length;
    await p.settingsPage
      .getByRole("button", { name: "Review caption data consent" })
      .click();
    await expect(settings).toHaveURL(/#service$/u);
    await expect(settings.getByRole("heading", { level: 1 })).toHaveText(
      "Translation service"
    );
    expect(
      await settings.evaluate(() => document.documentElement.dataset.draftVisit)
    ).toBe("preserved");
    expect(p.context.pages()).toHaveLength(count);
    await settings
      .getByRole("button", { name: "General", exact: true })
      .click();
    await expect(settings.locator("#target-language")).toHaveValue(
      nextLanguage
    );
    await expect(
      settings.getByRole("button", { name: "Save changes" })
    ).toBeEnabled();
  });
});
