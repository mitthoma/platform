// The database helpers with pg replaced: what address and options a pool is
// made with, and the order of statements in a transaction and a migration.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Every pool made, by its config. pg.Pool is a class, so the stand-in is one too.
const pools = vi.hoisted(() => [] as unknown[]);
vi.mock('pg', () => ({
  default: {
    Pool: class {
      readonly config: unknown;
      constructor(config: unknown) {
        this.config = config;
        pools.push(config);
      }
    },
  },
}));

const { connect, keepFullVerification, migrate, transaction } = await import('../../src/db.ts');

describe('keepFullVerification', () => {
  test.each([
    ['postgresql://u:p@ep-x.neon.tech/neondb?sslmode=require&channel_binding=require', 'postgresql://u:p@ep-x.neon.tech/neondb?sslmode=verify-full&channel_binding=require'],
    ['postgres://u:p@h/db?sslmode=prefer', 'postgres://u:p@h/db?sslmode=verify-full'],
    ['postgres://u:p@h/db?sslmode=require', 'postgres://u:p@h/db?sslmode=verify-full'],
    ['postgres://u:p@h/db?a=1&sslmode=verify-ca', 'postgres://u:p@h/db?a=1&sslmode=verify-full'],
    ['postgres://u:p@h/db?sslmode=require#frag', 'postgres://u:p@h/db?sslmode=verify-full#frag'],
    ['postgres://u:p@h/db?sslmode=require&uselibpqcompat=false', 'postgres://u:p@h/db?sslmode=verify-full&uselibpqcompat=false'],
  ])('%s asks for SSL and keeps the full check', (url, expected) => {
    expect(keepFullVerification(url)).toBe(expected);
  });

  test.each([
    'postgres://postgres:postgres@localhost:5432/platform_test',
    '',
    'postgres://u:p@h/db?sslmode=disable',
    'postgres://u:p@h/db?sslmode=allow',
    'postgres://u:p@h/db?sslmode=verify-full',
    'postgres://u:p@h/db?sslmode=no-verify',
    'postgres://u:p@h/db?sslmode=requireX',
    'postgres://u:p@h/db?xsslmode=require',
    'postgres://u:p@h/db?uselibpqcompat=true&sslmode=require',
    'postgres://u:p@h/db?sslmode=require&uselibpqcompat=true',
    'postgres://u:p@h/db?sslmode=require&uselibpqcompat=true#x',
  ])('%s is left alone', (url) => {
    expect(keepFullVerification(url)).toBe(url);
  });
});

describe('connect', () => {
  beforeEach(() => { pools.length = 0; });

  test('needs an address or a host', () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(() => connect()).toThrow('DATABASE_URL is not set.');
    expect(() => connect('')).toThrow('DATABASE_URL is not set.');
    expect(pools).toEqual([]);
  });

  test('reads DATABASE_URL by default, rewrites sslmode, and holds at most four connections', () => {
    vi.stubEnv('DATABASE_URL', 'postgres://u:p@h/db?sslmode=require');
    connect();
    expect(pools).toEqual([{ connectionString: 'postgres://u:p@h/db?sslmode=verify-full', max: 4 }]);
  });

  test('takes an address and options, which win over the defaults', () => {
    connect('postgres://u:p@h/db', { max: 2, options: '-c search_path=x' });
    expect(pools).toEqual([{ connectionString: 'postgres://u:p@h/db', max: 2, options: '-c search_path=x' }]);
  });

  test('takes a host and no address, as the Lambda does', () => {
    connect('', { host: 'db.internal', user: 'u' });
    expect(pools).toEqual([{ connectionString: undefined, max: 4, host: 'db.internal', user: 'u' }]);
  });
});

function fakeClient(fail?: (sql: string) => boolean) {
  const calls: string[] = [];
  const client = {
    calls,
    released: 0,
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push(params ? `${sql} ${JSON.stringify(params)}` : sql);
      if (fail?.(sql)) throw new Error(`failed: ${sql}`);
      return { rows: [] as Array<{ name: string }> };
    }),
    release: vi.fn(() => { client.released += 1; }),
  };
  return client;
}

describe('transaction', () => {
  test('commits what the work did and gives back its answer', async () => {
    const client = fakeClient();
    const pool = { connect: vi.fn(async () => client) };
    const out = await transaction(pool as never, async (db) => { await db.query('insert 1'); return 42; });
    expect(out).toBe(42);
    expect(client.calls).toEqual(['begin', 'insert 1', 'commit']);
    expect(client.released).toBe(1);
  });

  test('rolls back and rethrows when the work fails, and still releases the client', async () => {
    const client = fakeClient();
    const pool = { connect: vi.fn(async () => client) };
    await expect(transaction(pool as never, async () => { throw new Error('nope'); })).rejects.toThrow('nope');
    expect(client.calls).toEqual(['begin', 'rollback']);
    expect(client.released).toBe(1);
  });

  test('a failed commit is rolled back too', async () => {
    const client = fakeClient((sql) => sql === 'commit');
    const pool = { connect: vi.fn(async () => client) };
    await expect(transaction(pool as never, async () => 1)).rejects.toThrow('failed: commit');
    expect(client.calls).toEqual(['begin', 'commit', 'rollback']);
    expect(client.released).toBe(1);
  });
});

describe('migrate', () => {
  let dir: string;
  let dirUrl: URL;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-mig-'));
    dirUrl = pathToFileURL(`${dir}/`);
    fs.writeFileSync(path.join(dir, '002_second.sql'), 'create table b ();');
    fs.writeFileSync(path.join(dir, '001_first.sql'), 'create table a ();');
    fs.writeFileSync(path.join(dir, '010_third.sql'), 'create table c ();');
    fs.writeFileSync(path.join(dir, 'README.md'), 'not a migration');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const LOCK = 'select pg_advisory_lock(727001)';
  const UNLOCK = 'select pg_advisory_unlock(727001)';
  const TABLE = 'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())';

  test('applies every .sql file not yet recorded, in name order, each in its own transaction, under a lock', async () => {
    const client = fakeClient();
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      client.calls.push(params ? `${sql} ${JSON.stringify(params)}` : sql);
      return { rows: sql.startsWith('select name') ? [{ name: '002_second.sql' }] : [] };
    });
    const applied = await migrate({ connect: async () => client } as never, dirUrl);
    expect(applied).toEqual(['001_first.sql', '010_third.sql']);
    expect(client.calls).toEqual([
      LOCK,
      TABLE,
      'select name from schema_migrations',
      'begin', 'create table a ();', 'insert into schema_migrations (name) values ($1) ["001_first.sql"]', 'commit',
      'begin', 'create table c ();', 'insert into schema_migrations (name) values ($1) ["010_third.sql"]', 'commit',
      UNLOCK,
    ]);
    expect(client.released).toBe(1);
  });

  test('with everything recorded, applies nothing', async () => {
    const client = fakeClient();
    client.query.mockImplementation(async (sql: string) => ({ rows: sql.startsWith('select name') ? [{ name: '001_first.sql' }, { name: '002_second.sql' }, { name: '010_third.sql' }] : [] }));
    expect(await migrate({ connect: async () => client } as never, dirUrl)).toEqual([]);
  });

  test('a failing file is rolled back, named in the error, and stops the files after it', async () => {
    const client = fakeClient((sql) => sql === 'create table b ();');
    await expect(migrate({ connect: async () => client } as never, dirUrl)).rejects.toThrow('Migration 002_second.sql failed and was rolled back: failed: create table b ();');
    expect(client.calls).not.toContain('create table c ();');
    expect(client.calls.slice(-3)).toEqual(['create table b ();', 'rollback', UNLOCK]);
    expect(client.released).toBe(1);
  });

  test('a failure to unlock does not hide the result, and the client is released', async () => {
    const client = fakeClient((sql) => sql === UNLOCK);
    expect(await migrate({ connect: async () => client } as never, dirUrl)).toEqual(['001_first.sql', '002_second.sql', '010_third.sql']);
    expect(client.released).toBe(1);
  });

  test('a failure before the first file still unlocks and releases', async () => {
    const client = fakeClient((sql) => sql === TABLE);
    await expect(migrate({ connect: async () => client } as never, dirUrl)).rejects.toThrow(`failed: ${TABLE}`);
    expect(client.calls.at(-1)).toBe(UNLOCK);
    expect(client.released).toBe(1);
  });

  test('reads MIGRATIONS_DIR when no folder is given, as on AWS', async () => {
    vi.stubEnv('MIGRATIONS_DIR', dir);
    const client = fakeClient();
    expect(await migrate({ connect: async () => client } as never)).toEqual(['001_first.sql', '002_second.sql', '010_third.sql']);
  });

  test('defaults to the repo\'s own db/migrations', async () => {
    vi.stubEnv('MIGRATIONS_DIR', '');
    const client = fakeClient();
    const files = fs.readdirSync(new URL('../../db/migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
    expect(files.length).toBeGreaterThan(0);
    expect(await migrate({ connect: async () => client } as never)).toEqual(files);
  });
});
