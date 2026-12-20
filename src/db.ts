// The one place that talks to Postgres.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

/** A pool, or one client checked out of it inside a transaction. */
export type Db = pg.Pool | pg.PoolClient;
/** Anything with pg's query(). Enough for a read or a single statement, and easy to stand in for in a test. */
export type Queryable = Pick<pg.Pool, 'query'>;

/**
 * pg 8 reads sslmode=prefer, require and verify-ca as verify-full: it checks
 * the server's certificate and that it was issued for that host. pg 9 will give
 * them their libpq meaning, where require encrypts but checks neither, and pg
 * warns about that on every connection. Neon's address says require. Writing it
 * as verify-full keeps today's check through an upgrade and ends the warning.
 * An address with no sslmode, like a Postgres on a laptop, is left alone, and
 * so is one that asks for libpq's meaning on purpose.
 */
export function keepFullVerification(url: string): string {
  if (/[?&]uselibpqcompat=true(?=&|#|$)/.test(url)) return url;
  return url.replace(/([?&]sslmode=)(prefer|require|verify-ca)(?=&|#|$)/, '$1verify-full');
}

export function connect(url: string = process.env.DATABASE_URL ?? '', options: pg.PoolConfig = {}): pg.Pool {
  if (!url && !options.host) throw new Error('DATABASE_URL is not set.');
  return new pg.Pool({ connectionString: url ? keepFullVerification(url) : undefined, max: 4, ...options });
}

/** Runs `work` in a transaction. Any error rolls everything back. */
export async function transaction<T>(pool: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const out = await work(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

// On AWS the SQL files are copied next to the bundled code and MIGRATIONS_DIR points at them.
const migrationsDir = () => (process.env.MIGRATIONS_DIR ? pathToFileURL(`${process.env.MIGRATIONS_DIR}/`) : new URL('../db/migrations/', import.meta.url));

/**
 * Applies every migration file not yet recorded, in name order, each in its
 * own transaction. A lock keeps two deploys from running them at once.
 * Returns the names it applied.
 */
export async function migrate(pool: pg.Pool, dir: URL = migrationsDir()): Promise<string[]> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('select pg_advisory_lock(727001)');
    await client.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(new URL(file, dir), 'utf8');
      await client.query('begin');
      try {
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [file]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback');
        throw new Error(`Migration ${file} failed and was rolled back: ${(err as Error).message}`);
      }
      applied.push(file);
    }
  } finally {
    await client.query('select pg_advisory_unlock(727001)').catch(() => {});
    client.release();
  }
  return applied;
}
