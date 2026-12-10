---
name: debug-chromium
description: Debug Subline on real YouTube/X pages and traces through one Chromium session. Use only when the user asks for a real-browser check.
---

# Debug Chromium

`npm run verify` covers functional behavior; this skill is for real sites and traces. Launch with [setup](../setup-headless-chromium/SKILL.md), then:

```bash
npm run build
python3 .agents/skills/debug-chromium/scripts/live.py start --launch-session .artifacts/headless-check/session.json
python3 .agents/skills/debug-chromium/scripts/live.py open "URL" --trace --session SESSION --launch-session .artifacts/headless-check/session.json
python3 .agents/skills/debug-chromium/scripts/live.py do TAB '{"action":"media","play":true,"captions":"en"}' --session SESSION --launch-session .artifacts/headless-check/session.json
```

`live.py --help`, `do --help` and `run --help` list commands, actions and caption codes. After source changes run `npm run build` and `live.py reload`.

- Use isolated Chromium from setup (headed by default; pass `--headless` when needed). Connect to personal Chrome (`--existing-browser`) only when the user explicitly asks; if isolated setup fails, report it instead of falling back.
- When delegating browser work, put these browser rules and the session path in the brief; children do not inherit them.
- Drive the browser only through `live.py`: no other DevTools connection, browser-automation MCP server or injected extension code. Use only task-owned sessions and tabs.
- Preserve failures and screenshots; sanitize logs before sharing.
- Finish with `close TAB`, `stop --session SESSION`, then [launcher cleanup](../setup-headless-chromium/SKILL.md#cleanup).
