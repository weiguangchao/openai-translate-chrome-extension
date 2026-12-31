import { readFile, writeFile } from "node:fs/promises";

import { build } from "esbuild";
import { build as buildPages } from "vite";

import {
  ALPHA_UI_LOGO,
  iconSource,
  renderIcons,
  toAlphaIndexHtml,
} from "./build-icons.mjs";

const builtAt = new Date();
const buildDate = [
  builtAt.getFullYear(),
  String(builtAt.getMonth() + 1).padStart(2, "0"),
  String(builtAt.getDate()).padStart(2, "0"),
].join("");
const TARGETS = {
  alpha: {
    name: `Subline · ${buildDate}`,
    outDir: "dist/dev",
    useAlphaAssets: true,
  },
  preview: {
    name: `Subline Preview · ${buildDate}`,
    outDir: "dist/preview",
    useAlphaAssets: true,
  },
  store: {
    name: "store",
    outDir: "dist/prod",
    useAlphaAssets: false,
  },
};
const selectTarget = () => {
  const isAlpha = process.argv.includes("--alpha");
  const isPreview = process.argv.includes("--preview");
  if (isAlpha && isPreview) {
    throw new Error("Pass either --alpha or --preview, not both.");
  }
  if (isPreview) {
    return TARGETS.preview;
  }
  if (isAlpha) {
    return TARGETS.alpha;
  }
  return TARGETS.store;
};
const target = selectTarget();
const { outDir, useAlphaAssets } = target;

await buildPages({
  build: { outDir },
  define: {
    __SUBLINE_BUILD_DATE__: useAlphaAssets
      ? JSON.stringify(buildDate)
      : "undefined",
  },
});

const alphaLogo = {
  name: "alpha-logo",
  setup(pluginBuild) {
    pluginBuild.onLoad(
      // oxlint-disable-next-line require-unicode-regexp -- esbuild runs filters in Go's regexp engine, which rejects the u flag
      { filter: /[\\/]public[\\/]logo-ui\.svg$/ },
      async () => ({
        contents: await readFile(iconSource("alpha", "ui"), "utf-8"),
        loader: "text",
      })
    );
  },
};

await Promise.all([
  build({
    entryPoints: ["src/extension/background.ts"],
    outfile: `${outDir}/background.js`,
    bundle: true,
    format: "esm",
    target: "chrome120",
    minify: true,
  }),
  ...[
    ["src/platforms/youtube/page.ts", "youtube-page.js"],
    ["src/platforms/youtube/content.ts", "youtube-content.js"],
    ["src/platforms/x/page.ts", "x-page.js"],
    ["src/platforms/x/content.ts", "x-content.js"],
  ].map(
    async ([entry, output]) =>
      await build({
        entryPoints: [entry],
        outfile: `${outDir}/${output}`,
        bundle: true,
        format: "iife",
        loader: { ".svg": "text" },
        plugins: useAlphaAssets ? [alphaLogo] : [],
        target: "chrome120",
        minify: true,
      })
  ),
]);

if (useAlphaAssets) {
  const manifest = JSON.parse(
    await readFile(`${outDir}/manifest.json`, "utf-8")
  );
  manifest.name = target.name;
  manifest.action.default_title = target.name;
  await writeFile(
    `${outDir}/manifest.json`,
    `${JSON.stringify(manifest, null, 2)}\n`
  );
  await renderIcons("alpha", outDir);
  await writeFile(
    `${outDir}/${ALPHA_UI_LOGO}`,
    await readFile(`${outDir}/logo-ui.svg`, "utf-8")
  );
  await writeFile(
    `${outDir}/index.html`,
    toAlphaIndexHtml(await readFile(`${outDir}/index.html`, "utf-8"))
  );
}

console.log(`Chrome extension (${target.name}) built in ${outDir}/`);
