---
name: setup-headless-chromium
description: Launch isolated Chromium (headed by default, or --headless) with Subline for browser checks. Use only when the user asks for a real-browser check.
---

# Isolated Chromium setup

```bash
npm run build
node --input-type=module -e 'import { chromium } from "playwright"; console.log(chromium.executablePath())'
python3 .agents/skills/setup-headless-chromium/scripts/launch.py --browser "/path/to/Chromium" --extension "$PWD/dist/dev" --output "$PWD/.artifacts/headless-check" --provider openai --provider-env FILE --background
```

`launch.py --help` explains the options. Headed mode (`--headed`) is the default and automatically starts `Xvfb` on Linux when `DISPLAY` and `WAYLAND_DISPLAY` are unset; pass `--headless` for `--headless=new`. Pass the printed `session.json` to every `live.py` command ([debug](../debug-chromium/SKILL.md)). On failure read `chromium.log` and `session.json` before changing anything.

- Use only Providers the developer authorized. FILE is the main checkout's private `.env` (`OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_API_KEY`). Find it with the command below; use it in place, never copy, print or change it, and keep keys out of arguments, builds and evidence.
- Never grant extra origins, write extension storage or change the production manifest to get past a failed setup.
- On Linux `No usable sandbox!`, apply the executable-specific AppArmor `userns` rule from `.github/workflows/verify.yml`; never use `--no-sandbox`, disable restrictions globally or overwrite existing rules. Remove rules you created after shutdown.

```sh
{ git rev-parse --show-toplevel; git worktree list --porcelain | sed -n 's/^worktree //p'; } | while read -r d; do [ -f "$d/.env" ] && echo "$d/.env" && break; done
```

## Cleanup

Close task tabs, stop the holder, then `kill -TERM` the `launcher_pid` from `session.json`, never by process name. Remove secret bootstrap files and leave other browsers alone.
