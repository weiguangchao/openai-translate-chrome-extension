import { expect, test } from "@playwright/test";

import { apiKey, required, source, translation, withPlayer } from "./harness";

test("youtube: provider errors render yellow subtitle error styling and recover once fixed", async ({}, info) => {
  await withPlayer(
    "youtube",
    info,
    async (p) => {
      await p.play();
      await expect.poll(() => p.posts.length).toBeGreaterThan(0);
      const post = required(
        p.posts.find((entry) =>
          entry.inputs.some((input) => input.text === source)
        ),
        "provider post"
      );
      post.released = true;
      post.status = 500;
      await post.route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: "Internal server error" } }),
      });
      await expect(p.translated).toHaveText("Provider request failed");
      await expect(p.translated).toBeVisible();
      await expect(p.translated).toHaveCSS("color", "rgb(255, 204, 0)");
      await expect(p.translated).toHaveCSS("font-size", "22px");
      await expect(p.original).toBeHidden();

      await p.settings({ apiKey: "e2e-invalid-key" });
      await expect(p.translated).toHaveText(
        "The API Key is invalid or expired."
      );
      await expect(p.translated).toHaveCSS("color", "rgb(255, 204, 0)");
      await expect(p.original).toBeHidden();
      expect(required(p.posts.at(-1), "last post").status).toBe(401);

      const beforeFix = p.posts.length;
      await p.settings({ apiKey });
      await expect.poll(() => p.posts.length).toBeGreaterThan(beforeFix);
      await p.release(beforeFix);
      await p.pair(source, translation);
    },
    { hold: true }
  );
});
