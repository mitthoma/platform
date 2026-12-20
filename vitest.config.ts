import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Two projects. "platform" is the API and its scripts: unit tests in
// test/unit/ that need nothing, and the tests in test/*.test.ts that need a
// real Postgres in DATABASE_URL. "infra" is the CDK stack, which needs
// `npm ci` in infra/ as well.
export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'platform',
          include: ['test/**/*.test.ts'],
          // The Lambda entry point loads this from the Lambda runtime. It is not installed here.
          alias: { '@aws-sdk/client-secrets-manager': here('./test/stubs/client-secrets-manager.ts') },
        },
      },
      {
        extends: true,
        test: {
          name: 'infra',
          include: ['infra/test/**/*.test.ts'],
          // Building the stack bundles both functions with esbuild, which takes a while.
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
    environment: 'node',
    pool: 'forks',
    // Each database test makes its own schema and runs the migrations into it.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'scripts/**/*.mjs'],
      reporter: ['text', 'html', 'json-summary', 'lcov'],
      reportsDirectory: 'coverage',
      thresholds: {
        lines: 80,
        statements: 80,
        functions: 80,
        branches: 75,
      },
    },
  },
});
