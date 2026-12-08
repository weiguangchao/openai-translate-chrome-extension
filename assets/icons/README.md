# Icon sources

`public/logo.svg` is the approved D1 drawing and the source of the 128 px icon; the 16, 32 and 48 px SVGs carry optical adjustments for small rasters. Edit those, then run `npm run build:icons`. `npm run check` verifies the outputs.

The check cannot judge appearance. Review the PNGs in both palettes at native resolution, with DPR 1 and DPR 2 captured separately (a 16 CSS px toolbar uses the 16 px asset at DPR 1 and the 32 px asset at DPR 2), and the UI SVG at 20, 24, 30 and 40 CSS px.
