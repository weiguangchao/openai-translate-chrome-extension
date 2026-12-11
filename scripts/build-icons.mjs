import { readFile, readdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

export const ICON_VARIANTS = ['store', 'alpha'];
export const ALPHA_UI_LOGO = 'logo-ui-alpha.svg';
const ALPHA_THEME_COLOR = '#df528c';

export function iconSource(variant, name) {
  return `assets/icons/${variant}/${name}.svg`;
}

export async function iconSourceNames(variant) {
  return (await readdir(`assets/icons/${variant}`))
    .filter((file) => file.endsWith('.svg'))
    .map((file) => file.slice(0, -4))
    .sort();
}

export function toAlphaIndexHtml(html) {
  const iconTag = '<link rel="icon" type="image/svg+xml" href="./logo-ui.svg" />';
  const themeTag = '<meta name="theme-color" content="#6554d9" />';
  if (!html.includes(iconTag)) throw new Error(`Expected ${iconTag} in built index.html.`);
  if (!html.includes(themeTag)) throw new Error(`Expected ${themeTag} in built index.html.`);
  return html
    .replace(iconTag, `<link rel="icon" type="image/svg+xml" href="./${ALPHA_UI_LOGO}" />`)
    .replace(themeTag, `<meta name="theme-color" content="${ALPHA_THEME_COLOR}" />`);
}

export async function renderIcons(
  variant = 'store',
  targetDir = 'public',
  transform = (svg) => svg,
) {
  const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
  for (const [size, output] of Object.entries(manifest.icons)) {
    const svg = transform(await readFile(iconSource(variant, size), 'utf8'));
    if (/crispEdges|optimizeSpeed/i.test(svg)) {
      throw new Error(`Icon ${size}px must use smooth curve rendering.`);
    }
    const png = new Resvg(svg, { fitTo: { mode: 'width', value: Number(size) } }).render().asPng();
    await writeFile(`${targetDir}/${output}`, png);
  }
  await writeFile(`${targetDir}/logo.svg`, await readFile(iconSource(variant, '128'), 'utf8'));
  await writeFile(`${targetDir}/logo-ui.svg`, await readFile(iconSource(variant, 'ui'), 'utf8'));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await renderIcons();
  console.log('Chrome icons rendered from the store SVG sources.');
}
