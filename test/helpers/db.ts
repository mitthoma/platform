// For the tests that run against a real Postgres. Each test gets a schema of
// its own, with every migration applied, and it is dropped when the test ends.

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { onTestFinished } from 'vitest';
import { connect, migrate } from '../../src/db.ts';

export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Set DATABASE_URL to a Postgres database the tests may create schemas in.');
  return url;
}

/** A pool whose search_path is a new, migrated schema. Call it inside a test. */
export async function freshSchema(prefix = 't'): Promise<pg.Pool> {
  const url = databaseUrl();
  const schema = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  const admin = connect(url);
  await admin.query(`create schema ${schema}`);
  const pool = connect(url, { options: `-c search_path=${schema}` });
  onTestFinished(async () => {
    await pool.end();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
  });
  await migrate(pool);
  return pool;
}
