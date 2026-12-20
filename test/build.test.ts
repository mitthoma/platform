// The real Vercel build script against a real Postgres. The rule it uses
// (mayMigrate) is unit-tested in test/unit/build-scripts.test.ts.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { onTestFinished, test } from 'vitest';
import { databaseUrl } from './helpers/db.ts';

const SCRIPT = fileURLToPath(new URL('../scripts/build-vercel.mjs', import.meta.url));

test('a preview build leaves the database untouched, and the production build then migrates it', async () => {
  const schema = `build_${randomUUID().replaceAll('-', '')}`;
  const base = databaseUrl();
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  onTestFinished(async () => { await admin.query(`drop schema if exists ${schema} cascade`); await admin.end(); });
  await admin.query(`drop schema if exists ${schema} cascade`);
  await admin.query(`create schema ${schema}`);
  const url = new URL(base);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const tables = async () => (await admin.query('select count(*)::int as n from information_schema.tables where table_schema = $1', [schema])).rows[0].n;
  const build = (extra: Record<string, string>) => {
    const env: Record<string, string | undefined> = { ...process.env, DATABASE_URL: url.href, DATABASE_URL_UNPOOLED: undefined, CI: undefined, VERCEL: undefined, VERCEL_ENV: undefined, ...extra };
    return execFileSync('node', [SCRIPT], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };

  const preview = build({ VERCEL: '1', VERCEL_ENV: 'preview' });
  assert.match(preview, /Skipping migrations: this is preview build/);
  assert.match(preview, /Wrote \.vercel\/output/, 'the function is still built');
  assert.equal(await tables(), 0);

  build({ VERCEL: '1', VERCEL_ENV: 'production' });
  assert.ok((await tables()) > 5, 'the production build applied the migrations');
});
