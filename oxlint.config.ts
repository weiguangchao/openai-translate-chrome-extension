import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import playwright from "ultracite/oxlint/playwright";
import react from "ultracite/oxlint/react";
import vitest from "ultracite/oxlint/vitest";

export default defineConfig({
  env: {
    browser: true,
  },
  extends: [core, react, vitest, playwright],
  ignorePatterns: [
    ".artifacts/**",
    "tests/verify-chromium-performance/fixtures/traces/**",
    "tests/debug-chromium/fixtures/**",
  ],
  options: {
    typeAware: true,
  },
  overrides: [
    {
      files: ["**/*.{js,jsx,cjs,mjs}"],
      rules: {
        "typescript/no-implied-eval": "off",
        "typescript/no-unsafe-argument": "off",
        "typescript/no-unsafe-assignment": "off",
        "typescript/no-unsafe-call": "off",
        "typescript/no-unsafe-member-access": "off",
        "typescript/no-unsafe-return": "off",
        "typescript/prefer-promise-reject-errors": "off",
        "typescript/prefer-readonly": "off",
        "typescript/strict-boolean-expressions": "off",
        "typescript/strict-void-return": "off",
        "typescript/use-unknown-in-catch-callback-variable": "off",
      },
    },
    {
      files: ["e2e/**/*.spec.ts"],
      plugins: ["vitest"],
      rules: {
        "vitest/consistent-test-filename": "off",
      },
    },
  ],
});
