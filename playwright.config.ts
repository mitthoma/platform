import { defineConfig } from '@playwright/test';
import { e2eDatabaseUrl, INGEST_TOKEN, LOCKED_PORT, PORT, REPORT_TOKENS } from './e2e/env.ts';

// End-to-end tests for the API: the real server (`node src/server.ts`) on a
// real Postgres, called over HTTP with Playwright's request fixture. There are
// no pages, so no browser is installed or launched.
//
// Needs DATABASE_URL (a database the run may create the "e2e" schema in).
// The "setup" project wipes that schema, migrates it and seeds it through the
// API. Tests share that data, so they run one at a time, in file order.

const server = (port: number, env: Record<string, string>) => ({
  command: 'node src/server.ts',
  url: `http://127.0.0.1:${port}/health`,
  reuseExistingServer: !process.env.CI,
  timeout: 60_000,
  stdout: 'pipe' as const,
  stderr: 'pipe' as const,
  env: { DATABASE_URL: e2eDatabaseUrl(), PORT: String(port), ...env },
});

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 30_000,
  reporter: process.env.CI ? [['github'], ['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
  },
  projects: [
    { name: 'setup', testMatch: /global\.setup\.ts/ },
    { name: 'api', testMatch: /.*\.spec\.ts/, dependencies: ['setup'] },
  ],
  webServer: [
    server(PORT, { INGEST_TOKEN, REPORT_TOKENS }),
    server(LOCKED_PORT, { INGEST_TOKEN: '', REPORT_TOKENS: '' }),
  ],
});
