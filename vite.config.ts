import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

import { domTestProjects, testInclude } from "./scripts/test-projects";

export default defineConfig({
  plugins: [react()],
  base: "./",
  define: { __SUBLINE_BUILD_DATE__: "undefined" },
  build: {
    rollupOptions: { input: { options: "index.html", popup: "popup.html" } },
  },
  test: {
    // oxlint-disable-next-line strict-boolean-expressions -- keep the runner setting text that scripts/check-policy.mjs compares across commits
    maxWorkers: process.env.CI ? 4 : 1,
    testTimeout: 15_000,
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: testInclude,
          exclude: [
            ...configDefaults.exclude,
            ...domTestProjects.flatMap((project) => project.include),
          ],
        },
      },
      ...domTestProjects.map((test) => ({ extends: true as const, test })),
    ],
  },
});
