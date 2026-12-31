# Icon sources

`store/` holds the Chrome Web Store icons and `alpha/` holds the local development (`npm run build`) icons. Both directories hold the same files: `128.svg` is the approved D2-E player drawing, the 16, 32 and 48 px SVGs carry optical adjustments for small rasters, and `ui.svg` is the logo for the player, popup, settings and favicon. A shape change goes into both directories. Edit the sources, then run `npm run build:icons`. `npm run check` verifies the outputs.

The check cannot judge appearance. Review the PNGs of both variants at native resolution, with DPR 1 and DPR 2 captured separately (a 16 CSS px toolbar uses the 16 px asset at DPR 1 and the 32 px asset at DPR 2), and the UI SVG at 20, 24, 30 and 40 CSS px.
