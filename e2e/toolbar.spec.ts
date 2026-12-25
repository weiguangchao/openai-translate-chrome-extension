import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import { withPlayer } from "./harness";

test("youtube: the player logo follows the native toolbar and its lifecycle", async ({}, info) => {
  await withPlayer("youtube", info, async (p) => {
    const fixture = await readFile("e2e/fixtures/toolbar.html", "utf-8");
    await p.page.evaluate((html) => {
      const controls = document.createElement("div");
      controls.innerHTML = html;
      document.body.append(controls);
      const template =
        document.querySelector<HTMLTemplateElement>("#youtube-toolbar");
      const target = document.querySelector("#player");
      if (!template || !target) {
        throw new Error("Missing toolbar fixture");
      }
      target.append(template.content.cloneNode(true));
    }, fixture);
    const player = p.page.locator("#player");
    const logo = player.getByRole("img", { name: "Subline", exact: true });
    await expect(logo).toBeVisible();
    await expect(logo).toHaveCount(1);
    await expect
      .poll(
        async () =>
          await logo
            .locator("img")
            .evaluate(
              (image: HTMLImageElement) =>
                image.complete && image.naturalWidth > 0
            )
      )
      .toBe(true);
    const measurements = async () =>
      await logo.evaluate((host) => {
        const parent = host.parentElement;
        const native = parent?.querySelector("button");
        const mark = host.shadowRoot
          ?.querySelector("img")
          ?.getBoundingClientRect();
        if (!parent || !native || !mark) {
          throw new Error("Missing toolbar logo elements");
        }
        const slot = host.getBoundingClientRect();
        const button = native.getBoundingClientRect();
        return {
          first: parent.firstElementChild === host,
          size: mark.width,
          width: slot.width,
          center: slot.y + slot.height / 2,
          buttonCenter: button.y + button.height / 2,
        };
      });
    const initial = await measurements();
    expect(initial.first).toBe(true);
    expect(initial.size).toBeCloseTo(18.333, 1);
    expect(initial.width).toBe(36);
    expect(initial.center).toBe(initial.buttonCenter);
    await p.page.locator(".toolbar").evaluate((toolbar) => {
      toolbar.querySelector("[data-subline-logo]")?.remove();
      toolbar.replaceWith(toolbar.cloneNode(true));
    });
    await expect(logo).toBeVisible();
    await expect(logo).toHaveCount(1);
    await p.page.locator(".toolbar button").evaluateAll((buttons) => {
      for (const button of buttons) {
        if (button instanceof HTMLElement) {
          button.style.width = "48px";
          button.style.height = "48px";
        }
        const svg = button.querySelector("svg");
        if (svg) {
          svg.style.width = "40px";
          svg.style.height = "32px";
        }
      }
    });
    await expect
      .poll(async () => {
        const current = await measurements();
        return current.width;
      })
      .toBe(48);
    const resized = await measurements();
    expect(resized.size).toBeCloseTo(26.667, 1);
    await p.page.evaluate(() => document.querySelector(".toolbar")?.remove());
    await expect(logo).toHaveCount(0);
  });
});
