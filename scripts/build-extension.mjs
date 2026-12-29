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
const LOCAL_NAME = `Subline · ${buildDate}`;
const alpha = process.argv.includes("--alpha");
const outDir = alpha ? "dist/dev" : "dist/prod";

await buildPages({
  build: { outDir },
  define: {
    __SUBLINE_BUILD_DATE__: alpha ? JSON.stringify(buildDate) : "undefined",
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
        plugins: alpha ? [alphaLogo] : [],
        target: "chrome120",
        minify: true,
      })
  ),
]);

if (alpha) {
  const manifest = JSON.parse(
    await readFile(`${outDir}/manifest.json`, "utf-8")
  );
  manifest.name = LOCAL_NAME;
  manifest.action.default_title = LOCAL_NAME;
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

console.log(
  `Chrome extension (${alpha ? LOCAL_NAME : "store"}) built in ${outDir}/`
);
