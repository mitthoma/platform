import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { onTestFinished, test } from 'vitest';
// @ts-expect-error a plain JavaScript module with no types
import { mayMigrate } from '../scripts/may-migrate.mjs';

const BASE = process.env.DATABASE_URL ?? 'postgres://platform:platform@localhost:5432/platform_test';
const SCRIPT = fileURLToPath(new URL('../scripts/build-vercel.mjs', import.meta.url));

test('only a production build, or a machine that is not a build machine, may migrate', () => {
  assert.equal(mayMigrate({}).run, true, 'a laptop');
  assert.equal(mayMigrate({ VERCEL: '1', VERCEL_ENV: 'production' }).run, true);
  assert.equal(mayMigrate({ VERCEL: '1', VERCEL_ENV: 'preview' }).run, false);
  assert.equal(mayMigrate({ VERCEL: '1', VERCEL_ENV: 'development' }).run, false);
  assert.equal(mayMigrate({ VERCEL: '1' }).run, false, 'a build that does not say which kind it is does not migrate');
  assert.equal(mayMigrate({ CI: 'true' }).run, false);
  assert.equal(mayMigrate({ CI: '1', VERCEL_ENV: 'production' }).run, true);
  assert.match(mayMigrate({ VERCEL: '1', VERCEL_ENV: 'preview' }).why, /preview build/);
});

test('a preview build leaves the database untouched, and the production build then migrates it', async () => {
  const schema = `build_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: BASE });
  await admin.connect();
  onTestFinished(async () => { await admin.query(`drop schema if exists ${schema} cascade`); await admin.end(); });
  await admin.query(`drop schema if exists ${schema} cascade`);
  await admin.query(`create schema ${schema}`);
  const url = new URL(BASE);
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
