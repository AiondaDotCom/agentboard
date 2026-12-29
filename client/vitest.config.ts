import path from 'node:path';
import { defineConfig } from 'vitest/config';

// Run from the repository root: npx vitest run --config client/vitest.config.ts
export default defineConfig({
  // One copy of graphql, as at runtime: it refuses schemas of another copy
  resolve: { alias: [{ find: /^graphql$/, replacement: path.resolve('node_modules/graphql/index.js') }], dedupe: ['graphql'] },
  test: {
    environment: 'node',
    server: { deps: { inline: [/graphql/] } },
    include: ['client/tests/**/*.test.ts'],
    // Several clients with real keys, and the machines of the CI are slow
    testTimeout: 60_000,
    hookTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['client/src/**/*.ts'],
      // Started as a real process by tests/e2e/encrypted.spec.ts
      exclude: ['client/src/cli.ts'],
      reportsDirectory: 'client/coverage',
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
});
