---
name: verify-chromium-performance
description: Measure or compare Subline playback in Chromium on request.
---

# Verify performance

Launch with [setup](../setup-headless-chromium/SKILL.md) and start a [debug](../debug-chromium/SKILL.md) holder. Copy `checks/playback-plan.json`, keep the requested cases and replace unavailable URLs or seeks, then:

```bash
python3 .agents/skills/debug-chromium/scripts/measure.py PLAN.json --build current=dist/dev --loaded dist/dev --output RESULTS --session SESSION --launch-session .artifacts/headless-check/session.json
python3 .agents/skills/debug-chromium/scripts/report.py RESULTS
```

- Report metrics only from `measure.py` output, never from hand-driven `live.py` traces. `measure.py` saves the results table as `RESULTS/report.md` and displayed subtitle pairs as `RESULTS/translation-samples.json`; `report.py RESULTS` recomputes the table. Put that table and its notes, unchanged, in every reply with results, including interim ones, and name the platforms, Providers and builds measured.
- To fill the translation accuracy column, read `RESULTS/translation-samples.json`, judge the displayed translations against their source captions on a 1–10 scale, and record scores with `python3 .agents/skills/debug-chromium/scripts/report.py RESULTS --score PLATFORM=SCORE [--build BUILD] [--note PLATFORM=TEXT]` (saved to `RESULTS/translation-quality.json` and reflected in `RESULTS/report.md`).
- Invalid runs stop for inspection. Preserve them, never raise timeouts or weaken validity checks, and resume with `--resume`.
- YouTube can refuse playback on some networks (`LOGIN_REQUIRED`, or HTTP 200 with a stream-protection rejection, especially in `--headless` mode). Prefer default headed setup, measure X, or switch networks. A fresh X profile starts with subtitles off; the plan's `captions` turns them on.
- Check screenshots or the `overlay` action for occlusion by login or reply panels; never hide page elements with CSS to pass.
