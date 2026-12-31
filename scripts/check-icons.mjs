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

const pixel = (pixels, size, x, y) => {
  const offset = (y * size + x) * 4;
  return {
    r: pixels[offset],
    g: pixels[offset + 1],
    b: pixels[offset + 2],
    a: pixels[offset + 3],
  };
};

const luminance = ({ r, g, b }) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

const rowPeakLuminance = (pixels, size, y, startX, endX) => {
  let peak = 0;
  for (let x = startX; x <= endX; x += 1) {
    peak = Math.max(peak, luminance(pixel(pixels, size, x, y)));
  }
  return peak;
};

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
      playCore: [8, 5],
      screenBg: [3, 5],
      dockBg: [3, 13],
      progressRow: 10,
      sourceRow: 12,
      gapRow: 13,
      translationRow: 14,
      subSpan: [4, 11],
    },
    {
      source: iconSource(variant, "32"),
      size: 32,
      playCore: [16, 13],
      screenBg: [6, 12],
      dockBg: [5, 27],
      progressRow: 23,
      sourceRow: 26,
      gapRow: 27,
      translationRow: 29,
      subSpan: [8, 23],
    },
    {
      source: uiLogo,
      size: 20,
      playCore: [10, 8],
      screenBg: [4, 7],
      dockBg: [3, 17],
      progressRow: 15,
      sourceRow: 16,
      gapRow: 17,
      translationRow: 18,
      subSpan: [5, 14],
    },
    {
      source: uiLogo,
      size: 24,
      playCore: [12, 10],
      screenBg: [5, 9],
      dockBg: [4, 21],
      progressRow: 18,
      sourceRow: 19,
      gapRow: 20,
      translationRow: 22,
      subSpan: [6, 17],
    },
    {
      source: uiLogo,
      size: 30,
      playCore: [15, 12],
      screenBg: [6, 11],
      dockBg: [5, 26],
      progressRow: 22,
      sourceRow: 24,
      gapRow: 26,
      translationRow: 27,
      subSpan: [8, 21],
    },
    {
      source: uiLogo,
      size: 40,
      playCore: [20, 17],
      screenBg: [8, 14],
      dockBg: [6, 35],
      progressRow: 30,
      sourceRow: 33,
      gapRow: 35,
      translationRow: 37,
      subSpan: [10, 29],
    },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential SVG sample checks
    const svg = await readFile(sample.source, "utf-8");
    const { pixels } = new Resvg(svg, {
      fitTo: { mode: "width", value: sample.size },
    }).render();
    const core = pixel(pixels, sample.size, ...sample.playCore);
    assert.ok(
      core.a === 255 && core.r >= 245 && core.g >= 245 && core.b >= 245,
      `${variant} ${sample.size}px play button must have an opaque white core`
    );
    const screenLum = luminance(pixel(pixels, sample.size, ...sample.screenBg));
    const dockLum = luminance(pixel(pixels, sample.size, ...sample.dockBg));
    assert.ok(
      screenLum > dockLum + 25,
      `${variant} ${sample.size}px screen must stay brighter than the subtitle dock`
    );
    const activeProgress = luminance(
      pixel(
        pixels,
        sample.size,
        Math.round(sample.size * 0.3),
        sample.progressRow
      )
    );
    const trackProgress = luminance(
      pixel(
        pixels,
        sample.size,
        Math.round(sample.size * 0.8),
        sample.progressRow
      )
    );
    assert.ok(
      activeProgress > trackProgress + 40,
      `${variant} ${sample.size}px active progress bar must stand out from the track`
    );
    const sourceLum = rowPeakLuminance(
      pixels,
      sample.size,
      sample.sourceRow,
      ...sample.subSpan
    );
    const gapLum = rowPeakLuminance(
      pixels,
      sample.size,
      sample.gapRow,
      ...sample.subSpan
    );
    const translationLum = rowPeakLuminance(
      pixels,
      sample.size,
      sample.translationRow,
      ...sample.subSpan
    );
    assert.ok(
      translationLum > sourceLum + 20,
      `${variant} ${sample.size}px translation subtitle line must be brighter than the source line`
    );
    assert.ok(
      gapLum < sourceLum - 10 && gapLum < translationLum - 40,
      `${variant} ${sample.size}px subtitle lines must keep a visible gap between them`
    );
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
  "Icon check passed: matching store and alpha sources, dimensions, readable play/progress/subtitle contrast and smooth rendering modes."
);
