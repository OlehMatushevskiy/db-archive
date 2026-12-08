import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    // Each archiver test rebuilds a database and loads the package, which takes a few seconds.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
