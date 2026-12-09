import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { domTestProjects, testInclude } from './scripts/test-projects';

export default defineConfig({
  plugins: [react()],
  base: './',
  define: { __SUBLINE_BUILD_DATE__: 'undefined' },
  build: { rollupOptions: { input: { options: 'index.html', popup: 'popup.html' } } },
  test: {
    maxWorkers: process.env.CI ? 4 : 1,
    testTimeout: 15_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: testInclude,
          exclude: [
            ...configDefaults.exclude,
            ...domTestProjects.flatMap((project) => project.include),
          ],
        },
      },
      ...domTestProjects.map((test) => ({ extends: true as const, test })),
      {
        extends: true,
        test: { name: 'types', typecheck: { enabled: true, only: true, include: testInclude } },
      },
    ],
  },
});
