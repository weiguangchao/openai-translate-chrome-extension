import { defineConfig } from "@playwright/test";

const output = process.env.SUBLINE_E2E_OUTPUT_DIR ?? ".artifacts/e2e";

const isCi = Boolean(process.env.CI);

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  outputDir: `${output}/results`,
  workers: isCi ? 2 : 1,
  fullyParallel: isCi,
  retries: 0,
  forbidOnly: isCi,
  timeout: 30_000,
  expect: { timeout: 8000 },
  reporter: [
    ["list"],
    ["json", { outputFile: `${output}/report.json` }],
    ["html", { outputFolder: `${output}/report`, open: "never" }],
  ],
});
