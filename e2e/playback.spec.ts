import { expect, test } from "@playwright/test";

import { MICROSOFT_ORIGIN } from "../src/shared/settings";
import { providerUrl, source, translation, withPlayer } from "./harness";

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
