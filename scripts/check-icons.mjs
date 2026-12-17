import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Resvg } from "@resvg/resvg-js";

import {
  ALPHA_UI_LOGO,
  ICON_VARIANTS,
  iconSource,
  iconSourceNames,
  renderIcons,
  toAlphaIndexHtml,
} from "./build-icons.mjs";

const output = await mkdtemp(path.join(tmpdir(), "subline-icons-"));

const checkVariant = async (variant) => {
  await renderIcons(variant, output);
  for (const size of [16, 32, 48, 128]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential PNG dimension checks
    const png = await readFile(path.join(output, "icons", `${size}.png`));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  const uiLogo = iconSource(variant, "ui");
  for (const sample of [
    {
      source: iconSource(variant, "16"),
      size: 16,
      maxInk: 0,
      gaps: [
        [5, 7, 13],
        [7, 9, 10],
        [8, 9, 10],
        [10, 7, 13],
        [4, 8, 9],
      ],
      cores: [
        [6, 9],
        [9, 9],
        [13, 4],
        [1, 8],
        [4, 10],
        [3, 11],
      ],
    },
    {
      source: uiLogo,
      size: 20,
      maxInk: 38,
      gaps: [
        [6, 8, 16],
        [12, 8, 16],
      ],
      cores: [],
    },
    {
      source: uiLogo,
      size: 24,
      maxInk: 38,
      gaps: [
        [7, 9, 19],
        [15, 9, 19],
      ],
      cores: [],
    },
    {
      source: uiLogo,
      size: 30,
      maxInk: 38,
      gaps: [
        [9, 12, 23],
        [19, 12, 23],
      ],
      cores: [],
    },
    {
      source: uiLogo,
      size: 40,
      maxInk: 38,
      gaps: [
        [12, 16, 31],
        [25, 16, 31],
      ],
      cores: [],
    },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential SVG sample checks
    const rawSvg = await readFile(sample.source, "utf-8");
    const svg = rawSvg.replace(/<rect\b[^>]*\/>/u, "");
    const { pixels } = new Resvg(svg, {
      fitTo: { mode: "width", value: sample.size },
    }).render();
    for (const [x, top, bottom] of sample.gaps) {
      for (let y = top; y < bottom; y += 1) {
        assert.ok(
          pixels[(y * sample.size + x) * 4 + 3] <= sample.maxInk,
          `${variant} ${sample.size}px counters and gaps must stay open`
        );
      }
    }
    for (const [x, y] of sample.cores) {
      assert.equal(
        pixels[(y * sample.size + x) * 4 + 3],
        255,
        `${variant} ${sample.size}px letters and dot must have opaque cores`
      );
    }
  }
};

try {
  await mkdir(path.join(output, "icons"));
  const [store, ...others] = ICON_VARIANTS;
  const storeNames = await iconSourceNames(store);
  for (const variant of others) {
    assert.deepEqual(
      // oxlint-disable-next-line no-await-in-loop -- sequential variant checks
      await iconSourceNames(variant),
      storeNames,
      `assets/icons/${variant} must hold the same SVG files as assets/icons/${store}`
    );
  }
  for (const variant of ICON_VARIANTS) {
    // oxlint-disable-next-line no-await-in-loop -- sequential variant renders share output directory
    await checkVariant(variant);
  }
  for (const mode of ["crispEdges", "optimizeSpeed"]) {
    for (const transform of [
      (svg) => svg.replace("<g ", `<g shape-rendering="${mode}" `),
      (svg) => svg.replace("<g ", `<g style="shape-rendering:${mode}" `),
      (svg) =>
        svg.replace(
          "</svg>",
          `<style>path{shape-rendering:${mode}}</style></svg>`
        ),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential rejection checks share output directory
      await assert.rejects(
        renderIcons(store, output, transform),
        /must use smooth curve rendering/u
      );
    }
  }
  const indexHtml = await readFile("index.html", "utf-8");
  const builtIndex = indexHtml.replace(
    'href="/logo-ui.svg"',
    'href="./logo-ui.svg"'
  );
  const alphaIndex = toAlphaIndexHtml(builtIndex);
  assert.ok(
    alphaIndex.includes(
      `<link rel="icon" type="image/svg+xml" href="./${ALPHA_UI_LOGO}" />`
    )
  );
  assert.ok(
    alphaIndex.includes('<meta name="theme-color" content="#df528c" />')
  );
  assert.ok(!alphaIndex.includes('href="./logo-ui.svg"'));
} finally {
  await rm(output, { recursive: true, force: true });
}

console.log(
  "Icon check passed: matching store and alpha sources, dimensions, readable gaps, opaque cores and smooth rendering modes."
);
