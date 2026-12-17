import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...(ultracite.ignorePatterns ?? []),
    ".artifacts",
    ".agents/skills/principle-boundary-discipline/**",
    ".agents/skills/principle-type-system-discipline/**",
    ".agents/skills/typescript-best-practices/**",
    "tests/verify-chromium-performance/fixtures/traces/**",
    "tests/debug-chromium/fixtures/**",
  ],
});
