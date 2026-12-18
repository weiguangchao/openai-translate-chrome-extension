import { defineConfig } from "oxfmt";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...(ultracite.ignorePatterns ?? []),
    ".artifacts",
    "tests/verify-chromium-performance/fixtures/traces/**",
    "tests/debug-chromium/fixtures/**",
  ],
});
